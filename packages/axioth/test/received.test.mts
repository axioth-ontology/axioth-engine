// 연결한 프로젝트의 매핑과 모델을 받는 길: 무엇을 믿지 않는가, 받지 못하면 무엇이라고 하는가. 데이터베이스는 쓰지 않는다
// (받은 뒤에 접속에서 멈추는 것이 "받았다"는 뜻이다). 진짜 PostgreSQL에 적재하는 것은 received.pg.test.mjs에 있다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plainPath, withReceived } from '../src/received.mjs';
import { PROJECT, TOKEN, fakeWorkspace } from './helpers/workspace.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const MAPPING = '@prefix rr: <http://www.w3.org/ns/r2rml#> .\n<#A> rr:logicalTable [ rr:tableName "a" ] ; rr:subjectMap [ rr:template "a/{id}" ; rr:class <urn:A> ] .\n';
const ONTOLOGY = '<urn:A> a <http://www.w3.org/2002/07/owl#Class> .\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const item = (path: string, text = MAPPING, kind = 'mapping') => ({ path, kind, sha256: sha(text), size: text.length, text });

/** 연결하고 로그인한 빈 폴더와, 거기서 axioth를 부르는 함수. */
function folder(t: import('node:test').TestContext, url: string, { login = true, link = {} }: { login?: boolean, link?: { project?: string } | null } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'axioth-received-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const project = join(work, 'project'), cfg = join(work, 'cfg'), data = join(work, 'data');
  mkdirSync(join(project, '.axioth'), { recursive: true });
  mkdirSync(cfg, { mode: 0o700 });
  if (link) writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ base: 'https://e.example/', url, project: PROJECT, name: '도서관', dir: '.', ...link }));
  if (login) writeFileSync(join(cfg, 'credentials.json'), JSON.stringify({ [url]: { token: TOKEN } }), { mode: 0o600 });
  const run = (args = ['load'], extra: NodeJS.ProcessEnv = {}) => new Promise<{ status: number | string, stdout: string, stderr: string, lines: string[] }>((done) => {
    // 포트 1에는 아무것도 없다: 매핑을 얻었으면 여기서 "접속하지 못했습니다"로 멈춘다.
    const env = { PATH: process.env.PATH, HOME: work, AXIOTH_CONFIG_DIR: cfg, AXIOTH_DATA_DIR: data, AXIOTH_PG_URL: 'postgres://u:p@127.0.0.1:1/none', ...extra };
    execFile(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', env, timeout: 60000 }, (error, stdout, stderr) => done({ status: error?.code ?? 0, stdout, stderr, lines: stderr.trim().split('\n') }));
  });
  const store = () => join(data, 'projects', readdirSync(join(data, 'projects'))[0]);
  return { work, project, data, run, copy: () => join(store(), 'received.json') };
}
const REACHED = /127\.0\.0\.1:1.*접속하지 못했습니다/;

test('an empty linked folder takes the mapping and the model of its project; nothing is written into the folder', async (t) => {
  const ws = await fakeWorkspace(t);
  ws.put('map/a.ttl', MAPPING, 'mapping');
  ws.put('onto/a.ttl', ONTOLOGY, 'ontology');
  ws.put('data/rows.ttl', '<urn:a> a <urn:A> .', 'data');
  const f = folder(t, ws.url);
  const r = await f.run();
  assert.match(r.stderr, REACHED);
  assert.match(r.stderr, /프로젝트 "도서관"에서 매핑 1개, 모델 1개를 받았습니다: map\/a\.ttl, onto\/a\.ttl/);
  assert.deepEqual(readdirSync(f.project), ['.axioth']);
  assert.deepEqual(readdirSync(join(f.project, '.axioth')), ['project.json']);
  const copy = JSON.parse(readFileSync(f.copy(), 'utf8'));
  assert.deepEqual([copy.project, copy.url, copy.files.map((x: ReturnType<typeof item>) => [x.path, x.kind, x.text])], [PROJECT, ws.url, [['map/a.ttl', 'mapping', MAPPING], ['onto/a.ttl', 'ontology', ONTOLOGY]]]);
  assert.ok(!readFileSync(f.copy(), 'utf8').includes(TOKEN));
  if (process.platform !== 'win32') assert.equal(statSync(f.copy()).mode & 0o077, 0);
  // 다시 받으면 통째로 바뀌고, 무엇이 달라졌는지 말한다. 같으면 말하지 않는다.
  assert.doesNotMatch((await f.run()).stderr, /지난번에 받은 것과 다른/);
  ws.files.delete('onto/a.ttl');
  ws.put('map/a.ttl', MAPPING + '# changed\n', 'mapping');
  assert.match((await f.run()).stderr, /지난번에 받은 것과 다른 파일 2개: map\/a\.ttl, onto\/a\.ttl/);
  assert.equal(JSON.parse(readFileSync(f.copy(), 'utf8')).files.length, 1);
});

