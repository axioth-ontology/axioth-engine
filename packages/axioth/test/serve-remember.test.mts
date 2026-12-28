// 허락한 브라우저의 AI 연결을 30일 기억하기(ADR 0037). 페이지 쪽은 공개 함수(@axioth/core/pairing) 그대로다. 진짜 AI는 부르지 않는다.
// 진짜 브라우저(IndexedDB, 꺼낼 수 없는 키)로 보는 것은 serve-remember.chromium.test.mjs에 있다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PairingError, REMEMBER_DAYS, REMEMBER_VERSION, forgetLocal, pairWithLocal, reconnectLocal, rememberedLocal, reconnectTranscript } from '@axioth/core/pairing';
import { type BrowserMemory, REMEMBER, browserLabel, createMemories, newMemoryId, newProgramKey, signText, verifyText } from '../src/serve/remember.mjs';
import { type GateEvent, type Session, RECONNECT, gatekeeper } from '../src/serve/security.mjs';
import { ask, browser, configFolder, impostor, send, serve } from './helpers/remember.mjs';
import { sandbox } from './helpers/loads.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const PAGE = 'http://127.0.0.1:3178', OTHER = 'http://127.0.0.1:3179', DAY = 24 * 3600_000;
const posix = process.platform !== 'win32';
const reason = (want: string) => (e: unknown) => { assert.ok(e instanceof PairingError, String(e)); assert.equal(e.reason, want); return true; };
type Browser = ReturnType<typeof browser>;
function stored(b: Browser) {
  const record = b.kept.get('');
  assert.ok(record?.memory);
  return record;
}
const pair = (s: Awaited<ReturnType<typeof serve>>, b: Browser, options: Partial<NonNullable<Parameters<typeof pairWithLocal>[0]>> = {}) => pairWithLocal({ port: s.port, scopes: ['llm:run'], remember: true, readCode: () => s.code(), ...b.options, ...options });
const fileOf = (dir: string) => join(dir, 'remembered.json');
const saved = (dir: string): BrowserMemory[] => JSON.parse(readFileSync(fileOf(dir), 'utf8')).browsers;
const until = async (check: () => boolean | Promise<boolean>, what: string) => { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); } assert.fail(`기다렸지만 되지 않았다: ${what}`); };

