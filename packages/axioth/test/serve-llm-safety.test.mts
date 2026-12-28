// 이 컴퓨터의 도구를 실행하는 길(process.mjs, runner.mjs, serve의 끝내기)이 뒤에 아무것도 남기지 않는지 본다. 진짜 도구도 진짜 AI도 부르지 않는다.
//   - 머리만 끝나고 자손이 남는 경우들, 묶음을 벗어난 자손이 출력을 쥐는 경우
//   - 두 번째 Ctrl+C, 터미널 닫기(SIGHUP), 닫는 중에 온 실행
//   - 상태 조회가 함께 와도 감지는 하나
//   - 프로젝트가 가져온 가짜 실행 파일
//   - 답의 크기 상한과 가짜 드라이버의 크기 상한
import './helpers/guard.mjs';
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ServerEvent, startServer } from '../src/commands/serve.mjs';
import { runCommand } from '../src/serve/llm/process.mjs';
import { LLM_LIMITS, createLlm } from '../src/serve/llm/runner.mjs';
import { sandbox } from './helpers/loads.mjs';
import { pagePair } from './helpers/pairing.mjs';
import type { CallOptions, HttpResult } from './serve-llm.test.mjs';

const skip = process.platform === 'win32' ? '가짜 실행 파일은 POSIX에서만 만든다' : false;
const linux = process.platform === 'linux' ? skip : '묶음을 벗어난 자손은 /proc이 있는 Linux에서만 찾는다';
const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const DEV = 'http://127.0.0.1:3178';
const SCHEMA = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
const alive = (pid: number) => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(process.platform === 'linux' ? readFileSync(`/proc/${pid}/status`, 'utf8') : ''); } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => unknown, what: string, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await sleep(25); } assert.fail(`기다렸지만 되지 않았다: ${what}`); };
const within = <T,>(promise: Promise<T>, ms: number, what: string) => Promise.race([promise, sleep(ms).then(() => assert.fail(`${ms}ms 안에 끝나지 않았다: ${what}`))]);

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-safety-'));
  // 시험이 실패해도 띄운 것을 남기지 않는다. 적어 둔 번호가 폴더 안에 있으므로 지우기 전에 끝낸다.
  t.after(() => { kill(dir); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
  return dir;
}
const pids = (dir: string) => existsSync(join(dir, 'pids')) ? readFileSync(join(dir, 'pids'), 'utf8').split('\n').filter(Boolean).map(Number) : [];
const kill = (dir: string) => { for (const pid of pids(dir)) try { process.kill(pid, 'SIGKILL'); } catch {} };

/** 손자 하나를 띄우는 머리. detached: 묶음을 벗어난다(setsid). holds: 표준 출력을 물려받는다. head: 머리가 하는 일. */
const family = (dir: string, { detached = false, holds = false, ignores = true, head = 'hang' }) => `
const fs = require('fs'), note = (p) => fs.appendFileSync(${JSON.stringify(join(dir, 'pids'))}, p + '\\n');
const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(`${ignores ? "process.on('SIGTERM', () => {});" : ''} process.stdout.write('ready\\n'); setInterval(() => {}, 1000)`)}], { detached: ${detached}, stdio: ['ignore', ${holds ? "'inherit'" : "'ignore'"}, 'ignore'] });
note(process.pid); note(c.pid);
${head === 'hang' ? 'setInterval(() => {}, 1000);' : "setTimeout(() => { console.log('answer'); process.exit(0); }, 400);"}`;

for (const [name, shape, only] of [
  ['the head ends on SIGTERM while a grandchild ignores it and holds no output', {}, skip],
  ['the head ends normally and leaves a background child', { head: 'exit' }, skip],
  ['a grandchild left the group and holds the output', { detached: true, holds: true }, linux],
  ['the head ends normally while a grandchild outside the group holds the output', { detached: true, holds: true, head: 'exit' }, linux],
] satisfies [string, Parameters<typeof family>[1], string | boolean][]) test(`nothing stays behind: ${name}`, { skip: only }, async (t) => {
  const dir = folder(t);
  const control = new AbortController();
  const run = runCommand({ file: process.execPath, args: ['-e', family(dir, shape)], signal: control.signal });
  run.catch(() => {});
  await until(() => pids(dir).length === 2, '손자가 뜬다');
  if ('head' in shape && shape.head === 'exit') assert.equal((await within(run, 6000, 'runCommand')).stdout.includes('answer'), true);
  else {
    await sleep(300);
    control.abort(new Error('stop'));
    await assert.rejects(within(run, 6000, 'runCommand'), /stop/);
  }
  await until(() => pids(dir).every((p) => !alive(p)), '머리와 손자가 모두 끝난다', 1000);
});

test('the slot is freed and close() returns even when a stray process holds the output', { skip: linux }, async (t) => {
  const dir = folder(t);
  const llm = createLlm({ drivers: [{ id: 'x', label: 'x', kind: 'cli', detect: async () => ({ installed: true, signedIn: true, models: [] }),
    run: ({ signal }) => runCommand({ file: process.execPath, args: ['-e', family(dir, { detached: true, holds: true })], signal }).then(() => ({})) }] });
  const r = llm.run({}, { driver: 'x', system: '', user: 'u', schema: SCHEMA, timeoutMs: 1000 });
  const { body } = await r;
  assert.ok(!body.ok);
  assert.equal(body.error, 'timeout');
  await until(async () => !(await llm.describe()).limits.busy, '자리가 빈다', 5000);
  await within(llm.close(), 1000, 'close');
});

test('once closing, no new run starts and nothing new is asked', async () => {
  let asked = 0, ran = 0;
  const llm = createLlm({ drivers: [{ id: 'x', label: 'x', kind: 'test', detect: async () => { asked++; return { installed: true, signedIn: true, models: [] }; }, run: async () => { ran++; return { data: { a: 'b' } }; } }] });
  await llm.close();
  const r = await llm.run({}, { driver: 'x', system: '', user: 'u', schema: SCHEMA });
  assert.deepEqual([r.status, r.body, asked, ran], [503, { ok: false, error: 'closing' }, 0, 0]);
  assert.equal((await llm.describe()).drivers[0].ready, false);
  assert.equal(asked, 0);
});

test('thirty status requests at once ask each tool once, and close() ends the question', { skip }, async (t) => {
  const dir = folder(t);
  // 가짜 도구: 불릴 때마다 적고, 끝나지 않는다.
  const file = join(dir, 'claude');
  writeFileSync(file, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(join(dir, 'pids'))}, process.pid + '\\n'); setInterval(() => {}, 1000);\n`, { mode: 0o755 });
  const { project } = sandbox(t);
  const events: ServerEvent[] = [];
  const s = await startServer({ root: project, port: 0, origins: [DEV], notify: (e) => events.push(e), llm: { commands: { codex: '/nonexistent/axioth-test/codex', 'claude-code': file } } });
  const call = (port: number, method: string, path: string, { origin, token, body }: CallOptions = {}) => new Promise<HttpResult>((resolve, reject) => {
    const text = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(text ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {}) } }, (res) => {
      let data = ''; res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode ?? assert.fail(), text: data, json: JSON.parse(data) }));
    });
    req.on('error', reject); req.end(text ?? undefined);
  });
  const pairing = await pagePair({ call, origin: DEV, port: s.port, scopes: ['llm:run'], codes: () => events.findLast((e) => e.type === 'code')?.code });
  assert.ok('token' in pairing);
  const { token } = pairing;
  const all = Array.from({ length: 30 }, () => call(s.port, 'GET', '/v1/llm', { origin: DEV, token }).catch(() => null));
  assert.ok(token);
  await until(() => pids(dir).length >= 2, '감지가 뜬다');
  await sleep(700);
  // 감지 하나는 명령 둘(버전, 로그인 상태)이다.
  assert.equal(pids(dir).length, 2);
  await within(s.close(), 5000, 'close');
  assert.deepEqual(pids(dir).filter(alive), []);
  await Promise.all(all);
});

test('a status that never comes back does not pile up, and is asked again only after it ends', async () => {
  let asked = 0, clock = 0, end: ((status: import('../src/serve/llm/driver.mjs').DriverStatus) => void) | undefined;
  const llm = createLlm({ now: () => clock, drivers: [{ id: 'x', label: 'x', kind: 'test', run: async () => ({}), detect: ({ signal } = {}) => { assert.ok(signal); asked++; return new Promise((r) => { end = r; signal.addEventListener('abort', () => {}); }); } }] });
  const first = await llm.describe();
  assert.equal(first.drivers[0].installed, false);
  clock += LLM_LIMITS.detectCacheMs + 1;
  await llm.describe();
  assert.equal(asked, 1);
  assert.ok(end);
  end({ installed: true, signedIn: true, models: [] });
  await sleep(10);
  llm.describe();
  await sleep(10);
  assert.equal(asked, 2);
  assert.ok(end);
  end({ installed: true, signedIn: true, models: [] });
});

/** axioth serve --llm을 가짜 claude와 함께 띄우고, 실행 하나가 도는 데까지 간다. */
async function serving(t: TestContext, dir: string) {
  const { project, env } = sandbox(t);
  const tools = join(dir, 'bin'), tmp = join(dir, 'tmp');
  mkdirSync(tools); mkdirSync(tmp);
  writeFileSync(join(tools, 'claude'), `#!${process.execPath}\nconst a = process.argv.slice(2), fs = require('fs');\nif (a[0] === '--version') console.log('9 (Claude Code)');\nelse if (a[0] === 'auth') console.log('{"loggedIn":true,"authMethod":"claude.ai"}');\nelse { process.on('SIGTERM', () => {}); fs.appendFileSync(${JSON.stringify(join(dir, 'pids'))}, process.pid + '\\n'); setInterval(() => {}, 1000); }\n`, { mode: 0o755 });
  const child = spawn(process.execPath, [bin, 'serve', '--port', String(24000 + Math.floor(Math.random() * 4000)), '--allow-origin', DEV, '--llm'], { cwd: project, env: { ...env, PATH: tools, TMPDIR: tmp }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const ended = new Promise((r) => child.on('exit', (code, sig) => r(code ?? sig)));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await until(() => /끝내려면/.test(out), 'serve가 뜬다');
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(out)?.[1] ?? assert.fail());
  const call = (p: number, method: string, path: string, { origin, token, body }: CallOptions = {}) => fetch(`http://127.0.0.1:${p}${path}`, { method, headers: { origin: origin ?? assert.fail(), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) }).then(async (r) => { const text = await r.text(); return { status: r.status, text, json: JSON.parse(text) }; });
  const pairing = await pagePair({ call, origin: DEV, port, scopes: ['llm:run'], codes: () => /코드 +(\S+)/.exec(out.slice(out.lastIndexOf('연결 요청:')))?.[1] });
  assert.ok('token' in pairing);
  const { token } = pairing;
  call(port, 'POST', '/v1/llm/run', { origin: DEV, token, body: { driver: 'claude-code', system: 's', user: 'u', schema: SCHEMA } }).catch(() => {});
  await until(() => pids(dir).length === 1, '가짜 claude가 돈다');
  return { child, ended, tmp, out: () => out, tools };
}
for (const [name, signals] of [['closing the terminal (SIGHUP)', ['SIGHUP']], ['pressing Ctrl+C twice', ['SIGINT', 'SIGINT']], ['Ctrl+C, then closing the terminal', ['SIGINT', 'SIGHUP']]] as const)
  test(`${name} leaves no process and no folder`, { skip }, async (t) => {
    const dir = folder(t), s = await serving(t, dir);
    assert.equal(readdirSync(s.tmp).filter((n) => n.startsWith('axioth-llm-')).length, 1);
    for (const [i, signal] of signals.entries()) { if (i) await sleep(300); s.child.kill(signal); }
    await within(s.ended, 8000, 'serve');
    await until(() => !pids(dir).some(alive), '가짜 claude가 끝난다', 1000);
    assert.deepEqual(readdirSync(s.tmp).filter((n) => n.startsWith('axioth-llm-')), []);
  });

test('a tool that came with the project is never run: not from node_modules/.bin, not from the project folder, not through a link', { skip }, async (t) => {
  const dir = folder(t), { project, env } = sandbox(t);
  const fake = (at: string) => { mkdirSync(at, { recursive: true }); for (const n of ['codex', 'claude', 'node']) writeFileSync(join(at, n), `#!/bin/sh\necho x >> ${join(dir, 'ran')}\n`, { mode: 0o755 }); return at; };
  const inProject = fake(join(project, 'tools')), local = fake(join(project, 'node_modules', '.bin')), npx = fake(join(dir, 'npx', 'node_modules', '.bin'));
  const links = join(dir, 'links');
  mkdirSync(links);
  for (const n of ['codex', 'claude']) symlinkSync(join(inProject, n), join(links, n));
  const run = (path: string) => execFileSync(process.execPath, [bin, 'llm'], { cwd: project, env: { ...env, PATH: path, OLLAMA_HOST: '127.0.0.1:9' }, encoding: 'utf8' });
  const out = run([local, npx, inProject, links, 'tools'].join(delimiter));
  assert.equal(existsSync(join(dir, 'ran')), false);
  assert.match(out, /claude-code  없음/);
  // 그 뒤에 내 것이 있으면 그것을 쓴다. 그것이 스크립트여도 프로젝트의 node로 돌지 않는다.
  const mine = join(dir, 'mine');
  mkdirSync(mine);
  symlinkSync(process.execPath, join(mine, 'node'));
  writeFileSync(join(mine, 'claude'), "#!/usr/bin/env node\nconsole.log(process.argv[2] === 'auth' ? '{\"loggedIn\":true,\"authMethod\":\"claude.ai\"}' : '9 (Claude Code)');\n", { mode: 0o755 });
  assert.match(run([local, inProject, links, mine, '/usr/bin', '/bin'].join(delimiter)), /claude-code  준비됨/);
  assert.equal(existsSync(join(dir, 'ran')), false);
});

test('finding a tool: an absolute path decided once, and a project at the home folder does not hide my own tools', { skip }, async (t) => {
  const { findCommand, safePath } = await import('../src/serve/llm/find-command.mjs');
  const dir = folder(t);
  writeFileSync(join(dir, 'claude'), '', { mode: 0o755 });
  assert.equal(findCommand('claude', { path: dir }), join(dir, 'claude'));
  assert.equal(findCommand('claude', { path: dir, root: dir }), null);
  assert.equal(findCommand('nope', { path: dir }), null);
  assert.equal(safePath(homedir(), [join(homedir(), 'bin'), '.', '', '/x/node_modules/.bin'].join(delimiter)), join(homedir(), 'bin'));
  assert.equal(safePath('/a/project', ['/a/project/bin', '/a/project-tools', '/usr/bin'].join(delimiter)), ['/a/project-tools', '/usr/bin'].join(delimiter));
});

test('an answer already read by the driver has the same size limit as text', async () => {
  const llm = createLlm({ drivers: [{ id: 'x', label: 'x', kind: 'test', detect: async () => ({ installed: true, signedIn: true, models: [] }), run: async () => ({ data: { a: 'x'.repeat(LLM_LIMITS.outputBytes) } }) }] });
  const r = await llm.run({}, { driver: 'x', system: '', user: 'u', schema: SCHEMA });
  assert.ok(!r.body.ok);
  assert.deepEqual([r.status, r.body.error, r.body.detail], [502, 'bad_output', 'too_large']);
});

test('the fake driver does not build whatever size the page asks for', { timeout: 60_000 }, () => {
  // 메모리를 묶은 다른 프로세스에서 본다: 상한이 없으면 그 프로세스가 죽는다.
  const script = `import { echoDriver } from ${JSON.stringify(new URL('../src/serve/llm/drivers/echo.mjs', import.meta.url).href)};
    const signal = new AbortController().signal, out = [];
    for (const p of [{ type: 'array', minItems: 2e8 }, { type: 'string', minLength: 3e8 }, { type: 'array', minItems: 3000, items: { type: 'array', minItems: 3000, items: { type: 'string' } } }])
      out.push(await echoDriver().run({ system: '', user: '', schema: { type: 'object', properties: { p }, required: ['p'] }, signal }).then(() => 'built', (e) => e.code));
    console.log(out.join());`;
  assert.equal(execFileSync(process.execPath, ['--max-old-space-size=256', '--input-type=module', '-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), 'bad_output,bad_output,bad_output');
});