test('a mapping in the folder is used as it is; one line says when the project has another', async (t) => {
  const ws = await fakeWorkspace(t);
  ws.put('project/a.ttl', MAPPING, 'mapping');
  const f = folder(t, ws.url);
  writeFileSync(join(f.project, 'a.ttl'), MAPPING.replaceAll('\n', '\r\n'));
  // 경로와 줄바꿈이 달라도 내용이 같으면 같은 것이다.
  const same = await f.run();
  assert.match(same.stderr, REACHED);
  assert.equal(same.lines.length, 1, same.stderr);
  ws.put('project/a.ttl', MAPPING + '# theirs\n', 'mapping');
  ws.put('project/o.ttl', ONTOLOGY, 'ontology');
  const other = await f.run();
  assert.equal(other.lines.length, 2, other.stderr);
  assert.match(other.lines[0], /이 폴더의 파일이 프로젝트 "도서관"의 것과 다릅니다\(폴더: a\.ttl \/ 프로젝트: project\/a\.ttl, project\/o\.ttl\)\. 폴더의 것으로 적재합니다/);
  assert.equal(readFileSync(join(f.project, 'a.ttl'), 'utf8'), MAPPING.replaceAll('\n', '\r\n'));
  assert.deepEqual(readdirSync(f.project).sort(), ['.axioth', 'a.ttl']);
  assert.equal(existsSync(f.copy()), false);
  // 견주지 못해도 적재는 이어진다. 적어 준 매핑은 견주지도 받지도 않는다.
  ws.texts = false;
  const old = await f.run();
  assert.match(old.stderr, REACHED);
  assert.match(old.lines[0], /견주지 못했습니다\. 이 Workspace는 아직 파일의 본문을 주지 않습니다\.$/);
  const before = ws.requests.length;
  assert.match((await f.run(['load', 'a.ttl'])).stderr, REACHED);
  assert.equal(ws.requests.length, before);
});

