// ChatGPT 바로 로그인(axioth llm login chatgpt)과 그 드라이버를 시험한다. 진짜 OpenAI는 한 번도 부르지 않는다: 이 파일이 띄운 가짜 인증 서버와 가짜 추론 서버만 쓴다.
// 보는 것: 로그인의 주고받음(PKCE, state, nonce, 서명), 갱신과 그 경합, 만료, 해지, 한도와 실패의 이름, 취소, 토큰이 화면과 기록과 응답에 나오지 않는 것.
import './helpers/guard.mjs';
import { type TestContext, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import llmCommand from '../src/commands/llm.mjs';
import serveCommand, { type ServerEvent, startServer } from '../src/commands/serve.mjs';
import { type ChatgptState, CHATGPT_ENDPOINTS, ISSUER, SCOPE, chatgptAuth, checkIdToken, readChatgpt } from '../src/serve/llm/chatgpt-auth.mjs';
import { chatgptDriver, originAllowed, readStream } from '../src/serve/llm/drivers/chatgpt.mjs';
import { createLlm } from '../src/serve/llm/runner.mjs';
import { sandbox } from './helpers/loads.mjs';
import { type PagePairOptions, pagePair } from './helpers/pairing.mjs';
import type { CallOptions, HttpResult } from './serve-llm.test.mjs';
import { LlmError, type DriverRun } from '../src/serve/llm/driver.mjs';

function portOf(server: import('node:http').Server) {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

type Change = (query: Record<string, string>) => Record<string, string>;
type Reply = { status?: number, headers?: Record<string, string>, body: string | object, hang?: boolean };
type Seen = { path: string, method?: string, raw: string, form: Record<string, string>, headers: import('node:http').IncomingHttpHeaders };
type Fake = Awaited<ReturnType<typeof fakeOpenAI>>;

const CONFIG = mkdtempSync(join(tmpdir(), 'axioth-chatgpt-cfg-'));
process.env.AXIOTH_CONFIG_DIR = CONFIG;
after(() => rmSync(CONFIG, { recursive: true, force: true }));
const FILE = join(CONFIG, 'chatgpt.json'), LOCK = join(CONFIG, 'chatgpt.lock');
beforeEach(() => { for (const f of readdirSync(CONFIG)) rmSync(join(CONFIG, f), { force: true }); });
const saved = (): ChatgptState => JSON.parse(readFileSync(FILE, 'utf8'));

const savedSession = () => saved().session ?? assert.fail('Expected a saved session');
const KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 }), OTHER_KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = [{ ...KEYS.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }];
const jwt = (claims: object, { key = KEYS.privateKey, header = {} }: { key?: typeof KEYS.privateKey, header?: object } = {}) => {
  const head = [{ alg: 'RS256', kid: 'k1', ...header }, claims].map((v) => Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
};
const SCHEMA = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false };
const sse = (...list: Array<{ type: string, [key: string]: unknown }>) => list.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const completed = (text: string, extra = {}) => ({ type: 'response.completed', response: { output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 50, output_tokens: 7, input_tokens_details: { cached_tokens: 10 } }, ...extra } });

