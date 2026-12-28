export interface CommandOptions {
  file: string;
  args: string[] | ((dir: string) => string[]);
  input?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  maxOutput?: number;
  prepare?: (dir: string) => Promise<void> | void;
  watch?: (line: string) => Error | undefined;
  onSpawn?: (child: import('node:child_process').ChildProcess, dir: string) => void;
}
export interface CommandResult { code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }

// 프로그램을 실행하는 드라이버가 쓰는 단 하나의 길. 이 함수 밖에서 child_process를 부르지 않는다.
//   - 셸을 거치지 않는다(spawn의 인자 배열). 인자는 드라이버의 코드가 정한다.
//   - 빈 임시 폴더를 새로 만들어 거기서 실행하고, 끝나면 지운다. 프로젝트 폴더의 설정이나 파일이 그 프로그램에 읽히지 않는다.
//   - 환경 변수는 아래 목록과 드라이버가 더한 것만 넘긴다. 이 터미널의 다른 값(키, 토큰, DB 주소)은 넘어가지 않는다.
//   - 취소되면 프로세스(와 그것이 띄운 것들)를 끝낸다: 먼저 SIGTERM, 그래도 살아 있으면 SIGKILL.
//   - 어떻게 끝났든, 머리 프로세스가 끝나면 그것이 띄운 것들을 남기지 않는다. 묶음을 벗어난 것(setsid)이 출력을 쥐고 있어도 정한 시간 뒤에는 돌아온다.
//   - 이 프로그램이 도중에 끝나면(process 'exit') 도는 것을 모두 끝내고 폴더를 지운다.
//   - 종료 코드가 0이 아니어도 던지지 않고 표준 출력과 함께 돌려준다. 실측에서 claude와 codex 둘 다 실패의 내용을 표준 출력의 JSON에 실었다.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { LlmError } from './driver.mjs';

/** 넘기는 환경 변수: 프로그램을 찾고(PATH), 그 프로그램이 제 로그인과 설정을 찾는 데(HOME 등) 필요한 것. */
export const PASSED_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'];
/** 이 실행이 띄운 것임을 알아보는 표시(값은 그 실행의 임시 폴더). 묶음을 벗어난 프로세스를 찾는 데 쓴다. */
export const RUN_MARK = 'AXIOTH_LLM_RUN';
/** 프로그램 하나가 낼 수 있는 출력의 크기(표준 출력과 오류를 합쳐). SIGTERM 뒤 SIGKILL까지 기다리는 시간. 머리가 끝난 뒤 출력이 닫히기를 기다리는 시간. */
export const MAX_OUTPUT = 4 * 1024 * 1024;
export const KILL_AFTER_MS = 2000;
export const DRAIN_MS = 1000;

// 제 프로세스 묶음의 머리로 띄운다: 끝낼 때 그것이 띄운 것들까지 함께 끝낸다(Windows에는 없는 개념이라 그 프로세스만 끝낸다).
const GROUP = process.platform !== 'win32';

/** 묶음을 벗어난(setsid) 자손을 표시로 찾아 끝낸다. /proc이 있는 Linux에서만 된다. 찾은 것이 띄운 것이 더 있을 수 있어 없을 때까지(몇 번까지) 본다. */
function sweep(dir: string) {
  if (process.platform !== 'linux') return;
  const mark = Buffer.from(`${RUN_MARK}=${dir}\0`);
  for (let round = 0; round < 5; round++) {
    let found = 0;
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      try { if (readFileSync(`/proc/${pid}/environ`).includes(mark)) { process.kill(Number(pid), 'SIGKILL'); found++; } } catch { /* 남의 것이거나 그 사이에 끝났다 */ }
    }
    if (!found) return;
  }
}

