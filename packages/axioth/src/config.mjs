// 이 컴퓨터에만 두는 설정: 로그인 토큰(credentials.json)과 DB 연결(connections.json). Workspace 명령과 db 명령이 함께 쓴다.
// 위치는 $AXIOTH_CONFIG_DIR, 없으면 $XDG_CONFIG_HOME/axioth, 없으면 ~/.config/axioth다.
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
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

/** 비밀값이 든 설정 파일을 쓴다: 폴더는 0700, 파일은 0600. 쓴 파일의 경로를 돌려준다. */
export async function writeSecret(name, data) {
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name);
  await writeFile(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  await chmod(file, 0o600);
  return file;
}