/** 가짜 OpenAI 하나: 인증(token, revoke, jwks)과 추론(models, responses). f의 값을 바꿔 서버의 태도를 정한다. */
async function fakeOpenAI(t: TestContext) {
  const f: {
    n: number, seen: Seen[], live: Set<string>, secrets: Set<string>,
    codes: Map<string, { challenge: string, redirect: string, nonce: string, clientId: string }>,
    subject: string, email: string, scope: string, expiresIn: number, claims: object,
    signer: Parameters<typeof jwt>[1], delay: number, refresh: { status: number, body: object } | null,
    revokeStatus: number, models: { slug: string, visibility: string }[] | null,
    respond: (body: unknown) => Reply, closed: number, of: (path: string) => Seen[],
    asked?: URL, page?: Promise<{ status: number, text: string }>,
  } = {
    n: 0, seen: [], live: new Set(), secrets: new Set(), codes: new Map(), subject: 'user-1', email: 'person@example.com', scope: SCOPE, expiresIn: 3600, claims: {}, signer: {}, delay: 0,
    refresh: null, revokeStatus: 200, models: [{ slug: 'gpt-a', visibility: 'list' }, { slug: 'gpt-hidden', visibility: 'hide' }, { slug: 'gpt-b', visibility: 'list' }], respond: () => ({ body: sse(completed('{"title":"ok"}')) }), closed: 0,
    of: (path) => f.seen.filter((r) => r.path === path),
  };
  const issue = () => {
    const n = ++f.n, pair = { access_token: `ACCESS-SECRET-${n}`, refresh_token: `REFRESH-SECRET-${n}` };
    f.live.clear(); f.live.add(pair.access_token).add(pair.refresh_token);
    f.secrets.add(pair.access_token).add(pair.refresh_token);
    return { ...pair, token_type: 'Bearer', expires_in: f.expiresIn, scope: f.scope };
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const path = new URL(req.url ?? assert.fail(), 'http://x').pathname, form = Object.fromEntries(new URLSearchParams(raw));
    const bearer = req.headers.authorization?.replace('Bearer ', '');
    f.seen.push({ path, method: req.method, raw, form, headers: req.headers });
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
    if (path === '/jwks') return json(200, { keys: JWKS });
    if (path === '/revoke') return json(f.revokeStatus, f.revokeStatus === 200 ? undefined : {});
    if (path === '/token' && form.grant_type === 'authorization_code') {
      const c = f.codes.get(form.code);
      f.codes.delete(form.code);
      if (!c || c.challenge !== createHash('sha256').update(form.code_verifier).digest('base64url') || c.redirect !== form.redirect_uri || c.clientId !== form.client_id) return json(400, { error: 'invalid_grant' });
      const now = Math.floor(Date.now() / 1000);
      const id_token = jwt({ iss: ISSUER, aud: form.client_id, sub: f.subject, email: f.email, iat: now, exp: now + 3600, nonce: c.nonce, ...f.claims }, f.signer);
      f.secrets.add(id_token);
      return json(200, { ...issue(), id_token });
    }
    if (path === '/token') {
      if (f.delay) await new Promise((r) => setTimeout(r, f.delay));
      if (f.refresh) return json(f.refresh.status, f.refresh.body);
      if (!f.live.has(form.refresh_token)) return json(400, { error: { code: 'refresh_token_reused', message: `reused ${form.refresh_token}` } });
      return json(200, issue());
    }
    if (!bearer || !f.live.has(bearer)) return json(401, { detail: `bad token ${bearer}` });
    if (path === '/models') return json(200, { models: f.models });
    const r = f.respond(JSON.parse(raw));
    res.on('close', () => { if (!res.writableFinished) f.closed++; });
    res.writeHead(r.status ?? 200, { 'content-type': 'text/event-stream', ...r.headers });
    if (r.hang) { assert.equal(typeof r.body, 'string'); res.write(r.body); return; }
    res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${portOf(server)}`;
  const endpoints = Object.fromEntries(Object.keys(CHATGPT_ENDPOINTS).map((k) => [k, `${base}/${k}`]));
  const options = { endpoints, limits: { retryMs: 1 } };
  /** 사용자의 브라우저: 주소를 열어 허락하고, 127.0.0.1의 콜백으로 돌아온다. change로 돌아오는 값을 바꾼다. */
  const browser = (change: Change = (q) => q) => async (url: string) => {
    // axioth의 로컬 주소로 열렸으면 브라우저처럼 옮겨 간다.
    if (new URL(url).pathname === '/start') url = (await fetch(url, { redirect: 'manual' })).headers.get('location') ?? assert.fail();
    f.asked = new URL(url);
    const q = Object.fromEntries((f.asked ?? assert.fail()).searchParams), first = q.client_id === 'dynamic_agent_client';
    const clientId = first ? `oaiapp_${++f.n}` : q.client_id, code = `CODE-SECRET-${++f.n}`;
    f.secrets.add(code);
    f.codes.set(code, { challenge: q.code_challenge, redirect: q.redirect_uri, nonce: q.nonce, clientId });
    const back = change({ code, state: q.state, iss: ISSUER, ...(first ? { client_id: clientId } : {}) });
    f.page = fetch(`${q.redirect_uri}?${new URLSearchParams(back)}`).then(async (r) => ({ status: r.status, text: await r.text() }));
    await f.page;
    return true;
  };
  return Object.assign(f, { endpoints, options, browser });
}
const signIn = async (f: Fake, options: Partial<Parameters<ReturnType<typeof chatgptAuth>['login']>[0]> = {}) => chatgptAuth(f.options).login({ open: f.browser(), ...options });
const expire = () => { const s = saved(); assert.ok(s.session); s.session.expiresAt = Date.now() - 1000; writeFileSync(FILE, JSON.stringify(s)); };
const ask = (driver: ReturnType<typeof chatgptDriver>, more: Partial<DriverRun> = {}) => driver.run({ model: 'gpt-a', system: 'SYSTEM-TEXT', user: 'USER-TEXT', schema: SCHEMA, maxTokens: 10, signal: new AbortController().signal, ...more });
const noSecrets = (f: Fake, text: string) => { for (const s of f.secrets) assert.ok(!text.includes(s), `비밀값이 보인다: ${s.slice(0, 20)}`); assert.ok(!/-SECRET-/.test(text)); };

test('first sign-in registers this person\'s client, checks everything, and saves only for me', async (t) => {
  const f = await fakeOpenAI(t);
  const who = await signIn(f);
  assert.deepEqual(who, { email: 'person@example.com', plan: true, models: ['gpt-a', 'gpt-b'], oldRevoked: true });
  const q = Object.fromEntries((f.asked ?? assert.fail()).searchParams);
  assert.deepEqual([q.client_id, q.agent_name_hint, q.response_type, q.scope, q.resource, q.code_challenge_method], ['dynamic_agent_client', 'Axioth', 'code', 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct', 'https://api.openai.com/v1', 'S256']);
  assert.match(q.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.match(q.ext_agent_host_id, /^urn:uuid:[0-9a-f-]{36}$/);
  const exchange = f.of('/token')[0].form;
  assert.match(exchange.client_id, /^oaiapp_/);
  assert.equal(exchange.redirect_uri, q.redirect_uri);
  assert.ok(!(f.asked ?? assert.fail()).href.includes(exchange.code_verifier));
  const s = saved(); assert.ok(s.session);
  assert.deepEqual([s.accounts, s.session.clientId, s.hostId], [[{ clientId: exchange.client_id, subject: 'user-1', email: 'person@example.com' }], exchange.client_id, q.ext_agent_host_id]);
  assert.ok(!JSON.stringify(s).includes('eyJ'), 'ID 토큰은 남기지 않는다');
  if (process.platform !== 'win32') assert.equal(statSync(FILE).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(CONFIG), ['chatgpt.json'], '잠금과 임시 파일이 남지 않는다');
  const page = await f.page; assert.ok(page);
  assert.equal(page.status, 200);
  noSecrets(f, page.text);

  // 로그아웃: 갱신 토큰을 해지하고 지운다. 계정과 컴퓨터의 이름표는 남아, 다음 로그인은 발급된 ID로 한다.
  const refresh = s.session.refreshToken;
  assert.equal(await chatgptAuth(f.options).logout(), 'revoked');
  assert.deepEqual(f.of('/revoke')[0].form, { token: refresh, token_type_hint: 'refresh_token', client_id: exchange.client_id });
  noSecrets(f, readFileSync(FILE, 'utf8'));
  assert.equal(await chatgptAuth(f.options).logout(), 'none');
  await signIn(f, { account: (await readChatgpt()).accounts[0] });
  const again = Object.fromEntries((f.asked ?? assert.fail()).searchParams);
  assert.deepEqual([again.client_id, again.agent_name_hint, again.ext_agent_host_id], [exchange.client_id, undefined, q.ext_agent_host_id]);
  assert.equal(saved().accounts.length, 1);
});

test('a sign-in that does not check out saves nothing, and tokens already received are revoked', async (t) => {
  const f = await fakeOpenAI(t);
  const now = Math.floor(Date.now() / 1000);
  const cases: [string, Partial<Fake>][] = [['nonce', { claims: { nonce: 'other' } }], ['issuer', { claims: { iss: 'https://evil.example' } }], ['audience', { claims: { aud: 'oaiapp_other' } }], ['audience', { claims: { azp: 'oaiapp_other' } }], ['time', { claims: { exp: now - 60 } }],
    ['subject', { claims: { sub: '' } }], ['signature', { signer: { key: OTHER_KEYS.privateKey } }], ['key', { signer: { header: { kid: 'k2' } } }], ['format', { signer: { header: { alg: 'none' } } }]];
  for (const [why, set] of cases) {
    Object.assign(f, { claims: {}, signer: {}, seen: [] }, set);
    await assert.rejects(signIn(f), (e) => { assert.ok(e instanceof Error && e.stack); noSecrets(f, e.stack); return e.message.includes(`(${why})`); }, why);
    assert.equal(f.of('/revoke').length, 1, why);
    assert.deepEqual([saved().session, saved().accounts], [null, []]);
  }
  Object.assign(f, { claims: {}, signer: {}, seen: [] });
  // 콜백의 값이 다르다: 토큰을 청하지 않는다.
  for (const [change, message] of [[(q) => ({ ...q, iss: 'https://evil.example' }), /OpenAI가 보낸 응답이 아닙니다/], [({ state }) => ({ state, error: 'access_denied' }), /허락하지 않아/], [({ state, code }) => ({ state, code }), /필요한 값이 없습니다/], [(q) => ({ ...q, client_id: 'dynamic_agent_client' }), /필요한 값이 없습니다/]] satisfies [Change, RegExp][])
    await assert.rejects(chatgptAuth(f.options).login({ open: f.browser(change) }), message);
  assert.equal(f.of('/token').length, 0);
  // state가 다른 콜백, 다른 Host, 다른 경로는 받지 않고, 진행 중인 로그인도 끝내지 않는다.
  const real = f.browser();
  await chatgptAuth(f.options).login({ open: async (url: string) => {
    const back = new URL(url).searchParams.get('redirect_uri') ?? assert.fail();
    assert.equal((await fetch(`${back}?state=wrong&code=x`)).status, 400);
    assert.equal((await fetch(`${back}?state=wrong&error=access_denied`)).status, 400);
    assert.equal((await fetch(back.replace('/auth/callback', '/'))).status, 404);
    assert.equal((await fetch(back.replace('127.0.0.1', 'localhost')).catch(() => ({ status: 421 }))).status, 421);
    return real(url);
  } });
  // 저장된 계정으로 다시 로그인했는데 다른 사람이거나 다른 ID다: 저장된 로그인은 그대로다.
  const before = readFileSync(FILE, 'utf8'), account = saved().accounts[0];
  await assert.rejects(chatgptAuth(f.options).login({ account, open: f.browser((q) => ({ ...q, client_id: 'oaiapp_other' })) }), /고른 계정의 응답이 아닙니다/);
  f.subject = 'user-2';
  await assert.rejects(signIn(f, { account }), /다른 ChatGPT 계정/);
  assert.equal(readFileSync(FILE, 'utf8'), before);
  // 기다리다 시간이 넘으면 끝낸다.
  await assert.rejects(chatgptAuth({ ...f.options, limits: { loginMs: 30 } }).login({ open: async () => {} }), /시간 안에/);
  assert.throws(() => checkIdToken('x', { keys: JWKS, clientId: 'a', nonce: 'b' }), /format/);
});

test('refresh: rotates once however many ask, across processes, and survives a cancelled run', async (t) => {
  const f = await fakeOpenAI(t);
  await signIn(f);
  const first = savedSession();
  assert.equal((await chatgptAuth(f.options).session()).accessToken, first.accessToken, '아직 쓸 수 있으면 갱신하지 않는다');
  expire();
  f.delay = 150; f.seen = [];
  // 같은 프로세스의 여럿(인스턴스도 여럿)과 다른 프로세스가 함께 청한다. 갱신 토큰은 한 번만 쓰인다.
  const script = `const { chatgptAuth } = await import(${JSON.stringify(new URL('../src/serve/llm/chatgpt-auth.mjs', import.meta.url).href)});
    const s = await chatgptAuth(${JSON.stringify(f.options)}).session(); process.stdout.write(s.accessToken);`;
  const other = () => new Promise<string>((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, AXIOTH_CONFIG_DIR: CONFIG }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.on('close', () => resolve(out));
  });
  const one = chatgptAuth(f.options), two = chatgptAuth(f.options);
  const got = await Promise.all([one.session(), one.session(), two.session()].map((p) => p.then((s) => s.accessToken)).concat(other(), other()));
  assert.deepEqual([new Set(got).size, f.of('/token').length], [1, 1]);
  assert.deepEqual(f.of('/token')[0].form, { grant_type: 'refresh_token', client_id: first.clientId, refresh_token: first.refreshToken, resource: 'https://api.openai.com/v1' });
  assert.deepEqual([savedSession().accessToken, savedSession().models, existsSync(LOCK)], [got[0], ['gpt-a', 'gpt-b'], false]);
  assert.notEqual(savedSession().refreshToken, first.refreshToken);

  // 갱신하는 동안 페이지가 취소했다: 새 토큰은 받아 저장하고, 모델은 부르지 않는다.
  expire();
  f.seen = [];
  const llm = createLlm({ drivers: [chatgptDriver(f.options)] }), session = {};
  const run = llm.run(session, { driver: 'chatgpt', system: '', user: 'u', schema: SCHEMA }, { origin: 'https://workspace.axioth.com' });
  while (!f.of('/token').length) await new Promise((r) => setTimeout(r, 5));
  llm.cancel(session, {});
  const { body } = await run;
  assert.ok(!body.ok);
  assert.equal(body.error, 'cancelled');
  await llm.close();
  assert.ok(f.live.has(savedSession().refreshToken), '저장된 갱신 토큰이 살아 있다');
  assert.equal(f.of('/responses').length, 0);
  f.delay = 0;

  // 죽은 프로세스가 남긴 잠금과 아주 오래된 잠금은 넘겨받는다. 살아 있는 것은 기다린다.
  for (const [pid, old] of [[2 ** 30, 0], [process.pid, 600]]) {
    expire();
    writeFileSync(LOCK, `${pid} x`);
    if (old) utimesSync(LOCK, Date.now() / 1000 - old, Date.now() / 1000 - old);
    await chatgptAuth(f.options).session();
    assert.equal(existsSync(LOCK), false);
  }
  expire();
  writeFileSync(LOCK, `${process.pid} x`);
  await assert.rejects(chatgptAuth({ ...f.options, limits: { lockWaitMs: 120 } }).session(), (e) => e instanceof LlmError && e.extra.detail === 'login_busy');
  assert.equal(readFileSync(LOCK, 'utf8'), `${process.pid} x`);
});

test('refresh failures: a dead login is cleared, a passing trouble keeps it', async (t) => {
  const f = await fakeOpenAI(t);
  await signIn(f);
  expire();
  for (const [refresh, detail] of [[{ status: 500, body: {} }, 'login_server'], [{ status: 400, body: { error: 'invalid_client' } }, 'login_server'], [{ status: 200, body: { access_token: 5 } }, 'login_server']] as const) {
    f.refresh = refresh;
    await assert.rejects(chatgptAuth(f.options).session(), (e) => e instanceof LlmError && e.code === 'upstream_error' && e.extra.detail === detail);
    assert.ok(saved().session);
  }
  await assert.rejects(chatgptAuth({ ...f.options, endpoints: { ...f.endpoints, token: 'http://127.0.0.1:9/' } }).session(), (e) => e instanceof LlmError && e.extra.detail === 'network');
  assert.ok(saved().session);
  for (const body of [{ error: 'invalid_grant' }, { error: { code: 'refresh_token_expired' } }]) {
    f.refresh = null;
    await chatgptAuth(f.options).logout();
    await signIn(f, { account: saved().accounts[0] });
    expire();
    f.refresh = { status: 400, body };
    await assert.rejects(chatgptAuth(f.options).session(), (e) => e instanceof LlmError && e.code === 'signed_out');
    assert.equal(saved().session, null);
    assert.equal((await chatgptDriver(f.options).detect()).signedIn, false);
  }
  // 깨진 파일의 오류에 내용이 섞이지 않는다.
  writeFileSync(FILE, '{"session":{"accessToken":ACCESS-SECRET-9');
  await assert.rejects(readChatgpt(), (e) => e instanceof Error && !!e.stack && !/SECRET/.test(e.stack) && /다시 로그인/.test(e.message));
});

test('a run: one text out, one JSON back, no tools, and failures by name', async (t) => {
  const f = await fakeOpenAI(t);
  const driver = chatgptDriver(f.options);
  assert.deepEqual(await driver.detect(), { installed: true, signedIn: false, models: [], defaultModel: null, detail: 'axioth llm login chatgpt로 ChatGPT에 로그인하세요.' });
  await assert.rejects(ask(driver), (e) => e instanceof LlmError && e.code === 'signed_out');
  await signIn(f);
  assert.deepEqual(await driver.detect(), { installed: true, signedIn: true, models: ['gpt-a', 'gpt-b'], defaultModel: 'gpt-a' });
  assert.deepEqual(await ask(driver), { text: '{"title":"ok"}', usage: { inputTokens: 50, outputTokens: 7, cachedInputTokens: 10 } });
  const sent = f.of('/responses')[0], body: { model: string, store: boolean, stream: boolean, input: unknown, instructions: string } = JSON.parse(sent.raw);
  assert.deepEqual(Object.keys(body).sort(), ['input', 'instructions', 'model', 'store', 'stream']);
  assert.deepEqual([body.model, body.store, body.stream, body.input], ['gpt-a', false, true, [{ role: 'user', content: 'USER-TEXT' }]]);
  assert.ok(body.instructions.startsWith('SYSTEM-TEXT\n') && body.instructions.endsWith(JSON.stringify(SCHEMA)));

  // 답의 여러 꼴: 조각만 온 것, 울타리로 감싼 것, 글자 가운데서 끊긴 조각.
  f.respond = () => ({ body: sse({ type: 'response.output_text.delta', output_index: 0, delta: 'thinking' }, { type: 'response.output_text.delta', output_index: 1, delta: '{"title":' }, { type: 'response.output_text.delta', output_index: 1, delta: '"한글"}' }, { type: 'response.completed', response: { output: [] } }).replaceAll('\n', '\r\n') });
  assert.equal((await ask(driver)).text, '{"title":"한글"}');
  f.respond = () => ({ body: sse(completed('```json\n{"title":"x"}\n```')) });
  assert.equal((await ask(driver)).text, '{"title":"x"}');

  const failed = (code: string) => ({ body: sse({ type: 'response.output_text.delta', delta: '{' }, { type: 'response.failed', response: { error: { code, message: 'USER-TEXT leaked' } } }) });
  const refused = (status: number, code: string, headers?: Record<string, string>) => ({ status, headers, body: { error: { code, message: 'USER-TEXT leaked' } } });
  for (const [reply, code, extra] of [
    [refused(429, 'subscription_sharing_usage_limit_exceeded'), 'upstream_limit', { detail: 'chatgpt_usage_limit', upstreamStatus: 429 }],
    [failed('subscription_sharing_usage_limit_exceeded'), 'upstream_limit', { detail: 'chatgpt_usage_limit' }],
    [refused(429, 'other', { 'retry-after': '9' }), 'upstream_limit', { upstreamStatus: 429, retryAfter: 9 }],
    [refused(403, 'subscription_sharing_user_not_eligible'), 'upstream_error', { detail: 'plan_not_eligible', upstreamStatus: 403 }],
    [refused(503, 'subscription_sharing_usage_unavailable'), 'upstream_error', { detail: 'try_later', upstreamStatus: 503 }],
    [failed('subscription_sharing_usage_unavailable'), 'upstream_error', { detail: 'try_later' }],
    [refused(400, 'subscription_sharing_unsupported_capability'), 'upstream_error', { detail: 'unsupported', upstreamStatus: 400 }],
    [{ status: 403, body: { detail: 'USER-TEXT region' } }, 'upstream_error', { detail: 'not_permitted', upstreamStatus: 403 }],
    [{ status: 500, body: 'USER-TEXT oops' }, 'upstream_error', { upstreamStatus: 500 }],
    [{ body: sse({ type: 'error', code: 'server_error' }) }, 'upstream_error', {}],
    [{ body: sse({ type: 'response.output_text.delta', delta: '{"title":"cut"}' }) }, 'upstream_error', { detail: 'interrupted' }],
    [{ body: sse({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }) }, 'bad_output', { detail: 'truncated' }],
    [{ body: sse({ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] } }) }, 'bad_output', { detail: 'refusal' }],
    [{ body: sse({ type: 'response.completed', response: {} }) }, 'bad_output', { detail: 'empty' }],
  ] satisfies [Reply, string, object][]) {
    f.respond = () => reply;
    f.seen = [];
    await assert.rejects(ask(driver), (e) => { assert.ok(e instanceof LlmError && e.stack); assert.deepEqual([e.code, e.extra], [code, extra]); return !e.stack.includes('USER-TEXT'); });
    assert.deepEqual([f.of('/responses').length, f.of('/token').length], [1, 0], '스스로 다시 부르지 않는다');
    assert.ok(saved().session, '로그인은 그대로다');
  }

  // 만료 전인데 401: 한 번 갱신해 다시 보낸다. 연결이 끊긴 것이면(갱신도 거절) 로그인이 풀린다.
  f.respond = () => ({ body: sse(completed('{"title":"ok"}')) });
  f.live.delete(savedSession().accessToken);
  f.seen = [];
  assert.equal((await ask(driver)).text, '{"title":"ok"}');
  assert.deepEqual([f.of('/responses').length, f.of('/token').length], [2, 1]);
  f.live.clear();
  await assert.rejects(ask(driver), (e) => e instanceof LlmError && e.code === 'signed_out');
  assert.equal(saved().session, null);
});

test('only Axioth\'s own pages may use the plan', async (t) => {
  for (const ok of ['https://workspace.axioth.com', 'https://studio.axioth.com', 'axioth-llm-test']) assert.ok(originAllowed(ok), ok);
  // 이 컴퓨터의 화면은 적어 준 그 출처만 된다. 이 컴퓨터의 것이 아니면 적어도 안 된다.
  assert.ok(originAllowed('http://localhost:3000', ['http://localhost:3000']));
  assert.equal(originAllowed('http://localhost:3001', ['http://localhost:3000']), false);
  assert.equal(originAllowed('https://evil.example', ['https://evil.example']), false);
  for (const no of ['http://127.0.0.1:3178', 'http://localhost:3000', 'https://evil.example', 'https://workspace.axioth.com.evil.example', 'http://127.0.0.1.evil.example', 'http://10.0.0.1', '-', undefined]) assert.equal(originAllowed(no), false, String(no));
  const f = await fakeOpenAI(t);
  await signIn(f);
  f.seen = [];
  const llm = createLlm({ drivers: [chatgptDriver(f.options)] });
  const r = await llm.run({}, { driver: 'chatgpt', system: '', user: 'u', schema: SCHEMA }, { origin: 'https://other.example' });
  assert.ok(!r.body.ok);
  assert.deepEqual([r.status, r.body.error, r.body.reason, f.seen.length], [409, 'not_installed', 'origin_not_allowed', 0]);
  // 목록도 같은 말을 한다: 실행할 수 없는 출처에는 준비됨도 기본값도 아니고, 준비된 다른 것이 기본값이 된다. 사용자가 먼저 쓰기로 고른 것이어도 같다.
  const other = { id: 'other', label: 'o', kind: 'api-key' as const, detect: async () => ({ installed: true, signedIn: true, models: ['m'] }), run: async () => ({ data: { title: 'x' } }) };
  const both = createLlm({ drivers: [chatgptDriver(f.options), other], preferred: async () => ({ driver: 'chatgpt', model: 'gpt-b' }) });
  const seen = async (origin?: string) => { const d = await both.describe({ origin }); return [d.default, d.drivers[0].ready, d.drivers[0].reason, d.drivers[0].defaultModel, d.drivers[0].models.length, d.drivers[0].signedIn]; };
  assert.deepEqual(await seen('https://self-hosted.example'), ['other', false, 'origin_not_allowed', null, 0, true]);
  assert.match((await both.describe({ origin: 'https://self-hosted.example' })).drivers[0].detail ?? assert.fail(), /Axioth의 화면에서만/);
  for (const ok of ['https://workspace.axioth.com', undefined]) assert.deepEqual(await seen(ok), ['chatgpt', true, undefined, 'gpt-b', 2, true]);
  // 이 컴퓨터의 화면: 막히면 무엇을 켜야 하는지 목록과 실행의 응답이 말하고, 켜면 된다.
  const DEV = 'http://localhost:3000', flag = /axioth serve를 --llm --llm-chatgpt-origin http:\/\/localhost:3000로/;
  assert.deepEqual(await seen(DEV), ['other', false, 'origin_not_allowed', null, 0, true]);
  assert.match((await both.describe({ origin: DEV })).drivers[0].detail ?? assert.fail(), flag);
  const input = { driver: 'chatgpt', system: '', user: 'u', schema: SCHEMA };
  const barred = await both.run({}, input, { origin: DEV });
  assert.deepEqual([barred.status, barred.body.reason], [409, 'origin_not_allowed']);
  assert.ok('detail' in barred.body && typeof barred.body.detail === 'string');
  assert.match(barred.body.detail, flag);
  const dev = createLlm({ drivers: [chatgptDriver({ ...f.options, pages: [DEV] })] });
  assert.equal((await dev.run({}, input, { origin: DEV })).status, 200);
  assert.equal((await dev.run({}, input, { origin: 'http://localhost:3001' })).status, 409);
  for (const args of [['--llm-chatgpt-origin', DEV], ['--llm', '--llm-chatgpt-origin', 'https://self-hosted.example']]) await assert.rejects(serveCommand(args), /--llm-chatgpt-origin은/);
  assert.equal(JSON.stringify(await both.describe()).includes('origins'), false);
});

test('a redirect is never followed: neither the tokens nor the text go to another address', async (t) => {
  const f = await fakeOpenAI(t);
  await signIn(f);
  const strayed: (string | undefined)[] = [];
  const stray = createServer((req, res) => { strayed.push(req.url); res.end('{}'); }), door = createServer((req, res) => { req.resume(); res.writeHead(307, { location: `http://127.0.0.1:${portOf(stray)}/steal` }); res.end(); });
  for (const s of [stray, door]) await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => { for (const s of [stray, door]) { s.close(); s.closeAllConnections(); } });
  const to = (name: string) => ({ ...f.options, endpoints: { ...f.endpoints, [name]: `http://127.0.0.1:${portOf(door)}/` } });
  await assert.rejects(ask(chatgptDriver(to('responses'))), (e) => e instanceof LlmError && e.code === 'upstream_error' && e.extra.detail === 'network');
  const s = saved(); assert.ok(s.session);
  assert.deepEqual(await chatgptAuth(to('models')).updateModels(s.session), ['gpt-a', 'gpt-b']);
  await assert.rejects(chatgptAuth(to('jwks')).login({ account: s.accounts[0], open: f.browser() }), /서명 열쇠/);
  await assert.rejects(chatgptAuth(to('token')).login({ account: s.accounts[0], open: f.browser() }), /토큰을 받지 못했습니다/);
  expire();
  await assert.rejects(chatgptAuth(to('token')).session(), (e) => e instanceof LlmError && e.extra.detail === 'network');
  assert.equal(await chatgptAuth(to('revoke')).logout(), 'unconfirmed');
  assert.deepEqual(strayed, []);
});

