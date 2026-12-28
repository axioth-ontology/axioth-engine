// axioth serve: 이 컴퓨터의 브라우저에 여는 읽기 전용 API의 경계를 시험한다. Host, Origin, 짝짓기(사이에 낀 프로그램 포함), 토큰, 범위 각각이 막는 것과,
// 질의의 읽기 전용·시간 제한·행 상한, 적재본을 갈아타는 동안의 질의, 포트. 데이터베이스 없이 돈다(DB 주소는 serve.pg.test.mjs).
import './helpers/guard.mjs';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { join } from 'node:path';
import { readdirSync, writeFileSync } from 'node:fs';
import { contentHash } from '@axioth/core/content-hash';
import { DEFAULT_PORT as CLIENT_PORT, PAIR_KDF, PAIR_LIMITS, PAIR_VERSION, PairingError, pairWithLocal, serveAuthority } from '@axioth/core/pairing';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { type ServerEvent as Event, startServer } from '../src/commands/serve.mjs';
import { setCurrent } from '../src/loads.mjs';
import { printable } from '../src/serve/app.mjs';
import { createTools } from '../src/mcp/tools.mjs';
import { type GraphModel, describe, describeSettings, graphHost } from '../src/serve/graph-host.mjs';
import { CODE_ALPHABET, DEFAULT_PORT, PAIRING, SCOPES, TOKEN_HOURS, checkBind, checkOrigin, formatCode, gatekeeper, hostAllowed, normalizeCode, pairingKey, pairingProof, pairingTranscript } from '../src/serve/security.mjs';
import { PREFIXES, makeLoad, sandbox } from './helpers/loads.mjs';
import { pagePair } from './helpers/pairing.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const APP = 'https://workspace.axioth.com', STUDIO = 'https://studio.axioth.com', DEV = 'http://127.0.0.1:3178';
const E = 'http://e/';

type ServerOptions = Parameters<typeof startServer>[0];
type CallOptions = { origin?: string; token?: string; body?: unknown; headers?: import('node:http').OutgoingHttpHeaders; host?: string };
interface Load {
  id: string; asOf: string; partial: boolean; sample: boolean; warnings: string[];
  files: object; base: string | null;
  inference: { derived: number; capped: { by: string }; rules: Record<string, boolean>; exclude: string[]; maxDerived: number };
}
interface Routes {
  '/v1/status': { name: string; api: number; project: string; load: Load; scopes: string[]; db: string | null; expiresAt: string };
  '/v1/loads': { current: string; previous: string; loads: Load[] };
  '/v1/query': {
    form: string; variables: string[]; rows: Record<string, { value: string }>[];
    truncated: boolean; scope: string; load: Load; value: boolean; ntriples: string;
  };
  '/v1/explain': {
    asserted: boolean; derived: boolean; load: Load;
    derivations: { rule: string; axiom: { text: string }; premises: { derived: boolean }[] }[];
  };
  '/v1/model': GraphModel;
  '/v1/pair': { request: string };
}
interface MetricReply {
  value: number; active: boolean; metrics: { references: unknown[] }[];
  passed: boolean; inputs: Record<string, number>; source: { loadId: string };
}
type Reply<Json> = { status: number; headers: import('node:http').IncomingHttpHeaders; json: Json; text: string };
type Payload<Path extends string> = { error?: string } & (Path extends keyof Routes ? Routes[Path] : Path extends `/v1/metrics${string}` ? MetricReply : Record<string, unknown>);

function listeningPort(server: import('node:net').Server) {
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

/** 머리를 마음대로 줄 수 있는 HTTP 요청(Host와 Origin을 바꿔 보려면 fetch로는 안 된다). */
function call<Path extends string>(port: number, method: string, path: Path, options?: CallOptions): Promise<Reply<Payload<Path>>>;
function call(port: number, method: string, path: string, { origin, token, body, headers = {}, host }: CallOptions = {}) {
  return new Promise<Reply<unknown>>((resolve, reject) => {
    const text = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: {
      host: host ?? `127.0.0.1:${port}`, ...(origin ? { origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(text !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {}), ...headers,
    } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json: unknown = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text: data }); });
    });
    req.on('error', reject);
    req.end(text ?? undefined);
  });
}

/**
 * 짝짓기를 끝까지 해 토큰을 받는다. 페이지가 쓰는 공개 함수 그대로다(helpers/pairing.mjs가 Origin을 붙여 준다).
 * @param {{ port: number, events: object[] }} s 서버. 사람은 터미널(events)에서 그 출처의 가장 새 코드를 읽어 페이지에 적는다
 * @param {{ code?: string, dial?: number }} [options] code: 사람이 적는 코드. 한 번 적고 그만둔다(없으면 터미널의 것). dial: 페이지가 부르는 포트(없으면 서버의 포트)
 */
async function pair(s: Awaited<ReturnType<typeof server>>, origin: string, scopes = ['graph:read'], { code, dial = s.port }: { code?: string; dial?: number } = {}) {
  let typed = 0;
  const result = await pagePair({
    call: (port, method, path, options) => call(port, method, path, options), origin, port: dial, scopes,
    codes: () => (code ? (typed++ ? undefined : code) : s.events.filter((e) => e.type === 'code').findLast((e) => e.origin === origin)?.code),
  });
  const { asked, redeemed } = result;
  assert.ok(asked?.json && redeemed?.json);
  return {
    ...result,
    asked: { ...asked, json: asked.json }, redeemed: { ...redeemed, json: redeemed.json },
    token: 'token' in result ? result.token : undefined,
    session: 'session' in result ? result.session : undefined,
    error: 'error' in result ? result.error : undefined,
  };
}

/** 서버 하나를 띄운다. events: 터미널에 알린 일(코드는 여기에만 나온다). db: 프로젝트 설정에 적을 연결 이름. */
async function server(t: TestContext, project: string, { origins = [DEV], db, ...options }: Partial<ServerOptions> & { db?: string } = {}) {
  const events: Event[] = [], logs: string[] = [];
  if (db) writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ db }));
  const s = await startServer({ root: project, port: 0, origins, notify: (e) => events.push(e), log: (line) => logs.push(line), ...options });
  t.after(() => s.close());
  return { ...s, events, logs };
}

const MODEL = ':Novel rdfs:subClassOf :Book . :Book a owl:Class ; rdfs:label "Book"@en . :Novel a owl:Class . :wrote a owl:ObjectProperty ; rdfs:domain :Author ; rdfs:range :Book ; owl:inverseOf :writtenBy . :title a owl:DatatypeProperty .';
const DATA = ':n1 a :Novel ; :title "SECRET-ROW-VALUE One" . :n2 a :Novel ; :title "Two" . :b1 a :Book . :kim :wrote :n1 , :n2 .';

test('origins, bind addresses and hosts are checked to the letter', () => {
  assert.equal(checkOrigin('https://workspace.axioth.com'), 'https://workspace.axioth.com');
  assert.equal(checkOrigin('http://127.0.0.1:3178'), 'http://127.0.0.1:3178');
  assert.equal(checkOrigin('http://localhost:3000/'), 'http://localhost:3000');
  for (const bad of ['*', 'https://*.axioth.com', 'https://axioth.com/path', 'https://axioth.com?x=1', 'http://example.com', 'https://user@axioth.com', 'ftp://axioth.com', 'axioth.com', 'null', '', 'https://axioth.com#x', 'http://10.0.0.5:3000', 'HTTPS://Workspace.Axioth.com']) assert.throws(() => checkOrigin(bad), /출처는/, bad);
  assert.equal(checkBind(), '127.0.0.1');
  assert.equal(checkBind('localhost'), '127.0.0.1');
  for (const bad of ['0.0.0.0', '::', '192.168.0.5', '::1', 'example.com']) assert.throws(() => checkBind(bad), /이 컴퓨터\(127\.0\.0\.1\)에만 엽니다/, bad);
  assert.ok(hostAllowed('127.0.0.1:17880', 17880));
  // localhost도 받지 않는다: ::1로 풀리면 거기 앉은 다른 프로그램에 닿는다.
  for (const bad of ['127.0.0.1:17881', 'evil.example:17880', '127.0.0.1', 'localhost', 'localhost:17880', '[::1]:17880', '127.0.0.1:17880.evil.example', '', 'LOCALHOST:17880']) assert.equal(hostAllowed(bad, 17880), false, bad);
  // 코드: 헷갈리는 글자가 없는 32가지 글자, 10글자(50비트). 사람이 적은 것은 대문자로, 줄표와 빈칸을 빼고 읽는다.
  assert.deepEqual([CODE_ALPHABET.length, new Set(CODE_ALPHABET).size, /[01IO]/.test(CODE_ALPHABET), PAIRING.codeLength], [32, 32, false, 10]);
  assert.ok(CODE_ALPHABET.length ** PAIRING.codeLength >= 2 ** 50);
  assert.deepEqual([formatCode('ABCDE23456'), normalizeCode(' abcde-2345 6\n'), normalizeCode('A0B1CIDO')], ['ABCDE-23456', 'ABCDE23456', 'ABCD']);
  assert.equal(printable('https://evil\x9b2J\x1b[1;1H' + 'x'.repeat(200)).length, 100);
  assert.equal(printable('https://evil\x9b2J\u200b한'), 'https://evil?2J??');
  assert.deepEqual(SCOPES, ['graph:read', 'db:schema', 'db:sample', 'llm:run', 'metrics:write']);
});

