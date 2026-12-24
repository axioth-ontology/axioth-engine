// axioth serve의 /mcp를 여는 로컬 토큰. 이 컴퓨터의 설정 폴더에 사용자만 읽을 수 있게 둔다(0600).
// 표준 입출력(axioth mcp)에는 토큰이 없다: 에이전트가 사용자의 권한으로 직접 띄우는 프로세스다.
// Workspace의 프로젝트 키(axp_)나 로그인 토큰(axw_)과는 다른 값이다. 그것들은 서버가 확인하는 비밀이고, 여기서는 받지 않는다.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir, readJson, writeSecret } from '../config.mjs';

export const TOKEN_FILE = 'mcp-token.json';
export const TOKEN_PREFIX = 'axm_';
export const tokenPath = () => join(configDir(), TOKEN_FILE);

/**
 * 로컬 토큰을 읽는다. 없으면 만든다. rotate면 새로 만든다(옛 토큰은 그때부터 통하지 않는다).
 * @returns {Promise<{ token: string, file: string, created: boolean }>}
 */
export async function localToken({ rotate = false } = {}) {
  const file = tokenPath();
  const saved = rotate ? null : await readJson(file).catch(() => null);
  if (typeof saved?.token === 'string' && new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`).test(saved.token)) {
    // 누가 권한을 넓혀 놓았으면 다시 좁힌다.
    if (process.platform !== 'win32' && ((await stat(file)).mode & 0o077)) await chmod(file, 0o600);
    return { token: saved.token, file, created: false };
  }
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  await writeSecret(TOKEN_FILE, { token, createdAt: new Date().toISOString() });
  return { token, file, created: true };
}

const digest = (text) => createHash('sha256').update(text).digest();
/** Authorization 머리가 이 토큰을 든 Bearer인가. 일정한 시간에 견준다. */
export function bearerMatches(authorization, token) {
  const m = /^Bearer (\S{1,300})$/.exec(authorization ?? '');
  return timingSafeEqual(digest(m ? m[1] : ''), digest(token)) && Boolean(m);
}