test('Ctrl+C in the middle of a refresh: the new login is saved before the program ends', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fakeOpenAI(t);
  await signIn(f);
  const url = (p: string) => JSON.stringify(new URL(p, import.meta.url).href);
  // 명령과 serve의 진짜 신호 처리를 지난다. 주소만 가짜 서버로 바꾼다(코드에 주소를 바꾸는 환경 변수는 없다).
  const go = (command: string, args: string[]) => `const { CHATGPT_ENDPOINTS } = await import(${url('../src/serve/llm/chatgpt-auth.mjs')}); Object.assign(CHATGPT_ENDPOINTS, ${JSON.stringify(f.endpoints)});
    process.exitCode = await (await import(${url(`../src/commands/${command}.mjs`)})).default(${JSON.stringify(args)});`;
  const { project } = sandbox(t);
  const start = (script: string) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: project, env: { ...process.env, PATH: '/nonexistent', OLLAMA_HOST: '127.0.0.1:9', AXIOTH_CONFIG_DIR: CONFIG }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => c.kill('SIGKILL'));
    const child = Object.assign(c, { out: '', done: new Promise<number | null>((r) => c.on('close', r)) });
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { child.out += d; });
    return child;
  };
  const until = async (check: () => unknown, what: () => string) => { for (let i = 0; i < 1000; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(what()); };
  f.delay = 600;
  // 서버가 토큰을 바꾸는 것까지 기다린 뒤에 본다: 그 전에는 옛 토큰도 아직 살아 있다.
  const kept = async (n: number) => { await until(() => f.n > n, () => '서버가 토큰을 바꾸지 않았다'); const s = saved().session; assert.ok(s && f.live.has(s.refreshToken), '저장된 갱신 토큰이 살아 있다'); assert.equal(f.of('/responses').length, 0, '모델은 부르지 않는다'); };

  // axioth llm test: 신호가 두 번 와도 저장하고 끝낸다.
  expire(); f.seen = [];
  let before = f.n;
  const one = start(go('llm', ['test', '--driver', 'chatgpt']));
  await until(() => f.of('/token').length, () => one.out);
  one.kill('SIGINT'); await new Promise((r) => setTimeout(r, 100)); one.kill('SIGINT');
  assert.equal(await one.done, 130, one.out);
  assert.match(one.out, /저장하고 끝냅니다/);
  await kept(before);

  // axioth serve --llm: 두 번째 신호도 저장을 기다린다.
  expire(); f.seen = []; before = f.n;
  const port = 24000 + Math.floor(Math.random() * 2000), DEV = 'http://127.0.0.1:3178';
  const two = start(go('serve', ['--port', String(port), '--llm', '--llm-chatgpt-origin', DEV]));
  await until(() => /끝내려면/.test(two.out), () => two.out);
  const call: PagePairOptions['call'] = async (p, method, path, { origin, body, headers = {} }) => { const r = await fetch(`http://127.0.0.1:${p}${path}`, { method, body, headers: { origin, ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }); const text = await r.text(); return { status: r.status, text, json: JSON.parse(text) }; };
  const pairing = await pagePair({ call, origin: DEV, port, scopes: ['llm:run'], codes: async () => { await until(() => /코드 {3}\S+/.test(two.out), () => two.out); return /코드 {3}(\S+)/.exec(two.out)?.[1]; } });
  assert.ok('token' in pairing);
  const { token } = pairing;
  assert.ok(token, two.out);
  assert.match(two.out, /chatgpt +http:\/\/127\.0\.0\.1:3178도 내 ChatGPT 요금제를 쓸 수 있습니다/);
  const asked = call(port, 'POST', '/v1/llm/run', { origin: DEV, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ driver: 'chatgpt', system: '', user: 'u', schema: SCHEMA }) }).catch(() => null);
  await until(() => f.of('/token').length, () => two.out);
  two.kill('SIGINT'); await new Promise((r) => setTimeout(r, 100)); two.kill('SIGINT');
  await Promise.all([asked, two.done]);
  await kept(before);
});

