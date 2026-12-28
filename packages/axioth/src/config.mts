// 이 컴퓨터에만 두는 설정: 로그인 토큰(credentials.json)과 DB 연결(connections.json). Workspace 명령과 db 명령이 함께 쓴다.
// 위치는 $AXIOTH_CONFIG_DIR, 없으면 $XDG_CONFIG_HOME/axioth, 없으면 ~/.config/axioth다.
import { randomBytes } from 'node:crypto';
import { chmod, link, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

function errorCode(e: unknown) {
  return e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : '';
}

export function configDir() {
  return process.env.AXIOTH_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'axioth');
}

/** JSON 파일을 읽는다. 없으면 null. */
export async function readJson<T = Record<string, unknown>>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return null;
    throw new Error(`${file} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * 비밀값이 든 파일을 다른 사용자도 읽을 수 있게 넓혀져 있으면 0600으로 되돌린다. Windows에는 이 권한이 없다.
 * @returns {Promise<'tight' | 'tightened' | 'stuck'>} stuck: 되돌리지 못했다(권한을 지원하지 않는 디스크, 다른 사용자의 파일)
 */
export async function tightenSecret(file: string): Promise<'tight' | 'tightened' | 'stuck'> {
  const loose = async () => process.platform !== 'win32' && Boolean((await stat(file)).mode & 0o077);
  try {
    if (!(await loose())) return 'tight';
    await chmod(file, 0o600);
    return (await loose()) ? 'stuck' : 'tightened';
  } catch (e) { return errorCode(e) === 'ENOENT' ? 'tight' : 'stuck'; }
}

/** 비밀값이 든 설정 파일을 쓴다: 폴더는 0700, 파일은 0600. 쓴 파일의 경로를 돌려준다. */
export async function writeSecret(name: string, data: unknown) {
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name);
  await writeFile(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  await chmod(file, 0o600);
  return file;
}

/** writeSecret과 같되, 옆에 다 쓴 뒤 이름을 바꿔 넣는다: 쓰다가 끊겨도 옛 파일이 온전하고, 읽는 쪽은 반쯤 쓴 파일을 보지 않는다. */
export async function replaceSecret(name: string, data: unknown) {
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name), tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } catch (e) { await rm(tmp, { force: true }); throw e; }
  return file;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return errorCode(e) === 'EPERM'; } };

/**
 * 이 컴퓨터의 모든 axioth 가운데 하나만 work를 돌린다. 설정 폴더의 잠금 파일(name)로 가린다.
 * 잡은 프로세스가 죽었거나 staleMs보다 오래된 잠금은 버려진 것으로 본다.
 * @template T
 * @param {string} name @param {() => Promise<T>} work
 * @param {{ waitMs: number, staleMs: number, busy?: () => Error }} options busy: waitMs 안에 잡지 못했을 때 던질 것
 * @returns {Promise<T>}
 */
export async function withLock<T>(name: string, work: () => Promise<T>, { waitMs, staleMs, busy = () => new Error(`다른 axioth가 ${name}을 쓰고 있습니다. 잠시 뒤 다시 실행하세요.`) }: { waitMs: number; staleMs: number; busy?: () => Error }) {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  const file = join(configDir(), name), mine = `${process.pid} ${randomBytes(9).toString('base64url')}`;
  for (const until = Date.now() + waitMs; ;) {
    try { await writeFile(file, mine, { flag: 'wx', mode: 0o600 }); break; } catch (e) {
      // Windows는 지워지는 중인 파일에 EPERM이나 EBUSY를 준다.
      if (errorCode(e) !== 'EEXIST' && !(process.platform === 'win32' && ['EPERM', 'EBUSY'].includes(errorCode(e)))) throw e;
    }
    const [held, info] = await Promise.all([readFile(file, 'utf8').catch(() => null), stat(file).catch(() => null)]);
    if (held !== null && info) {
      const pid = Number(held.split(' ')[0]);
      if ((pid && !alive(pid)) || Date.now() - info.mtimeMs > staleMs) {
        // 버려진 잠금을 옆으로 치운다. 그 사이 다른 프로세스가 새로 잡은 것을 치웠으면 돌려놓는다.
        const aside = `${file}.${randomBytes(6).toString('base64url')}`;
        if (await rename(file, aside).then(() => true, () => false)) {
          if ((await readFile(aside, 'utf8').catch(() => held)) !== held) await link(aside, file).catch(() => {});
          await rm(aside, { force: true });
        }
        continue;
      }
    }
    if (Date.now() > until) throw busy();
    await new Promise((r) => setTimeout(r, 50));
  }
  try { return await work(); } finally { if ((await readFile(file, 'utf8').catch(() => null)) === mine) await rm(file, { force: true }); }
}
