// 기억된 브라우저(ADR 0037)를 진짜 Chromium에서 본다: IndexedDB, 꺼낼 수 없는 키, CORS, 여러 탭. 페이지는 @axioth/core/pairing의 파일을 그대로 불러 쓴다.
// Chromium이 없으면 건너뛴다. CI(러너에 Chrome이 깔려 있다)에서는 건너뛰지 않고 실패한다.
import './helpers/guard.mjs';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createMemories } from '../src/serve/remember.mjs';
import { chromium, findChromium } from './helpers/chromium.mjs';
import { SCHEMA, configFolder, impostor, send, serve } from './helpers/remember.mjs';

const file = findChromium(), required = process.env.CI === 'true';
const CORE = readFileSync(fileURLToPath(new URL('../../core/src/pairing.mjs', import.meta.url)), 'utf8');

/** 화면 노릇을 할 페이지. 그 출처를 돌려준다. */
async function site(t: TestContext) {
  const server = createServer((req, res) => {
    if (req.url === '/pairing.mjs') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(CORE);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>page</title><script type="module">import * as core from "/pairing.mjs"; window.core = core;</script>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

// 아래 함수들은 페이지 안에서 돈다.
declare const window: Window & {
  core: typeof import('@axioth/core/pairing');
  typed: Promise<string>;
  type: (code: string) => void;
  asked?: boolean;
  session: Awaited<ReturnType<typeof window.core.pairWithLocal>>;
};
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof chromium>>['open']>>;
const pairPage = async (port: number) => {
  window.typed = new Promise((r) => { window.type = r; });
  const s = await window.core.pairWithLocal({ port, scopes: ['llm:run'], remember: true, readCode: () => { window.asked = true; return window.typed; } });
  window.session = s;
  return { scopes: s.scopes, remembered: s.remembered, problem: s.rememberProblem, token: s.token };
};
const reconnectPage = (port?: number) => window.core.reconnectLocal(port ? { port } : {}).then((s) => { window.session = s; return { scopes: s.scopes, token: s.token }; }, (e) => ({ reason: e.reason ?? String(e) }));
const askPage = async (schema: typeof SCHEMA) => { const r = await window.session.fetch('/v1/llm/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ driver: 'echo', system: 's', user: 'PROMPT', schema }) }); return [r.status, (await r.json()).data ?? null]; };
const storagePage = async () => {
  const db = await new Promise<IDBDatabase>((r) => { const q = indexedDB.open('axioth-remember'); q.onsuccess = () => r(q.result); });
  const all = await new Promise<{ keys: { privateKey: CryptoKey } }[]>((r) => { const q = db.transaction('memories').objectStore('memories').getAll(); q.onsuccess = () => r(q.result); });
  db.close();
  const exported = await Promise.all(all.flatMap((m) => (['jwk', 'pkcs8', 'raw'] as const).map((f) => crypto.subtle.exportKey(f, m.keys.privateKey).then(() => 'exported', () => 'refused'))));
  return { count: all.length, extractable: all.map((m) => m.keys.privateKey.extractable), exported, text: JSON.stringify([all, { ...localStorage }, { ...sessionStorage }, document.cookie]), databases: (await indexedDB.databases()).map((d) => d.name) };
};

test('in a real Chromium: pair, reload, new tab, restart, an impostor on the port, forgotten at the terminal, forgotten by the page', { skip: file || required ? false : 'Chromium이 없다(AXIOTH_TEST_CHROME으로 경로를 준다)', timeout: 90_000 }, async (t) => {
  assert.ok(file, 'Chromium이 있어야 한다');
  configFolder(t);
  const origin = await site(t), chrome = await chromium(t, file);
  let s = await serve(t, { origins: [origin] });
  const { port } = s, tab = await chrome.open(origin);
  const tokens: string[] = [];
  const pair = async (page: Page) => {
    const events = s.events.length, done = page.run(pairPage, port);
    while (!(await page.run(() => window.asked === true))) await new Promise((r) => setTimeout(r, 25));
    const code = s.events.slice(events).find((e) => e.type === 'code');
    assert.ok(code);
    assert.equal(code.remember, true);
    await page.run((c: string) => window.type(c), code.code);
    const r = await done;
    tokens.push(r.token);
    return r;
  };
  const back = async (page: Page) => { const r = await page.run(reconnectPage); assert.ok('scopes' in r, JSON.stringify(r)); assert.deepEqual(r.scopes, ['llm:run'], JSON.stringify(r)); tokens.push(r.token); assert.deepEqual(await page.run(askPage, SCHEMA), [200, { title: 'echo' }]); };

  assert.deepEqual(await tab.run(reconnectPage), { reason: 'none' });
  const paired = await pair(tab);
  assert.deepEqual([paired.scopes, paired.problem, Boolean(paired.remembered)], [['llm:run'], null, true]);
  assert.deepEqual(await tab.run(askPage, SCHEMA), [200, { title: 'echo' }]);
  // 새로 고침.
  await tab.reload();
  assert.equal(await tab.run(() => window.session === undefined), true);
  await back(tab);
  // 새 탭. 두 탭이 함께 다시 연결해도 둘 다 된다.
  const other = await chrome.open(origin);
  await Promise.all([back(other), back(tab)]);
  // 브라우저에 남은 것: 토큰도, 꺼낼 수 있는 키도 없다.
  const left = await tab.run(storagePage);
  assert.deepEqual([left.count, left.extractable, [...new Set(left.exported)], left.databases], [1, [false], ['refused'], ['axioth-remember']]);
  for (const token of tokens) assert.ok(!left.text.includes(token));
  // 프로그램을 다시 띄운다. 전의 토큰은 죽고, 기억으로 다시 연결된다.
  await s.close();
  s = await serve(t, { origins: [origin], port });
  assert.equal((await tab.run(askPage, SCHEMA))[0], 401);
  await back(tab);
  await s.close();

  // 같은 포트에 다른 프로그램이 앉았다: 페이지가 그만두고, 서명도 토큰도 글도 주지 않는다.
  const fake = await impostor(t, () => ({ status: 200, json: { request: 'r'.repeat(22), server: 's'.repeat(43), version: 'axioth-remember/1', proof: 'A'.repeat(86), token: 't'.repeat(43) } }), port);
  assert.deepEqual(await other.run(reconnectPage), { reason: 'server' });
  assert.deepEqual(fake.got.map((x) => [x.path, x.authorization]), [['/v1/remember', undefined]]);
  await fake.close();
  // 진짜가 다른 포트에 있고 가짜가 넘겨주기만 해도 같다.
  s = await serve(t, { origins: [origin] });
  const relay = await impostor(t, (path, body) => send(s.port, 'POST', path, { headers: { origin }, body: JSON.stringify(body) }), port);
  assert.deepEqual(await other.run(reconnectPage), { reason: 'server' });
  assert.equal(relay.got.length, 1);
  await relay.close(); await s.close();

  // 터미널에서 끊는다: 연결된 탭도 바로 끊기고, 다시 연결되지 않는다.
  s = await serve(t, { origins: [origin], port });
  await back(tab);
  await createMemories().forget();
  assert.equal((await tab.run(askPage, SCHEMA))[0], 401);
  assert.deepEqual([await tab.run(reconnectPage), await other.run(reconnectPage)], [{ reason: 'forgotten' }, { reason: 'forgotten' }]);
  // 코드로 다시 짝지은 뒤, 이번에는 페이지가 잊는다.
  await other.reload();
  await pair(other);
  assert.deepEqual(await tab.run(() => window.core.forgetLocal()), { program: true });
  assert.deepEqual([await other.run(reconnectPage), (await other.run(askPage, SCHEMA))[0], (await createMemories().list()).length], [{ reason: 'none' }, 401, 0]);
});