test('the gatekeeper gives a token only to the page that proves it knows the code shown at the terminal, once, for twelve hours', async () => {
  let clock = Date.parse('2026-12-24T00:00:00Z');
  const seen: Event[] = [];
  const PORT = 17880;
  const make = (origins = [APP, DEV]) => gatekeeper({ origins, port: PORT, now: () => clock, notify: (e) => seen.push(e) });
  const gate = make();
  function redeem(...args: Parameters<typeof gate.redeem>) {
    const result = gate.redeem(...args);
    assert.ok(!(result instanceof Promise));
    return result;
  }
  const nonce = () => randomBytes(32).toString('base64url');
  /** 청하고, 터미널에 뜬 코드를 읽는다. */
  const ask = async (g: typeof gate, origin: string, scopes: string[]) => {
    const client = nonce();
    const r = await g.request(origin, { scopes, client });
    const event = seen.findLast((e) => e.type === 'code');
    assert.ok(event);
    assert.equal(r.status, 202);
    const { body } = r;
    assert.ok('salt' in body);
    return { client, ...r, body, code: event.code };
  };
  /** 페이지의 증명: 코드, 페이지가 부른 주소, 출처, 주고받은 값들에서 나온다. */
  const proofFor = async (a: Awaited<ReturnType<typeof ask>>, code: string, { origin = APP, authority = `127.0.0.1:${PORT}`, scopes = a.body.scopes } = {}) => {
    const key = await pairingKey(code, a.body.salt);
    const transcript = pairingTranscript({ origin, authority, request: a.body.request, client: a.client, server: a.body.server, scopes });
    return { key, transcript, proof: pairingProof(key, 'client', transcript) };
  };

  // 청하기: 허용된 출처, 임의의 값, 아는 범위만. 틀린 요청은 터미널에 아무것도 띄우지 않는다.
  assert.equal((await gate.request('https://evil.example', { scopes: ['graph:read'], client: nonce() })).status, 403);
  for (const client of [undefined, 'short', 5, 'x'.repeat(200), 'has space'.padEnd(30, 'x')]) assert.equal((await gate.request(APP, { scopes: ['graph:read'], client })).status, 400, String(client));
  for (const scopes of [[], ['graph:write'], ['graph:read', 'graph:read'], 'graph:read', ['graph:read', 'load:start']]) assert.equal((await gate.request(APP, { scopes, client: nonce() })).status, 400, JSON.stringify(scopes));
  assert.equal(seen.length, 0);

  // 코드는 터미널에만 뜬다. 응답에는 증명을 만드는 데 쓸 값뿐이고, 코드도 이 서버의 주소도 없다.
  const a = await ask(gate, APP, ['db:schema', 'graph:read']);
  assert.equal(a.status, 202);
  assert.deepEqual(Object.keys(a.body), ['request', 'server', 'salt', 'version', 'scopes', 'expiresIn', 'attempts']);
  // 계산(해시, 반복 수)은 응답에 없다. 버전 글자에 묶인 상수다: 요청이나 응답으로 약하게 만들 수 없다.
  assert.deepEqual([a.body.version, a.body.scopes, a.body.expiresIn, a.body.attempts, 'kdf' in a.body], [PAIR_VERSION, ['graph:read', 'db:schema'], PAIRING.seconds, PAIRING.attempts, false]);
  assert.deepEqual([PAIR_VERSION, PAIR_KDF], ['axioth-pair/1', { name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, bytes: 32 }]);
  assert.ok(Object.isFrozen(PAIR_KDF) && !('iterations' in PAIRING));
  const weak = await gate.request(DEV, { scopes: ['graph:read'], client: nonce(), iterations: 1, kdf: { iterations: 1 }, salt: 'AAAA', code: 'AAAAA-AAAAA' });
  assert.ok('request' in weak.body);
  assert.deepEqual([weak.status, Object.keys(weak.body).includes('kdf')], [202, false]);
  redeem(DEV, { request: weak.body.request, proof: 'x' }); redeem(DEV, { request: weak.body.request, proof: 'x' }); redeem(DEV, { request: weak.body.request, proof: 'x' });
  // 다른 버전을 말하는 페이지와는 하지 않는다. 버전을 적지 않으면 이 버전이다.
  assert.deepEqual(await gate.request(APP, { scopes: ['graph:read'], client: nonce(), version: 'axioth-pair/0' }), { status: 400, body: { error: 'version', supported: PAIR_VERSION } });
  // DB를 열지 않는 서버는 db 범위를 내주지 않는다: 청하면 거절하고 터미널에 아무것도 띄우지 않는다.
  const noDb = gatekeeper({ origins: [APP], port: PORT, scopes: ['graph:read'], notify: (e) => seen.push(e) });
  const shown = seen.length;
  for (const scopes of [['db:sample'], ['graph:read', 'db:schema'], ['db:schema', 'db:sample']]) assert.deepEqual(await noDb.request(APP, { scopes, client: nonce() }), { status: 400, body: { error: 'scopes', allowed: ['graph:read'] } });
  assert.equal(seen.length, shown);
  assert.equal((await noDb.request(APP, { scopes: ['graph:read'], client: nonce() })).status, 202);
  assert.deepEqual(seen[0], { type: 'code', origin: APP, scopes: ['graph:read', 'db:schema'], code: a.code, seconds: PAIRING.seconds, waiting: 1 });
  assert.match(a.code, /^[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}$/);
  assert.ok(!JSON.stringify(a.body).includes(normalizeCode(a.code)) && !JSON.stringify(a.body).includes(String(PORT)));
  // 코드는 요청마다 다르다.
  const other = await ask(gate, DEV, ['graph:read']);
  assert.notEqual(other.code, a.code);

  // 받아 가기: 같은 출처에서만. 모르는 요청과 다른 출처는 요청이 있는지조차 알 수 없고, 남은 횟수도 줄지 않는다.
  const good = await proofFor(a, a.code);
  assert.equal(redeem(DEV, { request: a.body.request, proof: good.proof }).status, 404);
  assert.equal(redeem(APP, { request: 'nope', proof: good.proof }).status, 404);
  // 틀린 증명: 다른 코드, 다른 요청의 코드, 다른 주소로 부른 페이지(사이에 낀 프로그램), 다른 출처, 다른 범위. 틀릴 때마다 남은 횟수가 준다.
  assert.deepEqual(redeem(APP, { request: a.body.request, proof: (await proofFor(a, other.code)).proof }), { status: 403, body: { error: 'code', attemptsLeft: 2 } });
  assert.deepEqual(redeem(APP, { request: a.body.request, proof: (await proofFor(a, a.code, { authority: `127.0.0.1:${PORT + 1}` })).proof }), { status: 403, body: { error: 'code', attemptsLeft: 1 } });
  // 맞는 증명이면 토큰과, 서버도 코드를 안다는 증명이 온다. 사람이 소문자로, 줄표 없이 적어도 된다.
  const typed = await proofFor(a, a.code.toLowerCase().replace('-', ' '));
  const got = redeem(APP, { request: a.body.request, proof: typed.proof });
  assert.equal(got.status, 200);
  assert.ok('token' in got.body);
  assert.match(got.body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([got.body.scopes, got.body.expiresAt], [['graph:read', 'db:schema'], '2026-12-24T12:00:00.000Z']);
  assert.equal(got.body.proof, pairingProof(good.key, 'server', good.transcript, got.body.token));
  assert.notEqual(got.body.proof, pairingProof(good.key, 'server', good.transcript, got.body.token + 'x'));
  assert.deepEqual(seen.at(-1), { type: 'paired', origin: APP, scopes: ['graph:read', 'db:schema'], expiresAt: '2026-12-24T12:00:00.000Z' });
  // 한 번만.
  assert.equal(redeem(APP, { request: a.body.request, proof: good.proof }).status, 404);

  // 세 번 틀리면 그 코드는 죽는다. 그 뒤에는 맞는 증명도 통하지 않는다.
  for (const [origin, authority, scopes] of [[DEV, `127.0.0.1:${PORT}`, ['graph:read', 'db:sample']], [APP, `127.0.0.1:${PORT}`, ['graph:read']], [DEV, `localhost:${PORT}`, ['graph:read']]] satisfies [string, string, string[]][])
    assert.equal(redeem(DEV, { request: other.body.request, proof: (await proofFor(other, other.code, { origin, authority, scopes })).proof }).status, 403);
  assert.deepEqual(seen.at(-1), { type: 'locked', origin: DEV });
  assert.equal(redeem(DEV, { request: other.body.request, proof: (await proofFor(other, other.code, { origin: DEV })).proof }).status, 404);
  for (const proof of [undefined, 5, '', 'x'.repeat(43)]) assert.equal(redeem(APP, { request: 'none', proof }).status, 404);

  // 토큰: 그 출처에서만, 정확한 값만.
  const bearer = 'Bearer ' + got.body.token;
  assert.deepEqual(gate.session(APP, bearer)?.scopes, ['graph:read', 'db:schema']);
  for (const [origin, auth] of [[DEV, bearer], [APP, bearer + 'x'], [APP, bearer.slice(0, -1)], [APP, got.body.token], [APP, 'Bearer '], [APP, undefined], [APP, 'Basic ' + got.body.token], [null, bearer]] as const) assert.equal(gate.session(origin, auth), null, `${origin} ${auth}`);
  // 열두 시간 뒤에는 죽는다.
  clock += TOKEN_HOURS * 3600_000 - 1000;
  assert.ok(gate.session(APP, bearer));
  clock += 2000;
  assert.equal(gate.session(APP, bearer), null);

  // 코드는 2분 산다. 지나면 맞는 증명도 소용없고, 터미널에 지났다고 뜬다.
  const late = await ask(gate, APP, ['graph:read']);
  const lateProof = (await proofFor(late, late.code)).proof;
  clock += PAIRING.seconds * 1000 + 1;
  assert.equal(redeem(APP, { request: late.body.request, proof: lateProof }).status, 404);
  assert.deepEqual(seen.at(-1), { type: 'expired', origin: APP });
  assert.deepEqual(gate.counts(), { sessions: 0, pending: 0 });

  // 띄워 둘 수 있는 코드의 수는 출처마다 센다: 한 출처가 자리를 다 써도 다른 출처는 청할 수 있다. 전체에도 한도가 있다.
  const held = make([APP, DEV, STUDIO, 'https://a.example', 'https://b.example', 'https://c.example']);
  for (let i = 0; i < PAIRING.perOrigin; i++) assert.equal((await held.request(APP, { scopes: ['graph:read'], client: nonce() })).status, 202);
  assert.deepEqual(await held.request(APP, { scopes: ['graph:read'], client: nonce() }), { status: 429, body: { error: 'busy' } });
  assert.equal((await held.request(DEV, { scopes: ['graph:read'], client: nonce() })).status, 202);
  const latest = seen.at(-1);
  assert.ok(latest?.type === 'code');
  assert.equal(latest.waiting, PAIRING.perOrigin + 1);
  for (const origin of [DEV, DEV, STUDIO, STUDIO, STUDIO, 'https://a.example', 'https://a.example', 'https://a.example']) assert.equal((await held.request(origin, { scopes: ['graph:read'], client: nonce() })).status, 202, origin);
  assert.equal(held.counts().pending, PAIRING.pending);
  assert.deepEqual(await held.request('https://b.example', { scopes: ['graph:read'], client: nonce() }), { status: 429, body: { error: 'busy' } });
  // 동시에 온 요청에도 한도가 지켜진다(열쇠를 만드는 동안에도 자리는 잡혀 있다).
  const burst = make([APP]);
  const answers = await Promise.all(Array.from({ length: 5 }, () => burst.request(APP, { scopes: ['graph:read'], client: nonce() })));
  assert.deepEqual(answers.map((r) => r.status).sort(), [202, 202, 202, 429, 429]);
  // 출처 하나가 1분에 청할 수 있는 수.
  const noisy = make();
  for (let i = 0; i < PAIRING.perMinute; i++) { const r = await ask(noisy, APP, ['graph:read']); assert.equal(r.status, 202); for (let k = 0; k < PAIRING.attempts; k++) noisy.redeem(APP, { request: r.body.request, proof: 'wrong' }); }
  assert.deepEqual(await noisy.request(APP, { scopes: ['graph:read'], client: nonce() }), { status: 429, body: { error: 'too_many' } });
  assert.equal((await noisy.request(DEV, { scopes: ['graph:read'], client: nonce() })).status, 202);
  clock += 61_000;
  assert.equal((await noisy.request(APP, { scopes: ['graph:read'], client: nonce() })).status, 202);
  // 버리기.
  const again = await ask(gate, DEV, ['graph:read']);
  const second = redeem(DEV, { request: again.body.request, proof: (await proofFor(again, again.code, { origin: DEV })).proof });
  assert.ok('token' in second.body);
  const t2 = 'Bearer ' + second.body.token;
  assert.equal(gate.revoke(APP, t2), false);
  assert.equal(gate.revoke(DEV, t2), true);
  assert.equal(gate.session(DEV, t2), null);
});

test('a request is refused by its Host, then by its Origin; CORS answers name the one origin and never a wildcard or credentials', async (t) => {
  const { project } = sandbox(t);
  await makeLoad(project, { model: MODEL, data: DATA });
  const s = await server(t, project);
  const p = s.port;
  // Host: 다른 이름으로 이 주소에 온 요청(DNS 리바인딩)은 무엇이든 421.
  for (const host of ['evil.example', `evil.example:${p}`, `127.0.0.1:${p + 1}`, `[::1]:${p}`, '127.0.0.1', `LOCALHOST:${p}`]) {
    const r = await call(p, 'GET', '/v1/status', { host, origin: APP });
    assert.deepEqual([r.status, r.json, r.headers['access-control-allow-origin']], [421, { error: 'host' }, undefined], host);
  }
  // localhost라는 이름으로 와도 받지 않는다. 페이지는 127.0.0.1을 글자 그대로 부른다.
  assert.equal((await call(p, 'GET', '/v1/status', { host: `localhost:${p}`, origin: APP })).status, 421);
  assert.equal((await call(p, 'GET', '/v1/status', { host: `127.0.0.1:${p}`, origin: APP })).status, 200);
  // Origin: 목록에 없는 출처는 403이고 CORS 머리가 없다(브라우저가 답을 페이지에 넘기지 않는다).
  for (const origin of ['https://evil.example', 'https://workspace.axioth.com.evil.example', 'http://workspace.axioth.com', 'https://WORKSPACE.axioth.com', 'null', 'https://workspace.axioth.com:8443']) {
    for (const [method, path] of [['GET', '/v1/status'], ['OPTIONS', '/v1/query'], ['POST', '/v1/pair']]) {
      const r = await call(p, method, path, { origin, ...(method === 'POST' ? { body: {} } : {}) });
      assert.deepEqual([r.status, r.headers['access-control-allow-origin']], [403, undefined], `${method} ${path} ${origin}`);
    }
  }
  // 허용된 출처: 그 출처 하나를 그대로 돌려준다. *도 없고 쿠키를 허락하는 머리도 없다.
  for (const origin of [APP, STUDIO, DEV]) {
    const r = await call(p, 'GET', '/v1/status', { origin });
    assert.deepEqual([r.status, r.headers['access-control-allow-origin'], r.headers['access-control-allow-credentials'], r.headers.vary, r.headers['cache-control'], r.headers['set-cookie']], [200, origin, undefined, 'Origin', 'no-store', undefined]);
  }
  // 사전 요청: 메서드와 머리, 그리고 공개 사이트에서 이 컴퓨터를 부를 때 브라우저가 묻는 것(Private Network Access).
  const pre = await call(p, 'OPTIONS', '/v1/query', { origin: APP, headers: { 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type', 'access-control-request-private-network': 'true' } });
  assert.deepEqual([pre.status, pre.headers['access-control-allow-origin'], pre.headers['access-control-allow-methods'], pre.headers['access-control-allow-headers'], pre.headers['access-control-allow-private-network'], pre.headers['access-control-allow-credentials']],
    [204, APP, 'GET, POST', 'authorization, content-type', 'true', undefined]);
  assert.equal((await call(p, 'OPTIONS', '/v1/query', { origin: APP })).headers['access-control-allow-private-network'], undefined);
  // 출처가 없는 요청(브라우저가 아닌 것): 이름과 버전까지만. 토큰은 출처에 묶여 있어 그 밖의 것은 읽지 못한다.
  const bare = await call(p, 'GET', '/v1/status');
  assert.deepEqual([bare.status, Object.keys(bare.json), bare.headers['access-control-allow-origin']], [200, ['name', 'version', 'api'], undefined]);
  assert.equal((await call(p, 'POST', '/v1/query', { body: { query: 'ASK { ?s ?p ?o }' } })).status, 401);
  assert.equal((await call(p, 'POST', '/v1/pair', { body: { client: 'a'.repeat(43), scopes: ['graph:read'] } })).status, 403);
  assert.equal(s.events.length, 0);
  // 기록: 허용 목록에 없는 출처는 바깥에서 온 글이다. 터미널을 조종하는 글자를 찍지 않고, 길이를 자른다.
  await call(p, 'GET', '/v1/status', { origin: 'https://evil\x9b2J\x9b1;1HINJECT' + 'x'.repeat(300) });
  const line = s.logs.at(-1);
  assert.ok(line);
  assert.match(line, /GET \/v1\/status 403 https:\/\/evil\?2J\?1;1HINJECTx+ \d+ms$/);
  assert.ok(!/[^\x20-\x7e]/.test(line) && line.length < 200, line);
});

test('pairing over HTTP: the code appears only at the terminal, the page proves it knows it, and the server proves it too; tokens open only what was shown, only for that origin', async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA });
  const s = await server(t, project, { db: 'main' });
  const p = s.port;
  const first = await pair(s, APP, ['graph:read']);
  assert.ok(first.session && first.token && first.code && first.proof);
  assert.equal(first.redeemed.status, 200);
  assert.deepEqual(s.events, [{ type: 'code', origin: APP, scopes: ['graph:read'], code: first.code, seconds: PAIRING.seconds, waiting: 1 }, { type: 'paired', origin: APP, scopes: ['graph:read'], expiresAt: first.redeemed.json.expiresAt }]);
  // 코드는 HTTP로 오가지 않는다: 어느 응답에도 없다.
  assert.ok(!first.asked.text.includes(normalizeCode(first.code)) && !first.redeemed.text.includes(normalizeCode(first.code)));
  assert.deepEqual(Object.keys(first.redeemed.json), ['token', 'scopes', 'expiresAt', 'proof']);
  const token = first.token;
  // 사람이 코드를 적지 않으면(또는 틀리게 적으면) 토큰이 없다. 세 번 틀리면 그 요청은 끝난다.
  const wrong = await pair(s, DEV, ['graph:read', 'db:schema', 'db:sample'], { code: 'AAAAA-AAAAA' });
  assert.deepEqual([wrong.redeemed.status, wrong.redeemed.json, wrong.token, wrong.error?.reason], [403, { error: 'code', attemptsLeft: 2 }, undefined, 'stopped']);
  assert.deepEqual(s.events.findLast((e) => e.type === 'code')?.scopes, ['graph:read', 'db:schema', 'db:sample']);
  for (const left of [1, 0]) assert.deepEqual((await call(p, 'POST', '/v1/pair/token', { origin: DEV, body: { request: wrong.asked.json.request, proof: wrong.proof } })).json, { error: 'code', attemptsLeft: left });
  assert.deepEqual(s.events.at(-1), { type: 'locked', origin: DEV });
  assert.equal((await call(p, 'POST', '/v1/pair/token', { origin: DEV, body: { request: wrong.asked.json.request, proof: wrong.proof } })).status, 404);
  // 예전 방식(페이지가 만든 값의 해시를 보내고 터미널에서 y)은 더 없다.
  assert.deepEqual((await call(p, 'POST', '/v1/pair', { origin: DEV, body: { challenge: 'a'.repeat(64), scopes: ['graph:read'] } })).json, { error: 'client' });
  assert.equal((await call(p, 'POST', '/v1/pair/token', { origin: DEV, body: { request: wrong.asked.json.request, verifier: 'x' } })).status, 404);

  // 틀린 코드를 세 번 적으면 함수가 그만둔다(코드가 틀렸다고 알린다). 서버가 남은 횟수를 뭐라고 하든 세 번까지만 낸다.
  const thrice = await pagePair({ call, origin: DEV, port: p, scopes: ['graph:read'], codes: () => 'BBBBB-BBBBB' });
  assert.ok('error' in thrice);
  assert.deepEqual([thrice.error?.reason, thrice.exchanges.filter((x) => x.path === '/v1/pair/token').map((x) => x.json?.attemptsLeft)], ['code', [2, 1, 0]]);
  // 받은 토큰은 짝지은 그 주소로만 간다: 돌려받은 fetch는 경로만 받는다.
  const { session } = first;
  assert.deepEqual([first.session.address, first.session.scopes], [`http://127.0.0.1:${p}`, ['graph:read']]);
  assert.equal((await first.session.fetch('/v1/status')).status, 200);
  for (const path of ['http://evil.example/v1/status', '//evil.example/v1/status', 'v1/status', `http://localhost:${p}/v1/status`]) assert.throws(() => session.fetch(path), TypeError, path);
  assert.deepEqual(first.exchanges.map((x) => x.host), [`127.0.0.1:${p}`, `127.0.0.1:${p}`, `127.0.0.1:${p}`]);

  // 토큰이 없거나, 틀렸거나, 다른 출처에서 쓰면 401. 답은 모두 같다.
  const q = { query: 'ASK { ?s ?p ?o }' };
  for (const options of [{ origin: APP }, { origin: APP, token: 'x'.repeat(43) }, { origin: APP, token: token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A') }, { origin: STUDIO, token }, { origin: DEV, token }, { token }]) {
    const r = await call(p, 'POST', '/v1/query', { ...options, body: q });
    assert.deepEqual([r.status, r.json], [401, { error: 'token' }], JSON.stringify(options).slice(0, 60));
  }
  assert.equal((await call(p, 'POST', '/v1/query', { origin: APP, token, body: q })).status, 200);
  // 범위: graph:read만 받은 토큰은 DB를 읽지 못한다.
  for (const [method, path, body] of [['GET', '/v1/db/schema'], ['POST', '/v1/db/sample', { table: 'book' }]] as const) {
    const r = await call(p, method, path, { origin: APP, token, body });
    assert.deepEqual([r.status, r.json], [403, { error: 'scope', needs: path === '/v1/db/schema' ? 'db:schema' : 'db:sample' }]);
  }
  // DB 범위만 받은 토큰은 그래프를 읽지 못한다.
  const dbOnly = await pair(s, DEV, ['db:schema']);
  assert.deepEqual((await call(p, 'POST', '/v1/query', { origin: DEV, token: dbOnly.token, body: q })).json, { error: 'scope', needs: 'graph:read' });
  assert.equal((await call(p, 'GET', '/v1/loads', { origin: DEV, token: dbOnly.token })).status, 403);

  // 상태: 토큰이 있으면 프로젝트와 적재본과 내 범위가 보인다.
  const status = (await call(p, 'GET', '/v1/status', { origin: APP, token })).json;
  assert.deepEqual([status.name, status.api, status.project, status.load.id, status.scopes, status.db], ['axioth', 1, 'project', load.id, ['graph:read'], 'main']);
  assert.ok(Date.parse(status.expiresAt) - Date.now() > (TOKEN_HOURS - 1) * 3600_000);
  // 쓰는 길은 없다: 적재를 시작하거나 지우는 주소가 없고, 아는 주소도 다른 메서드로는 열리지 않는다.
  for (const [method, path] of [['POST', '/v1/loads'], ['DELETE', '/v1/loads'], ['DELETE', `/v1/loads/${load.id}`], ['POST', '/v1/load'], ['PUT', '/v1/query'], ['POST', '/v1/update'], ['POST', '/v1/loads/use'], ['GET', '/'], ['GET', '/v1/query']]) {
    const r = await call(p, method, path, { origin: APP, token, ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }) });
    assert.ok([404, 405].includes(r.status), `${method} ${path} → ${r.status}`);
  }
  // /mcp는 에이전트의 길이다: 브라우저의 토큰으로는, 출처가 붙은 요청으로는 열리지 않는다(mcp.test.mjs).
  assert.deepEqual([(await call(p, 'POST', '/mcp', { origin: APP, token, body: {} })).status, (await call(p, 'POST', '/mcp', { token, body: {} })).status], [403, 401]);
  // 버리면 끝이다.
  assert.equal((await call(p, 'POST', '/v1/pair/revoke', { origin: APP, token })).status, 200);
  assert.equal((await call(p, 'POST', '/v1/query', { origin: APP, token, body: q })).status, 401);
  // 기록에는 토큰이 없고, 요청한 주소와 결과와 출처만 있다.
  const logs = s.logs.join('\n');
  assert.ok(dbOnly.token);
  for (const secret of [token, dbOnly.token, first.proof, normalizeCode(first.code), first.code, 'ASK']) assert.ok(!logs.includes(secret));
  assert.match(logs, /POST \/v1\/query 401 https:\/\/workspace\.axioth\.com \d+ms/);
});

test('query answers reads within its limits, says which load answered, and refuses whatever would change or reach outside', async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA });
  const s = await server(t, project);
  const { token } = await pair(s, APP);
  const query = (body: unknown) => call(s.port, 'POST', '/v1/query', { origin: APP, token, body });

  const all = await query({ query: `SELECT ?b WHERE { ?b a <${E}Book> } ORDER BY ?b` });
  assert.equal(all.status, 200);
  assert.deepEqual([all.json.form, all.json.variables, all.json.rows.map((r) => r.b.value.replace(E, '')), all.json.truncated, all.json.scope], ['SELECT', ['b'], ['b1', 'n1', 'n2'], false, 'all']);
  // 어느 적재본이 답했는지, 온전한지.
  assert.deepEqual([all.json.load.id, all.json.load.asOf, all.json.load.partial, all.json.load.sample, all.json.load.inference.derived > 0], [load.id, load.manifest.asOf, false, false, true]);
  // 범위: 추론으로 얻은 사실을 빼고.
  assert.deepEqual((await query({ query: `SELECT ?b WHERE { ?b a <${E}Book> }`, scope: 'asserted' })).json.rows.map((r) => r.b.value), [E + 'b1']);
  // 행 상한: 달라고 한 만큼만 주고, 더 있었다고 알린다.
  const cut = await query({ query: 'SELECT * WHERE { ?s ?p ?o }', limit: 2 });
  assert.deepEqual([cut.json.rows.length, cut.json.truncated], [2, true]);
  assert.equal((await query({ query: 'SELECT * WHERE { ?s ?p ?o }' })).json.truncated, false);
  assert.deepEqual((await query({ query: 'ASK { ?s ?p ?o }' })).json.value, true);
  const built = await query({ query: `CONSTRUCT { ?s <${E}is> ?o } WHERE { ?s a ?o }`, limit: 1 });
  assert.deepEqual([built.json.form, built.json.ntriples.trim().split('\n').length, built.json.truncated], ['CONSTRUCT', 1, true]);

  // 바꾸는 질의와 바깥을 읽는 질의는 저장소에 가지 않는다.
  for (const [sparql, reason] of [[`INSERT DATA { <${E}x> <${E}p> <${E}y> }`, 'update'], ['DELETE WHERE { ?s ?p ?o }', 'update'], ['DROP ALL', 'update'], ['CLEAR DEFAULT', 'update'], ['LOAD <http://example.com/x>', 'update'],
    ['SELECT * { ?s ?p ?o } ; DROP ALL', 'update'], ['SELECT * { SERVICE <http://example.com/sparql> { ?s ?p ?o } }', 'external'], ['SELECT * FROM <urn:x> { ?s ?p ?o }', 'external'], ['hello', 'notQuery'], ['', 'empty'],
    // 검토에서 글 검사를 빠져나간 두 질의: 비교 연산자 사이에 숨긴 SERVICE, 접두어 이름처럼 붙여 쓴 FROM.
    ['PREFIX :<http://127.0.0.1:18999/> SELECT * WHERE { ?a ?b ?c FILTER(1<2)SERVICE:s{?s?p?o}FILTER(2>1) } LIMIT 3', 'external'], ['PREFIX :<urn:axioth:load:> SELECT(1<2 AS?b)FROM:nope{?s?p?o FILTER(2>1)}', 'external'],
    ['SELECT * { S\\u0045RVICE <http://example.com/sparql> { ?s ?p ?o } }', 'external']]) {
    const r = await query({ query: sparql });
    assert.deepEqual([r.status, r.json], [400, { error: 'query', reason }], sparql);
  }
  assert.equal((await query({ query: 'SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }' })).json.rows[0].n.value, String(load.manifest.triples.distinct + load.manifest.model.triples + load.manifest.triples.derived));
  // 잘못된 요청: 값의 꼴, 본문의 꼴과 크기.
  for (const [body, error] of [[{ query: 'ASK {}', scope: 'derived' }, 'scope'], [{ query: 'ASK {}', limit: 0 }, 'limit'], [{ query: 'ASK {}', limit: 10_001 }, 'limit'], [{ query: 'ASK {}', limit: '5' }, 'limit'], [{ query: 5 }, 'query'], [{}, 'query'], [{ query: ['SELECT * WHERE { ?s ?p ?o }'] }, 'query'], [{ query: { toString: 'x' } }, 'query']]) assert.equal((await query(body)).json.error, error, JSON.stringify(body));
  // 비교 연산자는 그대로 쓸 수 있다.
  assert.equal((await query({ query: 'SELECT ?s WHERE { ?s ?p ?o FILTER(1<2 && 2>1) } LIMIT 1' })).status, 200);
  assert.deepEqual([(await query('not json')).status, (await query('[1]')).status], [400, 400]);
  assert.equal((await call(s.port, 'POST', '/v1/query', { origin: APP, token, body: { query: 'ASK {}' }, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await query({ query: 'ASK { ?s ?p "' + 'x'.repeat(300_000) + '" }' })).status, 413);
  const broken = await query({ query: 'SELECT * WHERE { ?s ?p' });
  assert.deepEqual([broken.status, broken.json.error], [400, 'failed']);

  // 근거와 모델 요약.
  const iri = (n: string) => ({ type: 'uri', value: n.includes(':') ? n : E + n });
  const why = await call(s.port, 'POST', '/v1/explain', { origin: APP, token, body: { s: iri('n1'), p: iri('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), o: iri('Book') } });
  assert.deepEqual([why.status, why.json.asserted, why.json.derived, why.json.derivations.map((d) => [d.rule, d.axiom.text, d.premises.map((x) => x.derived)]).sort(), why.json.load.id], [200, false, true, [['cax-sco', 'Novel ⊑ Book', [false]], ['prp-rng', 'range(wrote) = Book', [false]]], load.id]);
  for (const body of [{ s: iri('n1'), p: iri('p') }, { s: { type: 'bnode', value: 'b' }, p: iri('p'), o: iri('o') }, { s: { type: 'literal', value: 'x' }, p: iri('p'), o: iri('o') }, { s: 'n1', p: 'p', o: 'o' },
    // 용어에 질의 글을 끼워 넣을 수 없다: 자료형과 언어 표시와 IRI는 정해진 꼴이어야 한다(검토에서 자료형으로 다른 사실을 떠보던 요청).
    { s: iri('n2'), p: iri('title'), o: { type: 'literal', value: 'Two', datatype: `http://www.w3.org/2001/XMLSchema#string> . ?zz <${E}title> "SECRET-ROW-VALUE One" } #` } },
    { s: iri('n2'), p: iri('title'), o: { type: 'literal', value: 'Two', datatype: 'http://www.w3.org/2001/XMLSchema#string> . SERVICE <http://127.0.0.1:18999/s> { ?a ?b ?c } } #' } },
    { s: iri('n2'), p: iri('title'), o: { type: 'literal', value: 'Two', datatype: 5 } }, { s: iri('n2'), p: iri('title'), o: { type: 'literal', value: 'Two', 'xml:lang': 'en> . ?a ?b ?c' } },
    { s: iri('n2'), p: iri(`${E}title> ?x . ?a ?b ?c } #`), o: iri('o') }, { s: iri('n1 '), p: iri('p'), o: iri('o') }]) {
    const r = await call(s.port, 'POST', '/v1/explain', { origin: APP, token, body });
    assert.deepEqual([r.status, r.json.error], [400, 'triple'], JSON.stringify(body).slice(0, 120));
  }
  // 자료형이 붙은 리터럴은 그대로 물을 수 있다.
  const typed = await call(s.port, 'POST', '/v1/explain', { origin: APP, token, body: { s: iri('n2'), p: iri('title'), o: { type: 'literal', value: 'Two', datatype: 'http://www.w3.org/2001/XMLSchema#string' } } });
  assert.deepEqual([typed.status, typed.json.asserted], [200, true]);
  const model = (await call(s.port, 'GET', '/v1/model', { origin: APP, token })).json;
  assert.deepEqual(model.classes.map((c) => [c.iri.replace(E, ''), c.label, c.instances, c.declared]), [['Author', null, 1, false], ['Book', 'Book', 3, true], ['Novel', null, 2, true]]);
  assert.deepEqual(model.properties.map((x) => [x.iri.replace(E, ''), x.kind, x.domain.map((d) => d.replace(E, '')), x.range.map((d) => d.replace(E, ''))]), [['title', 'datatype', [], []], ['wrote', 'object', ['Author'], ['Book']]]);
  // 모델 요약에는 자료의 값이 없고, 기록에는 질의 글도 행 값도 없다.
  assert.ok(!JSON.stringify(model).includes('SECRET-ROW-VALUE'));
  assert.ok(all.text.length > 0 && !s.logs.join('\n').includes('SECRET-ROW-VALUE') && !s.logs.join('\n').includes('SELECT'));
});

test('a query that runs past the time limit is cut off by ending the worker, and the next one is answered by a fresh worker', async (t) => {
  const { project } = sandbox(t);
  const data = Array.from({ length: 400 }, (_, i) => `:s${i} :p :o${i % 7} ; :v ${i} .`).join(' ');
  await makeLoad(project, { model: MODEL, data, profile: 'none' });
  const s = await server(t, project, { queryTimeout: 1 });
  const { token } = await pair(s, APP);
  const query = (sparql: string) => call(s.port, 'POST', '/v1/query', { origin: APP, token, body: { query: sparql } });
  assert.equal((await query('ASK { ?s ?p ?o }')).status, 200);
  // 세 무리를 서로 곱하는 질의: 끝나지 않는다.
  const started = Date.now();
  const slow = query('SELECT (COUNT(*) AS ?n) WHERE { ?a ?b ?c . ?d ?e ?f . ?g ?h ?i . ?j ?k ?l FILTER(?c != ?f) }');
  // 그 뒤에 줄 선 질의는 다시 청하라는 답을 받는다.
  await new Promise((r) => setTimeout(r, 100));
  const queued = query('ASK { ?s ?p ?o }');
  const [timedOut, behind] = await Promise.all([slow, queued]);
  assert.deepEqual([timedOut.status, timedOut.json.error], [504, 'timeout']);
  assert.ok(Date.now() - started < 4000, `${Date.now() - started}ms`);
  assert.deepEqual([behind.status, behind.json.error], [503, 'restarting']);
  // 새 일꾼이 떠서 다시 답한다.
  const after = await query('SELECT (COUNT(*) AS ?n) WHERE { ?s <http://e/v> ?o }');
  assert.deepEqual([after.status, after.json.rows[0].n.value], [200, '400']);
});

test('when the pointer moves, queries keep being answered and the answers move to the new load; partial and sample loads are marked', async (t) => {
  const { project } = sandbox(t);
  const none = await server(t, project);
  const { token } = await pair(none, APP);
  const query = (body = { query: 'SELECT (COUNT(*) AS ?n) WHERE { ?s <http://e/v> ?o }' }) => call(none.port, 'POST', '/v1/query', { origin: APP, token, body });
  // 적재본이 아직 없다.
  assert.deepEqual([(await query()).status, (await query()).json.error], [409, 'no_load']);
  assert.equal((await call(none.port, 'GET', '/v1/status', { origin: APP, token })).json.load, null);

  const rows = (n: number) => Array.from({ length: n }, (_, i) => `:s${i} :v ${i} .`).join(' ');
  const a = await makeLoad(project, { model: MODEL, data: rows(3000), profile: 'none' });
  assert.deepEqual([(await query()).json.rows[0].n.value, (await query()).json.load.id], ['3000', a.id]);
  // 새 적재본을 만들어 포인터를 옮기는 동안 계속 묻는다.
  const answers: [number, string | undefined, string | undefined][] = [];
  let asking = true;
  const loop = (async () => { while (asking) { const r = await query(); answers.push([r.status, r.json.rows?.[0].n.value, r.json.load?.id]); await new Promise((x) => setTimeout(x, 5)); } })();
  // 표본이고, 추론이 상한에 걸린 적재본.
  const b = await makeLoad(project, { model: ':v rdfs:domain :Thing .', data: rows(5000), sample: true, inference: { maxDerived: 10 } });
  for (let i = 0; i < 400 && answers.at(-1)?.[2] !== b.id; i++) await new Promise((x) => setTimeout(x, 25));
  asking = false;
  await loop;
  // 하나도 실패하지 않았고, 답은 옛 적재본의 것이거나 새 적재본의 것이다. 섞이지 않는다.
  assert.ok(answers.length > 5);
  assert.deepEqual(answers.filter(([status]) => status !== 200), []);
  assert.deepEqual([...new Set(answers.map(([, n, id]) => `${id === a.id ? 'a' : 'b'}:${n}`))], ['a:3000', 'b:5000']);
  // 온전하지 않은 적재본이라는 표시가 답에 붙는다.
  const marked = (await query()).json.load;
  assert.deepEqual([marked.id, marked.partial, marked.sample, marked.inference.capped.by, marked.inference.derived], [b.id, true, true, 'maxDerived', 10]);
  assert.ok(marked.warnings.some((w) => /일부만 되었습니다/.test(w)) && marked.warnings.some((w) => /표본 적재본에서 추론한/.test(w)));
  const list = (await call(none.port, 'GET', '/v1/loads', { origin: APP, token })).json;
  assert.deepEqual([list.current, list.previous, list.loads.map((l) => [l.id, l.partial, l.sample])], [b.id, a.id, [[b.id, true, true], [a.id, false, false]]]);
  // 되돌려도 따라간다.
  await setCurrent(a.dir, a.id);
  for (let i = 0; i < 200 && (await query()).json.load.id !== a.id; i++) await new Promise((x) => setTimeout(x, 25));
  assert.equal((await query()).json.rows[0].n.value, '3000');
});

test('the default port moves to the next free one; a port asked for by number is used or refused', async (t) => {
  const { project } = sandbox(t);
  // 기본 포트부터 차례로 비어 있는 곳을 잡는다.
  const first = await startServer({ root: project });
  t.after(() => first.close());
  const second = await startServer({ root: project });
  t.after(() => second.close());
  assert.ok(first.port >= DEFAULT_PORT && second.port > first.port && second.port < DEFAULT_PORT + 20, `${first.port}, ${second.port}`);
  // 옮겼으면 그렇다고 알린다(명령이 눈에 띄게 경고한다). 포트를 직접 준 서버는 옮긴 것이 아니다.
  assert.deepEqual([first.moved, second.moved], [first.port !== DEFAULT_PORT, true]);
  assert.equal((await call(second.port, 'GET', '/v1/status')).json.name, 'axioth');
  // 직접 준 포트가 쓰이고 있으면 옮기지 않고 그만둔다.
  await assert.rejects(startServer({ root: project, port: first.port }), new RegExp(`포트 ${first.port}는 쓰이고 있습니다`));
  // 다른 프로그램이 쓰는 포트도 마찬가지다.
  const other = createServer().listen(0, '127.0.0.1');
  await new Promise<void>((r) => other.once('listening', r));
  t.after(() => { other.close(); });
  await assert.rejects(startServer({ root: project, port: listeningPort(other) }), /쓰이고 있습니다/);
  // 이 컴퓨터의 다른 주소로는 닿지 않는다(127.0.0.1에만 열었다).
  assert.equal(first.origins.includes('*'), false);
});

/** 사이에 낀 프로그램: 받은 요청을 진짜 서버로 그대로 넘기고(Host만 진짜 주소로 고친다), 오간 것을 모두 적어 둔다. */
async function relay(t: TestContext, target: number) {
  const seen: { path: string; request: string; status: number; response: string }[] = [];
  const fake = createHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.ok(req.method && req.url);
    const r = await call(target, req.method, req.url, { origin: req.headers.origin, body: body || undefined, headers: req.headers.authorization ? { authorization: req.headers.authorization } : {} });
    seen.push({ path: req.url, request: body, status: r.status, response: r.text });
    res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers['access-control-allow-origin'] ? { 'access-control-allow-origin': r.headers['access-control-allow-origin'] } : {}) }).end(r.text);
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  t.after(() => { fake.close(); });
  return { port: listeningPort(fake), seen };
}

test('a program sitting between the page and the server gets no token: the reviewed relay attack fails, and so does a server that does not know the code', async (t) => {
  const { project } = sandbox(t);
  await makeLoad(project, { model: MODEL, data: DATA });
  // 진짜 서버. 가짜는 다른 포트에 있고, 페이지는 가짜만 부른다(가짜가 기본 포트를 먼저 잡은 상황).
  const real = await server(t, project);
  const fake = await relay(t, real.port);

  // 1. 검토에서 통했던 공격: 가짜가 페이지의 요청을 Origin을 붙여 진짜에 그대로 넘긴다. 사람은 진짜 터미널에 뜬 코드를 페이지에 적는다.
  const victim = await pair(real, STUDIO, ['graph:read'], { dial: fake.port });
  // 진짜 서버는 코드를 띄웠고(요청은 넘어왔다), 사람은 그 코드를 적었다. 그래도 토큰은 나오지 않는다:
  // 페이지의 증명은 페이지가 부른 주소(가짜의 포트)에 묶여 있고, 진짜 서버는 자기 주소에 대한 증명만 받는다.
  assert.equal(real.events.filter((e) => e.type === 'code').length, 1);
  assert.deepEqual([victim.redeemed.status, victim.redeemed.json, victim.token, victim.error?.reason], [403, { error: 'code', attemptsLeft: 0 }, undefined, 'code']);
  assert.deepEqual(fake.seen.map((x) => [x.path, x.status]), [['/v1/pair', 202], ['/v1/pair/token', 403], ['/v1/pair/token', 403], ['/v1/pair/token', 403]]);
  // 가짜가 본 것: 요청 번호, 서버의 임의 값, salt, 페이지의 증명. 코드와 토큰은 없다.
  const captured = fake.seen.map((x) => x.request + x.response).join('\n');
  assert.ok(victim.code);
  assert.ok(!captured.includes(normalizeCode(victim.code)) && !captured.includes(victim.code) && !/"token"/.test(captured));
  // 가짜가 엿본 증명을 진짜에 직접 내 봐도 통하지 않는다. 그 증명은 다른 주소에 대한 것이고, 코드는 이미 죽었다.
  assert.equal((await call(real.port, 'POST', '/v1/pair/token', { origin: STUDIO, body: { request: victim.asked.json.request, proof: victim.proof } })).status, 404);
  assert.deepEqual(real.events.map((e) => e.type), ['code', 'locked']);
  // 토큰이 없으니 가짜는 질의하지 못한다.
  assert.equal((await call(real.port, 'POST', '/v1/query', { origin: STUDIO, body: { query: 'SELECT ?o WHERE { ?s ?p ?o }' } })).status, 401);
  assert.equal((await call(real.port, 'POST', '/v1/query', { origin: STUDIO, token: victim.proof, body: { query: 'SELECT ?o WHERE { ?s ?p ?o }' } })).status, 401);
  assert.deepEqual(real.pending(), 0);

  // 2. 페이지가 진짜 서버를 직접 부르면 같은 흐름이 통한다(막힌 것은 사이에 낀 프로그램이다).
  const direct = await pair(real, STUDIO, ['graph:read']);
  assert.equal(direct.redeemed.status, 200);
  assert.equal((await call(real.port, 'POST', '/v1/query', { origin: STUDIO, token: direct.token, body: { query: 'ASK { ?s ?p ?o }' } })).json.value, true);
});

/** 코드를 모르는 가짜 서버. 첫 답(answer)을 마음대로 꾸미고, 토큰을 달라는 요청에는 지어낸 토큰과 증명을 준다. 받은 것은 적어 둔다. */
async function liar(t: TestContext, first: object) {
  const got: { path?: string; body: Record<string, string> }[] = [];
  const s = createHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    got.push({ path: req.url, body: JSON.parse(body) });
    const answer = req.url === '/v1/pair'
      ? { request: randomBytes(16).toString('base64url'), server: randomBytes(32).toString('base64url'), salt: randomBytes(16).toString('base64url'), version: PAIR_VERSION, scopes: JSON.parse(body).scopes, expiresIn: 120, attempts: 3, ...first }
      : { token: randomBytes(32).toString('base64url'), scopes: ['graph:read'], expiresAt: new Date().toISOString(), proof: randomBytes(32).toString('base64url') };
    res.writeHead(req.url === '/v1/pair' ? 202 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => { s.close(); });
  return { port: listeningPort(s), got, answers: () => got };
}

test('the page function leaves no way to break the three conditions the defence rests on: the dialled address, the fixed key derivation, the server proof', async (t) => {
  const { project } = sandbox(t);
  await makeLoad(project, { model: MODEL, data: DATA });
  const real = await server(t, project);
  const fake = await relay(t, real.port);
  const code = () => { const event = real.events.findLast((e) => e.type === 'code'); assert.ok(event); return event.code; };
  /** 페이지의 fetch 노릇: Origin을 붙여 보낸다. 보낸 주소를 적어 둔다. */
  const dialled: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init = {}) => { const u = new URL(url instanceof Request ? url.url : url); dialled.push(u.host); const r = await call(Number(u.port), init.method ?? 'GET', u.pathname, { origin: STUDIO, body: init.body }); return new Response(r.text || null, { status: r.status }); };

  // 조건 1(재검토 A-1): 가짜를 거치면서 증명에는 진짜 주소를 넣는 페이지는 뚫렸다. 이 함수로는 그렇게 부를 수 없다.
  // 주소를 줄 자리는 포트 번호 하나뿐이고, 요청과 증명이 그 번호에서 만든 같은 주소를 쓴다. 다른 이름으로 주소를 건네도 쓰이지 않는다.
  const attempt = { port: fake.port, authority: `127.0.0.1:${real.port}`, address: `http://127.0.0.1:${real.port}`, host: `127.0.0.1:${real.port}`, scopes: ['graph:read'], origin: STUDIO, fetch, readCode: code };
  const tricked = pairWithLocal(attempt);
  await assert.rejects(tricked, (e) => e instanceof PairingError && e.reason === 'code');
  assert.deepEqual([...new Set(dialled)], [`127.0.0.1:${fake.port}`]);
  assert.ok(!real.events.some((e) => e.type === 'paired'));
  // 가짜가 본 증명은 가짜의 주소에 대한 것이다: 진짜 주소로 계산한 증명과 다르다(진짜 주소의 것이었다면 진짜 서버가 받았을 것이다).
  const asked: { request: string; salt: string; server: string } = JSON.parse(fake.seen[0].response);
  const sent: { client: string } = JSON.parse(fake.seen[0].request);
  const key = pbkdf2Sync(normalizeCode(code()), Buffer.from(asked.salt, 'base64url'), PAIR_KDF.iterations, 32, 'sha256');
  const proofAt = (port: number, k = key) => createHmac('sha256', k).update('client\n' + pairingTranscript({ origin: STUDIO, authority: `127.0.0.1:${port}`, request: asked.request, client: sent.client, server: asked.server, scopes: ['graph:read'] })).digest('base64url');
  assert.deepEqual(fake.seen.slice(1).map((x) => JSON.parse(x.request).proof), [proofAt(fake.port), proofAt(fake.port), proofAt(fake.port)]);
  assert.notEqual(proofAt(fake.port), proofAt(real.port));
  // 이름으로는 부를 수 없다: localhost(::1로 풀려 다른 프로그램에 닿을 수 있다), 주소 글, 범위를 벗어난 수.
  for (const port of ['localhost', `localhost:${real.port}`, `127.0.0.1:${real.port}`, `http://127.0.0.1:${real.port}`, String(real.port), 80, 70000, 1.5, null, {}])
    await assert.rejects(pairWithLocal({ port, scopes: ['graph:read'], origin: STUDIO, fetch, readCode: code }), (e) => e instanceof PairingError && e.reason === 'port', String(port));
  assert.deepEqual([serveAuthority(17880), CLIENT_PORT, DEFAULT_PORT], ['127.0.0.1:17880', 17880, 17880]);
  assert.throws(() => serveAuthority('localhost:17880'), PairingError);

  // 조건 2(재검토 A-2): 가짜 서버가 반복 수 1을 부르면 증명을 엿본 쪽이 코드를 빨리 맞춰 본다. 이 함수는 응답의 계산을 쓰지 않는다:
  // 반복 수는 버전에 묶인 상수라, 가짜가 무엇을 부르든 페이지가 내는 증명은 60만 번으로 만든 열쇠의 것이다.
  const cheap = await liar(t, { kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 1 }, iterations: 1 });
  await assert.rejects(pairWithLocal({ port: cheap.port, scopes: ['graph:read'], origin: STUDIO, fetch, readCode: () => 'ABCDE-23456' }), (e) => e instanceof PairingError && e.reason === 'server');
  const [knock] = cheap.got;
  assert.deepEqual(cheap.got.map((x) => x.path), ['/v1/pair', '/v1/pair/token']);
  // 가짜가 아는 값(자기가 준 salt와 임의 값)으로 견준다: 1번으로 만든 열쇠의 증명이 아니고, 60만 번으로 만든 열쇠의 증명이다.
  const again = await liar(t, { request: 'R'.repeat(22), server: 'S'.repeat(43), salt: Buffer.alloc(16, 7).toString('base64url'), kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 1 } });
  await assert.rejects(pairWithLocal({ port: again.port, scopes: ['graph:read'], origin: STUDIO, fetch, readCode: () => 'ABCDE-23456' }), (e) => e instanceof PairingError && e.reason === 'server');
  const made = (iterations: number) => createHmac('sha256', pbkdf2Sync('ABCDE23456', Buffer.alloc(16, 7), iterations, 32, 'sha256'))
    .update('client\n' + pairingTranscript({ origin: STUDIO, authority: `127.0.0.1:${again.port}`, request: 'R'.repeat(22), server: 'S'.repeat(43), client: again.got[0].body.client, scopes: ['graph:read'] })).digest('base64url');
  assert.equal(again.got[1].body.proof, made(600_000));
  assert.notEqual(again.got[1].body.proof, made(1));
  // 다른 버전을 말하는 상대(약한 계산의 옛 버전으로 끌어내리려는 것)에게는 증명을 내지 않는다. 답의 꼴이 다른 상대에게도 그렇다.
  for (const first of [{ version: 'axioth-pair/0' }, { version: undefined }, { salt: 'not base64 !' }, { server: 'a\nb'.padEnd(30, 'x') }, { request: 5 }]) {
    const other = await liar(t, first);
    await assert.rejects(pairWithLocal({ port: other.port, scopes: ['graph:read'], origin: STUDIO, fetch, readCode: () => 'ABCDE-23456' }), (e) => e instanceof PairingError && e.reason === 'version', JSON.stringify(first));
    assert.deepEqual(other.got.map((x) => x.path), ['/v1/pair']);
  }
  // 페이지는 버전을 말하고 청한다. 응답이 돌려준 범위가 아니라 자기가 청한 범위를 증명에 넣는다.
  assert.equal(knock.body.version, PAIR_VERSION);
  const widened = await liar(t, { scopes: ['graph:read', 'db:schema', 'db:sample'] });
  const w = await pairWithLocal({ port: widened.port, scopes: ['graph:read'], origin: STUDIO, fetch, readCode: () => 'ABCDE-23456' }).catch((e: unknown) => e);
  assert.ok(w instanceof PairingError);
  assert.equal(w.reason, 'server');

  // 조건 3: 서버의 증명이 맞아야만 토큰이 돌아온다. 가짜가 준 토큰은 어디로도 돌아오지 않는다(함수는 던질 뿐이다).
  const plain = await liar(t, {});
  const outcome = await pairWithLocal({ port: plain.port, scopes: ['graph:read'], origin: STUDIO, fetch, readCode: () => 'ABCDE-23456' }).then((v) => ({ value: v }), (e: unknown) => ({ error: e, value: undefined }));
  assert.ok('error' in outcome && outcome.error instanceof PairingError);
  assert.deepEqual([outcome.value, outcome.error.reason, Object.keys(outcome.error).sort()], [undefined, 'server', ['name', 'reason']]);
  assert.ok(!JSON.stringify(outcome.error).includes('token') || !/[A-Za-z0-9_-]{43}/.test(outcome.error.message));

  // 그 밖의 잘못: 답하는 프로그램이 없음, 허용되지 않은 출처, 모르는 범위, 출처를 알 수 없음.
  const free = await new Promise<number>((resolve) => { const probe = createServer().listen(0, '127.0.0.1', () => { const port = listeningPort(probe); probe.close(() => resolve(port)); }); });
  await assert.rejects(pairWithLocal({ port: free, scopes: ['graph:read'], origin: STUDIO, fetch: () => Promise.reject(new Error('ECONNREFUSED')), readCode: code }), (e) => e instanceof PairingError && e.reason === 'unreachable');
  const evil: typeof globalThis.fetch = async (url, init = {}) => { const u = new URL(url instanceof Request ? url.url : url); const r = await call(Number(u.port), init.method ?? 'GET', u.pathname, { origin: 'https://evil.example', body: init.body }); return new Response(r.text || null, { status: r.status }); };
  await assert.rejects(pairWithLocal({ port: real.port, scopes: ['graph:read'], origin: 'https://evil.example', fetch: evil, readCode: code }), (e) => e instanceof PairingError && e.reason === 'refused' && e.status === 403 && e.error === 'origin');
  // DB를 열지 않는 서버에 db 범위를 청하면 거절이고, 터미널에는 아무것도 뜨지 않는다.
  const before = real.events.length;
  await assert.rejects(pairWithLocal({ port: real.port, scopes: ['graph:read', 'db:sample'], origin: STUDIO, fetch, readCode: code }), (e) => e instanceof PairingError && e.reason === 'refused' && e.status === 400 && e.error === 'scopes');
  assert.equal(real.events.length, before);
  for (const scopes of [[], ['graph:write'], 'graph:read', undefined]) await assert.rejects(pairWithLocal({ port: real.port, scopes, origin: STUDIO, fetch, readCode: code }), (e) => e instanceof PairingError && e.reason === 'scopes');
  for (const origin of [undefined, '', 'null']) await assert.rejects(pairWithLocal({ port: real.port, scopes: ['graph:read'], origin, fetch, readCode: code }), (e) => e instanceof PairingError && e.reason === 'origin');
  // 답하지 않는 상대는 정한 시간에 끝난다(fetch가 끊는 신호를 모르는 것이어도). 부른 쪽이 그만두게 할 수도 있다.
  const silent = () => new Promise<never>(() => {});
  const started = Date.now();
  await assert.rejects(pairWithLocal({ port: real.port, scopes: ['graph:read'], origin: STUDIO, fetch: silent, readCode: code, timeoutMs: 150 }), (e) => e instanceof PairingError && e.reason === 'timeout');
  assert.ok(Date.now() - started < 2000);
  const hung = new Response(new ReadableStream<Uint8Array>(), { status: 202 });
  await assert.rejects(pairWithLocal({ port: real.port, scopes: ['graph:read'], origin: STUDIO, fetch: async () => hung, readCode: code, timeoutMs: 150 }), (e) => e instanceof PairingError && e.reason === 'timeout');
  const stopper = new AbortController();
  setTimeout(() => stopper.abort(), 50);
  await assert.rejects(pairWithLocal({ port: real.port, scopes: ['graph:read'], origin: STUDIO, fetch: silent, readCode: code, signal: stopper.signal }), (e) => e instanceof PairingError && e.reason === 'aborted');
  await assert.rejects(pairWithLocal({ port: real.port, scopes: ['graph:read'], origin: STUDIO, fetch, readCode: code, signal: AbortSignal.abort() }), (e) => e instanceof PairingError && e.reason === 'aborted');
  // 끝없이 보내는 답은 정한 크기까지만 읽고 버린다(정해진 꼴이 아닌 답이다).
  let flooded = 0;
  const flood = new Response(new ReadableStream<Uint8Array>({
    pull(controller) { flooded += 65536; controller.enqueue(new Uint8Array(65536).fill(32)); },
  }, { highWaterMark: 0 }), { status: 202 });
  await assert.rejects(pairWithLocal({ port: real.port, scopes: ['graph:read'], origin: STUDIO, fetch: async () => flood, readCode: code }), (e) => e instanceof PairingError && e.reason === 'version');
  assert.ok(flooded <= PAIR_LIMITS.maxBytes + 65536, String(flooded));
  // salt가 글자는 맞는데 풀리지 않는 꼴이어도 같은 종류의 오류다(다른 예외가 새지 않는다).
  const badSalt = await liar(t, { salt: 'A'.repeat(17) });
  await assert.rejects(pairWithLocal({ port: badSalt.port, scopes: ['graph:read'], origin: STUDIO, fetch, readCode: () => 'ABCDE-23456' }), (e) => e instanceof PairingError && e.reason === 'version');
  assert.deepEqual(badSalt.got.map((x) => x.path), ['/v1/pair']);
  // 제대로 부르면 된다. 돌려받은 fetch는 부른 쪽의 머리를 지킨다: 객체로 주든 Headers로 주든.
  const ok = await pairWithLocal({ port: real.port, scopes: ['graph:read'], origin: STUDIO, fetch: async (url, init = {}) => { const u = new URL(url instanceof Request ? url.url : url); const h = new Headers(init.headers ?? {}); const r = await call(Number(u.port), init.method ?? 'GET', u.pathname, { origin: STUDIO, body: init.body, headers: Object.fromEntries(h) }); return new Response(r.text || null, { status: r.status }); }, readCode: code });
  for (const headers of [{ 'content-type': 'application/json' }, new Headers({ 'content-type': 'application/json' }), [['content-type', 'application/json']]] satisfies HeadersInit[]) {
    const r = await ok.fetch('/v1/query', { method: 'POST', headers, body: JSON.stringify({ query: 'ASK { ?s ?p ?o }' }) });
    assert.deepEqual([r.status, (await r.json()).value], [200, true]);
  }
  assert.match(ok.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await call(real.port, 'POST', '/v1/query', { origin: STUDIO, token: ok.token, body: { query: 'ASK { ?s ?p ?o }' } })).json.value, true);
});

