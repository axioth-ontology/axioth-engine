// axioth connect가 말하는 것: 바로 다음에 치는 axioth load와 같은 말(한국어)로, 이 폴더에서 다음에 할 일을 하나만 알려 주는가.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT, TOKEN, fakeWorkspace } from './helpers/workspace.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));

/** 빈 폴더와, 거기서 axioth를 부르는 함수. login: 저장된 로그인이 있는 주소와 그 토큰. */
function folder(t: import('node:test').TestContext, login: Record<string, string> = {}, files: Record<string, string> = {}) {
  const work = mkdtempSync(join(tmpdir(), 'axioth-connect-')), project = join(work, 'project'), cfg = join(work, 'cfg');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(project);
  mkdirSync(cfg, { mode: 0o700 });
  writeFileSync(join(cfg, 'credentials.json'), JSON.stringify(Object.fromEntries(Object.entries(login).map(([url, token]) => [url, { token }]))), { mode: 0o600 });
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(project, name, '..'), { recursive: true }); writeFileSync(join(project, name), text); }
  const run = (...args: string[]) => new Promise<{ status: number | string, stdout: string, stderr: string }>((done) => {
    const env = { PATH: process.env.PATH, HOME: work, AXIOTH_CONFIG_DIR: cfg, AXIOTH_DATA_DIR: join(work, 'data') };
    execFile(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', env, timeout: 30000 }, (error, stdout, stderr) => done({ status: error?.code ?? 0, stdout, stderr }));
  });
  return { run, link: join(project, '.axioth', 'project.json') };
}
function tcpPort(server: import('node:http').Server) {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}
const page = (url: string) => `${url}/projects/${PROJECT}`;

test('a folder without model files is linked and sent to axioth load, not to push', async (t) => {
  const ws = await fakeWorkspace(t);
  const f = folder(t, { [ws.url]: TOKEN }, { 'notes.txt': 'x' });
  const r = await f.run('connect', page(ws.url));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.startsWith(`이 폴더를 프로젝트 "도서관"에 연결했습니다: ${page(ws.url)}\n`), r.stdout);
  // 기준 IRI가 없으면 그냥 치는 load는 실패한다: 화면의 명령을 가리킨다.
  assert.match(r.stdout, /모델 파일이 없습니다\.\n다음은 `axioth load`입니다\. .*프로젝트 화면에 있는 적재 명령을 복사/);
  assert.doesNotMatch(r.stdout + r.stderr, /push|upload/);
  const link: { project: string } = JSON.parse(readFileSync(f.link, 'utf8'));
  assert.equal(link.project, PROJECT);
  assert.equal(ws.writes().length, 0);
});

test('with a base IRI in the settings the next command is shown as it is, and it gets as far as the database', async (t) => {
  const ws = await fakeWorkspace(t);
  ws.put('map/a.ttl', '@prefix rr: <http://www.w3.org/ns/r2rml#> .\n<#A> rr:logicalTable [ rr:tableName "a" ] ; rr:subjectMap [ rr:template "a/{id}" ] .\n', 'mapping');
  const f = folder(t, { [ws.url]: TOKEN }, { '.axioth/project.json': '{"base":"https://e.example/"}' });
  const r = await f.run('connect', page(ws.url));
  const [, next] = /\n다음 명령: axioth (.+)\n$/.exec(r.stdout) ?? [];
  assert.equal(next, 'load', r.stdout);
  const link: { base: string } = JSON.parse(readFileSync(f.link, 'utf8'));
  assert.equal(link.base, 'https://e.example/');
  assert.match((await f.run(...next.split(' '))).stderr, /매핑 1개, 모델 0개를 받았습니다[^]*`axioth db add <이름>`/);
});

test('a folder with model files keeps the list and the push advice', async (t) => {
  const ws = await fakeWorkspace(t);
  const f = folder(t, { [ws.url]: TOKEN }, { 'ontology/a.ttl': '<urn:a> a <http://www.w3.org/2002/07/owl#Class> .', 'notes.txt': 'x' });
  const r = await f.run('connect', page(ws.url));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\n\+ project\/ontology\/a\.ttl\n모델 파일 1개를 찾았습니다.*새 파일 1개, 바뀐 파일 0개, 그대로인 파일 0개, 올리지 않는 파일 1개\.\n아직 올리지 않았습니다\. .*`axioth push`/);
  assert.doesNotMatch(r.stdout, /axioth load/);
  assert.equal(ws.writes().length, 0);
  assert.equal((await f.run('push')).status, 0);
  assert.match((await f.run('connect', page(ws.url))).stdout, /그대로인 파일 1개.*\n프로젝트와 같아 올릴 것이 없습니다\.\n$/);
});

test('when connect cannot go on, it says why in Korean and links nothing', async (t) => {
  const ws = await fakeWorkspace(t);
  const other = createServer((_, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>'); });
  await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
  t.after(() => other.close());
  const site = `http://127.0.0.1:${tcpPort(other)}`, nowhere = 'http://127.0.0.1:1', old = 'axw_' + 'b'.repeat(64);
  for (const [login, args, pattern] of [
    [{ [ws.url]: TOKEN }, [`${ws.url}/projects/nope`], /"nope"가 없습니다[^]*도서관 {2}axioth connect http/],
    [{ [site]: TOKEN }, [page(site)], /Workspace의 주소가 아닌 것 같습니다/],
    [{ [nowhere]: TOKEN }, [page(nowhere)], /닿지 못했습니다/],
    [{ [ws.url]: old }, [page(ws.url)], new RegExp(`로그인이 통하지 않습니다\\. \`axioth login --url ${ws.url}\``)],
    [{}, [page(ws.url) + '?token=x'], /프로젝트 주소.*를 주세요/],
    [{}, [], /쓰는 법: axioth connect/],
    [{}, [ws.url, '--nope'], /모르는 옵션입니다: --nope/],
    // 로그인하지 않았고 Workspace도 아니다: 로그인했다고 하지 않고, 만든 토큰도 저장하지 않는다.
    [{}, [page(site), '--no-browser'], /Workspace의 주소가 아닌 것 같습니다/],
  ] as const) {
    const f = folder(t, login), r = await f.run('connect', ...args);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, pattern);
    assert.doesNotMatch(r.stdout, /로그인했습니다|연결했습니다/);
    assert.equal(existsSync(f.link), false);
  }
});

test('signing in on the way speaks Korean; axioth login alone and the other commands stay as they were', async (t) => {
  // 승인 전에는 401, 그다음에는 어떤 토큰이든 받는 서버.
  let calls = 0;
  const server = createServer((req, res) => {
    const ok = ++calls > 1;
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(!ok ? { error: 'unauthorized' } : req.url?.endsWith('/files') ? { files: [] } : { projects: [{ id: PROJECT, name: '도서관' }] }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${tcpPort(server)}`, f = folder(t);
  const r = await f.run('connect', page(url), '--no-browser');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^이 주소를 브라우저에서 여세요\. .*\n\n {2}http\S+\/cli\/login\?\S+\n\n화면의 코드가 [0-9A-F]{4}-[0-9A-F]{4}인지 확인하고[^]*로그인했습니다\.\n이 폴더를/);
  assert.match((await folder(t).run('login', '--url', url, '--token', TOKEN)).stdout, new RegExp(`^Signed in to ${url}\\.`));
  assert.match((await folder(t).run('push', '--nope')).stderr, /^Unknown option: --nope/);
});