test('when nothing can be taken, one line says what to do next', async (t) => {
  const ws = await fakeWorkspace(t);
  const says = async (f: ReturnType<typeof folder>, pattern: RegExp, extra?: NodeJS.ProcessEnv, args?: string[]) => {
    const r = await f.run(args, extra);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.lines.length, 1, r.stderr);
    assert.match(r.lines[0], pattern);
    assert.doesNotMatch(r.stderr, new RegExp(TOKEN.slice(4)));
  };
  await says(folder(t, ws.url, { link: null }), /찾지 못했습니다.*axioth connect <프로젝트 주소>/, {}, ['load', '--base', 'https://e.example/']);
  await says(folder(t, ws.url, { login: false }), /로그인하지 않았습니다\. `axioth login`/);
  await says(folder(t, ws.url, { link: { project: '00000000-0000-4000-8000-0000000000bb' } }), /열 수 없습니다\. `axioth link`/);
  await says(folder(t, ws.url, { link: { project: '../../token' } }), /id가 올바르지 않습니다/);
  await says(folder(t, 'http://workspace.example'), /암호화하지 않는 주소/);
  // 환경의 토큰은 연결 파일에만 적힌 주소로 가지 않는다.
  const asked = ws.requests.length;
  await says(folder(t, ws.url, { login: false }), /AXIOTH_TOKEN을 .*보내지 않았습니다.*AXIOTH_URL/, { AXIOTH_TOKEN: TOKEN });
  assert.equal(ws.requests.length, asked);
  await says(folder(t, ws.url), /이 폴더에도 프로젝트에도 매핑\(R2RML\)이 없습니다\. 프로젝트에서 매핑을 만든 뒤 다시 실행하세요: http.*\/projects\//);
  ws.answer = (res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); };
  await says(folder(t, ws.url), /로그인이 끝났습니다\. `axioth login`/);
  await says(folder(t, ws.url), /AXIOTH_TOKEN의 토큰이 통하지 않습니다/, { AXIOTH_TOKEN: TOKEN, AXIOTH_URL: ws.url });
  ws.answer = (res) => { res.writeHead(413, { 'content-type': 'application/json' }); res.end('{"error":"tooLarge"}'); };
  await says(folder(t, ws.url), /크기를 넘습니다/);
  ws.answer = (res) => { res.writeHead(502, { 'content-type': 'text/html' }); res.end('<h1>Bad gateway'); };
  await says(folder(t, ws.url), /주지 못했습니다\(502 error\)\. 잠시 뒤/);
  ws.answer = null;
  ws.texts = false;
  ws.put('map/a.ttl', MAPPING, 'mapping');
  await says(folder(t, ws.url), /아직 파일의 본문을 주지 않습니다\. 프로젝트 화면에서 매핑과 온톨로지를 내려받아/);
  await ws.close();
  await says(folder(t, ws.url), /닿지 못했습니다\. 네트워크를 확인하고/);
});

test('without a network the last copy is used and said; a copy of another project, or a changed one, is not', async (t) => {
  const ws = await fakeWorkspace(t);
  ws.put('map/a.ttl', MAPPING, 'mapping');
  const f = folder(t, ws.url);
  await f.run();
  // 로그인이 끝난 것은 오프라인이 아니다: 볼 수 없게 된 프로젝트의 사본으로 이어 가지 않는다.
  ws.answer = (res) => { res.writeHead(401); res.end('{}'); };
  assert.doesNotMatch((await f.run()).stderr, REACHED);
  await ws.close();
  const r = await f.run();
  assert.match(r.stderr, REACHED);
  assert.match(r.lines[0], /닿지 못해, \d{4}-\d\d-\d\dT[\d:.]+Z에 받아 둔 프로젝트의 파일을 씁니다/);
  const kept = readFileSync(f.copy(), 'utf8');
  writeFileSync(f.copy(), kept.replace('rr:tableName \\"a\\"', 'rr:sqlQuery \\"SELECT 1\\"'));
  assert.match((await f.run()).stderr, /닿지 못했습니다/);
  writeFileSync(f.copy(), kept);
  const link = join(f.project, '.axioth', 'project.json');
  writeFileSync(link, readFileSync(link, 'utf8').replace(PROJECT, PROJECT.replace(/aa$/, 'ab')));
  assert.match((await f.run()).stderr, /닿지 못했습니다/);
});