test('the command refuses to open on other addresses, shows the code only at the terminal, and warns when it had to leave the default port', async (t) => {
  const { project, env } = sandbox(t);
  await makeLoad(project, { model: MODEL, data: DATA });
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ db: 'main' }));
  const run = (args: string[]) => new Promise<{ code: number | null; err: string }>((resolve) => { const c = spawn(process.execPath, [bin, 'serve', ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] }); let err = ''; c.stderr.on('data', (d) => { err += d; }); c.on('exit', (code) => resolve({ code, err })); });
  for (const [args, message] of [[['--host', '0.0.0.0'], /이 컴퓨터\(127\.0\.0\.1\)에만 엽니다\. 0\.0\.0\.0에는 열지 않습니다/], [['--allow-origin', '*'], /출처는 https/], [['--allow-origin', 'http://example.com'], /http는 이 컴퓨터/],
    [['--port', '80'], /--port는 1024에서/], [['--query-timeout', '0'], /--query-timeout/]] satisfies [string[], RegExp][]) {
    const r = await run(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, message);
  }
  /** 명령을 띄우고, 화면에 찍히는 것을 모은다. 입력은 닫혀 있다: 터미널에서 답할 것이 없다. */
  const start = (args: string[]) => {
    const child = spawn(process.execPath, [bin, 'serve', ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { child.kill('SIGKILL'); });
    const screen = { child, out: '', until: async (pattern: RegExp): Promise<RegExpMatchArray> => {
      for (let i = 0; i < 400 && !pattern.test(screen.out); i++) await new Promise((r) => setTimeout(r, 25));
      assert.match(screen.out, pattern);
      const match = screen.out.match(pattern);
      assert.ok(match);
      return match;
    } };
    child.stdout.on('data', (d) => { screen.out += d; });
    return screen;
  };
  const tty = start(['--port', String(18000 + Math.floor(Math.random() * 2000)), '--allow-origin', DEV]);
  const port = Number((await tty.until(/axioth serve: http:\/\/127\.0\.0\.1:(\d+) \(이 컴퓨터에서만 닿습니다\)/))[1]);
  await tty.until(/끝내려면 Ctrl\+C/);
  assert.match(tty.out, new RegExp(`허용 출처  https://workspace.axioth.com, https://studio.axioth.com, ${DEV}`));
  assert.match(tty.out, /DB         연결 "main" \(프로젝트 설정\)/);
  assert.doesNotMatch(tty.out, /경고/);
  // 페이지가 연결을 청하면 터미널에 출처, 범위, 코드가 뜬다. 사람은 그 코드를 페이지에 적는다(여기서는 화면에서 읽어 온다).
  const done = await pagePair({ call, origin: DEV, port, scopes: ['graph:read', 'db:sample'], codes: async () => (await tty.until(/연결 요청: http:\/\/127\.0\.0\.1:3178\n  범위   graph:read  그래프 읽기.*\n  범위   db:sample  DB의 표본 행\(행의 값이 페이지로 갑니다\)\n  코드   ([2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5})\n  내가 연 페이지가 청한 것이면 이 코드를 페이지에 입력하세요\..*\n  120초 동안, 3번까지만 통합니다\. 청한 적이 없으면 아무것도 하지 마세요\.\n/))[1] });
  assert.ok('token' in done && done.redeemed && done.proof);
  assert.equal(done.redeemed.status, 200, JSON.stringify(done.redeemed?.json));
  await tty.until(/연결됨: http:\/\/127\.0\.0\.1:3178 \(graph:read, db:sample\)\. \d{4}-\d\d-\d\dT/);
  assert.equal((await call(port, 'POST', '/v1/query', { origin: DEV, token: done.token, body: { query: 'ASK { ?s ?p ?o }' } })).json.value, true);
  await tty.until(/POST \/v1\/query 200/);
  // 코드가 떠 있는 동안에는 요청 기록이 코드를 밀어내지 않는다: 그동안의 기록은 내지 않고, 몇 줄이었는지만 뒤에 알린다.
  const before = tty.out.length;
  const asked = await call(port, 'POST', '/v1/pair', { origin: DEV, body: { scopes: ['graph:read'], client: randomBytes(32).toString('base64url') } });
  await tty.until(/연결 요청: [^]*연결 요청: /);
  for (let i = 0; i < 30; i++) await call(port, 'GET', '/v1/status', { origin: DEV, token: done.token });
  assert.doesNotMatch(tty.out.slice(before), /GET \/v1\/status/);
  // 틀린 코드 세 번이면 요청이 버려지고, 기록이 다시 나온다.
  for (let i = 0; i < 3; i++) await call(port, 'POST', '/v1/pair/token', { origin: DEV, body: { request: asked.json.request, proof: 'wrong' } });
  await tty.until(/연결 요청을 버렸습니다: http:\/\/127\.0\.0\.1:3178의 요청에 틀린 코드가 3번 왔습니다\./);
  await call(port, 'GET', '/v1/status', { origin: DEV, token: done.token });
  await tty.until(/\(연결 코드가 떠 있는 동안의 요청 기록 \d+줄은 내지 않았습니다\)\n[^]*? GET \/v1\/status 200/);
  // 터미널에는 토큰도 증명도 찍히지 않는다.
  assert.ok(!tty.out.includes(done.token) && !tty.out.includes(done.proof));
  tty.child.kill('SIGINT');
  assert.equal(await new Promise((r) => tty.child.on('exit', r)), 0);

  // 기본 포트가 쓰이고 있으면(다른 프로그램이 먼저 잡았으면) 다음 포트로 옮기고, 눈에 띄게 경고한다.
  const squatter = createServer();
  const held = await new Promise((resolve) => { squatter.once('error', () => resolve(false)); squatter.listen(DEFAULT_PORT, '127.0.0.1', () => resolve(true)); });
  t.after(() => { if (held) squatter.close(); });
  const moved = start([]);
  const [, movedPort] = await moved.until(/axioth serve: http:\/\/127\.0\.0\.1:(\d+) /);
  await moved.until(/끝내려면 Ctrl\+C/);
  assert.notEqual(Number(movedPort), DEFAULT_PORT);
  assert.match(moved.out, new RegExp(`경고: 기본 포트 ${DEFAULT_PORT}을 다른 프로그램이 쓰고 있어 ${movedPort}로 옮겼습니다\\.\\n.*무엇인지 확인하세요\\.\\n.*http://127\\.0\\.0\\.1:${movedPort} 를 직접 적어야 합니다`));
  moved.child.kill('SIGINT');
  assert.equal(await new Promise((r) => moved.child.on('exit', r)), 0);
});

