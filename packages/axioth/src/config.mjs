// 이 컴퓨터에만 두는 설정: 로그인 토큰(credentials.json)과 DB 연결(connections.json). Workspace 명령과 db 명령이 함께 쓴다.
// 위치는 $AXIOTH_CONFIG_DIR, 없으면 $XDG_CONFIG_HOME/axioth, 없으면 ~/.config/axioth다.
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function configDir() {
  return process.env.AXIOTH_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'axioth');
}

/** JSON 파일을 읽는다. 없으면 null. */
export async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}

/**
 * 비밀값이 든 파일을 다른 사용자도 읽을 수 있게 넓혀져 있으면 0600으로 되돌린다. Windows에는 이 권한이 없다.
 * @returns {Promise<'tight' | 'tightened' | 'stuck'>} stuck: 되돌리지 못했다(권한을 지원하지 않는 디스크, 다른 사용자의 파일)
 */
export async function tightenSecret(file) {
  const loose = async () => process.platform !== 'win32' && Boolean((await stat(file)).mode & 0o077);
  try {
    if (!(await loose())) return 'tight';
    await chmod(file, 0o600);
    return (await loose()) ? 'stuck' : 'tightened';
  } catch (e) { return e.code === 'ENOENT' ? 'tight' : 'stuck'; }
}

/** 비밀값이 든 설정 파일을 쓴다: 폴더는 0700, 파일은 0600. 쓴 파일의 경로를 돌려준다. */
export async function writeSecret(name, data) {
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name);
  await writeFile(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  await chmod(file, 0o600);
  return file;
}

/** writeSecret과 같되, 옆에 다 쓴 뒤 이름을 바꿔 넣는다: 쓰다가 끊겨도 옛 파일이 온전하고, 읽는 쪽은 반쯤 쓴 파일을 보지 않는다. */
export async function replaceSecret(name, data) {
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name), tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } catch (e) { await rm(tmp, { force: true }); throw e; }
  return file;
}