/** 지금 도는 것들. @type {Set<{ dir: string, kill: (sig: NodeJS.Signals) => void }>} */
const live = new Set<{ dir: string, kill: (signal: NodeJS.Signals) => void }>();
/** 도는 것을 모두 바로(기다림 없이) 끝내고 폴더를 지운다. 이 프로그램이 끝나는 자리에서 부른다. */
export function killAllRunning() {
  for (const run of live) {
    run.kill('SIGKILL');
    sweep(run.dir);
    try { rmSync(run.dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 지울 수 있는 만큼만 */ }
  }
  live.clear();
}
let hooked = false;

/**
 * @param {{ file: string, args: string[] | ((dir: string) => string[]), input?: string, signal?: AbortSignal, env?: Record<string, string>, maxOutput?: number,
 *   prepare?: (dir: string) => Promise<void> | void, watch?: (line: string) => Error | undefined, onSpawn?: (child: import('node:child_process').ChildProcess, dir: string) => void }} options
 *   file: 실행 파일의 경로. args: 고정한 인자. 임시 폴더의 경로가 들어가는 인자가 있으면 함수로 준다(그 폴더의 경로를 받는다).
 *   watch: 표준 출력의 한 줄이 올 때마다 본다. 오류를 돌려주면 프로세스를 바로 끝내고 그 오류를 던진다(더 두면 안 되는 것이 보일 때).
 *   input: 표준 입력으로 넘길 글. prepare: 실행 전에 임시 폴더에 파일을 둘 때(스키마 파일 등).
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string }>}
 *   프로그램이 없으면 LlmError('not_installed'), 취소되면 signal.reason을 던진다. 어느 경우든 프로세스가 끝나고 임시 폴더가 지워진 뒤에 돌아온다.
 */
export async function runCommand({ file, args, input = '', signal, env = {}, maxOutput = MAX_OUTPUT, prepare, watch, onSpawn }: CommandOptions) {
  signal?.throwIfAborted();
  if (!hooked) { hooked = true; process.on('exit', killAllRunning); }
  // 폴더를 만드는 것과 적어 두는 것 사이에 틈이 없게 기다림 없이 만든다.
  const dir = mkdtempSync(join(tmpdir(), 'axioth-llm-'));
  const run = { dir, kill: (_sig: NodeJS.Signals) => {} };
  live.add(run);
  try {
    await prepare?.(dir);
    signal?.throwIfAborted();
    const passed = Object.fromEntries(PASSED_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
    return await new Promise<CommandResult>((resolve, reject) => {
      const child = spawn(file, typeof args === 'function' ? args(dir) : args, { cwd: dir, env: { ...passed, ...env, [RUN_MARK]: dir }, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: GROUP });
      let out: Buffer[] = [], err: Buffer[] = [], size = 0, failure: unknown = null, timer: NodeJS.Timeout | undefined, drain: NodeJS.Timeout | undefined, spawned = false, ended = false;
      run.kill = (sig) => { try { if (GROUP && child.pid) process.kill(-child.pid, sig); else child.kill(sig); } catch { /* 이미 끝났다 */ } };
      const terminate = () => { run.kill('SIGTERM'); timer = setTimeout(() => run.kill('SIGKILL'), KILL_AFTER_MS); };
      const stop = (why: unknown) => { if (failure || ended) return; failure = why; if (spawned) terminate(); };
      const onAbort = () => stop(signal?.reason ?? new LlmError('cancelled'));
      signal?.addEventListener('abort', onAbort, { once: true });
      const done = (settle: () => void) => {
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        clearTimeout(drain);
        settle();
      };
      const take = (list: Buffer[]) => (chunk: Buffer) => { size += chunk.length; if (size > maxOutput) stop(new LlmError('bad_output', { detail: 'too_large' })); else list.push(chunk); };
      child.stdout.on('data', take(out));
      if (watch) {
        const decoder = new StringDecoder('utf8');
        let rest = '';
        child.stdout.on('data', (chunk) => {
          if (failure) return;
          const lines = (rest + decoder.write(chunk)).split('\n');
          rest = lines.pop() ?? '';
          for (const line of lines) { const why = watch(line); if (why) { stop(why); return; } }
        });
      }
      child.stderr.on('data', take(err));
      // 프로그램이 입력을 다 읽기 전에 끝나도(EPIPE) 그 자체는 실패가 아니다. 종료 코드가 말한다.
      child.stdin.on('error', () => {});
      child.once('spawn', () => { spawned = true; onSpawn?.(child, dir); if (failure) terminate(); else child.stdin.end(input); });
      child.once('error', (e: NodeJS.ErrnoException) => {
        if (spawned) return;
        done(() => reject(failure ?? (e.code === 'ENOENT' || e.code === 'EACCES' ? new LlmError('not_installed', { reason: 'not_found' }) : new LlmError('upstream_error', { detail: 'spawn' }))));
      });
      // 머리가 끝났다: 정상이든 아니든 그것이 띄운 것을 남기지 않는다. 그래도 출력을 쥔 것이 있으면(찾지 못한 자손) 정한 시간 뒤에 우리 쪽을 닫는다.
      child.once('exit', () => {
        ended = true;
        clearTimeout(timer);
        run.kill('SIGKILL');
        sweep(dir);
        drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy(); }, DRAIN_MS);
      });
      child.once('close', (code, sig) => done(() => {
        if (failure) reject(failure);
        else resolve({ code, signal: sig, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
      }));
    });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    live.delete(run);
  }
}