test('every graph answer names the model and mapping files the load was made from, so a page can compare them with the project', async (t) => {
  const { project } = sandbox(t);
  const onto = (date: string) => `<http://e/o> a owl:Ontology ;\n  dcterms:created "${date}"^^xsd:date .\n`;
  const model = { path: 'ontology/shop.ttl', kind: 'ontology', text: PREFIXES + '@prefix dcterms: <http://purl.org/dc/terms/> .\n' + onto('2026-12-21') + MODEL };
  const mapping = { path: 'mappings/shop.r2rml.ttl', text: '# mapping' };
  await makeLoad(project, { model: [model], mappings: [mapping], data: DATA });
  const s = await server(t, project);
  const { token } = await pair(s, APP);
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const want = {
    mappings: [{ path: mapping.path, sha256: sha(mapping.text), contentHash: await contentHash(mapping.text) }],
    model: [{ path: model.path, sha256: sha(model.text), contentHash: await contentHash(model.text) }],
  };
  const get = async <Path extends '/v1/status' | '/v1/loads'>(path: Path) => (await call(s.port, 'GET', path, { origin: APP, token })).json;
  assert.deepEqual((await get('/v1/status')).load.files, want);
  assert.deepEqual((await get('/v1/loads')).loads[0].files, want);
  assert.deepEqual((await call(s.port, 'POST', '/v1/query', { origin: APP, token, body: { query: 'ASK {}' } })).json.load.files, want);
  // 다른 날 다시 만든 모델: 바이트는 다르고 내용은 같다. 클래스를 하나 더하면 내용도 다르다.
  const again = model.text.replace('2026-12-21', '2026-12-25');
  assert.deepEqual([sha(again) === want.model[0].sha256, await contentHash(again) === want.model[0].contentHash, await contentHash(again + ':New a owl:Class .') === want.model[0].contentHash], [false, true, false]);
  // 토큰이 없거나 graph:read가 없으면 보이지 않는다.
  assert.equal((await call(s.port, 'GET', '/v1/status', { origin: APP })).json.load, undefined);
  assert.equal((await call(s.port, 'GET', '/v1/loads', { origin: APP })).status, 401);
});