test('1, 2, 8: remembering needs the code; the page can then reconnect without it, for llm:run only, and nothing kept on either side opens a connection by itself', async (t) => {
  const dir = configFolder(t), s = await serve(t, { origins: [PAGE, OTHER] }), b = browser(PAGE);
  assert.equal(await rememberedLocal(b.options), null);
  await assert.rejects(reconnectLocal(b.options), reason('none'));
  // 기억은 llm:run에만 있다. 그것 없이 기억해 달라고 하면 부르기 전에 던진다. 서버도 받지 않는다.
  await assert.rejects(pair(s, b, { scopes: ['graph:read'] }), reason('scopes'));
  assert.equal(b.sent.length, 0);
  const key = newProgramKey().publicKey;
  for (const [scopes, k] of [[['graph:read'], key], [['llm:run'], 'x'], [['llm:run'], undefined], [['llm:run'], key.slice(0, -4) + 'AAAA']])
    assert.deepEqual((await send(s.port, 'POST', '/v1/pair', { headers: { origin: PAGE }, body: JSON.stringify({ scopes, client: 'c'.repeat(43), remember: { version: REMEMBER_VERSION, key: k } }) })).json, { error: 'remember' });
  assert.equal(s.events.length, 0);

  // 코드가 틀리면 토큰도 기억도 없다.
  await assert.rejects(pair(s, b, { readCode: () => 'AAAAA-AAAAA' }), reason('code'));
  assert.ok(!existsSync(fileOf(dir)));
  assert.equal(await rememberedLocal(b.options), null);

  // 그래프와 함께 짝지어도 기억되는 것은 llm:run뿐이다.
  const states: object[] = [];
  const first = await pair(s, b, { scopes: ['graph:read', 'llm:run'], readCode: (state) => { states.push(state); return s.code(); } });
  assert.deepEqual([first.scopes, first.rememberProblem, states], [['graph:read', 'llm:run'], null, [{ attemptsLeft: 3, expiresIn: 120, remember: true }]]);
  assert.ok(first.remembered);
  assert.ok(Math.abs(Date.parse(first.remembered.expiresAt) - Date.now() - REMEMBER_DAYS * DAY) < 60_000);
  // 터미널: 기억을 청했다는 것이 코드와 함께, 기억했다는 것이 이름과 함께 나온다.
  const name = saved(dir)[0].id.slice(0, 8);
  const last = s.events.at(-1);
  assert.ok(last?.type === 'paired');
  assert.deepEqual([s.events.findLast((e) => e.type === 'code')?.remember, last.type, last.remembered], [true, 'paired', name]);
  const remembered = await rememberedLocal(b.options);
  assert.ok(remembered);
  assert.deepEqual(Object.keys(remembered), ['port', 'createdAt', 'expiresAt']);

  // 새로 고친 페이지: 저장소만 남았다. 코드 없이 다시 연결되고, AI만 열린다.
  const codes = s.events.filter((e) => e.type === 'code').length;
  const again = await reconnectLocal(b.options);
  assert.deepEqual([again.scopes, (await ask(again)).status, (await again.fetch('/v1/loads')).status], [['llm:run'], 200, 403]);
  assert.equal(s.events.filter((e) => e.type === 'code').length, codes);
  assert.deepEqual({ ...s.events.at(-1), expiresAt: 0 }, { type: 'reconnected', origin: PAGE, scopes: ['llm:run'], expiresAt: 0, name, label: 'Chrome, Linux' });
  const lasts = Date.parse(again.expiresAt) - Date.now();
  assert.ok(lasts > 59 * 60_000 && lasts <= RECONNECT.tokenMinutes * 60_000, String(lasts));
  // 프로젝트, 적재본, DB의 이름은 코드로 짝지은 연결에만 준다.
  assert.deepEqual(Object.keys(await (await again.fetch('/v1/status')).json()), ['name', 'version', 'api', 'remember', 'llm', 'scopes', 'expiresAt']);
  assert.equal((await (await first.fetch('/v1/status')).json()).project, 'project');

  // 브라우저에 남은 것: 토큰이 없고, 비밀 키는 꺼낼 수 없다.
  const record = stored(b);
  assert.deepEqual(Object.keys(record).sort(), ['createdAt', 'expiresAt', 'keys', 'memory', 'port', 'programKey']);
  assert.equal(record.keys.privateKey.extractable, false);
  for (const format of ['jwk', 'pkcs8'] as const) await assert.rejects(crypto.subtle.exportKey(format, record.keys.privateKey));
  // 프로그램에 남은 것: 브라우저의 공개 키뿐이다. 토큰은 파일에도 기록에도 없다. 기한은 써도 늘지 않는다.
  const file = readFileSync(fileOf(dir), 'utf8'), logs = s.logs.join('\n');
  for (const token of [first.token, again.token]) assert.ok(!file.includes(token) && !logs.includes(token));
  assert.equal(saved(dir)[0].expiresAt, Date.parse(first.remembered.expiresAt));
  assert.ok(saved(dir)[0].usedAt >= saved(dir)[0].createdAt);
  // 이 컴퓨터에서 나간 요청에도 코드와 비밀 키는 없다.
  assert.ok(!JSON.stringify(b.sent).includes(saved(dir)[0].privateKey));

  // 다시 짝지으면 옛 기억이 바뀐다(목록에 하나). 사람마다 이름을 달리하면 따로 남는다.
  await pair(s, b);
  assert.equal(saved(dir).length, 1);
  assert.notEqual(saved(dir)[0].id.slice(0, 8), name);
  assert.equal(await rememberedLocal({ ...b.options, account: 'someone' }), null);
  await assert.rejects(reconnectLocal({ ...b.options, account: 'someone' }), reason('none'));
});