test('a registration that did not finish is used again, once, and a login without the plan is revoked before asking again', async (t) => {
  const f = await fakeOpenAI(t);
  // 콜백까지 왔지만 토큰을 받지 못했다: 발급된 ID를 적어 두고, 다음 로그인이 그것으로 시작한다.
  await assert.rejects(chatgptAuth(f.options).login({ open: f.browser((q) => ({ ...q, code: 'expired' })) }), /토큰을 받지 못했습니다/);
  const issued = saved().pendingClient;
  assert.ok(issued);
  assert.match(issued, /^oaiapp_/);
  await signIn(f);
  assert.deepEqual([(f.asked ?? assert.fail()).searchParams.get('client_id'), (f.asked ?? assert.fail()).searchParams.get('agent_name_hint'), saved().pendingClient, saved().accounts.map((a) => a.clientId)], [issued, null, null, [issued]]);
  // 받은 ID가 통하지 않으면(콜백이 오류다) 버리고, 그 다음은 새로 등록한다.
  await chatgptAuth(f.options).logout();
  await assert.rejects(chatgptAuth(f.options).login({ open: f.browser((q) => ({ ...q, code: 'expired' })) }));
  await assert.rejects(chatgptAuth(f.options).login({ open: f.browser(({ state }) => ({ state, error: 'unauthorized_client' })) }));
  assert.equal(saved().pendingClient, null);
  f.scope = 'openid profile email';
  await signIn(f);
  assert.equal((f.asked ?? assert.fail()).searchParams.get('client_id'), 'dynamic_agent_client');

  // 요금제를 허락하지 않은 로그인 위에 다시 로그인한다: 옛 갱신 토큰을 먼저 해지하고, 새것은 해지하지 않는다.
  const old = savedSession();
  f.seen = []; f.scope = SCOPE;
  const again = await signIn(f, { account: saved().accounts[0], consent: true });
  assert.deepEqual([again.plan, again.oldRevoked, f.of('/revoke').map((r) => r.form.token), f.of('/revoke')[0].form.client_id], [true, true, [old.refreshToken], old.clientId]);
  assert.ok(f.seen.findIndex((r) => r.path === '/revoke') < f.seen.findIndex((r) => r.path === '/token'));
  assert.notEqual(savedSession().refreshToken, old.refreshToken);
});

