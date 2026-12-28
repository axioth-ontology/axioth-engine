// axioth serve의 /mcp를 여는 로컬 토큰. 이 컴퓨터의 설정 폴더에 사용자만 읽을 수 있게 둔다(0600).
// 표준 입출력(axioth mcp)에는 토큰이 없다: 에이전트가 사용자의 권한으로 직접 띄우는 프로세스다.
// Workspace의 프로젝트 키(axp_)나 로그인 토큰(axw_)과는 다른 값이다. 그것들은 서버가 확인하는 비밀이고, 여기서는 받지 않는다.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from '../config.mjs';

export const TOKEN_FILE = 'mcp-token.json';
export const TOKEN_PREFIX = 'axm_';
export const tokenPath = () => join(configDir(), TOKEN_FILE);
const SHAPE = new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);

/** 파일에 적힌 토큰. 없거나 꼴이 다르면 null. 권한이 넓혀져 있으면 다시 좁히고 그랬다고 알린다(tightened). */
async function read(file: string) {
  let text;
  try { text = await readFile(file, 'utf8'); } catch { return null; }
  let token: unknown = null;
  try { token = JSON.parse(text).token; } catch {}
  if (typeof token !== 'string' || !SHAPE.test(token)) return null;
  let tightened = false;
  if (process.platform !== 'win32' && ((await stat(file)).mode & 0o077)) { await chmod(file, 0o600); tightened = true; }
  return { token, tightened };
}

/**
 * 로컬 토큰을 읽는다. 없으면 만든다. rotate면 새로 만든다: 옛 토큰은 그때부터 통하지 않는다(떠 있는 axioth serve도 요청마다 이 파일을 본다).
 * 여러 프로세스가 동시에 처음 만들어도 토큰은 하나다: 먼저 만든 쪽의 것을 모두가 읽는다.
 * @returns {Promise<{ token: string, file: string, created: boolean, tightened: boolean }>} tightened: 다른 사용자가 읽을 수 있게 넓혀져 있던 권한을 되돌렸다
 */
export async function localToken({ rotate = false } = {}) {
  const file = tokenPath();
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  const body = () => JSON.stringify({ token: TOKEN_PREFIX + randomBytes(32).toString('base64url'), createdAt: new Date().toISOString() }, null, 2) + '\n';
  if (rotate) {
    // 옆에 쓴 뒤 이름을 바꾼다: 읽는 쪽은 옛 것이나 새 것 가운데 하나만 본다.
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, body(), { mode: 0o600 });
    await rename(tmp, file);
    return { ...(await read(file)), file, created: true, tightened: false };
  }
  const saved = await read(file);
  if (saved) return { ...saved, file, created: false };
  // 없을 때만 만든다(wx). 그 사이에 다른 프로세스가 만들었으면 그것을 읽는다. 있는 파일은 덮어쓰지 않는다:
  // 덮어쓰면 다른 프로세스가 방금 돌려준 토큰이 죽는다.
  let created = false;
  try {
    const handle = await open(file, 'wx', 0o600);
    try { await handle.writeFile(body()); created = true; } finally { await handle.close(); }
  } catch (e) {
    if (!(e instanceof Error && 'code' in e) || e.code !== 'EEXIST') throw e;
  }
  for (let i = 0; i < 100; i++) {
    const now = await read(file);
    if (now) return { ...now, file, created };
    // 다른 프로세스가 막 만들어 쓰는 중이다.
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`로컬 토큰 파일이 깨졌습니다: ${file}. \`axioth mcp token --rotate\`로 다시 만드세요.`);
}

/**
 * 지금 통하는 토큰을 알려 주는 함수. 요청마다 파일을 읽는다: 기억해 두면 바꾸는 순간과 겹쳤을 때 옛 토큰이 남을 수 있다.
 * 파일이 없어졌거나 깨졌으면 null: 어떤 토큰도 통하지 않는다.
 * @param {{ onTightened?: (file: string) => void }} [options]
 * @returns {() => Promise<string | null>}
 */
export function tokenWatcher({ onTightened = () => {} }: { onTightened?: (file: string) => void } = {}) {
  const file = tokenPath();
  return async () => {
    const now = await read(file).catch(() => null);
    if (now?.tightened) onTightened(file);
    return now?.token ?? null;
  };
}

const digest = (text: string) => createHash('sha256').update(text).digest();
/** Authorization 머리가 이 토큰을 든 Bearer인가. 일정한 시간에 견준다. 토큰이 없으면(null) 아무것도 맞지 않는다. */
export function bearerMatches(authorization: string | undefined | null, token: string | null | undefined) {
  const m = /^Bearer (\S{1,300})$/.exec(authorization ?? '');
  return timingSafeEqual(digest(m ? m[1] : ''), digest(token ?? '\u0000no token')) && Boolean(m) && typeof token === 'string';
}
