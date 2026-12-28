// 빈 노드의 주소를 만드는 비밀. 빈 노드의 이름에는 행의 값이 들어 있을 수 있어(템플릿으로 만든 이름), 그냥 해시하면 짐작한 값을 맞혀 볼 수 있다.
// 이 컴퓨터의 설정 폴더에 사용자만 읽을 수 있게 두고(0600), 보내거나 화면에 내지 않는다. 같은 컴퓨터에서는 다시 발행해도 같은 주소가 나온다.
import { hash, createHmac, randomBytes } from 'node:crypto';
import { chmod, constants, copyFile, link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from '../config.mjs';

export const KEY_FILE = 'publish-key.json';

/** @returns {Promise<Buffer>} 비밀. 없으면 만든다(여러 프로세스가 동시에 만들어도 하나다). */
export async function blankKey() {
  const file = join(configDir(), KEY_FILE);
  let text = await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; return null; });
  if (text === null) {
    await mkdir(configDir(), { recursive: true, mode: 0o700 });
    // 옆에 다 쓴 뒤 없을 때만 이름을 붙인다: 반쯤 쓴 비밀을 다른 프로세스가 읽지 않고, 먼저 만든 것을 덮지 않는다.
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify({ key: randomBytes(32).toString('base64url') }) + '\n', { mode: 0o600, flag: 'wx' });
    try {
      await link(tmp, file).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') return copyFile(tmp, file, constants.COPYFILE_EXCL); });
    } catch (e) { if (!(e instanceof Error && 'code' in e) || e.code !== 'EEXIST') throw e; } finally { await rm(tmp, { force: true }); }
    text = await readFile(file, 'utf8');
  }
  let key: unknown;
  try { key = JSON.parse(text).key; } catch {}
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error(`발행에 쓰는 비밀 파일이 깨졌습니다: ${file}. 지우고 다시 실행하면 새로 만듭니다(빈 노드의 주소가 바뀝니다).`);
  if (process.platform !== 'win32' && ((await stat(file)).mode & 0o077)) await chmod(file, 0o600);
  return Buffer.from(key, 'base64url');
}

/** 빈 노드의 이름은 적재본 ID로 시작한다(load.mjs의 scope). 떼면 같은 행의 빈 노드는 적재본이 달라도 같은 이름이다. */
const plainBlank = (term: string) => term.replace(/^_:L\d{17}[0-9a-f]{4}_/, '_:');
/** 나가는 주소. 빈 노드는 파일마다 따로라 조각 사이에서 이어지지 않으므로 주소로 바꾼다. 나머지는 그대로다. @param {Buffer} key */
export const addressWith = (key: Buffer) => (term: string) => (term.startsWith('_:') ? `<urn:axioth:blank:${createHmac('sha256', key).update(plainBlank(term)).digest('hex').slice(0, 32)}>` : term);
/** 객체의 열쇠: 나가는 주소의 SHA-256 앞 16바이트. 순서를 정하고, 큰 집합을 주소 글 대신 이것으로 든다. 빈 노드의 이름으로 만들지 않는다: 순서가 이름을 짐작하게 한다. */
export const keyOf = (address: string) => hash('sha256', address, 'latin1').slice(0, 16);
