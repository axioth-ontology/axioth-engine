// axioth login의 CLI 쪽 약속과 모델 폴더 찾기. Axioth Workspace의 tests/cli-login.test.js 가운데 CLI에 해당하는 부분을 옮겼다.
// (승인 화면의 주소 검증과 토큰 이름 붙이기는 Workspace 서버의 일이라 그쪽 테스트에 남는다.)
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { connectionTarget, guessModelDir } from '../src/workspace/cli.mjs';
import { parseDsn } from '../src/index.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const dev = 'http://127.0.0.1:3178';

test('browser login sends only the digest of a token made here, and saves the token for this user alone', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 승인 전에는 401, 승인 뒤에는 200: 두 번째 확인에서 로그인이 끝난다.
  const mock = join(dir, 'mock.mjs');
  writeFileSync(mock, `
    let calls = 0;
    globalThis.fetch = async (url, options) => {
      console.error('CALL ' + options.method + ' ' + url + ' ' + options.headers.authorization);
      return ++calls < 2 ? Response.json({ error: 'unauthorized' }, { status: 401 }) : Response.json({ projects: [] });
    };
  `);
  const r = spawnSync(process.execPath, ['--import', mock, bin, 'login', '--env', 'dev', '--no-browser'], {
    cwd: dir, encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, HOME: dir, AXIOTH_CONFIG_DIR: join(dir, 'cfg') },
  });
  assert.equal(r.status, 0, r.stderr);
  const file = join(dir, 'cfg', 'credentials.json');
  const credentials: Record<string, { token: string }> = JSON.parse(readFileSync(file, 'utf8'));
  const { token } = credentials[dev];
  assert.match(token, /^axw_[0-9a-f]{64}$/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const digest = createHash('sha256').update(token).digest('hex');
  const page = r.stdout.match(/http:\/\/127\.0\.0\.1:3178\/cli\/login\?\S+/)?.[0];
  assert.ok(page);
  assert.equal(new URL(page).searchParams.get('d'), digest);
  // 터미널과 승인 화면이 같은 코드를 보여 준다: 다이제스트의 앞 여덟 글자.
  assert.ok(r.stdout.includes((digest.slice(0, 4) + '-' + digest.slice(4, 8)).toUpperCase()));
  // 토큰은 화면에도 주소에도 나오지 않고, Workspace로 가는 요청의 인증 머리에만 실린다.
  assert.ok(!r.stdout.includes(token));
  assert.ok(!page.includes(token));
  const calls = r.stderr.split('\n').filter((l) => l.startsWith('CALL '));
  assert.equal(calls.length, 2);
  for (const c of calls) assert.equal(c, `CALL GET ${dev}/api/v1/projects Bearer ${token}`);
});

test('a pasted token is checked against the Workspace before it is saved', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mock = join(dir, 'mock.mjs');
  writeFileSync(mock, `globalThis.fetch = async () => Response.json({ error: 'unauthorized' }, { status: 401 });`);
  const run = (token: string) => spawnSync(process.execPath, ['--import', mock, bin, 'login', '--env', 'dev', '--token', token], {
    cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, AXIOTH_CONFIG_DIR: join(dir, 'cfg') },
  });
  assert.match(run('not-a-token').stderr, /not a Workspace API token/);
  const rejected = run('axw_' + 'c'.repeat(64));
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /401/);
  assert.throws(() => readFileSync(join(dir, 'cfg', 'credentials.json')), { code: 'ENOENT' });
});

test('guessModelDir finds the folder that holds the model files', async (t) => {
  const made: string[] = [];
  t.after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
  const repo = (files: string[]) => {
    const root = mkdtempSync(join(tmpdir(), 'guess-'));
    made.push(root);
    for (const f of files) {
      mkdirSync(join(root, f, '..'), { recursive: true });
      writeFileSync(join(root, f), 'x');
    }
    return root;
  };
  assert.deepEqual(await guessModelDir(repo(['backend/ontology/a.ttl', 'backend/queries/q.rq', 'backend/queries/manifest.json', 'frontend/src/app.js', 'README.md'])), { dir: 'backend', files: 3 });
  assert.deepEqual(await guessModelDir(repo(['ontology/a.ttl', 'queries/q.rq', 'docs/x.ttl'])), { dir: '.', files: 3 });
  assert.deepEqual(await guessModelDir(repo(['a.owl', 'b.ttl'])), { dir: '.', files: 2 });
  assert.deepEqual(await guessModelDir(repo(['node_modules/x/a.ttl', 'src/app.js'])), { dir: '.', files: 0 });
});

test('connection strings and connection addresses carry no surprises', () => {
  const id = '00000000-0000-4000-8000-000000000000';
  const key = 'axp_' + 'd'.repeat(64);
  assert.deepEqual(parseDsn(`https://${key}@workspace.axioth.com/${id}`), { url: 'https://workspace.axioth.com', token: key, project: id });
  for (const bad of ['', 'not a url', `https://workspace.axioth.com/${id}`, `https://${key}:pw@workspace.axioth.com/${id}`, `https://${key}@workspace.axioth.com/nope`, `ftp://${key}@workspace.axioth.com/${id}`]) assert.equal(parseDsn(bad), null, bad);
  assert.deepEqual(connectionTarget('https://workspace.axioth.com/projects/abc'), { url: 'https://workspace.axioth.com', project: 'abc', env: 'prod' });
  assert.equal(connectionTarget('http://localhost:3178').url, dev);
  for (const bad of ['http://remote.example', 'https://me@workspace.axioth.com', 'https://workspace.axioth.com/?token=x', 'https://workspace.axioth.com/settings']) assert.throws(() => connectionTarget(bad), /Workspace 주소나 프로젝트 주소/, bad);
});