test('3: the page does not go on with a program that cannot prove it is the one it paired with', async (t) => {
  configFolder(t);
  const s = await serve(t, { origins: [PAGE] }), b = browser(PAGE);
  await pair(s, b);
  const { port } = s, { memory } = stored(b);
  // 진짜가 다른 포트에 있고 가짜가 요청을 그대로 넘긴다: 진짜의 서명은 진짜의 주소에 대한 것이라 맞지 않는다.
  const relay = await impostor(t, async (path, body) => send(port, 'POST', path, { headers: { origin: PAGE }, body: JSON.stringify(body) }));
  await assert.rejects(reconnectLocal({ ...b.options, port: relay.port }), reason('server'));
  assert.deepEqual(relay.got.map((x) => x.path), ['/v1/remember']);
  // 짝지은 바로 그 포트를 다른 프로그램이 잡았다. 전에 엿본 서명을 다시 내거나, 제 키로 서명하거나, 아무거나 준다.
  const old = (await send(port, 'POST', '/v1/remember', { headers: { origin: PAGE }, body: JSON.stringify({ memory, client: 'c'.repeat(43), version: REMEMBER_VERSION }) })).json;
  await s.close();
  const mine = newProgramKey(), authority = `127.0.0.1:${port}`;
  const answers = [
    () => old,
    (body: unknown) => { assert.ok(body && typeof body === 'object' && 'memory' in body && typeof body.memory === 'string' && 'client' in body && typeof body.client === 'string'); const r = { request: 'r'.repeat(22), server: 's'.repeat(43), version: REMEMBER_VERSION }; return { ...r, proof: signText(mine.privateKey, 'program\n' + reconnectTranscript({ origin: PAGE, authority, memory: body.memory, client: body.client, ...r })) }; },
    () => ({ request: 'r'.repeat(22), server: 's'.repeat(43), version: REMEMBER_VERSION, token: 't'.repeat(43) }),
  ];
  for (const answer of answers) {
    const fake = await impostor(t, (path, body) => ({ status: 200, json: path === '/v1/remember' ? answer(body) : { token: 't'.repeat(43), proof: 'p'.repeat(86) } }), port);
    await assert.rejects(reconnectLocal(b.options), reason('server'));
    // 페이지의 서명도, 토큰도, 글도 가짜에게 가지 않는다.
    assert.deepEqual(fake.got.map((x) => [x.path, x.authorization]), [['/v1/remember', undefined]]);
    await fake.close();
  }
  // 첫 서명은 진짜였는데 토큰에 서명이 없으면 그것도 버린다.
  const real = await serve(t, { origins: [PAGE], port });
  const swapped = { ...b.options, fetch: async (...[url, init = {}]: Parameters<typeof b.options.fetch>) => { const r = await b.options.fetch(url, init); return String(url).endsWith('/token') ? Response.json({ ...(await r.json()), token: 'x'.repeat(43) }, { status: r.status }) : r; } };
  await assert.rejects(reconnectLocal(swapped), reason('server'));
  assert.equal((await ask(await reconnectLocal(b.options))).status, 200);
  assert.ok(real.events.length);
});

