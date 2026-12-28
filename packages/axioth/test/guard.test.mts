// 테스트 도구의 안전장치: 테스트가 진짜 홈의 설정에 닿지 못한다. 진짜 홈 노릇은 임시 폴더가 한다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { configDir } from '../src/config.mjs';
import { REAL_HOME } from './helpers/guard.mjs';

test('tests run with an empty home and cannot start a process that would reach the real one', (t) => {
  assert.notEqual(realpathSync(homedir()), REAL_HOME);
  assert.ok(configDir().startsWith(homedir()));
  assert.throws(() => spawnSync(process.execPath, ['-v'], { env: { HOME: REAL_HOME } }), /진짜 홈에 닿으려 합니다/);

  // 진짜 홈에 .axioth가 있고 그 아래 폴더에서 띄우는 경우: HOME을 바꿔도 위로 올라가면 닿는다.
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'axioth-real-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.axioth')); mkdirSync(join(home, 'below')); mkdirSync(join(home, 'own', '.axioth'), { recursive: true });
  const file = join(home, 'try.mjs');
  writeFileSync(file, `import ${JSON.stringify(new URL('./helpers/guard.mjs', import.meta.url).href)};
    import { spawnSync } from 'node:child_process';
    const go = (cwd) => { try { spawnSync(process.execPath, ['-v'], { cwd, env: { HOME: ${JSON.stringify(tmpdir())} } }); return 'ran'; } catch (e) { return /진짜 홈/.test(e.message) ? 'blocked' : e.message; } };
    console.log(JSON.stringify([go(${JSON.stringify(join(home, 'below'))}), go(${JSON.stringify(join(home, 'own'))}), go(undefined)]));`);
  const r = spawnSync(process.execPath, [file], { cwd: tmpdir(), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmpdir(), AXIOTH_TEST_REAL_HOME: home } });
  assert.deepEqual(JSON.parse(r.stdout || 'null'), ['blocked', 'ran', 'ran'], r.stderr);
  assert.ok(existsSync(home));
});

test('every test file of the CLI loads the guard before anything else', () => {
  const here = new URL('.', import.meta.url);
  for (const name of readdirSync(here).filter((n) => n.endsWith('.test.mjs'))) {
    const first = readFileSync(new URL(name, here), 'utf8').split('\n').find((l) => l.startsWith('import '));
    assert.equal(first, "import './helpers/guard.mjs';", name);
  }
});
