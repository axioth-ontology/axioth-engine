// 디스크 저장소의 실행 파일: 고정한 것만 놓고, 어긋나면 아무것도 바꾸지 않고, 시키지 않으면 받지 않는다. 바깥에는 접속하지 않는다(가짜 서버).
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILDS, VERSION, buildFor, enginePath, engineState, installEngine, removeEngine, requireEngine } from '../src/store/engine.mjs';
import { LARGE, largeHint } from '../src/store/graph-store.mjs';
import { makeLoad, sandbox } from './helpers/loads.mjs';

const BIN = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
/** 이 시험이 끝날 때까지 설정 폴더를 새 빈 폴더로 돌린다. */
function emptyConfig(t: import('node:test').TestContext) {
  const box = sandbox(t), before = process.env.AXIOTH_CONFIG_DIR;
  process.env.AXIOTH_CONFIG_DIR = join(box.dir, 'fresh cfg');
  t.after(() => { if (before === undefined) delete process.env.AXIOTH_CONFIG_DIR; else process.env.AXIOTH_CONFIG_DIR = before; });
  return { ...box, env: { ...box.env, AXIOTH_CONFIG_DIR: process.env.AXIOTH_CONFIG_DIR } };
}
const body = Buffer.alloc(300_000, 'oxigraph'), good = { sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length };
async function release(t: import('node:test').TestContext, answer: import('node:http').RequestListener) {
  const server = createServer(answer);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { ...good, url: `http://127.0.0.1:${address.port}/oxigraph` };
}
const left = () => readdirSync(dirname(enginePath()));

test('the pinned engine is the version of the built-in one, and every pin is a full checksum of an official file', () => {
  // 두 저장소의 문법과 계산이 같으려면 엔진의 판이 같아야 한다. npm의 oxigraph를 올리면 이 시험이 고정한 판도 올리라고 말한다.
  const { version } = createRequire(import.meta.url)('oxigraph/package.json');
  assert.equal(version, VERSION);
  assert.deepEqual(Object.keys(BUILDS).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
  assert.equal(new Set(Object.values(BUILDS).map((b) => b.sha256)).size, 6);
  for (const b of Object.values(BUILDS)) { assert.match(b.sha256, /^[0-9a-f]{64}$/); assert.ok(b.file.startsWith(`oxigraph_v${VERSION}_`) && b.bytes > 10e6); }
  assert.ok(buildFor('darwin-arm64').url.startsWith(`https://github.com/oxigraph/oxigraph/releases/download/v${VERSION}/`));
  assert.throws(() => buildFor('freebsd-x64'), /내장 저장소/);
});

test('a download is placed only when it is the pinned file, whole', async (t) => {
  emptyConfig(t);
  await assert.rejects(requireEngine(), /axioth store install/);
  assert.equal((await engineState()).state, 'missing');
  const { path } = await installEngine({ build: await release(t, (req, res) => res.end(body)) });
  assert.deepEqual([path, readFileSync(path).equals(body), left()], [enginePath(), true, [path.split(/[\\/]/).at(-1)]]);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o700);
});