test('4: replays, other origins, forged proofs, expiry, revocation, a clock set back, two tabs at once, and the limits', async (t) => {
  const dir = configFolder(t);
  let clock = Date.now();
  const s = await serve(t, { origins: [PAGE, OTHER], now: () => clock }), b = browser(PAGE);
  await pair(s, b);
  const { memory } = stored(b), post = (path: string, body: unknown, origin = PAGE) => send(s.port, 'POST', path, { headers: { origin }, body: JSON.stringify(body) });
  // 다시 쓰기: 통한 서명을 그대로 다시 내면 일회용 값이 없다. 새 일회용 값에도 맞지 않는다.
  await reconnectLocal(b.options);
  const used = b.sent.at(-1)?.body;
  assert.ok(used);
  assert.equal((await post('/v1/remember/token', used)).status, 404);
  const hello = (origin = PAGE, id = memory) => post('/v1/remember', { memory: id, client: 'c'.repeat(43), version: REMEMBER_VERSION }, origin);
  const fresh = (await hello()).json;
  assert.ok(fresh);
  assert.deepEqual((await post('/v1/remember/token', { request: fresh.request, proof: used.proof })).json, { error: 'proof' });
  // 틀린 서명 한 번이면 그 일회용 값은 끝이다.
  assert.equal((await post('/v1/remember/token', { request: fresh.request, proof: used.proof })).status, 404);
  // 다른 출처: 있는지도 알려 주지 않는다. 모르는 이름과 답이 같다. 다른 출처가 일회용 값을 가로채도 쓰지 못한다.
  assert.deepEqual([(await hello(OTHER)).json, (await hello(OTHER, 'f'.repeat(32))).json, (await hello(OTHER, '__proto__')).json], [{ error: 'unknown' }, { error: 'unknown' }, { error: 'unknown' }]);
  const held = (await hello()).json;
  assert.ok(held);
  assert.equal((await post('/v1/remember/token', { request: held.request, proof: used.proof }, OTHER)).status, 404);
  assert.equal((await send(s.port, 'POST', '/v1/remember', { body: JSON.stringify({ memory, client: 'c'.repeat(43), version: REMEMBER_VERSION }) })).status, 403);
  assert.equal((await hello('https://evil.example')).status, 403);
  // 일회용 값은 30초 산다.
  clock += RECONNECT.seconds * 1000 + 1;
  assert.equal((await post('/v1/remember/token', { request: held.request, proof: used.proof })).status, 404);

  // 두 탭이 함께 다시 연결한다: 둘 다 되고 서로를 끊지 않는다.
  clock += 61_000;
  const tabs = await Promise.all([reconnectLocal(b.options), reconnectLocal(b.options), reconnectLocal(b.options)]);
  assert.equal(new Set(tabs.map((x) => x.token)).size, 3);
  for (const tab of tabs) assert.equal((await tab.fetch('/v1/llm')).status, 200);
  // 횟수: 한 출처가 1분에 여섯 번. 짝짓기의 횟수와 따로 센다.
  for (let i = 3; i < RECONNECT.perMinute; i++) await reconnectLocal(b.options);
  await assert.rejects(reconnectLocal(b.options), (e) => e instanceof PairingError && reason('refused')(e) && e.status === 429 && e.error === 'too_many');
  assert.equal((await post('/v1/pair', { scopes: ['llm:run'], client: 'c'.repeat(43) })).status, 202);
  assert.equal((await hello(OTHER)).status, 404);

  // 시계: 조금 뒤로 간 것은 괜찮다. 많이 뒤로 가면 다시 연결도, 이미 받은 토큰도 통하지 않는다. 돌아오면 통한다.
  clock += 61_000;
  const session = await reconnectLocal(b.options);
  clock -= REMEMBER.skewMs - 1000;
  assert.equal((await session.fetch('/v1/llm')).status, 200);
  clock -= 3600_000;
  assert.equal((await session.fetch('/v1/llm')).status, 401);
  await assert.rejects(reconnectLocal(b.options), reason('forgotten'));
  clock += 3600_000 + REMEMBER.skewMs;
  await reconnectLocal(b.options);
  // 30일: 그동안 계속 써도 늘지 않는다.
  clock = saved(dir)[0].expiresAt - 10 * 60_000;
  const last = await reconnectLocal(b.options);
  assert.ok(Date.parse(last.expiresAt) <= saved(dir)[0].expiresAt, '토큰이 기억보다 오래 살지 않는다');
  assert.equal((await last.fetch('/v1/llm')).status, 200);
  clock = saved(dir)[0].expiresAt;
  assert.equal((await last.fetch('/v1/llm')).status, 401);
  await assert.rejects(reconnectLocal(b.options), reason('forgotten'));
  // 페이지도 제 시계로 센다: 지났으면 부르지 않는다.
  stored(b).expiresAt = Date.now() - 1;
  const before = b.sent.length;
  assert.equal(await rememberedLocal(b.options), null);
  await assert.rejects(reconnectLocal(b.options), reason('none'));
  assert.equal(b.sent.length, before);
});

