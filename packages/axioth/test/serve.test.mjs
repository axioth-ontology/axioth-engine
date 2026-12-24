// axioth serve: 이 컴퓨터의 브라우저에 여는 읽기 전용 API의 경계를 시험한다. Host, Origin, 짝짓기, 토큰, 범위 각각이 막는 것과,
// 질의의 읽기 전용·시간 제한·행 상한, 적재본을 갈아타는 동안의 질의, 포트. 데이터베이스 없이 돈다(DB 주소는 serve.pg.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/commands/serve.mjs';
import { setCurrent } from '../src/loads.mjs';
import { DEFAULT_PORT, PAIRING, SCOPES, TOKEN_HOURS, checkBind, checkOrigin, gatekeeper, hostAllowed, pairingCode } from '../src/serve/security.mjs';
import { makeLoad, sandbox } from './helpers/loads.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const APP = 'https://workspace.axioth.com', STUDIO = 'https://studio.axioth.com', DEV = 'http://127.0.0.1:3178';
const E = 'http://e/';

/** 머리를 마음대로 줄 수 있는 HTTP 요청(Host와 Origin을 바꿔 보려면 fetch로는 안 된다). */
function call(port, method, path, { origin, token, body, headers = {}, host } = {}) {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: {
      host: host ?? `127.0.0.1:${port}`, ...(origin ? { origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(text !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {}), ...headers,
    } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode, headers: res.headers, json, text: data }); });
    });
    req.on('error', reject);
    req.end(text ?? undefined);
  });
}

/** 짝짓기를 끝까지 해 토큰을 받는다. */
async function pair(port, origin, scopes = ['graph:read']) {
  const verifier = randomBytes(24).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const asked = await call(port, 'POST', '/v1/pair', { origin, body: { challenge, scopes } });
  if (asked.status !== 202) return { asked };
  for (let i = 0; i < 50; i++) {
    const r = await call(port, 'POST', '/v1/pair/token', { origin, body: { request: asked.json.request, verifier } });
    if (r.status !== 202) return { asked, redeemed: r, token: r.json?.token, verifier, challenge };
    await new Promise((x) => setTimeout(x, 20));
  }
  throw new Error('짝짓기가 끝나지 않았다');
}

/** 서버 하나를 띄운다. answers: 승인을 물을 때마다 차례로 쓰는 답(없으면 승인). */
async function server(t, project, { answers = [], origins = [DEV], ...options } = {}) {
  const asked = [], logs = [];
  const s = await startServer({ root: project, port: 0, origins, approve: async (r) => { asked.push(r); return answers.length ? answers.shift() : true; }, log: (line) => logs.push(line), ...options });
  t.after(() => s.close());
  return { ...s, asked, logs };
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
  assert.ok(hostAllowed('127.0.0.1:17880', 17880) && hostAllowed('localhost:17880', 17880));
  for (const bad of ['127.0.0.1:17881', 'evil.example:17880', '127.0.0.1', 'localhost', '[::1]:17880', '127.0.0.1:17880.evil.example', '', 'LOCALHOST:17880']) assert.equal(hostAllowed(bad, 17880), false, bad);
  assert.equal(pairingCode('ab12cd34' + '0'.repeat(56)), 'AB12-CD34');
  assert.deepEqual(SCOPES, ['graph:read', 'db:schema', 'db:sample']);
});