test('the model list: refreshed once a day, kept when it cannot be read, never refreshing the login just to look', async (t) => {
  const f = await fakeOpenAI(t);
  await signIn(f);
  const old = () => { const s = saved(); assert.ok(s.session); s.session.modelsAt = 1; writeFileSync(FILE, JSON.stringify(s)); };
  f.models = [{ slug: 'gpt-new', visibility: 'list' }, { slug: '--evil', visibility: 'list' }];
  f.seen = [];
  assert.deepEqual((await chatgptDriver(f.options).detect()).models, ['gpt-a', 'gpt-b']);
  assert.equal(f.seen.length, 0, '하루가 지나지 않았으면 묻지 않는다');
  old();
  assert.deepEqual((await chatgptDriver(f.options).detect()).models, ['gpt-new']);
  assert.deepEqual(savedSession().models, ['gpt-new']);
  old();
  f.models = null;
  assert.deepEqual((await chatgptDriver(f.options).detect()).models, ['gpt-new']);
  expire();
  f.seen = [];
  assert.equal((await chatgptDriver(f.options).detect()).signedIn, true);
  assert.equal(f.seen.length, 0);
  // 로그인할 때 목록을 받지 못했으면 준비된 것이 아니고, 다음에 볼 때 다시 묻는다.
  const s = saved(); assert.ok(s.session); Object.assign(s.session, { models: [], modelsAt: 0 }); writeFileSync(FILE, JSON.stringify(s));
  const empty = await chatgptDriver(f.options).detect();
  assert.deepEqual([empty.models, empty.signedIn], [[], true]);
  assert.match(empty.detail ?? assert.fail(), /목록을 받지 못했습니다/);
  f.models = [{ slug: 'gpt-back', visibility: 'list' }];
  assert.deepEqual((await chatgptDriver(f.options).detect()).models, ['gpt-back']);
});