test('4: a memory forgotten between the two steps gives no token, and reconnecting often does not push out a paired connection', async (t) => {
  configFolder(t);
  let clock = Date.now();
  const memories = createMemories({ now: () => clock }), ended: Session[] = [], events: GateEvent[] = [];
  const gate = gatekeeper({ origins: [PAGE], port: 20001, now: () => clock, memories, onEnd: (x) => ended.push(x), notify: (e) => events.push(e) });
  const page = newProgramKey();
  const remember = () => memories.add({ id: newMemoryId(), origin: PAGE, pageKey: page.publicKey, privateKey: newProgramKey().privateKey, label: 'Chrome' });
  const start = async (m: { id: string }) => { const client = 'c'.repeat(43), r = await gate.startReconnect(PAGE, { memory: m.id, client, version: REMEMBER_VERSION }); assert.ok(r.body.request && r.body.server); return { request: r.body.request, proof: signText(page.privateKey, 'page\n' + reconnectTranscript({ origin: PAGE, authority: '127.0.0.1:20001', memory: m.id, client, ...r.body })) }; };
  let m = await remember();
  const half = await start(m);
  await memories.forget([m.id]);
  assert.deepEqual(await gate.finishReconnect(PAGE, half), { status: 404, body: { error: 'unknown' } });
  // 같은 서명을 동시에 두 번 내면 하나만 된다.
  m = await remember();
  const twice = await start(m);
  assert.deepEqual((await Promise.all([gate.finishReconnect(PAGE, twice), gate.finishReconnect(PAGE, twice)])).map((r) => r.status).sort(), [200, 404]);
  const auth = [];
  for (let i = 0; i < RECONNECT.sessions + 2; i++) { clock += 20_000; const r = await gate.finishReconnect(PAGE, await start(m)); auth.push('Bearer ' + r.body.token); }
  assert.equal(gate.counts().sessions, RECONNECT.sessions);
  assert.deepEqual([await gate.live(PAGE, auth[0]), (await gate.live(PAGE, auth.at(-1)))?.scopes], [null, ['llm:run']]);
  // 한도 때문에 밀려난 세 세션도 실행 중인 로그인과 함께 끝낸다.
  assert.equal(ended.length, 3);
  ended.length = 0;
  // 요청이 없어도 끊은 것이 끝나고, 한 번만 알린다.
  await memories.forget();
  await Promise.all([gate.checkMemories(), gate.checkMemories()]);
  assert.deepEqual([gate.counts().sessions, ended.length, events.filter((e) => e.type === 'forgotten').length], [0, RECONNECT.sessions, 1]);
  // 기억된 브라우저의 수에도 끝이 있다: 가장 오래 쓰지 않은 것이 나간다.
  const ids = [];
  for (let i = 0; i < REMEMBER.max + 1; i++) { clock += 1000; ids.push((await memories.add({ id: newMemoryId(), origin: PAGE, pageKey: newProgramKey().publicKey, privateKey: newProgramKey().privateKey, label: 'x' })).id); }
  assert.deepEqual((await memories.list()).map((x) => x.id), ids.slice(1).reverse());
});

test('5: kept across a restart; the file is mine alone, is closed again when opened up, and a broken one means nothing is remembered', async (t) => {
  const dir = configFolder(t), file = fileOf(dir), b = browser(PAGE);
  let s = await serve(t, { origins: [PAGE] });
  await pair(s, b);
  const { port } = s;
  await s.close();
  s = await serve(t, { origins: [PAGE], port });
  assert.equal(await s.remembered(), 1);
  assert.equal((await ask(await reconnectLocal(b.options))).status, 200);
  // 다른 포트에 뜬 같은 프로그램에도 된다(포트를 주면).
  const moved = await serve(t, { origins: [PAGE] });
  assert.equal((await ask(await reconnectLocal({ ...b.options, port: moved.port }))).status, 200);
  if (posix) {
    assert.deepEqual([statSync(file).mode & 0o777, statSync(dir).mode & 0o777], [0o600, 0o700]);
    chmodSync(file, 0o644); chmodSync(dir, 0o777);
    const session = await reconnectLocal(b.options);
    assert.deepEqual([statSync(file).mode & 0o777, statSync(dir).mode & 0o777], [0o600, 0o700]);
    assert.equal(s.logs.filter((l) => /권한을 되돌렸습니다/.test(l)).length, 1);
    assert.equal((await session.fetch('/v1/llm')).status, 200);
  }
  // 깨진 파일, 고쳐진 줄: 기억이 없는 것으로 보고 계속 돈다. 다시 짝지으면 새로 만든다.
  const [good] = saved(dir);
  const bad = ['{ broken', '', '[]', 'null', '"x"', '{"browsers":{}}', ...[{ expiresAt: good.expiresAt + 400 * DAY }, { id: '../x' }, { origin: 5 }, { usedAt: 'x' }, { privateKey: null }, { label: '\x1b[2J' }, { origin: 'http://a\x1b[2J' }].map((x) => JSON.stringify({ version: 1, browsers: [null, 5, { ...good, ...x }] }))];
  for (const text of bad) {
    writeFileSync(file, text, { mode: 0o600 });
    const r = await send(s.port, 'POST', '/v1/remember', { headers: { origin: 'https://studio.axioth.com' }, body: JSON.stringify({ memory: good.id, client: 'c'.repeat(43), version: REMEMBER_VERSION }) });
    assert.ok([404, 429].includes(r.status), text);
    assert.deepEqual(await createMemories().list(), [], text);
  }
  // 줄은 멀쩡한데 비밀 키가 깨졌다: 없는 기억과 같은 답이다.
  writeFileSync(file, JSON.stringify({ version: 1, browsers: [{ ...good, privateKey: 'AAAA' }] }), { mode: 0o600 });
  const spoiled = await serve(t, { origins: [PAGE] });
  await assert.rejects(reconnectLocal({ ...b.options, port: spoiled.port }), reason('forgotten'));
  writeFileSync(file, '{ broken SECRET', { mode: 0o600 });
  await createMemories({ onNotice: (line) => assert.ok(!line.includes('SECRET')) }).list();
  assert.equal((await pair(s, b)).rememberProblem, null);
  assert.equal(saved(dir).length, 1);
});