test('the gatekeeper gives a token only after approval, to the page that asked, once, for twelve hours', async () => {
  let clock = Date.parse('2026-12-24T00:00:00Z'), answer = true;
  const seen = [];
  const gate = gatekeeper({ origins: [APP, DEV], now: () => clock, approve: async (r) => { seen.push(r); return answer; } });
  const tick = () => new Promise((r) => setImmediate(r));
  const fresh = () => { const verifier = randomBytes(24).toString('hex'); return { verifier, challenge: createHash('sha256').update(verifier).digest('hex') }; };
  const ask = async (origin, scopes, a = fresh()) => { const r = gate.request(origin, { challenge: a.challenge, scopes }); await tick(); return { ...a, ...r }; };

  // 청하기: 허용된 출처, 64자리 해시, 아는 범위만.
  assert.equal(gate.request('https://evil.example', { ...fresh(), scopes: ['graph:read'] }).status, 403);
  assert.equal(gate.request(APP, { challenge: 'short', scopes: ['graph:read'] }).status, 400);
  for (const scopes of [[], ['graph:write'], ['graph:read', 'graph:read'], 'graph:read', ['graph:read', 'load:start']]) assert.equal(gate.request(APP, { ...fresh(), scopes }).status, 400, JSON.stringify(scopes));
  assert.equal(seen.length, 0);

  // 승인: 터미널에는 출처, 코드, 범위가 보인다. 코드는 페이지가 보낸 해시에서 나온다.
  const a = await ask(APP, ['db:schema', 'graph:read']);
  assert.equal(a.status, 202);
  assert.deepEqual(seen[0], { origin: APP, code: pairingCode(a.challenge), scopes: ['graph:read', 'db:schema'] });
  assert.equal(a.body.code, pairingCode(a.challenge));
  // 받아 가기: 같은 출처에서, 처음 값을 아는 쪽만. 그 밖에는 요청이 있는지조차 알 수 없다.
  assert.equal(gate.redeem(DEV, { request: a.body.request, verifier: a.verifier }).status, 404);
  assert.equal(gate.redeem(APP, { request: a.body.request, verifier: 'guess' }).status, 404);
  assert.equal(gate.redeem(APP, { request: 'nope', verifier: a.verifier }).status, 404);
  const got = gate.redeem(APP, { request: a.body.request, verifier: a.verifier });
  assert.equal(got.status, 200);
  assert.match(got.body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([got.body.scopes, got.body.expiresAt], [['graph:read', 'db:schema'], '2026-12-24T12:00:00.000Z']);
  // 한 번만.
  assert.equal(gate.redeem(APP, { request: a.body.request, verifier: a.verifier }).status, 404);

  // 토큰: 그 출처에서만, 정확한 값만.
  const bearer = 'Bearer ' + got.body.token;
  assert.deepEqual(gate.session(APP, bearer)?.scopes, ['graph:read', 'db:schema']);
  for (const [origin, auth] of [[DEV, bearer], [APP, bearer + 'x'], [APP, bearer.slice(0, -1)], [APP, got.body.token], [APP, 'Bearer '], [APP, undefined], [APP, 'Basic ' + got.body.token], [null, bearer]]) assert.equal(gate.session(origin, auth), null, `${origin} ${auth}`);
  // 열두 시간 뒤에는 죽는다.
  clock += TOKEN_HOURS * 3600_000 - 1000;
  assert.ok(gate.session(APP, bearer));
  clock += 2000;
  assert.equal(gate.session(APP, bearer), null);

  // 거절.
  answer = false;
  const d = await ask(APP, ['graph:read']);
  assert.deepEqual(gate.redeem(APP, { request: d.body.request, verifier: d.verifier }), { status: 403, body: { error: 'denied' } });
  assert.equal(gate.redeem(APP, { request: d.body.request, verifier: d.verifier }).status, 404);
  // 승인을 기다리다 시간이 지나면 사라진다. 뒤늦은 승인은 소용없다.
  let late;
  const slow = gatekeeper({ origins: [APP], now: () => clock, approve: () => new Promise((r) => { late = r; }) });
  const w = fresh();
  const pending = slow.request(APP, { challenge: w.challenge, scopes: ['graph:read'] });
  await tick();
  assert.deepEqual(slow.redeem(APP, { request: pending.body.request, verifier: w.verifier }), { status: 202, body: { state: 'pending' } });
  clock += PAIRING.seconds * 1000 + 1;
  assert.equal(slow.redeem(APP, { request: pending.body.request, verifier: w.verifier }).status, 404);
  late(true);
  await tick();
  assert.equal(slow.redeem(APP, { request: pending.body.request, verifier: w.verifier }).status, 404);
  assert.deepEqual(slow.counts(), { sessions: 0, pending: 0 });

  // 한꺼번에 기다릴 수 있는 수와, 출처 하나가 1분에 청할 수 있는 수.
  const held = gatekeeper({ origins: [APP, DEV], now: () => clock, approve: () => new Promise(() => {}) });
  for (let i = 0; i < PAIRING.pending; i++) assert.equal(held.request(APP, { ...fresh(), scopes: ['graph:read'] }).status, 202);
  assert.deepEqual(held.request(DEV, { ...fresh(), scopes: ['graph:read'] }), { status: 429, body: { error: 'busy' } });
  answer = false;
  const noisy = gatekeeper({ origins: [APP, DEV], now: () => clock, approve: async () => false });
  for (let i = 0; i < PAIRING.perMinute; i++) { assert.equal(noisy.request(APP, { ...fresh(), scopes: ['graph:read'] }).status, 202); await tick(); }
  assert.deepEqual(noisy.request(APP, { ...fresh(), scopes: ['graph:read'] }), { status: 429, body: { error: 'too_many' } });
  assert.equal(noisy.request(DEV, { ...fresh(), scopes: ['graph:read'] }).status, 202);
  clock += 61_000;
  assert.equal(noisy.request(APP, { ...fresh(), scopes: ['graph:read'] }).status, 202);
  // 버리기.
  answer = true;
  const again = await ask(DEV, ['graph:read']);
  const t2 = 'Bearer ' + gate.redeem(DEV, { request: again.body.request, verifier: again.verifier }).body.token;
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
  for (const host of ['evil.example', `evil.example:${p}`, `127.0.0.1:${p + 1}`, `[::1]:${p}`, '127.0.0.1']) {
    const r = await call(p, 'GET', '/v1/status', { host, origin: APP });
    assert.deepEqual([r.status, r.json, r.headers['access-control-allow-origin']], [421, { error: 'host' }, undefined], host);
  }
  assert.equal((await call(p, 'GET', '/v1/status', { host: `localhost:${p}`, origin: APP })).status, 200);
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
  assert.equal((await call(p, 'POST', '/v1/pair', { body: { challenge: 'a'.repeat(64), scopes: ['graph:read'] } })).status, 403);
  assert.equal(s.asked.length, 0);
});

test('pairing over HTTP shows the origin, code and scopes to the person; tokens open only what was approved, only for that origin', async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA });
  const s = await server(t, project, { answers: [true, false, true] });
  const p = s.port;
  const first = await pair(p, APP, ['graph:read']);
  assert.equal(first.redeemed.status, 200);
  assert.deepEqual(s.asked[0], { origin: APP, code: pairingCode(first.challenge), scopes: ['graph:read'] });
  assert.equal(first.asked.json.code, pairingCode(first.challenge));
  const token = first.token;
  // 거절하면 토큰이 없다.
  const refused = await pair(p, DEV, ['graph:read', 'db:schema', 'db:sample']);
  assert.deepEqual([refused.redeemed.status, refused.redeemed.json, refused.token], [403, { error: 'denied' }, undefined]);
  assert.deepEqual(s.asked[1].scopes, ['graph:read', 'db:schema', 'db:sample']);

  // 토큰이 없거나, 틀렸거나, 다른 출처에서 쓰면 401. 답은 모두 같다.
  const q = { query: 'ASK { ?s ?p ?o }' };
  for (const options of [{ origin: APP }, { origin: APP, token: 'x'.repeat(43) }, { origin: APP, token: token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A') }, { origin: STUDIO, token }, { origin: DEV, token }, { token }]) {
    const r = await call(p, 'POST', '/v1/query', { ...options, body: q });
    assert.deepEqual([r.status, r.json], [401, { error: 'token' }], JSON.stringify(options).slice(0, 60));
  }
  assert.equal((await call(p, 'POST', '/v1/query', { origin: APP, token, body: q })).status, 200);
  // 범위: graph:read만 받은 토큰은 DB를 읽지 못한다.
  for (const [method, path, body] of [['GET', '/v1/db/schema'], ['POST', '/v1/db/sample', { table: 'book' }]]) {
    const r = await call(p, method, path, { origin: APP, token, body });
    assert.deepEqual([r.status, r.json], [403, { error: 'scope', needs: path === '/v1/db/schema' ? 'db:schema' : 'db:sample' }]);
  }
  // DB 범위만 받은 토큰은 그래프를 읽지 못한다.
  const dbOnly = await pair(p, DEV, ['db:schema']);
  assert.deepEqual((await call(p, 'POST', '/v1/query', { origin: DEV, token: dbOnly.token, body: q })).json, { error: 'scope', needs: 'graph:read' });
  assert.equal((await call(p, 'GET', '/v1/loads', { origin: DEV, token: dbOnly.token })).status, 403);

  // 상태: 토큰이 있으면 프로젝트와 적재본과 내 범위가 보인다.
  const status = (await call(p, 'GET', '/v1/status', { origin: APP, token })).json;
  assert.deepEqual([status.name, status.api, status.project, status.load.id, status.scopes, status.db], ['axioth', 1, 'project', load.id, ['graph:read'], null]);
  assert.ok(Date.parse(status.expiresAt) - Date.now() > (TOKEN_HOURS - 1) * 3600_000);
  // 쓰는 길은 없다: 적재를 시작하거나 지우는 주소가 없고, 아는 주소도 다른 메서드로는 열리지 않는다.
  for (const [method, path] of [['POST', '/v1/loads'], ['DELETE', '/v1/loads'], ['DELETE', `/v1/loads/${load.id}`], ['POST', '/v1/load'], ['PUT', '/v1/query'], ['POST', '/v1/update'], ['POST', '/v1/loads/use'], ['POST', '/mcp'], ['GET', '/'], ['GET', '/v1/query']]) {
    const r = await call(p, method, path, { origin: APP, token, ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }) });
    assert.ok([404, 405].includes(r.status), `${method} ${path} → ${r.status}`);
  }
  // 버리면 끝이다.
  assert.equal((await call(p, 'POST', '/v1/pair/revoke', { origin: APP, token })).status, 200);
  assert.equal((await call(p, 'POST', '/v1/query', { origin: APP, token, body: q })).status, 401);
  // 기록에는 토큰이 없고, 요청한 주소와 결과와 출처만 있다.
  const logs = s.logs.join('\n');
  for (const secret of [token, dbOnly.token, first.verifier, 'ASK']) assert.ok(!logs.includes(secret));
  assert.match(logs, /POST \/v1\/query 401 https:\/\/workspace\.axioth\.com \d+ms/);
});