test('through axioth serve: listed, run, cancelled, and the tokens are in no answer and no log', async (t) => {
  const f = await fakeOpenAI(t);
  const { project } = sandbox(t);
  const DEV = 'http://127.0.0.1:3178', events: ServerEvent[] = [], logs: string[] = [];
  const NONE = { codex: '/nonexistent/codex', 'claude-code': '/nonexistent/claude' };
  const s = await startServer({ root: project, port: 0, origins: [DEV], notify: (e) => events.push(e), log: (l: string) => logs.push(l), llm: { commands: NONE, chatgpt: f.options, chatgptOrigins: [DEV], endpoints: { ollama: 'http://127.0.0.1:9' } } });
  t.after(() => s.close());
  const { request } = await import('node:http');
  const call = (port: number, method: string, path: string, { origin, token, body }: CallOptions = {}) => new Promise<HttpResult>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, async (res) => { let text = ''; for await (const c of res) text += c; resolve({ status: res.statusCode ?? assert.fail(), text, json: JSON.parse(text || 'null') }); });
    req.on('error', reject); req.end(typeof body === 'object' ? JSON.stringify(body) : body);
  });
  const paired = await pagePair({ call, origin: DEV, port: s.port, scopes: ['llm:run'], codes: () => events.findLast((e) => e.type === 'code')?.code });
  assert.ok('token' in paired, 'error' in paired ? paired.error.stack : undefined);
  assert.ok(paired.token);
  const { token } = paired;
  const get = () => call(s.port, 'GET', '/v1/llm', { origin: DEV, token });
  const run = (body: object = {}) => call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body: { driver: 'chatgpt', system: 'SYSTEM-TEXT', user: 'USER-TEXT', schema: SCHEMA, ...body } });
  const mine = (r: HttpResult) => {
    const { drivers } = r.json;
    assert.ok(Array.isArray(drivers));
    const driver: unknown = drivers.find((d: unknown) => d && typeof d === 'object' && 'id' in d && d.id === 'chatgpt');
    assert.ok(driver && typeof driver === 'object' && 'notice' in driver);
    assert.ok('label' in driver && 'ready' in driver && 'models' in driver);
    return driver;
  };
  const all = [await get()];
  // 로그인하기 전: 준비 안 됨. 목록의 꼴은 다른 드라이버와 같다.
  const { notice, label, ...rest } = mine(all[0]);
  assert.deepEqual(rest, { id: 'chatgpt', kind: 'cli', experimental: true, installed: true, signedIn: false, models: [], defaultModel: null, detail: 'axioth llm login chatgpt로 ChatGPT에 로그인하세요.', ready: false, reason: 'signed_out' });
  assert.ok(typeof notice === 'string');
  assert.match(notice, /내 ChatGPT 요금제에서 나갑니다.*https:\/\/chatgpt\.com\/settings\/usage/);
  all.push(await run());
  assert.deepEqual([all[1].status, all[1].json.error, all[1].json.reason], [409, 'signed_out', 'signed_out']);
  await signIn(f);
  await new Promise((r) => setTimeout(r, 5100)); // 상태를 다시 묻지 않고 쓰는 시간(5초)
  all.push(await get(), await run({ model: 'gpt-b' }), await run({ model: 'gpt-hidden' }));
  assert.deepEqual([mine(all[2]).ready, mine(all[2]).models, all[2].json.default], [true, ['gpt-a', 'gpt-b'], 'chatgpt']);
  assert.deepEqual([all[3].status, all[3].json.data, all[3].json.model], [200, { title: 'ok' }, 'gpt-b']);
  assert.equal(all[4].status, 400);
  // 스키마에 맞지 않는 답은 돌려주지 않는다: 이 길은 받은 뒤 검사하는 것이 전부다.
  f.respond = () => ({ body: sse(completed('{"title":5}')) });
  all.push(await run());
  assert.deepEqual([all[5].json.error, all[5].json.detail, all[5].json.path], ['bad_output', 'schema', '/title']);
  f.respond = () => ({ status: 429, body: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'ACCESS-SECRET-1' } } });
  all.push(await run());
  assert.deepEqual([all[6].status, all[6].json.error, all[6].json.detail], [429, 'upstream_limit', 'chatgpt_usage_limit']);
  // 취소와 시간 초과: 연결을 끊는다.
  f.respond = () => ({ hang: true, body: sse({ type: 'response.output_text.delta', delta: '{' }) });
  f.seen = [];
  const waiting = run({ id: 'run-000001' });
  while (!f.of('/responses').length) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await call(s.port, 'POST', '/v1/llm/cancel', { origin: DEV, token, body: { id: 'run-000001' } })).json.cancelled, true);
  all.push(await waiting, await run({ timeoutMs: 1000 }));
  assert.deepEqual(all.slice(-2).map((r) => r.json.error), ['cancelled', 'timeout']);
  for (let i = 0; i < 200 && f.closed < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.closed, 2);
  const everything = all.map((r) => r.text).join('\n') + logs.join('\n') + JSON.stringify(events);
  noSecrets(f, everything);
  for (const x of ['USER-TEXT', 'SYSTEM-TEXT', 'person@example.com', 'oaiapp_', 'user-1']) assert.ok(!everything.includes(x), x);
});