test('5: many programs changing the file at once lose nothing', { timeout: 60_000 }, async (t) => {
  const dir = configFolder(t);
  const script = `const { createMemories, newMemoryId, newProgramKey } = await import(${JSON.stringify(new URL('../src/serve/remember.mjs', import.meta.url).href)});
    const m = createMemories(), kept = [];
    for (let i = 0; i < 4; i++) { const k = newProgramKey(); const r = await m.add({ id: newMemoryId(), origin: 'https://a.example', pageKey: k.publicKey, privateKey: k.privateKey, label: 'x' }); await m.use(r.id, r.origin); if (i % 2) await m.forget([r.id]); else kept.push(r.id); }
    console.log(JSON.stringify(kept));`;
  const kept = (await Promise.all(Array.from({ length: 5 }, () => new Promise<string[]>((resolve, reject) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: dir, env: { ...process.env, AXIOTH_CONFIG_DIR: dir }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('exit', (code) => (code ? reject(new Error(String(code))) : resolve(JSON.parse(out))));
  })))).flat();
  assert.deepEqual(saved(dir).map((x) => x.id).sort(), kept.sort());
  assert.equal(kept.length, 10);
});

test('6: without --llm a remembered browser gets nothing', async (t) => {
  const dir = configFolder(t), b = browser(PAGE);
  const on = await serve(t, { origins: [PAGE] });
  await pair(on, b);
  const { port } = on;
  await on.close();
  const off = await serve(t, { origins: [PAGE], port, llm: false });
  await assert.rejects(reconnectLocal(b.options), reason('llm'));
  assert.equal((await (await b.options.fetch(`http://127.0.0.1:${port}/v1/status`)).json()).remember, undefined);
  assert.equal(off.events.length, 0);
  // 기억은 남는다: 다시 켜면 된다.
  assert.equal(saved(dir).length, 1);
});