test('what an old load did not record is null, not empty, and a path never shows where the project is on this computer', () => {
  const base = { id: 'L-1', triples: {}, warnings: [] };
  assert.deepEqual(describe(base).files, { mappings: null, model: null });
  assert.deepEqual(describe({ ...base, mappings: [{ path: 'm.ttl', sha256: 'aa' }], model: { files: [] } }).files, { mappings: [{ path: 'm.ttl', sha256: 'aa', contentHash: null }], model: [] });
  const paths = ['/home/kim/shop/m.ttl', 'C:\\Users\\kim\\m.ttl', 'C:m.ttl', '\\\\PC-KIM\\share\\m.ttl', '../kim/m.ttl', 'mappings/../../kim/m.ttl', 'mappings/m.ttl', 'a..b/m.ttl'];
  assert.deepEqual(describe({ ...base, mappings: paths.map((path) => ({ path, sha256: 'aa' })) }).files.mappings?.map((f) => f.path), ['m.ttl', 'm.ttl', 'm.ttl', 'm.ttl', 'm.ttl', 'm.ttl', 'mappings/m.ttl', 'a..b/m.ttl']);
});

test('status tells a connection that may read the graph which base IRI and inference settings the load was made with', async (t) => {
  const { project } = sandbox(t);
  const inference = { rules: { inverse: false }, exclude: [E + 'title'], maxDerived: 5000 };
  await makeLoad(project, { model: MODEL, data: DATA, inference, base: 'https://example.org/data/' });
  const s = await server(t, project, { db: 'main', llm: { commands: {} } });
  const { token } = await pair(s, APP);
  const get = async <Path extends '/v1/status' | '/v1/loads'>(path: Path, options?: CallOptions) => (await call(s.port, 'GET', path, { origin: APP, token, ...options })).json;
  const { load } = await get('/v1/status');
  assert.equal(load.base, 'https://example.org/data/');
  assert.deepEqual([load.inference.rules.inverse, load.inference.rules.subclass, load.inference.exclude, load.inference.maxDerived], [false, true, [E + 'title'], 5000]);
  // 더하기만 했다: 전부터 있던 것은 다른 답의 load와 같다.
  const { base: _base, inference: { rules: _rules, exclude: _exclude, maxDerived: _max, ...kept }, ...rest } = load;
  assert.deepEqual({ ...rest, inference: kept }, (await get('/v1/loads')).loads[0]);
  // graph:read가 없는 연결에는 전과 같은 것만 준다.
  const { token: other } = await pair(s, DEV, ['db:schema']);
  const narrow = (await get('/v1/status', { origin: DEV, token: other })).load;
  assert.deepEqual(narrow, (await get('/v1/loads')).loads[0]);
});