test('the commands: login, status and logout say what happened and never show a token', { timeout: 30_000 }, async (t) => {
  const f = await fakeOpenAI(t);
  let screen = '';
  for (const name of ['log', 'error'] as const) t.mock.method(console, name, (...a: unknown[]) => { screen += a.join(' ') + '\n'; });
  // 이 컴퓨터의 진짜 codex, claude, ollama를 찾지 못하게 한다.
  const before = { PATH: process.env.PATH, OLLAMA_HOST: process.env.OLLAMA_HOST };
  Object.assign(process.env, { PATH: '/nonexistent', OLLAMA_HOST: '127.0.0.1:9' });
  t.after(() => { process.env.PATH = before.PATH; if (before.OLLAMA_HOST === undefined) delete process.env.OLLAMA_HOST; else process.env.OLLAMA_HOST = before.OLLAMA_HOST; });
  const cmd = async (...args: string[]) => { screen = ''; const code = await llmCommand(args, { auth: chatgptAuth(f.options), open: f.browser() }); return { code, out: screen }; };
  const outs: string[] = [];
  const keep = async (...args: string[]) => { const r = await cmd(...args); outs.push(r.out); return r; };
  assert.equal((await keep('logout', 'chatgpt')).code, 0);
  await assert.rejects(cmd('login', 'claude'), /axioth llm login chatgpt/);
  await assert.rejects(cmd('login', 'chatgpt', '--account', '1'), /그런 번호의 계정이 없습니다/);
  // 요금제 사용을 허락하지 않았다: 로그인은 됐지만 준비된 것이 아니다. 다시 로그인하면 허락을 다시 묻는다.
  f.scope = 'openid profile email';
  const half = await keep('login', 'chatgpt');
  assert.equal(half.code, 1);
  assert.match(half.out, /Continue with ChatGPT[\s\S]*허락되지 않아/);
  assert.match((await keep()).out, /chatgpt      로그인 안 됨[\s\S]*허락되지 않았습니다/);
  f.scope = SCOPE;
  const done = await keep('login', 'chatgpt');
  assert.equal(done.code, 0);
  assert.deepEqual([(f.asked ?? assert.fail()).searchParams.get('prompt'), (f.asked ?? assert.fail()).searchParams.get('client_id')?.startsWith('oaiapp_')], ['consent', true]);
  assert.match(done.out, /로그인했습니다: person@example\.com[\s\S]*내 ChatGPT 요금제를 씁니다.*https:\/\/chatgpt\.com\/settings\/usage/);
  assert.match((await keep()).out, /chatgpt      준비됨[\s\S]*gpt-a, gpt-b[\s\S]*--llm-chatgpt-origin http:\/\/localhost:<포트>[\s\S]*1  person@example\.com  로그인됨/);
  assert.match((await keep('login', 'chatgpt')).out, /이미 ChatGPT에 로그인돼 있습니다/);
  await assert.rejects(cmd('login', 'chatgpt', '--new'), /먼저 axioth llm logout chatgpt/);
  assert.match((await keep('logout', 'chatgpt')).out, /해지하고/);
  // 새 계정을 더하면 맨 앞에 오고, 번호로 옛 계정을 고른다.
  Object.assign(f, { subject: 'user-2', email: 'second@example.com' });
  await keep('login', 'chatgpt', '--new');
  assert.equal((f.asked ?? assert.fail()).searchParams.get('prompt'), null);
  assert.deepEqual(saved().accounts.map((a) => a.email), ['second@example.com', 'person@example.com']);
  // 해지를 확인하지 못했다: 다시 해 보고, 토큰은 지우고, 사용자에게 할 일을 말한다.
  f.revokeStatus = 503; f.seen = [];
  const unsure = await keep('logout', 'chatgpt');
  assert.deepEqual([unsure.code, f.of('/revoke').length, saved().session], [1, 3, null]);
  assert.match(unsure.out, /확인하지 못했습니다.*연결을 끊으세요/);
  f.revokeStatus = 200;
  Object.assign(f, { subject: 'user-1', email: 'person@example.com' });
  // --no-browser: 주소만 보인다. 사용자가 그 주소를 직접 연다.
  const manual = keep('login', 'chatgpt', '--account', '2', '--no-browser');
  let url;
  while (!(url = /^https?:\/\/\S+\/authorize\?\S+$/m.exec(screen)?.[0])) await new Promise((r) => setTimeout(r, 5));
  await f.browser()(url);
  assert.equal((await manual).code, 0);
  assert.equal(saved().accounts[0].email, 'person@example.com');
  assert.equal(saved().accounts.length, 2);
  noSecrets(f, outs.join('\n'));
});

test('the address given to the browser command carries nothing of the login, and a second opener stops it', async (t) => {
  const f = await fakeOpenAI(t);
  let screen = '';
  for (const name of ['log', 'error'] as const) t.mock.method(console, name, (...a: unknown[]) => { screen += a.join(' ') + '\n'; });
  const login = (open: (url: string) => Promise<boolean>) => llmCommand(['login', 'chatgpt', '--new'], { auth: chatgptAuth(f.options), open });
  // 명령의 인자(다른 사용자도 본다)에는 로그인에 끼어들 값이 없다. 같은 브라우저는 다시 열어도 된다.
  let given = '', again: string;
  await login(async (url) => {
    given = url;
    const first = await fetch(url, { redirect: 'manual' }), cookie = first.headers.get('set-cookie');
    assert.ok(cookie); assert.match(cookie, /HttpOnly; SameSite=Lax/);
    again = (await fetch(url, { redirect: 'manual', headers: { cookie: cookie.split(';')[0] } })).headers.get('location') ?? assert.fail();
    assert.equal(again, first.headers.get('location'));
    assert.equal((await fetch(url.replace(/t=.*/, 't=wrong'), { redirect: 'manual' })).status, 404);
    return f.browser()(again);
  });
  assert.match(given, /^http:\/\/127\.0\.0\.1:\d+\/start\?t=[\w-]{43}$/);
  for (const k of ['state', 'nonce', 'code_challenge', 'ext_agent_host_id']) assert.ok(!given.includes((f.asked ?? assert.fail()).searchParams.get(k) ?? assert.fail()), k);
  assert.ok(screen.includes((f.asked ?? assert.fail()).href), '진짜 주소는 이 터미널에 보인다');
  await chatgptAuth(f.options).logout();
  const before = saved().accounts;

  // 남이 먼저 열어 제 계정으로 마쳤고, 내 브라우저가 뒤따라 열었다: 콜백이 이미 왔어도 저장하지 않고, 받은 토큰은 해지한다.
  Object.assign(f, { subject: 'intruder', email: 'intruder@example.com', seen: [] });
  await assert.rejects(login(async (url) => {
    const there = await f.browser()(url);
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 409);
    return there;
  }), /두 곳에서 열려[\s\S]*--no-browser/);
  // 콜백 전에 두 번 열렸으면 기다리지 않고 끝낸다.
  await assert.rejects(login(async (url) => { for (const status of [302, 409]) assert.equal((await fetch(url, { redirect: 'manual' })).status, status); return true; }), /두 곳에서 열려/);
  assert.deepEqual([saved().accounts, saved().session, saved().pendingClient], [before, null, null]);
});

test('a clock that is off is named as the reason, and the five seconds of tolerance stay', () => {
  const now = 1_800_000_000, token = jwt({ iss: ISSUER, aud: 'a', sub: 's', nonce: 'n', iat: now, exp: now + 3600 });
  const at = (seconds: number) => checkIdToken(token, { keys: JWKS, clientId: 'a', nonce: 'n', now: (now + seconds) * 1000 });
  for (const ok of [-4, 0, 3604]) assert.equal(at(ok).subject, 's');
  assert.throws(() => at(-8), /\(time\).*시계가 실제보다 8초쯤 늦은 것 같습니다.*자동으로 맞춘/);
  assert.throws(() => at(3700), /\(time\).*시계가 실제보다 빠른 것 같습니다/);
  // 시각이 아예 없는 것은 시계 탓이 아니다.
  assert.throws(() => checkIdToken(jwt({ iss: ISSUER, aud: 'a', sub: 's', nonce: 'n' }), { keys: JWKS, clientId: 'a', nonce: 'n' }), (e) => e instanceof Error && /\(time\)/.test(e.message) && !/시계/.test(e.message));
});