test('7: forgetting at the terminal cuts a running serve at once, the run included; the page can forget by itself', async (t) => {
  const dir = configFolder(t);
  let aborted = 0;
  const slow = { id: 'slow', label: 'slow', kind: 'test' as const, detect: async () => ({ installed: true, signedIn: true, models: [], defaultModel: null }),
    run: ({ signal }: { signal: AbortSignal }) => new Promise<never>((_, reject) => { signal.addEventListener('abort', () => { aborted++; reject(new Error('stop')); }, { once: true }); }) };
  const s = await serve(t, { origins: [PAGE], llm: { echo: true, drivers: [slow] } }), b = browser(PAGE);
  const { env, project } = sandbox(t);
  const cli = (...args: string[]) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const c = spawn(process.execPath, [bin, 'llm', 'browsers', ...args], { cwd: project, env: { ...env, AXIOTH_CONFIG_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => resolve({ code, out, err }));
  });
  assert.match((await cli()).out, /기억된 브라우저가 없습니다/);
  const paired = await pair(s, b), again = await reconnectLocal(b.options);
  const list = await cli(), name = saved(dir)[0].id.slice(0, 8);
  assert.match(list.out, new RegExp(`^${name}  http://127\\.0\\.0\\.1:3178  Chrome, Linux\\n +기억한 때 .+, 마지막 연결 .+까지`));
  assert.ok(!list.out.includes(saved(dir)[0].privateKey) && !list.out.includes(saved(dir)[0].pageKey));
  // 틀린 이름은 아무것도 지우지 않는다.
  for (const args of [['forget'], ['forget', 'zzzzzzzz'], ['forget', name.slice(0, 2)], ['forget', name, '--all'], ['drop']]) assert.equal((await cli(...args)).code, 1, args.join(' '));
  assert.equal(saved(dir).length, 1);
  // 도는 실행이 있는 채로 끊는다. 요청이 더 오지 않아도 실행이 멈춘다.
  const running = ask(again, { driver: 'slow' });
  await until(async () => (await (await paired.fetch('/v1/llm')).json()).limits.busy, '실행이 돈다');
  assert.equal((await cli('forget', name)).code, 0);
  for (const session of [again, paired]) assert.equal((await session.fetch('/v1/llm')).status, 401);
  assert.equal((await (await running).json()).error, 'cancelled');
  assert.equal(aborted, 1);
  await assert.rejects(reconnectLocal(b.options), reason('forgotten'));
  assert.deepEqual(s.events.filter((e) => e.type === 'forgotten'), [{ type: 'forgotten', origin: PAGE, name }]);

  // 페이지가 스스로 잊는다: 세션이 있으면 그것으로, 없으면 한 번 다시 연결해서. 양쪽에서 지워진다.
  const second = await pair(s, b);
  assert.deepEqual(await forgetLocal({ ...b.options, session: second }), { program: true });
  assert.deepEqual([saved(dir), b.kept.size, (await second.fetch('/v1/llm')).status], [[], 0, 401]);
  await pair(s, b);
  assert.deepEqual(await forgetLocal(b.options), { program: true });
  assert.deepEqual([saved(dir), b.kept.size], [[], 0]);
  // 기억하지 않은 연결로는 지울 것이 없다. 프로그램이 없어도 브라우저의 것은 지워진다.
  const plain = await pair(s, b, { remember: false });
  assert.deepEqual([plain.remembered, 'rememberProblem' in plain, (await plain.fetch('/v1/remember/forget', { method: 'POST' })).status, b.kept.size], [null, false, 409, 0]);
  await pair(s, b);
  await s.close();
  assert.deepEqual([await forgetLocal(b.options), b.kept.size], [{ program: false }, 0]);
  assert.match((await cli('forget', '--all')).out, /1개를 모두 끊었습니다/);
  assert.deepEqual(saved(dir), []);
});