test('what the server answers is not trusted: paths, hashes, sizes, and the place of the copy', async (t) => {
  const ws = await fakeWorkspace(t);
  let files: unknown;
  ws.answer = (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ for: 'load', files })); };
  const f = folder(t, ws.url);
  const refused = async (list: unknown, pattern: RegExp) => {
    files = list;
    const r = await f.run();
    assert.equal(r.status, 1);
    assert.equal(r.lines.length, 1, r.stderr);
    assert.match(r.stderr, /Workspace가 준 파일을 쓰지 않았습니다/);
    assert.match(r.stderr, pattern);
    assert.deepEqual(readdirSync(f.work).sort(), ['cfg', 'data', 'project']);
    assert.deepEqual(readdirSync(f.project), ['.axioth']);
    assert.equal(existsSync(f.copy()), false);
  };
  for (const path of ['../evil.ttl', 'a/../../evil.ttl', '/tmp/evil.ttl', 'C:/evil.ttl', 'C:evil.ttl', '..\\evil.ttl', '\\\\host\\share\\evil.ttl', 'a//b.ttl', './a.ttl', 'a\u0000.ttl', 'a\u001b[2J.ttl', '', 'x'.repeat(301), 7, null])
    await refused([item('ok.ttl'), { ...item('ok.ttl'), path }], /프로젝트 안의 경로가 아닙니다/);
  await refused([item('a.ttl'), item('a.ttl', MAPPING + '#')], /같은 경로가 두 번/);
  await refused([{ ...item('a.ttl'), text: MAPPING + '#' }], /해시와 다릅니다/);
  await refused([{ ...item('a.ttl'), text: undefined }], /본문이 없거나/);
  await refused([item('a.ttl', '#'.repeat(5 * 1024 * 1024 + 1))], /너무 큽니다/);
  await refused({ length: 1 }, /파일 목록이 아니거나/);
  // 끝없이 오는 답은 다 받지 않고 끊는다.
  let sent = 0;
  ws.answer = (res) => { res.writeHead(200, { 'content-type': 'application/json' }); const part = Buffer.alloc(1 << 20, 32); const more = () => { while (!res.destroyed && sent < 1 << 30) { sent += part.length; if (!res.write(part)) return res.once('drain', more); } }; more(); };
  assert.match((await f.run()).stderr, /너무 커서 받다가 멈췄습니다/);
  assert.ok(sent < 200 << 20, String(sent));
  // 모르는 종류는 쓰지 않는다. 사본 자리에 심볼릭 링크가 있으면 링크를 바꿀 뿐, 가리키는 파일에 쓰지 않는다.
  files = [item('a.ttl'), item('q.rq', 'ASK {}', 'query')];
  ws.answer = (res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ for: 'load', files })); };
  if (process.platform !== 'win32') { writeFileSync(join(f.work, 'mine'), 'mine'); symlinkSync(join(f.work, 'mine'), f.copy()); }
  assert.match((await f.run()).stderr, REACHED);
  assert.deepEqual(JSON.parse(readFileSync(f.copy(), 'utf8')).files.map((x: ReturnType<typeof item>) => x.path), ['a.ttl']);
  if (process.platform !== 'win32') assert.equal(readFileSync(join(f.work, 'mine'), 'utf8'), 'mine');
});

test('a sign-in never follows a redirect', async (t) => {
  const got: (string | null)[] = [];
  const other = createServer((req, res) => { got.push(req.headers.authorization ?? null); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ for: 'load', files: [item('a.ttl')] })); });
  await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
  t.after(() => { other.close(); });
  const address = other.address();
  assert.ok(address && typeof address !== 'string');
  const ws = await fakeWorkspace(t);
  for (const status of [301, 302, 307, 308]) {
    ws.answer = (res) => { res.writeHead(status, { location: `http://127.0.0.1:${address.port}/x` }); res.end(); };
    const r = await folder(t, ws.url).run();
    assert.equal(r.status, 1);
    assert.equal(r.lines.length, 1, r.stderr);
    assert.match(r.stderr, /다른 주소로 넘겨서 멈췄습니다\(로그인 정보는 따라가지 않았습니다\)/);
  }
  assert.deepEqual(got, []);
});

test('the folder comes first: its mapping alone, or its model beside the mapping of the project', () => {
  const f = (path: string, kind: string) => ({ path, kind, text: '' });
  const got = { files: [f('p/m.ttl', 'mapping'), f('p/o.ttl', 'ontology'), f('p/rules.json', 'rules')] };
  const paths = (inFolder: typeof got.files, from: typeof got | null = got) => withReceived(inFolder, from).map((x) => x.path);
  assert.deepEqual(paths([]), ['p/m.ttl', 'p/o.ttl', 'p/rules.json']);
  assert.deepEqual(paths([f('s.ttl', 'shapes')]), ['p/m.ttl', 'p/o.ttl', 'p/rules.json', 's.ttl']);
  assert.deepEqual(paths([f('o.ttl', 'ontology')]), ['o.ttl', 'p/m.ttl']);
  assert.deepEqual(paths([f('m.ttl', 'mapping')]), ['m.ttl']);
  assert.deepEqual(paths([], null), []);
  assert.ok(plainPath('매핑/주문 표.ttl') && plainPath('a/..b/c.ttl') && !plainPath('a\ud800.ttl'));
});