test('status never gives a base that is a place on this computer or holds a password', () => {
  const of = (base: string | undefined, exclude: string[] = []) => describeSettings({ base, inference: { profile: 'rdfs', rules: { subclass: true }, exclude, maxDerived: 1 } });
  for (const base of ['https://example.org/data/', 'http://e/#', 'urn:shop:', 'tag:e,2026:x/']) assert.equal(of(base).base, base);
  for (const base of ['file:///home/kim/shop/', 'postgres://kim:pw@10.0.0.1/shop', 'https://kim:pw@example.org/', 'C:\\Users\\kim', undefined]) assert.equal(of(base).base, null, String(base));
  assert.deepEqual(of('urn:x:', ['http://e/a', 'file:///home/kim/a']).inference?.exclude, ['http://e/a', null]);
  // 옛 적재본: 적어 두지 않은 것은 null이다.
  assert.deepEqual(describeSettings({}), { base: null, inference: null });
});

test('scope "hierarchy" sees the facts and the class and property hierarchy, and nothing the other rules made', async (t) => {
  const model = `:Novel rdfs:subClassOf :Book . :Book rdfs:subClassOf :Work . :Tale owl:equivalentClass :Novel . :wrote rdfs:subPropertyOf :made ; owl:inverseOf :writtenBy ; rdfs:domain :Author ; rdfs:range :Book .
    :writtenBy rdfs:subPropertyOf :by . :partOf a owl:TransitiveProperty ; rdfs:subPropertyOf :within . :knows a owl:SymmetricProperty . :fan owl:propertyChainAxiom ( :knows :wrote ) .`;
  const data = ':n1 a :Novel . :kim :wrote :n1 , :x ; :knows :lee . :a :partOf :b . :b :partOf :c . _:q a :Tale ; :partOf :a .';
  const { project } = sandbox(t);
  const s = await server(t, project);
  const { token } = await pair(s, APP);
  const ask = async (query: string, scope?: string) => (await call(s.port, 'POST', '/v1/query', { origin: APP, token, body: { query, scope, limit: 10_000 } }));
  // 빈 노드의 이름에는 적재본의 이름이 붙는다: 견줄 때는 떼어 낸다.
  const facts = async (scope: string) => { const r = await ask('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', scope); assert.equal(r.status, 200, r.text); return r.json.ntriples.replace(/_:\S+/g, '_:b').split('\n').filter(Boolean).sort(); };
  // 견줄 것: 같은 자료를 처음부터 계층 규칙만 켜고 추론한 적재본.
  const only = Object.fromEntries(['domainRange', 'inverse', 'symmetric', 'transitive', 'chains'].map((k) => [k, false]));
  await makeLoad(project, { model, data, inference: { rules: only } });
  const want = await facts('all');
  assert.deepEqual(await facts('hierarchy'), want);
  const load = await makeLoad(project, { model, data });
  for (const until = Date.now() + 20_000; (await ask('ASK {}')).json.load.id !== load.id;) { assert.ok(Date.now() < until); await new Promise((r) => setTimeout(r, 50)); }

  const all = await facts('all'), asserted = await facts('asserted');
  assert.deepEqual(await facts('hierarchy'), want);
  assert.ok(asserted.length < want.length && want.length < all.length);
  const yes = async (pattern: string, scope?: string) => (await ask(`ASK { ${pattern.replace(/:(\w+)/g, `<${E}$1>`)} }`, scope)).json.value;
  for (const p of [':n1 a :Work', ':kim :made :n1', ':a :within :b', ':n1 a :Tale']) assert.deepEqual([await yes(p, 'asserted'), await yes(p, 'hierarchy')], [false, true], p);
  // 역관계, 치역, 이행, 대칭, 연쇄로 얻은 것과, 그것을 다시 계층으로 넓힌 것.
  for (const p of [':n1 :writtenBy :kim', ':n1 :by :kim', ':x a :Book', ':x a :Work', ':a :partOf :c', ':a :within :c', ':lee :knows :kim']) assert.deepEqual([await yes(p, 'hierarchy'), await yes(p, 'all')], [false, true], p);
  // 계층만 담은 그래프를 만든 뒤에도 다른 범위의 답은 그대로이고, 그 그래프는 이름으로도 보이지 않는다.
  assert.deepEqual([await facts('all'), await facts('asserted')], [all, asserted]);
  const graphs = async (scope: string) => (await ask('SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }', scope)).json.rows.map((r) => r.g.value.split(':').at(-1));
  assert.ok(!(await graphs('all')).includes('shacl') && !(await graphs('hierarchy')).includes('derived'));
  const r = await ask('SELECT ?s WHERE { ?s ?p ?o }', 'hierarchy');
  assert.deepEqual([r.json.scope, r.json.load.id, r.json.truncated], ['hierarchy', load.id, false]);
  assert.deepEqual([(await ask('ASK {}', 'rdfs')).status, (await ask('ASK {}', 'rdfs')).json], [400, { error: 'scope' }]);
  // 디스크 저장소가 이 범위를 위해 만든 사본은 닫으면 남지 않는다.
  await s.close();
  assert.deepEqual(readdirSync(join(load.dir, 'loads')).filter((n) => n.startsWith('.scratch')), []);
});