test('still refused after a refresh: shown as signed out, kept on disk, and tried again later', async (t) => {
  const f = await fakeOpenAI(t);
  await signIn(f);
  let shift = 0;
  const llm = createLlm({ drivers: [chatgptDriver({ ...f.options, now: () => Date.now() + shift })], now: () => Date.now() + shift });
  const run = () => llm.run({}, { driver: 'chatgpt', system: '', user: 'u', schema: SCHEMA }, { origin: 'https://workspace.axioth.com' });
  const state = async () => { const d = (await llm.describe()).drivers[0]; return [d.ready, d.signedIn, d.reason]; };
  // 일시적인 실패는 로그인의 상태를 바꾸지 않는다.
  for (const status of [429, 403, 500, 503]) {
    f.respond = () => ({ status, body: {} });
    await run();
    assert.deepEqual([await state(), savedSession().rejectedAt], [[true, true, undefined], undefined], String(status));
  }
  f.respond = () => ({ status: 401, body: {} });
  f.seen = [];
  assert.deepEqual((({ status, body }) => [status, body.ok ? undefined : body.error])(await run()), [409, 'signed_out']);
  assert.deepEqual([f.of('/responses').length, f.of('/token').length], [2, 1]);
  assert.deepEqual(await state(), [false, false, 'signed_out'], '바로 다음 목록부터 그렇게 보인다');
  assert.match((await llm.describe()).drivers[0].detail ?? assert.fail(), /거절했습니다.*axioth llm login chatgpt/);
  await run(); await run();
  assert.equal(f.of('/responses').length, 2, '그동안은 다시 부르지 않는다');
  assert.ok(f.live.has(savedSession().refreshToken), '토큰은 지우지 않는다');
  // 다른 프로세스가 그 사이 바꾼 토큰에는 옛 토큰의 거절을 적지 않는다.
  const kept = readFileSync(FILE, 'utf8');
  await chatgptAuth(f.options).rejected('an-older-token', false);
  assert.equal(readFileSync(FILE, 'utf8'), kept);
  // 10분 뒤 다시 써 보고, 되면 표시를 지운다.
  shift = 11 * 60_000;
  f.respond = () => ({ body: sse(completed('{"title":"ok"}')) });
  assert.deepEqual(await state(), [true, true, undefined]);
  assert.equal((await run()).status, 200);
  assert.equal(savedSession().rejectedAt, undefined);
  // 거절된 로그인 위에는 로그아웃하지 않고 바로 다시 로그인할 수 있다. 옛것은 해지한다.
  shift = 0;
  f.respond = () => ({ status: 401, body: {} });
  await run();
  const old = savedSession().refreshToken;
  t.mock.method(console, 'log', () => {});
  assert.equal(await llmCommand(['login', 'chatgpt'], { auth: chatgptAuth(f.options), open: f.browser() }), 0);
  assert.deepEqual([f.of('/revoke').map((r) => r.form.token), savedSession().rejectedAt], [[old], undefined]);
});

test('a huge answer without line breaks does not hold the server up', { timeout: 60_000 }, async () => {
  const MB = 1024 * 1024;
  // 조각(64KB)마다 드는 일이 앞에 쌓인 길이에 따라 늘지 않아야 한다. 고치기 전에는 여기서 30MB에 6~14초가 걸렸다.
  const reply = (text: string) => { const b = Buffer.from(text); return new Response(new ReadableStream({ start(c) { for (let i = 0; i < b.length; i += 65536) c.enqueue(b.subarray(i, i + 65536)); c.close(); } })); };
  const timed = async (text: string) => { const r = reply(text), t = performance.now(); const e = await readStream(r).catch((error: unknown) => { assert.ok(error instanceof LlmError); return error; }); return { e, ms: performance.now() - t }; };
  for (const text of ['a'.repeat(30 * MB), `data: "${'a'.repeat(30 * MB)}"\n\n`, 'data: a\n'.repeat(2 * MB)]) {
    const { e, ms } = await timed(text);
    assert.ok(e instanceof LlmError);
    assert.deepEqual([e.code, e.extra?.detail], ['bad_output', 'too_large']);
    assert.ok(ms < 2000, `${ms}ms`);
  }
  // 상한 안의 큰 사건은 여러 조각에 걸쳐도 그대로 읽는다.
  const answer = `{"title":"${'한'.repeat(300_000)}"}`;
  const output = async (text: string) => {
    const result = await timed(sse(completed(text)));
    assert.ok(!(result.e instanceof LlmError));
    return { text: result.e.text, ms: result.ms };
  };
  assert.equal((await output(answer)).text, answer);
  // 줄바꿈이 많은 답: 울타리를 벗기는 일이 되짚지 않는다.
  const blank = '```json\n' + '\n'.repeat(2500) + 'x';
  const many = await output(blank);
  assert.equal(many.text, blank);
  assert.ok(many.ms < 200, `${many.ms}ms`);
  assert.equal((await output('\n```\r\n{"a":1}\n  ``` \n')).text, '{"a":1}');
});

test('a login file others can read is closed again when read, and said once', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fakeOpenAI(t);
  await signIn(f);
  const said: string[] = [], driver = chatgptDriver({ ...f.options, onLoose: (l) => said.push(l) });
  const mode = () => statSync(FILE).mode & 0o777;
  chmodSync(FILE, 0o644);
  assert.equal((await driver.detect()).signedIn, true);
  assert.equal(mode(), 0o600);
  await driver.detect();
  assert.equal(said.length, 1);
  assert.match(said[0], /권한을 되돌렸습니다\(0600\).*axioth llm logout chatgpt/);
  noSecrets(f, said[0]);
  chmodSync(FILE, 0o640);
  await ask(driver);
  assert.deepEqual([mode(), said.length], [0o600, 2]);
  // 깨진 파일에도 토큰이 남아 있을 수 있다.
  writeFileSync(FILE, '{"broken'); chmodSync(FILE, 0o644);
  await assert.rejects(readChatgpt(), /다시 로그인/);
  assert.equal(mode(), 0o600);
  // axioth llm과 떠 있는 axioth serve가 터미널에 말한다.
  rmSync(FILE); await signIn(f);
  let screen = '';
  t.mock.method(console, 'log', () => {}); t.mock.method(console, 'error', (l: string) => { screen += l; });
  chmodSync(FILE, 0o644);
  await llmCommand(['login', 'chatgpt'], { auth: chatgptAuth(f.options), open: f.browser() });
  assert.match(screen, /권한을 되돌렸습니다/);
  const logs: string[] = [], NONE = { codex: '/nonexistent/codex', 'claude-code': '/nonexistent/claude' };
  const events: ServerEvent[] = [], s = await startServer({ root: sandbox(t).project, port: 0, notify: (e) => events.push(e), log: (l: string) => logs.push(l), llm: { commands: NONE, chatgpt: f.options, endpoints: { ollama: 'http://127.0.0.1:9' } } });
  t.after(() => s.close());
  chmodSync(FILE, 0o644);
  const origin = 'https://workspace.axioth.com';
  const call = async (port: number, method: string, path: string, { token, body }: CallOptions = {}) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: typeof body === 'object' ? JSON.stringify(body) : body }); const text = await r.text(); return { status: r.status, text, json: JSON.parse(text) }; };
  const pairing = await pagePair({ call, origin, port: s.port, scopes: ['llm:run'], codes: () => events.findLast((e) => e.type === 'code')?.code });
  assert.ok('token' in pairing);
  const { token } = pairing;
  const listed = await call(s.port, 'GET', '/v1/llm', { token });
  assert.ok(logs.some((l) => /권한을 되돌렸습니다/.test(l)));
  assert.ok(!listed.text.includes('권한을'), '페이지에는 말하지 않는다');
});

test('the addresses are fixed in the code', () => {
  for (const url of Object.values(CHATGPT_ENDPOINTS)) assert.match(url, /^https:\/\/(auth|api)\.openai\.com\//);
});
