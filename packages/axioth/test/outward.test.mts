// 이 컴퓨터 밖으로 나가는 오류 글에 절대 경로가 없는지 본다: axioth serve가 페이지에 주는 답과, MCP가 에이전트에게 주는 답.
// 경로에는 사용자 이름과 폴더 구조가 든다. AXIOTH_TEST_STORE=native면 디스크 저장소로 돈다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pairWithLocal } from '@axioth/core/pairing';
import { startServer } from '../src/commands/serve.mjs';
import { configDir } from '../src/config.mjs';
import { loadDir } from '../src/loads.mjs';
import { localToken } from '../src/mcp/token.mjs';
import { withoutPaths } from '../src/outward.mjs';
import { enginePath } from '../src/store/engine.mjs';
import { INDEX } from '../src/store/native.mjs';
import { makeLoad, sandbox } from './helpers/loads.mjs';

const APP = 'https://workspace.axioth.com';
const E = 'http://e/';
const NATIVE = process.env.AXIOTH_TEST_STORE === 'native';
const MODEL = ':Book a owl:Class .', DATA = ':b1 a :Book .';

/** serve를 띄우고, 짝지은 페이지와 MCP 에이전트가 받는 답을 모두 모은다. */
async function outside(t: import('node:test').TestContext, project: string) {
  const events: { type: string; code?: string }[] = [];
  const s = await startServer({ root: project, port: 0, notify: (e) => events.push(e), log: () => {}, mcpAllowRows: true });
  t.after(() => s.close());
  const at = `http://127.0.0.1:${s.port}`;
  const { token } = await pairWithLocal({
    origin: APP, port: s.port, scopes: ['graph:read'], client: 'test', fetch: (url, init) => fetch(url, { ...init, headers: { ...init?.headers, origin: APP } }),
    readCode: async () => { const code = events.findLast((e) => e.type === 'code')?.code; assert.ok(code); return code; },
  });
  const { token: local } = await localToken();
  const page = async (method: string, path: string, body?: object) => { const r = await fetch(at + path, { method, headers: { origin: APP, authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) }); return { from: path, status: r.status, text: await r.text() }; };
  const tool = async (name: string, args: object = {}) => { const r = await fetch(at + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${local}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }); return { from: name, status: r.status, text: await r.text() }; };
  const query = 'SELECT * WHERE { ?s ?p ?o }', fact = { s: { type: 'uri', value: E + 'b1' }, p: { type: 'uri', value: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' }, o: { type: 'uri', value: E + 'Book' } };
  return async () => [
    await page('GET', '/v1/status'), await page('GET', '/v1/loads'), await page('POST', '/v1/query', { query }), await page('POST', '/v1/query', { query, scope: 'hierarchy' }),
    await page('POST', '/v1/explain', fact), await page('GET', '/v1/model'),
    await tool('axioth_status'), await tool('axioth_describe_model'), await tool('axioth_list_loads'), await tool('axioth_query', { query }), await tool('axioth_get_entity', { iri: E + 'b1' }), await tool('axioth_run_cqs'),
  ];
}
const places = (dir: string) => [dir, tmpdir(), homedir(), configDir(), process.cwd()];
function assertNoPath(answers: Awaited<ReturnType<Awaited<ReturnType<typeof outside>>>>, dir: string) {
  for (const a of answers) for (const path of places(dir)) assert.ok(!a.text.includes(path), `${a.from} ${a.status}: ${a.text}`);
}
const said = (answers: Awaited<ReturnType<Awaited<ReturnType<typeof outside>>>>, from: string) => { const answer = answers.find((a) => a.from === from); assert.ok(answer); return answer.text; };

test('a load whose file is gone is told by the name of the file, not by where it was', async (t) => {
  const { project, dir } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA });
  rmSync(load.files.data);
  rmSync(join(loadDir(load.dir, load.id), INDEX), { recursive: true, force: true });
  const answers = await (await outside(t, project))();
  assertNoPath(answers, dir);
  for (const from of ['/v1/query', '/v1/explain', '/v1/model', 'axioth_query']) assert.match(said(answers, from), /ENOENT.*data\.nq/, from);
});

test('a broken pointer or manifest is told without its place', async (t) => {
  const { project, dir } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA });
  const manifest = join(loadDir(load.dir, load.id), 'manifest.json'), pointer = join(load.dir, 'current.json');
  const ask = await outside(t, project);
  for (const file of [manifest, pointer]) {
    const before = readFileSync(file, 'utf8');
    writeFileSync(file, '{ not json');
    const answers = await ask();
    assertNoPath(answers, dir);
    assert.match(said(answers, '/v1/loads'), new RegExp(`${basename(file)} is not valid JSON`));
    writeFileSync(file, before);
  }
});

test('an engine file that may not be read is told without its place', { skip: !NATIVE ? '디스크 저장소에서만' : process.getuid?.() === 0 ? 'root는 권한에 막히지 않는다' : process.platform === 'win32' ? '권한이 다르다' : false }, async (t) => {
  const { project, dir } = sandbox(t);
  await makeLoad(project, { model: MODEL, data: DATA });
  const engine = enginePath();
  chmodSync(engine, 0o000);
  t.after(() => chmodSync(engine, 0o755));
  const answers = await (await outside(t, project))();
  assertNoPath(answers, dir);
  assert.match(said(answers, '/v1/query'), /EACCES/);
  assert.match(said(answers, 'axioth_query'), /EACCES/);
});

test('what is taken out of an error is the path and nothing else', () => {
  const root = '/srv/teams/my project', home = homedir();
  const out = (text: string) => withoutPaths(text, [root]);
  assert.equal(out("ENOENT: no such file or directory, open '/anywhere/else/data.nq'"), "ENOENT: no such file or directory, open 'data.nq'");
  assert.equal(out("EXDEV: cross-device link not permitted, rename '/a/b/x.tmp' -> '/c/d/x'"), "EXDEV: cross-device link not permitted, rename 'x.tmp' -> 'x'");
  assert.equal(out("EPERM: operation not permitted, open 'C:\\Users\\someone\\data.nq'"), "EPERM: operation not permitted, open 'data.nq'");
  assert.equal(out(`${root}/data/x.nq is broken, see file://${root}/a/b.ttl`), 'x.nq is broken, see b.ttl');
  assert.equal(out(`spawn ${configDir()}/store/engine EACCES`), 'spawn engine EACCES');
  // 집 폴더의 이름은 사용자의 이름이다.
  assert.equal(out(`cwd ${home} and '${home}/'`), "cwd ~ and '~'");
  assert.equal(out(`EACCES: permission denied, scandir '${home}'`), "EACCES: permission denied, scandir '~'");
  // 비슷하게 시작하는 다른 이름과, 질의의 글은 그대로 둔다.
  for (const same of ['/srv/teams/my project-2/x', 'error at 1:20: expected one of /, |, ^ in ?a :p/:q+ ?b', 'Prefix not found: <http://e/a/b> near "/etc"', '2행: \'a, b\' 값이 없습니다']) assert.equal(out(same), same);
});