test('scope "hierarchy" without inference is the facts as they are, and is refused rather than guessed when it cannot be finished', async (t) => {
  const { project } = sandbox(t);
  await makeLoad(project, { model: MODEL, data: DATA, profile: 'none' });
  const s = await server(t, project);
  const { token } = await pair(s, APP);
  const ask = async (scope: string) => call(s.port, 'POST', '/v1/query', { origin: APP, token, body: { query: 'SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }', scope } });
  const n = (r: Awaited<ReturnType<typeof ask>>) => r.json.rows[0].n.value;
  assert.equal(n(await ask('hierarchy')), n(await ask('asserted')));
  // 파생 상한에 걸려 계층도 끝까지 만들 수 없는 적재본.
  const { id } = await makeLoad(project, { model: MODEL, data: DATA, inference: { maxDerived: 1 } });
  for (const until = Date.now() + 20_000; (await ask('all')).json.load.id !== id;) { assert.ok(Date.now() < until); await new Promise((r) => setTimeout(r, 50)); }
  for (let i = 0; i < 2; i++) { const r = await ask('hierarchy'); assert.deepEqual([r.status, r.json.error], [409, 'hierarchy'], r.text); }
  assert.equal((await ask('all')).status, 200);
});

test('paired metric readers preview but only explicit writers can confirm and pin', async t => {
  const { project } = sandbox(t);
  const { id: loadId } = await makeLoad(project, { data: ':r a :Sales ; :day "Monday" ; :unit "USD" ; :gross 45 ; :refund 5 .' });
  const s = await server(t, project);
  const reader = await pair(s, APP);
  const writer = await pair(s, STUDIO, ['graph:read', 'metrics:write']);
  const request = (page: typeof reader, path: string, body?: object) => call(s.port, body ? 'POST' : 'GET', `/v1/metrics${path}`, { origin: page === reader ? APP : STUDIO, token: page.token, body });
  const id = 'net', version = 1, dimensions = { day: 'Monday' };
  const definition = { id, version, dimensions: ['day'], title: 'Net sales', unit: 'USD', type: 'Sales', formula: '[gross]-[refund]' };
  const candidate = { definition, loadId, checks: [{ question: 'Net on Monday?', dimensions, expected: 40 }] };
  assert.equal((await request(reader, '/preview', { definition, dimensions })).json.value, 40);
  assert.equal((await request(reader, '/confirm', candidate)).status, 403);
  assert.equal((await request(writer, '/confirm', candidate)).json.active, true);
  const reference = { id, version, consumer: 'report', key: 'daily' };
  assert.equal((await request(reader, '/reference', reference)).status, 403);
  assert.deepEqual((await request(writer, '/reference', reference)).json, reference);
  assert.equal((await request(reader, '')).json.metrics[0].references.length, 1);
  assert.equal((await request(reader, '/check', { id })).json.passed, true);
  assert.equal((await request(reader, '/calculate', { id, dimensions })).json.value, 40);
  assert.equal((await request(reader, '/explain', { id, version, dimensions })).json.inputs.refund, 5);
});

