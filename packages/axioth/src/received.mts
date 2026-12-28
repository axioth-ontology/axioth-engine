// 연결한 프로젝트에서 받아 둔 매핑과 모델의 사본. 여기에는 네트워크를 쓰는 코드가 없다(받는 것은 workspace/receive.mjs):
// axioth serve와 axioth mcp도 이 파일을 읽는데, 그 둘은 Workspace로 가는 코드에 닿지 않아야 한다.
//
// 사본은 프로젝트 폴더가 아니라 이 컴퓨터의 자료 폴더에 파일 하나(received.json)로 둔다. 서버가 준 경로로 파일을 만들지 않으므로
// 경로가 폴더 밖을 가리킬 수 없고, git에 커밋되거나 axioth push로 되돌아가지도 않는다. 다시 받을 때마다 통째로 바뀐다.
import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_FILE } from '@axioth/core/file-kinds';
import { readJson } from './config.mjs';
import { sha256 } from './inference.mjs';
import { storeDir } from './loads.mjs';
import type { ProjectFile } from './project.mjs';
import { safe } from './screen.mjs';

function isRecord(item: unknown): item is Record<string, unknown> {
  return typeof item === 'object' && item !== null;
}

const FORMAT = 'axioth.received/1';
const MODEL = ['ontology', 'alignment', 'vendor', 'rules'];
/** 적재에 쓰는 종류. */
export const KINDS = [...MODEL, 'mapping'];
const MAX_FILES = 1000, MAX_PATH = 300;
const LINKS = ['project.json', 'project.prod.json', 'project.dev.json'];
export interface ReceivedFile extends ProjectFile { sha256: string; draft?: boolean }
export interface Received { url: string; project: string; name: string; receivedAt: string; files: ReceivedFile[] }

const has = (files: ProjectFile[], kinds: string[]) => files.some((f) => kinds.includes(f.kind));

/** 받을 수 없는 까닭(why)과 다음에 할 일(next). away: 서버에 닿지 못했다(지난번에 받은 것을 쓸 수 있다). */
export class ReceiveError extends Error {
  why: string;
  away: boolean;
  constructor(why: string, next: string, away = false) { super(`${why} ${next}`); this.why = why; this.away = away; }
}
const BY_HAND = '매핑과 온톨로지를 이 폴더에 두고 다시 실행하세요.';

/** 프로젝트 안의 경로로 볼 수 있는가: /로 나눈 상대 경로. 이 이름으로 파일을 만들지는 않지만, 적재본의 기록과 화면과 온톨로지의 기준 주소에 쓰인다. */
export const plainPath = (path: unknown): path is string => typeof path === 'string' && path.length > 0 && path.length <= MAX_PATH && !/[\\\p{Cc}\p{Cs}]/u.test(path) && !/^[A-Za-z]:/.test(path)
  && path.split('/').every((part) => part && part !== '.' && part !== '..');

/** 받은 목록을 확인한다. 하나라도 이상하면 전부 쓰지 않는다: 일부만 적재하면 조용히 틀린 그래프가 된다. */
export function checked(list: unknown): ReceivedFile[] {
  function refuse(why: string): never { throw new ReceiveError(`Workspace가 준 파일을 쓰지 않았습니다: ${why}.`, BY_HAND); }
  if (!Array.isArray(list) || list.length > MAX_FILES) refuse('파일 목록이 아니거나 너무 깁니다');
  const seen = new Set<string>(), files: ReceivedFile[] = [];
  const entries: unknown[] = list;
  for (const item of entries) {
    const f = isRecord(item) ? item : {};
    if (!plainPath(f?.path)) refuse(`프로젝트 안의 경로가 아닙니다(${safe(f?.path, 60)})`);
    if (seen.has(f.path)) refuse(`같은 경로가 두 번 있습니다(${safe(f.path, 60)})`);
    seen.add(f.path);
    if (typeof f.kind !== 'string' || !KINDS.includes(f.kind)) continue; // 적재에 쓰지 않는 종류
    if (typeof f.text !== 'string' || Buffer.byteLength(f.text) > MAX_FILE) refuse(`본문이 없거나 너무 큽니다(${safe(f.path, 60)})`);
    if (typeof f.sha256 !== 'string' || sha256(f.text) !== f.sha256) refuse(`본문이 해시와 다릅니다(${safe(f.path, 60)})`);
    files.push({ path: f.path, kind: f.kind, sha256: f.sha256, text: f.text, ...(f.draft === true ? { draft: true } : {}) });
  }
  return files;
}

/** 이 폴더의 연결들: 묻지 않고 파일만 본다. AXIOTH_DSN도 연결이다. @returns {Promise<{ url: string, project: string }[]>} */
export async function linksOf(root: string) {
  const found = (await Promise.all(LINKS.map((name) => readJson<{ project: string; url?: string }>(join(root, '.axioth', name)).catch(() => null)))).filter((l): l is NonNullable<typeof l> => typeof l?.project === 'string');
  if (!found.length && process.env.AXIOTH_DSN) {
    try { const at = new URL(process.env.AXIOTH_DSN.trim()); found.push({ url: `${at.protocol}//${at.host}`, project: at.pathname.replace(/^\/+|\/+$/g, '') }); } catch { /* 연결 문자열이 아니다 */ }
  }
  return found.map((l) => ({ url: String(l.url ?? '').replace(/\/+$/, ''), project: l.project }));
}

const copyOf = async (root: string) => join(await storeDir(root), 'received.json');
/** 지난번에 받은 것. 지금 연결한 프로젝트의 것이 아니거나 읽을 수 없으면 null. */
export async function lastReceived(root: string): Promise<Received | null> {
  const links = await linksOf(root);
  if (!links.length) return null;
  try {
    const all: Omit<Received, "files"> & { format: string; files: unknown } = JSON.parse(await readFile(await copyOf(root), 'utf8'));
    if (all?.format !== FORMAT || !links.some((l) => l.project === all.project && (!l.url || l.url === all.url))) return null;
    return { ...all, files: checked(all.files) };
  } catch { return null; }
}

/**
 * 폴더의 파일에 받은 것을 더한다. 폴더에 매핑이 있으면 폴더의 것만 쓴다. 매핑이 없으면 받은 매핑을 쓰고, 모델은 폴더에 있으면 폴더의 것을 쓴다.
 * 적재본이 적은 모델 해시와 견주는 명령(infer, publish, cq run)이 모두 이 함수로 같은 파일을 고른다.
 * @template {{ path: string, kind: string, text: string }} F
 * @param {F[]} inFolder @param {{ files: F[] } | null} got @returns {(F & { from?: 'project' })[]} 경로순
 */
export function withReceived<F extends ProjectFile, G extends ProjectFile>(inFolder: F[], got: { files: G[] } | null): ((F | G) & { from?: 'project' })[] {
  if (!got || has(inFolder, ['mapping'])) return inFolder;
  const mine = has(inFolder, MODEL);
  const taken = got.files.filter((f) => f.kind === 'mapping' || !mine).map((f) => ({ ...f, from: 'project' as const }));
  return [...inFolder, ...taken].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 사본을 통째로 바꾼다: 옆에 다 쓴 뒤 이름을 바꾼다. @param {string} root @param {{ url: string, project: string, name: string, receivedAt: string, files: object[] }} got */
export async function keep(root: string, got: Received) {
  const file = await copyOf(root), tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ format: FORMAT, ...got }) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } catch (e) { await rm(tmp, { force: true }); throw e; }
}
