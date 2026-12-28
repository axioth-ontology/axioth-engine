export interface EngineOptions {
  cwd: string;
  input?: string | ((write: (text: string | Buffer) => Promise<void>) => Promise<void>);
  lines?: number;
  memory?: number;
  onData?: (chunk: Buffer) => void | Promise<void>;
}

// 네이티브 Oxigraph를 실행하는 단 하나의 길. 서버로 띄우지 않는다: 일 하나에 프로세스 하나를 띄우고, 표준 입출력으로만 주고받는다.
//   포트를 열지 않는다   Oxigraph의 HTTP 서버에는 인증이 없고 Host도 보지 않는다. 열면 이 컴퓨터의 다른 프로그램과 웹 페이지(DNS 리바인딩)가
//                        axioth serve의 짝짓기와 범위를 거치지 않고 그래프를 읽는다. 열지 않으면 그 길이 없고, 포트 충돌도 없다.
//   질의는 표준 입력으로 명령줄에 싣지 않는다(다른 사용자가 프로세스 목록에서 볼 수 있다).
//   환경                 토큰과 비밀번호가 든 환경 변수를 넘기지 않는다.
//   정리                 우리가 어떻게 끝나든(강제 종료도) 띄운 것이 남지 않는다: 지킴이 프로세스가 파이프가 끊기는 것을 보고 끝낸다.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { basename, isAbsolute } from 'node:path';

const PASSED = ['SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR'];
const cleanEnv = () => Object.fromEntries(PASSED.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));

/**
 * 지킴이: 띄운 프로세스의 번호를 받아 적고, 파이프가 끊기면(우리가 죽으면) 남은 것을 끝낸다.
 * Node에는 부모가 죽으면 자식도 끝내는 길이 없다. 스스로 치우는 코드는 SIGKILL 앞에서 돌지 못한다.
 */
const KEEPER = `const live=new Set();let rest='';for(const s of ['SIGINT','SIGTERM','SIGHUP'])process.on(s,()=>{});
process.stdin.on('data',(d)=>{const lines=(rest+d).split('\\n');rest=lines.pop();for(const l of lines)l[0]==='+'?live.add(+l.slice(1)):live.delete(+l.slice(1))});
const end=()=>{for(const p of live)try{process.kill(p,'SIGKILL')}catch{}process.exit()};process.stdin.on('end',end).on('error',end)`;

let keeper: import("node:child_process").ChildProcessByStdio<import("node:stream").Writable, null, null> | null = null;
function watched(child: import("node:child_process").ChildProcess) {
  if (!keeper || keeper.exitCode !== null || keeper.signalCode !== null) {
    keeper = spawn(process.execPath, ['-e', KEEPER], { stdio: ['pipe', 'ignore', 'ignore'], env: cleanEnv(), windowsHide: true, detached: process.platform !== 'win32' });
    keeper.on('error', () => {});
    keeper.stdin.on('error', () => {});
    // 지킴이 때문에 우리가 끝나지 못하는 일이 없게 한다.
    keeper.unref();
    if ('unref' in keeper.stdin && typeof keeper.stdin.unref === 'function') keeper.stdin.unref();
  }
  const to = keeper.stdin;
  to.write(`+${child.pid}\n`);
  child.once('exit', () => to.write(`-${child.pid}\n`));
}

