// 명령 고르기: 첫 낱말이 cq면 질문 보드, 그 밖은 Workspace 명령. 종료 코드가 섞이지 않는지 본다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const pkg: { version: string } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function axioth(t: import('node:test').TestContext, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 이 컴퓨터의 로그인과 연결 파일, CI의 환경 변수가 끼어들지 않게 빈 폴더와 빈 환경에서 돌린다.
  return spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, AXIOTH_CONFIG_DIR: join(dir, 'cfg') } });
}

test('--version prints the package version and the commit it was built from', (t) => {
  for (const flag of ['--version', '-V']) {
    const r = axioth(t, flag);
    assert.equal(r.status, 0);
    const [, version, commit] = /^axioth ([^+\s]+)(?:\+([0-9a-f]{12}(?:-dirty)?))?$/.exec(r.stdout.trim()) ?? [];
    assert.equal(version, pkg.version);
    assert.notEqual(version, '0.0.0');
    if (existsSync(new URL('../../../.git', import.meta.url))) assert.ok(commit, r.stdout);
  }
});

test('no command prints the usage and fails; help succeeds', (t) => {
  const bare = axioth(t);
  assert.equal(bare.status, 2);
  assert.match(bare.stdout, /axioth cq/);
  for (const args of [['--help'], ['-h'], ['help']]) assert.equal(axioth(t, ...args).status, 0);
});

test('an unknown command or option fails with exit code 2 and makes no request', (t) => {
  const unknown = axioth(t, 'frobnicate');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /axioth connect/);
  const option = axioth(t, 'push', '--frobnicate');
  assert.equal(option.status, 2);
  assert.match(option.stderr, /Unknown option: --frobnicate/);
});

test('an unknown command or option says in one line how to get a newer version', (t) => {
  const how = process.platform === 'win32' ? 'irm https://workspace.axioth.com/install.ps1 | iex' : 'curl -fsSL https://workspace.axioth.com/install.sh | sh';
  for (const [args, status, said] of [
    [['frobnicate'], 2, 'Unknown command: frobnicate'], [['push', '--frobnicate'], 2, 'Unknown option: --frobnicate'],
    [['serve', '--frobnicate'], 1, '--frobnicate'], [['db', 'add', 'main', '--frobnicate'], 1, '--frobnicate'], [['db', 'frobnicate'], 1, 'db frobnicate'],
    [['loads', 'frobnicate'], 1, 'loads frobnicate'], [['cq', 'frobnicate'], 1, 'frobnicate'],
  ] as const) {
    const r = axioth(t, ...args);
    const lines = r.stderr.trim().split('\n');
    assert.equal(r.status, status, r.stderr);
    assert.ok(r.stderr.includes(said), r.stderr);
    assert.ok(lines.at(-1)?.includes(how) && lines.at(-1)?.includes(pkg.version), lines.at(-1));
  }
  // 다른 실패에는 붙지 않는다.
  assert.doesNotMatch(axioth(t, 'db', 'add').stderr, /install\.(sh|ps1)/);
});

test('cq keeps its own help, options and exit code 1', (t) => {
  const help = axioth(t, 'cq', '--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^axioth cq \[options\]/);
  // Workspace 명령의 옵션(--env)은 cq의 옵션이 아니다.
  const mixed = axioth(t, 'cq', '--env', 'dev');
  assert.equal(mixed.status, 1);
  assert.match(mixed.stderr, /^axioth: /);
  const missing = axioth(t, 'cq');
  assert.equal(missing.status, 1);
});

test('a Workspace command that needs a sign-in says so instead of prompting when there is no terminal', (t) => {
  const r = axioth(t, 'projects');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Not signed in to https:\/\/workspace\.axioth\.com/);
});