test('period ratios require graph scope and agree across HTTP and MCP', async t => {
  const { project } = sandbox(t);
  // SECOM daily label counts, 2008-09-29 through 2008-10-12.
  const counts = [[1,21],[1,21],[1,17],[5,35],[0,25],[1,18],[6,32],[5,48],[1,28],[0,26],[2,8],[0,10],[0,11],[0,7]];
  const data = counts.map(([failed, tested], i) => {
    const date = new Date(Date.UTC(2008, 8, 29 + i)).toISOString().slice(0, 10);
    return `:day${i} a :Day ; :date "${date}" ; :unit "건" ; :failed ${failed} ; :tested ${tested} .`;
  }).join('\n');
  const { dir, id: loadId } = await makeLoad(project, { data });
  const s = await server(t, project);
  const denied = await pair(s, APP, ['metrics:write']);
  const writer = await pair(s, STUDIO, ['graph:read', 'metrics:write']);
  const post = (page: typeof denied, action: string, body: object) => call(s.port, 'POST', `/v1/metrics/${action}`, { origin: page === denied ? APP : STUDIO, token: page.token, body });
  const definition = {
    id: 'fail_rate', version: 1, title: 'Fail rate', type: 'Day', unit: '%', dimensions: [],
    formula: { kind: 'ratio', date: 'date', numerator: 'failed', denominator: 'tested', inputUnit: '건', precision: 2 },
  };
  const checks = [
    ['2008-09-29', '2008-10-05', 15, 169, 8.88],
    ['2008-10-06', '2008-10-12', 8, 138, 5.8],
  ].map(([start, end, expectedNumerator, expectedDenominator, expected]) => ({
    question: start, period: { start, end }, dimensions: {}, expectedNumerator, expectedDenominator, expected,
  }));
  const candidate = { definition, checks, loadId };
  assert.equal((await post(denied, 'confirm', candidate)).status, 403);
  assert.equal((await post(writer, 'confirm', candidate)).json.active, true);
  const graph = graphHost(dir, { timeoutSeconds: 10 });
  t.after(() => graph.close());
  const mcp = (allowRows: boolean) => createTools({ root: project, dir, graph, allowRows, transport: 'stdio' }).call;
  for (const { period, expected } of checks) {
    const args = { id: definition.id, version: 1, dimensions: {}, period };
    for (const action of ['calculate', 'explain']) {
      const tool = 'axioth_' + action + '_metric';
      assert.equal((await post(denied, action, args)).status, 403);
      assert.equal((await mcp(false)(tool, args)).isError, true);
      const { json } = await post(writer, action, args);
      assert.equal(json.value, expected);
      assert.equal(json.source.loadId, loadId);
      assert.deepEqual((await mcp(true)(tool, args)).structuredContent.data, json);
    }
  }
});