test('8: the terminal says that remembering was asked, when a browser comes back, and how to end it', async (t) => {
  const { project, env } = sandbox(t), b = browser(PAGE);
  const child = spawn(process.execPath, [bin, 'serve', '--port', String(24000 + Math.floor(Math.random() * 2000)), '--allow-origin', PAGE, '--llm', '--llm-echo'], { cwd: project, env: { ...env, PATH: join(project, 'no-bin'), OLLAMA_HOST: '127.0.0.1:9' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { child.kill('SIGKILL'); });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const seen = async (pattern: RegExp) => { await until(() => pattern.test(out), String(pattern)); const match = out.match(pattern); assert.ok(match); return match; };
  const port = Number((await seen(/axioth serve: http:\/\/127\.0\.0\.1:(\d+)/))[1]);
  const session = await pairWithLocal({ port, scopes: ['llm:run'], remember: true, readCode: async () => (await seen(/코드 {3}(\S+)[\s\S]*기억 {3}이 브라우저를 30일 동안 기억해 달라고 합니다/))[1], ...b.options });
  const [, name] = await seen(/연결됨: .*이 브라우저를 30일 동안 기억합니다\(이름 ([0-9a-f]{8})\)\./);
  const again = await reconnectLocal(b.options);
  await seen(new RegExp(`다시 연결됨: ${PAGE} \\(llm:run\\)\\. 기억된 브라우저 ${name} \\(Chrome, Linux\\)\\. 끊으려면 axioth llm browsers forget ${name}\\n`));
  await forgetLocal({ ...b.options, session: again });
  await seen(new RegExp(`연결을 끊었습니다: ${PAGE}\\. 기억된 브라우저 ${name}`));
  for (const token of [session.token, again.token]) assert.ok(!out.includes(token));
});

test('9: an old page meets a new program, and a new page meets an old program', async (t) => {
  configFolder(t);
  const s = await serve(t, { origins: [PAGE] }), b = browser(PAGE);
  // 옛 화면: 기억을 말하지 않는다. 주고받는 것이 전과 글자까지 같다.
  const old = await pair(s, b, { remember: false });
  assert.deepEqual(b.sent.map((x) => { assert.ok(x.body && x.json); return [Object.keys(x.body), Object.keys(x.json)]; }), [[['scopes', 'client', 'version'], ['request', 'server', 'salt', 'version', 'scopes', 'expiresIn', 'attempts']], [['request', 'proof'], ['token', 'scopes', 'expiresAt', 'proof']]]);
  assert.equal((await ask(old)).status, 200);
  assert.ok(!('remember' in s.events[0]) && !('remembered' in s.events[1]));
  assert.equal(b.kept.size, 0);
  // 새 화면은 토큰 없이도 지원하는지 볼 수 있다.
  assert.equal((await (await b.options.fetch(`http://127.0.0.1:${s.port}/v1/status`)).json()).remember, REMEMBER_VERSION);
  // 옛 프로그램: 모르는 이름은 무시하고 짝짓기만 한다. 기억의 주소는 없는 주소다.
  const without = { ...b.options, fetch: async (...[url, init = {}]: Parameters<typeof b.options.fetch>) => { assert.ok(init.body == null || typeof init.body === 'string'); const body: { remember?: unknown } | null = init.body ? JSON.parse(init.body) : null; if (String(url).includes('/v1/remember')) return Response.json({ error: 'not_found' }, { status: 404 }); if (body) delete body.remember; return b.options.fetch(url, { ...init, ...(body ? { body: JSON.stringify(body) } : {}) }); } };
  const states: (boolean | undefined)[] = [];
  const plain = await pair(s, b, { ...without, readCode: (x) => { states.push(x.remember); return s.code(); } });
  assert.deepEqual([plain.remembered, plain.rememberProblem, states], [null, 'unsupported', [false]]);
  assert.equal((await ask(plain)).status, 200);
  assert.equal(await rememberedLocal(b.options), null);
  await pair(s, b);
  await assert.rejects(reconnectLocal(without), reason('version'));
  // 더 새로운 버전의 기억을 청하는 화면: 기억하지 않을 뿐 짝짓기는 한다.
  const later = await send(s.port, 'POST', '/v1/pair', { headers: { origin: PAGE }, body: JSON.stringify({ scopes: ['llm:run'], client: 'c'.repeat(43), remember: { version: 'axioth-remember/9' } }) });
  assert.ok(later.json);
  assert.deepEqual([later.status, 'remember' in later.json], [202, false]);
});

test('a memory that cannot be kept does not stop the pairing: a browser without storage, a folder that cannot be closed', async (t) => {
  const dir = configFolder(t), s = await serve(t, { origins: [PAGE] }), b = browser(PAGE);
  const broken = { get: async () => { throw new Error('no storage'); }, put: async () => {}, remove: async () => { throw new Error('no storage'); } };
  const one = await pair(s, b, { store: broken });
  assert.deepEqual([one.remembered, one.rememberProblem, (await ask(one)).status], [null, 'storage', 200]);
  assert.ok(!existsSync(fileOf(dir)));
  await assert.rejects(forgetLocal({ ...b.options, store: broken }), reason('storage'));
  // 프로그램이 저장하지 못한다: 파일이 있을 자리에 폴더가 있다.

  mkdirSync(fileOf(dir));
  const two = await pair(s, b);
  assert.deepEqual([two.remembered, two.rememberProblem, (await ask(two)).status], [null, 'program', 200]);
  assert.equal(await rememberedLocal(b.options), null);
});

test('signatures and labels', () => {
  const a = newProgramKey(), sig = signText(a.privateKey, 'x');
  assert.ok(verifyText(a.publicKey, 'x', sig));
  for (const [key, text, s] of [[a.publicKey, 'y', sig], [newProgramKey().publicKey, 'x', sig], [a.publicKey, 'x', 'A'.repeat(86)], [a.publicKey, 'x', undefined], ['bad', 'x', sig], [a.publicKey, 'x', sig + 'A']] as const) assert.equal(verifyText(key, text, s), false);
  assert.deepEqual(['Mozilla/5.0 (Windows NT 10.0) Chrome/160 Safari/537.36 Edg/160', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Version/19 Safari/605', 'Mozilla/5.0 (X11; Linux) Gecko Firefox/150', '\x1b[31mevil', null].map(browserLabel),
    ['Edge, Windows', 'Safari, macOS', 'Firefox, Linux', '알 수 없는 브라우저', '알 수 없는 브라우저']);
});