test('a wrong checksum, a cut or stalled download, too much data and an error page change nothing', async (t) => {
  emptyConfig(t);
  const wrong = Buffer.from(body); wrong[1000] ^= 1;
  const cases: Record<string, [import('node:http').RequestListener, RegExp]> = {
    '한 비트가 다르다': [(req, res) => res.end(wrong), /고정한 것과 다릅니다/],
    '짧다': [(req, res) => res.end(body.subarray(0, 1000)), /고정한 것과 다릅니다/],
    '도중에 끊긴다': [(req, res) => { res.setHeader('content-length', body.length); res.write(body.subarray(0, 100_000)); setTimeout(() => res.destroy(), 30); }, /내려받지 못했습니다/],
    '더 오지 않는다': [(req, res) => { res.setHeader('content-length', body.length); res.write(body.subarray(0, 100_000)); }, /응답이 끊겼습니다/],
    '끝없이 온다': [(req, res) => { const more = () => { while (!res.destroyed && res.write(body)); }; res.on('drain', more).on('error', () => {}); more(); }, /더 큰 파일/],
    '없는 파일': [(req, res) => { res.statusCode = 404; res.end('no'); }, /HTTP 404/],
  };
  for (const already of [false, true]) {
    if (already) writeFileSync(enginePath(), 'the one from before');
    for (const [name, [answer, says]] of Object.entries(cases)) {
      await assert.rejects(installEngine({ build: await release(t, answer), stalled: 300 }), says, name);
      assert.deepEqual(left(), already ? [enginePath().split(/[\\/]/).at(-1)] : [], name);
      if (already) assert.equal(readFileSync(enginePath(), 'utf8'), 'the one from before');
    }
  }
  // 받아 둔 파일을 줄 때도 같은 확인을 거친다.
  assert.ok(process.env.AXIOTH_CONFIG_DIR);
  const file = join(process.env.AXIOTH_CONFIG_DIR, 'given');
  writeFileSync(file, wrong);
  await assert.rejects(installEngine({ from: file }), /고정한 것과 다릅니다/);
  assert.equal(readFileSync(enginePath(), 'utf8'), 'the one from before');
  // 고정한 것이 아닌 파일은 실행하지 않는다.
  assert.equal((await engineState()).state, 'changed');
  await assert.rejects(requireEngine(), /실행하지 않았습니다/);
  assert.deepEqual(await removeEngine(), [enginePath()]);
  assert.deepEqual(left(), []);
});

test('without the engine nothing is fetched or switched by itself: the commands say what to run, and the current load stays', async (t) => {
  const box = emptyConfig(t);
  // 만들 때의 저장소가 무엇이든 여기서는 내장 저장소로 만든다.
  const { dir, id, manifest } = await makeLoad(box.project, { data: ':a a :B .', store: 'wasm' });
  const run = (...args: string[]) => new Promise<{ code: string | number; stdout: string; stderr: string }>((done) => execFile(process.execPath, [BIN, ...args], { cwd: box.project, env: box.env, encoding: 'utf8' }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr })));
  for (const args of [['infer', '--store', 'native'], ['store', 'use', 'native']]) {
    const r = await run(...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.stderr, /설치되어 있지 않습니다.*axioth store install/);
  }
  assert.equal(JSON.parse(readFileSync(join(dir, 'current.json'), 'utf8')).id, id);
  assert.deepEqual(readdirSync(join(dir, 'loads')).filter((n) => n !== '.lock'), [id]);
  assert.ok(!existsSync(join(box.env.AXIOTH_CONFIG_DIR, 'store')));
  const status = await run('store');
  assert.match(status.stdout, /설치되지 않음[\s\S]*wasm \(기본\)[\s\S]*1개/);
  // 다른 컴퓨터에서 디스크 저장소로 만든 적재본: 읽으려면 무엇이 있어야 하는지 말한다.
  writeFileSync(join(dir, 'loads', id, 'manifest.json'), JSON.stringify({ ...manifest, store: `oxigraph ${VERSION} (native)` }));
  assert.match((await run('query', '-e', 'ASK {}')).stderr, /axioth store install/);
  assert.equal((await run('store', 'use', 'wasm')).code, 0);
  assert.match((await run('store')).stdout, /wasm \(axioth store use\)/);
  assert.equal((await run('infer', '--store', 'other')).code, 1);
});

test('one line is shown for a large load in the built-in store, and only then', async (t) => {
  emptyConfig(t);
  assert.ok(process.env.AXIOTH_CONFIG_DIR);
  mkdirSync(process.env.AXIOTH_CONFIG_DIR, { recursive: true });
  assert.equal(await largeHint('wasm', LARGE - 1, 'axioth load'), null);
  assert.equal(await largeHint('native', LARGE * 9, 'axioth load'), null);
  const hint = await largeHint('wasm', LARGE, 'axioth load --store native');
  assert.ok(hint);
  assert.match(hint, /^사실이 [\d,]+개라 .*axioth store install && axioth load --store native$/);
  assert.ok(!hint.includes('\n'));
  assert.deepEqual(readdirSync(process.env.AXIOTH_CONFIG_DIR), []);
});
