// 테스트가 이 컴퓨터의 진짜 홈(~/.axioth, ~/.config/axioth, 로그인, 연결)을 읽거나 쓰지 못하게 막는다.
// 테스트 파일마다 맨 먼저 불러온다(import './helpers/guard.mjs'). 빠진 파일이 있으면 guard.test.mjs가 실패한다.
// HOME을 임시 폴더로 바꾸는 것만으로는 모자란다. 프로젝트 폴더는 실행한 폴더에서 위로 올라가며 찾으므로, 진짜 홈 아래에서 띄우면
// HOME이 무엇이든 ~/.axioth에 닿는다(실제로 그렇게 오너의 설정에 적힌 일이 있었다). 그래서 셋을 한다.
//   1. 이 프로세스의 HOME과 설정 변수를 빈 임시 폴더의 것으로 바꾼다. 로그인 토큰과 접속 주소의 환경 변수는 지운다.
//   2. 실행 폴더를 그 임시 폴더로 옮긴다.
//   3. 자식 프로세스를 띄울 때마다 본다: HOME이 진짜 홈이거나, 실행 폴더에서 위로 올라가면 진짜 홈의 .axioth에 닿으면 띄우지 않고 던진다.
import child_process from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
/** 진짜 홈. 테스트 실행기가 이미 바꿔 둔 HOME을 물려받은 프로세스에서는 처음의 것을 물려받는다. */
export const REAL_HOME = real(process.env.AXIOTH_TEST_REAL_HOME || homedir());
process.env.AXIOTH_TEST_REAL_HOME = REAL_HOME;

/** @param {{ command?: string }} [options] command: git은 .axioth를 찾지 않으므로 실행 폴더를 보지 않는다(판을 말할 때 저장소에서 부른다). @returns {string | null} 이 환경과 폴더로 띄우면 진짜 홈에 닿는 까닭. 닿지 않으면 null */
export function touchesRealHome({ cwd = process.cwd(), env = process.env, command }: { cwd?: string | URL, env?: NodeJS.ProcessEnv, command?: string } = {}) {
  const home = env.HOME ?? (process.platform === 'win32' ? env.USERPROFILE : undefined);
  if (home !== undefined && real(home) === REAL_HOME) return `HOME이 진짜 홈(${REAL_HOME})입니다`;
  if (command === 'git') return null;
  for (let dir = real(cwd instanceof URL ? fileURLToPath(cwd) : cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.axioth'))) return dir === REAL_HOME ? `실행 폴더 ${cwd}에서 위로 올라가면 진짜 홈의 .axioth에 닿습니다` : null;
    if (dir === dirname(dir)) return null;
  }
}

/** 이 파일을 불러오기 전의 실행 폴더. 명령줄에서 받은 상대 경로를 푸는 데 쓴다. */
export const STARTED_IN = process.cwd();

// HOME과 실행 폴더는 프로세스의 것이라 워커에서는 바꿀 수 없다.
if (isMainThread) {
  const box = mkdtempSync(join(tmpdir(), 'axioth-test-home-'));
  Object.assign(process.env, { HOME: box, USERPROFILE: box });
  for (const name of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'AXIOTH_CONFIG_DIR', 'AXIOTH_DATA_DIR', 'AXIOTH_TOKEN', 'AXIOTH_DEV_TOKEN', 'AXIOTH_PROD_TOKEN', 'AXIOTH_DSN', 'AXIOTH_URL', 'AXIOTH_PG_URL']) delete process.env[name];
  process.chdir(box);
  process.on('exit', () => { try { process.chdir(tmpdir()); rmSync(box, { recursive: true, force: true }); } catch {} });

  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync'] as const) {
    const original = child_process[name];
    const check = (args: unknown[]) => {
      const options = args.slice(1).find((a): a is import('node:child_process').CommonOptions =>
        !!a && typeof a === 'object' && !Array.isArray(a));
      const { cwd, env } = options ?? {};
      const why = touchesRealHome({ cwd, env, command: typeof args[0] === 'string' ? args[0] : undefined });
      if (why) throw new Error(`테스트가 진짜 홈에 닿으려 합니다: ${why}. 임시 폴더에서, 임시 HOME으로 띄우세요(${name} ${String(args[0])}).`);
    };
    const guarded = function (this: unknown, ...args: unknown[]) { check(args); return Reflect.apply(original, this, args); };
    // promisify(execFile)가 { stdout, stderr }를 주는 것을 지킨다.
    for (const key of Object.getOwnPropertySymbols(original)) {
      const custom: unknown = Reflect.get(original, key);
      Reflect.set(guarded, key, (...args: unknown[]) => {
        check(args);
        if (typeof custom !== 'function') throw new TypeError(String(key));
        return Reflect.apply(custom, original, args);
      });
    }
    Reflect.set(child_process, name, guarded);
  }
  syncBuiltinESMExports();
}