/** 표준 출력을 글 하나로 받을 때의 상한(바이트). JS의 문자열 하나에 담을 수 있는 크기보다 작게 둔다. */
export const MAX_OUTPUT = 400 * 1024 * 1024;
/** 질의 하나가 쓸 수 있는 메모리. 내장 저장소는 4GB에서 스스로 멈추지만 네이티브에는 끝이 없어, 정렬 하나가 컴퓨터를 멈추게 할 수 있다. Linux에서만 잰다. */
export const MEMORY = Math.max(4 * 1024 ** 3, Math.floor(totalmem() / 2));
const residentOf = (pid: number) => { try { const [, resident, shared] = readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ').map(Number); return (resident - shared) * 4096; } catch { return 0; } };

/** 고칠 길. 이 프로세스가 내는 오류는 짝지은 페이지로도 간다: 이 컴퓨터의 경로(사용자 이름이 든다)를 싣지 않는다. */
const REBUILD = '적재본의 파일은 그대로이니 axioth infer로 새 적재본을 만들면 색인도 새로 만듭니다';
function reasonOf(said: string, args: string[]) {
  // 엔진은 파일을 못 읽으면 자리를 앞줄에, "One or more files failed to load"를 끝줄에 적는다.
  const reason = /^Error while loading file .*$/m.exec(said)?.[0] ?? /^Error: (.*)$/m.exec(said)?.[1] ?? /^(?:Error while|Failed to|thread '.*panicked).*$/m.exec(said)?.[0] ?? said.trim().split('\n').at(-1) ?? '';
  const text = args.filter((a) => isAbsolute(a)).reduce((t, path) => t.replaceAll(path, basename(path)), reason);
  return /^Corruption|^IO error: No such file/.test(text) ? `디스크 저장소의 색인이 깨졌습니다. ${REBUILD}. (${text})` : text;
}

/**
 *   input: 표준 입력(글이거나, 흘려 쓰는 함수). lines: 표준 출력에서 이만큼의 줄을 받으면 끝낸다. onData: 출력을 모으지 않고 조각마다 넘긴다.
 *   memory: 이만큼을 넘겨 쓰면 끝낸다(Linux).
 * @returns 표준 출력. 실패하면 던진다
 */
export function runEngine(file: string, args: string[], { cwd, input = '', lines, memory, onData }: EngineOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const chunks: Buffer[] = [];
    let size = 0, newlines = 0, enough = false, failure: unknown = null, said = '';
    const stop = (why: unknown) => { failure ??= why; child.kill('SIGKILL'); };
    child.once('spawn', () => {
      watched(child);
      if (typeof input === 'string') { child.stdin.end(input); return; }
      // 엔진이 입력을 다 받기 전에 끝났으면 그 까닭은 종료 코드와 오류 글이 말한다. 입력을 만들다 난 오류만 여기서 멈춘다.
      let refused: Error | null = null;
      input((text) => new Promise((ok, no) => {
        if (child.stdin.destroyed) return no(refused ??= new Error('저장소 프로세스가 입력을 다 받기 전에 끝났습니다.'));
        child.stdin.write(text, (e) => (e ? no(refused ??= e) : ok()));
      })).then(() => child.stdin.end(), (e) => { if (e !== refused) stop(e); });
    });
    const timer = memory && process.platform === 'linux' ? setInterval(() => { if (child.pid && residentOf(child.pid) > memory) stop(new Error(`질의가 메모리를 ${(memory / 1024 ** 3).toFixed(1)}GB 넘게 써서 멈췄습니다. 범위를 좁히거나 LIMIT을 두세요.`)); }, 200) : null;
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      if (enough || failure) return;
      if (onData) {
        const wait = onData(chunk);
        if (wait) { child.stdout.pause(); wait.then(() => child.stdout.resume(), stop); }
        return;
      }
      size += chunk.length;
      if (size > MAX_OUTPUT) return stop(new Error(`질의의 결과가 너무 큽니다(${MAX_OUTPUT / 1024 ** 2}MB까지). 범위를 좁히거나 LIMIT을 두세요.`));
      chunks.push(chunk);
      if (lines) { for (let at = -1; (at = chunk.indexOf(10, at + 1)) >= 0;) newlines++; if (newlines >= lines) { enough = true; child.kill('SIGKILL'); } }
    });
    child.stderr.setEncoding('utf8').on('data', (t: string) => { said = (said + t).slice(-8000); });
    child.once('error', (e) => { if (timer) clearInterval(timer); reject(new Error(`디스크 저장소를 실행하지 못했습니다(${('code' in e ? e.code : undefined) ?? '알 수 없는 까닭'}). ${existsSync(cwd) ? 'axioth store install로 다시 설치하세요' : `색인의 폴더가 없습니다. ${REBUILD}`}.`)); });
    child.once('close', (code, signal) => {
      if (timer) clearInterval(timer);
      if (failure) return reject(failure);
      if (code === 0 || enough) return resolve(Buffer.concat(chunks).toString('utf8'));
      const reason = reasonOf(said, args);
      reject(new Error(signal ? `저장소 프로세스가 도중에 끝났습니다(${signal}). 자료는 그대로입니다. 다시 실행하세요.` : reason || `저장소 프로세스가 실패했습니다(종료 코드 ${code}).`));
    });
  });
}
