// 프로그램을 실행하는 드라이버가 쓰는 단 하나의 길. 이 함수 밖에서 child_process를 부르지 않는다.
//   - 셸을 거치지 않는다(spawn의 인자 배열). 인자는 드라이버의 코드가 정한다.
//   - 빈 임시 폴더를 새로 만들어 거기서 실행하고, 끝나면 지운다. 프로젝트 폴더의 설정이나 파일이 그 프로그램에 읽히지 않는다.
//   - 환경 변수는 아래 목록과 드라이버가 더한 것만 넘긴다. 이 터미널의 다른 값(키, 토큰, DB 주소)은 넘어가지 않는다.
//   - 취소되면 프로세스(와 그것이 띄운 것들)를 끝낸다: 먼저 SIGTERM, 그래도 살아 있으면 SIGKILL.
//   - 종료 코드가 0이 아니어도 던지지 않고 표준 출력과 함께 돌려준다. 실측에서 claude와 codex 둘 다 실패의 내용을 표준 출력의 JSON에 실었다.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlmError } from './driver.mjs';

/** 넘기는 환경 변수: 프로그램을 찾고(PATH), 그 프로그램이 제 로그인과 설정을 찾는 데(HOME 등) 필요한 것. */
export const PASSED_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'];
/** 프로그램 하나가 낼 수 있는 출력의 크기(표준 출력과 오류를 합쳐). SIGTERM 뒤 SIGKILL까지 기다리는 시간. */
export const MAX_OUTPUT = 4 * 1024 * 1024;
export const KILL_AFTER_MS = 2000;

/**
 * @param {{ file: string, args: string[] | ((dir: string) => string[]), input?: string, signal?: AbortSignal, env?: Record<string, string>, maxOutput?: number,
 *   prepare?: (dir: string) => Promise<void> | void, onSpawn?: (child: import('node:child_process').ChildProcess, dir: string) => void }} options
 *   file: 실행 파일의 이름(PATH에서 찾는다)이나 경로. args: 고정한 인자. 임시 폴더의 경로가 들어가는 인자가 있으면 함수로 준다(그 폴더의 경로를 받는다).
 *   input: 표준 입력으로 넘길 글. prepare: 실행 전에 임시 폴더에 파일을 둘 때(스키마 파일 등).
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string }>}
 *   프로그램이 없으면 LlmError('not_installed'), 취소되면 signal.reason을 던진다. 어느 경우든 프로세스가 끝나고 임시 폴더가 지워진 뒤에 돌아온다.
 */
export async function runCommand({ file, args, input = '', signal, env = {}, maxOutput = MAX_OUTPUT, prepare, onSpawn }) {
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'axioth-llm-'));
  try {
    await prepare?.(dir);
    signal?.throwIfAborted();
    const passed = Object.fromEntries(PASSED_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
    return await new Promise((resolve, reject) => {
      // 제 프로세스 묶음의 머리로 띄운다: 끝낼 때 그것이 띄운 것들까지 함께 끝낸다(Windows에는 없는 개념이라 그 프로세스만 끝낸다).
      const group = process.platform !== 'win32';
      const child = spawn(file, typeof args === 'function' ? args(dir) : args, { cwd: dir, env: { ...passed, ...env }, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: group });
      let out = [], err = [], size = 0, failure = null, timer = null, spawned = false;
      const kill = (sig) => { try { if (group && child.pid) process.kill(-child.pid, sig); else child.kill(sig); } catch { /* 이미 끝났다 */ } };
      const stop = (why) => {
        if (failure) return;
        failure = why;
        if (!spawned) return;
        kill('SIGTERM');
        timer = setTimeout(() => kill('SIGKILL'), KILL_AFTER_MS);
      };
      const onAbort = () => stop(signal.reason ?? new LlmError('cancelled'));
      signal?.addEventListener('abort', onAbort, { once: true });
      const take = (list) => (chunk) => { size += chunk.length; if (size > maxOutput) stop(new LlmError('bad_output', { detail: 'too_large' })); else list.push(chunk); };
      child.stdout.on('data', take(out));
      child.stderr.on('data', take(err));
      // 프로그램이 입력을 다 읽기 전에 끝나도(EPIPE) 그 자체는 실패가 아니다. 종료 코드가 말한다.
      child.stdin.on('error', () => {});
      child.once('spawn', () => { spawned = true; onSpawn?.(child, dir); if (failure) { kill('SIGTERM'); timer = setTimeout(() => kill('SIGKILL'), KILL_AFTER_MS); } else child.stdin.end(input); });
      child.once('error', (e) => {
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        reject(failure ?? (e.code === 'ENOENT' || e.code === 'EACCES' ? new LlmError('not_installed') : new LlmError('upstream_error', { detail: 'spawn' })));
      });
      child.once('close', (code, sig) => {
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        if (failure) reject(failure);
        else resolve({ code, signal: sig, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