test('query answers reads within its limits, says which load answered, and refuses whatever would change or reach outside', async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA });
  const s = await server(t, project);
  const { token } = await pair(s.port, APP);
  const query = (body) => call(s.port, 'POST', '/v1/query', { origin: APP, token, body });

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
    ['SELECT * { ?s ?p ?o } ; DROP ALL', 'update'], ['SELECT * { SERVICE <http://example.com/sparql> { ?s ?p ?o } }', 'external'], ['SELECT * FROM <urn:x> { ?s ?p ?o }', 'external'], ['hello', 'notQuery'], ['', 'empty']]) {
    const r = await query({ query: sparql });
    assert.deepEqual([r.status, r.json], [400, { error: 'query', reason }], sparql);
  }
  assert.equal((await query({ query: 'SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }' })).json.rows[0].n.value, String(load.manifest.triples.distinct + load.manifest.model.triples + load.manifest.triples.derived));
  // 잘못된 요청: 값의 꼴, 본문의 꼴과 크기.
  for (const [body, error] of [[{ query: 'ASK {}', scope: 'derived' }, 'scope'], [{ query: 'ASK {}', limit: 0 }, 'limit'], [{ query: 'ASK {}', limit: 10_001 }, 'limit'], [{ query: 'ASK {}', limit: '5' }, 'limit'], [{ query: 5 }, 'query'], [{}, 'query']]) assert.equal((await query(body)).json.error, error, JSON.stringify(body));
  assert.deepEqual([(await query('not json')).status, (await query('[1]')).status], [400, 400]);
  assert.equal((await call(s.port, 'POST', '/v1/query', { origin: APP, token, body: { query: 'ASK {}' }, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await query({ query: 'ASK { ?s ?p "' + 'x'.repeat(300_000) + '" }' })).status, 413);
  const broken = await query({ query: 'SELECT * WHERE { ?s ?p' });
  assert.deepEqual([broken.status, broken.json.error], [400, 'failed']);

  // 근거와 모델 요약.
  const iri = (n) => ({ type: 'uri', value: n.includes(':') ? n : E + n });
  const why = await call(s.port, 'POST', '/v1/explain', { origin: APP, token, body: { s: iri('n1'), p: iri('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), o: iri('Book') } });
  assert.deepEqual([why.status, why.json.asserted, why.json.derived, why.json.derivations.map((d) => [d.rule, d.axiom.text, d.premises.map((x) => x.derived)]).sort(), why.json.load.id], [200, false, true, [['cax-sco', 'Novel ⊑ Book', [false]], ['prp-rng', 'range(wrote) = Book', [false]]], load.id]);
  for (const body of [{ s: iri('n1'), p: iri('p') }, { s: { type: 'bnode', value: 'b' }, p: iri('p'), o: iri('o') }, { s: { type: 'literal', value: 'x' }, p: iri('p'), o: iri('o') }, { s: 'n1', p: 'p', o: 'o' }]) assert.equal((await call(s.port, 'POST', '/v1/explain', { origin: APP, token, body })).json.error, 'triple');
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
  const { token } = await pair(s.port, APP);
  const query = (sparql) => call(s.port, 'POST', '/v1/query', { origin: APP, token, body: { query: sparql } });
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
  const { token } = await pair(none.port, APP);
  const query = (body = { query: 'SELECT (COUNT(*) AS ?n) WHERE { ?s <http://e/v> ?o }' }) => call(none.port, 'POST', '/v1/query', { origin: APP, token, body });
  // 적재본이 아직 없다.
  assert.deepEqual([(await query()).status, (await query()).json.error], [409, 'no_load']);
  assert.equal((await call(none.port, 'GET', '/v1/status', { origin: APP, token })).json.load, null);

  const rows = (n) => Array.from({ length: n }, (_, i) => `:s${i} :v ${i} .`).join(' ');
  const a = await makeLoad(project, { model: MODEL, data: rows(3000), profile: 'none' });
  assert.deepEqual([(await query()).json.rows[0].n.value, (await query()).json.load.id], ['3000', a.id]);
  // 새 적재본을 만들어 포인터를 옮기는 동안 계속 묻는다.
  const answers = [];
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
  const first = await startServer({ root: project, approve: async () => false });
  t.after(() => first.close());
  const second = await startServer({ root: project, approve: async () => false });
  t.after(() => second.close());
  assert.ok(first.port >= DEFAULT_PORT && second.port > first.port && second.port < DEFAULT_PORT + 20, `${first.port}, ${second.port}`);
  assert.equal((await call(second.port, 'GET', '/v1/status')).json.name, 'axioth');
  // 직접 준 포트가 쓰이고 있으면 옮기지 않고 그만둔다.
  await assert.rejects(startServer({ root: project, port: first.port, approve: async () => false }), new RegExp(`포트 ${first.port}는 쓰이고 있습니다`));
  // 다른 프로그램이 쓰는 포트도 마찬가지다.
  const other = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => other.once('listening', r));
  t.after(() => other.close());
  await assert.rejects(startServer({ root: project, port: other.address().port, approve: async () => false }), /쓰이고 있습니다/);
  // 이 컴퓨터의 다른 주소로는 닿지 않는다(127.0.0.1에만 열었다).
  assert.equal(first.origins.includes('*'), false);
});

test('the command refuses to open on other addresses, and asks at the terminal before a page gets a token', async (t) => {
  const { project, env } = sandbox(t);
  await makeLoad(project, { model: MODEL, data: DATA });
  const run = (args) => new Promise((resolve) => { const c = spawn(process.execPath, [bin, 'serve', ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] }); let err = ''; c.stderr.on('data', (d) => { err += d; }); c.on('exit', (code) => resolve({ code, err })); });
  for (const [args, message] of [[['--host', '0.0.0.0'], /이 컴퓨터\(127\.0\.0\.1\)에만 엽니다\. 0\.0\.0\.0에는 열지 않습니다/], [['--allow-origin', '*'], /출처는 https/], [['--allow-origin', 'http://example.com'], /http는 이 컴퓨터/],
    [['--port', '80'], /--port는 1024에서/], [['--query-timeout', '0'], /--query-timeout/]]) {
    const r = await run(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, message);
  }
  // 띄우고, 페이지인 척 짝짓기를 청하고, 터미널에 y를 친다.
  const child = spawn(process.execPath, [bin, 'serve', '--port', '0'.repeat(0) + String(18000 + Math.floor(Math.random() * 2000)), '--allow-origin', DEV], { cwd: project, env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const until = async (pattern) => { for (let i = 0; i < 200 && !pattern.test(out); i++) await new Promise((r) => setTimeout(r, 25)); assert.match(out, pattern); return out.match(pattern); };
  const port = Number((await until(/axioth serve: http:\/\/127\.0\.0\.1:(\d+) \(이 컴퓨터에서만 닿습니다\)/))[1]);
  assert.match(out, new RegExp(`허용 출처  https://workspace.axioth.com, https://studio.axioth.com, ${DEV}`));
  const pairing = pair(port, DEV, ['graph:read', 'db:schema']);
  const shown = await until(/연결 요청: http:\/\/127\.0\.0\.1:3178\n  코드   ([0-9A-F]{4}-[0-9A-F]{4})   .*\n  범위   graph:read, db:schema\n  12시간 동안 .* 허락할까요\? \[y\/N\] /);
  child.stdin.write('y\n');
  const done = await pairing;
  assert.equal(done.redeemed.status, 200);
  assert.equal(shown[1], pairingCode(done.challenge));
  await until(/허락했습니다/);
  assert.equal((await call(port, 'POST', '/v1/query', { origin: DEV, token: done.token, body: { query: 'ASK { ?s ?p ?o }' } })).json.value, true);
  // 터미널에는 토큰이 찍히지 않는다. 다른 답은 거절이다.
  const second = pair(port, DEV, ['graph:read']);
  await until(/연결 요청: [^]*연결 요청: /);
  child.stdin.write('sure\n');
  assert.equal((await second).redeemed.status, 403);
  await until(/거절했습니다/);
  assert.ok(!out.includes(done.token) && !out.includes(done.verifier));
  child.kill('SIGINT');
  assert.equal(await new Promise((r) => child.on('exit', r)), 0);
});
