import type { fileHashes, runInference } from './inference.mjs';

type FileHashes = Awaited<ReturnType<typeof fileHashes>>;
export interface LoadPointer { id: string; previous: string | null; switchedAt: string }
export interface LoadManifest {
  format: string;
  id: string;
  asOf: string;
  createdAt: string;
  graph: string;
  namedGraphs?: string[];
  maps: { map: string; rows: number; quads: number }[];
  triples: { emitted: number; distinct: number; derived?: number };
  warnings: string[];
  inference?: Awaited<ReturnType<typeof runInference>>['inference'];
  model?: { graph: string | null; triples: number; hash?: string; files?: FileHashes };
  mappings?: FileHashes;
  base?: string;
  store?: string;
  executor?: string;
  limitRows?: number;
  only?: string[];
  dataFrom?: string;
  emptyAsNull?: boolean;
  data?: { bytes: number; sha256: string };
  source?: { kind: string; connection?: string; fingerprint: string };
  seconds?: number;
}

// 적재본(load): 한 번의 적재가 만든, 바뀌지 않는 자료 한 벌. 폴더 하나에 N-Quads 파일과 manifest를 둔다.
//
//   <자료 폴더>/projects/<프로젝트 키>/
//     root.json                    이 폴더가 어느 프로젝트 폴더의 것인지(사람이 보라고)
//     current.json                 지금 쓰는 적재본을 가리키는 포인터 { id, previous, switchedAt }
//     loads/<id>/manifest.json     무엇으로, 언제, 얼마나 만들었는지
//     loads/<id>/data.nq           원본 사실. 합집합 urn:axioth:load:<id>:data 및 매핑에서 지정한 그래프
//     loads/<id>/model.nq          모델(온톨로지) 사실. 그래프 urn:axioth:model:<모델 해시>
//     loads/<id>/derived.nq        추론으로 얻은 사실. 그래프 urn:axioth:load:<id>:derived
//     loads/<id>/rules.json        그 파생을 만든 규칙들(설명에 쓴다)
//     loads/<id>/native-<판>/      디스크 저장소로 만든 적재본에만: 위 파일들로 만든 색인(store/native.mjs)
//     loads/.scratch-<프로세스>-…/  디스크 저장소가 잠깐 쓰는 색인. 그 프로세스가 죽었으면 다음에 치운다
//     loads/.tmp-<id>/             만들고 있는 적재본. 다 만들어 확인한 뒤에야 loads/<id>로 이름이 바뀐다
//
// 자료 폴더는 프로젝트 폴더 밖이다($AXIOTH_DATA_DIR, 없으면 $XDG_DATA_HOME/axioth, 없으면 ~/.local/share/axioth):
// 데이터베이스에서 읽은 행이 저장소(git)의 작업 폴더에 놓여 실수로 커밋되지 않게 한다.
//
// 바꾸는 순서: 새 적재본을 따로 만든다 → 확인한다 → 포인터 파일을 한 번에 바꾼다(rename). 중간에 멈추면 포인터는 그대로다.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJson } from './config.mjs';

export const FORMAT = 'axioth.load/1';
/** current 말고 남겨 둘 지난 적재본의 수(기본값). */
export const KEEP = 2;
const ID = /^L-\d{8}-\d{9}-[0-9a-f]{4}$/;

export function dataDir() {
  return process.env.AXIOTH_DATA_DIR || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'axioth');
}

/** 프로젝트 폴더의 적재본 보관 폴더. 없으면 만든다. */
export async function storeDir(root: string) {
  const real = await realpath(root);
  const dir = join(dataDir(), 'projects', createHash('sha256').update(real).digest('hex').slice(0, 16));
  await mkdir(join(dir, 'loads'), { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'root.json'), JSON.stringify({ root: real }, null, 2) + '\n');
  return dir;
}

/**
 * 시간순으로 정렬되는 새 ID: L-20261223-115824123-7f3a (UTC, 밀리초까지).
 * after를 주면 그것보다 반드시 뒤에 오는 ID를 만든다: 같은 밀리초에 만들어도, 시계가 뒤로 가도 순서가 뒤집히지 않는다.
 * @param {Date} [now] @param {string | null} [after] 지금 있는 가장 새 적재본의 ID
 */
export function newId(now = new Date(), after: string | null = null) {
  const stamp = (d: Date) => { const t = d.toISOString().replace(/[-:.]/g, ''); return `L-${t.slice(0, 8)}-${t.slice(9, 18)}`; };
  let at = now;
  if (after && stamp(at) <= after.slice(0, 20)) {
    const match = after.match(/^L-(\d{8})-(\d{9})-/);
    if (!match) throw new TypeError(`Invalid load ID: ${after}`);
    const [, d, t] = match;
    at = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6), +t.slice(6, 9)) + 1);
  }
  return `${stamp(at)}-${randomBytes(2).toString('hex')}`;
}
export function checkId(id: string | undefined) {
  if (id === undefined || !ID.test(id)) throw new Error(`적재본 ID가 아닙니다: ${id}. \`axioth loads list\`로 확인하세요.`);
  return id;
}

export const loadDir = (dir: string, id: string) => join(dir, 'loads', id);
export const filesOf = (dir: string, id: string, manifest?: LoadManifest) => ({
  data: join(loadDir(dir, id), 'data.nq'),
  ...(manifest?.model?.triples ? { model: join(loadDir(dir, id), 'model.nq') } : {}),
  ...(manifest?.inference?.derived ? { derived: join(loadDir(dir, id), 'derived.nq') } : {}),
});
/** 적재본의 그래프들: 원본과 모델(asserted), 파생(derived). 없는 것은 뺀다. */
export const graphsOf = (manifest: LoadManifest) => ({
  asserted: [manifest.graph, ...(manifest.namedGraphs ?? []), manifest.model?.graph].filter((g): g is string => Boolean(g)),
  derived: manifest.inference?.graph ?? null,
});
/** 추론이 상한에 걸려 일부만 된 적재본인가. 그런 적재본은 따로 허락해야 지금 쓰는 것이 된다. */
export const isPartial = (manifest: {inference?: Partial<LoadManifest['inference']>}) => Boolean(manifest.inference?.capped);

/** 다 만들어진 적재본들의 manifest. 오래된 것부터. */
export async function listLoads(dir: string) {
  const names = (await readdir(join(dir, 'loads')).catch(() => [])).filter((n) => ID.test(n)).sort();
  const out: LoadManifest[] = [];
  for (const id of names) { const m = await readJson<LoadManifest>(join(loadDir(dir, id), 'manifest.json')); if (m?.id === id) out.push(m); }
  return out;
}
export async function readManifest(dir: string, id: string): Promise<LoadManifest> {
  const m = await readJson<LoadManifest>(join(loadDir(dir, checkId(id)), 'manifest.json'));
  if (!m) throw new Error(`적재본 ${id}가 없습니다. \`axioth loads list\`로 확인하세요.`);
  return m;
}

/** @returns {Promise<{ id: string, previous: string | null, switchedAt: string } | null>} */
export const readCurrent = (dir: string): Promise<LoadPointer | null> => readJson<LoadPointer>(join(dir, 'current.json'));

/** 포인터를 바꾼다. 옆에 쓴 뒤 이름을 바꾸므로, 읽는 쪽은 옛 것이나 새 것 가운데 하나만 본다. */
export async function setCurrent(dir: string, id: string, { allowPartial = false } = {}) {
  const manifest = await readManifest(dir, id);
  if (isPartial(manifest) && !allowPartial) throw new Error(`${id}는 추론이 상한에 걸려 일부만 된 적재본입니다. 그래도 쓰려면 --allow-partial을 주세요.`);
  const before = await readCurrent(dir);
  if (before?.id === id) return before;
  const next = { id, previous: before?.id ?? null, switchedAt: new Date().toISOString() };
  const tmp = join(dir, `current.json.${process.pid}.tmp`);
  await writeFile(tmp, JSON.stringify(next, null, 2) + '\n');
  await rename(tmp, join(dir, 'current.json'));
  return next;
}

/** 바로 전에 쓰던 적재본으로 포인터를 되돌린다. */
export async function rollback(dir: string) {
  const now = await readCurrent(dir);
  if (!now) throw new Error('적재본이 없습니다.');
  if (!now.previous) throw new Error('되돌릴 이전 적재본이 없습니다.');
  await readManifest(dir, now.previous).catch(() => { throw new Error(`이전 적재본 ${now.previous}는 지워졌습니다. \`axioth loads use <id>\`로 고르세요.`); });
  return setCurrent(dir, now.previous, { allowPartial: true });
}

/** 적재본을 지운다. 지금 쓰는 것은 지우지 않는다. */
export async function removeLoad(dir: string, id: string) {
  await readManifest(dir, id);
  if ((await readCurrent(dir))?.id === id) throw new Error(`${id}는 지금 쓰는 적재본입니다. 다른 것으로 바꾼 뒤(\`axioth loads use\`, \`rollback\`) 지우세요.`);
  await rm(loadDir(dir, id), { recursive: true, force: true });
}

/** 오래된 적재본을 지운다: 지금 쓰는 것, 바로 전에 쓰던 것, 그 밖에 가장 새것 keep개는 남긴다. @returns 지운 ID들 */
export async function prune(dir: string, keep = KEEP) {
  const now = await readCurrent(dir);
  const ids = (await listLoads(dir)).map((m) => m.id);
  const others = ids.filter((id) => id !== now?.id);
  const kept = new Set([now?.id, ...others.slice(Math.max(0, others.length - keep))]);
  // 되돌릴 곳은 남은 자리 안에서 지킨다: 자리가 하나라도 있으면 이전 적재본이 가장 오래된 것 대신 남는다.
  if (keep > 0 && now?.previous && ids.includes(now.previous) && !kept.has(now.previous)) {
    const oldest = others.find((id) => kept.has(id));
    kept.delete(oldest);
    kept.add(now.previous);
  }
  const gone = ids.filter((id) => !kept.has(id));
  for (const id of gone) await rm(loadDir(dir, id), { recursive: true, force: true });
  return gone;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return e instanceof Error && 'code' in e && e.code === 'EPERM'; } };

/**
 * 적재는 한 번에 하나만. 잠금 파일에 프로세스 번호를 적고, 그 프로세스가 죽었으면 잠금을 넘겨받는다.
 * @returns {Promise<() => Promise<void>>} 푸는 함수
 */
export async function lock(dir: string) {
  const file = join(dir, 'loads', '.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(file, String(process.pid), { flag: 'wx' });
      return () => rm(file, { force: true });
    } catch (e) {
      if (!(e instanceof Error && 'code' in e) || e.code !== 'EEXIST') throw e;
      const pid = Number(await readFile(file, 'utf8').catch(() => ''));
      if (pid && alive(pid)) throw new Error(`다른 적재가 돌고 있습니다(프로세스 ${pid}). 끝난 뒤 다시 실행하세요.`);
      await rm(file, { force: true });
    }
  }
  throw new Error('적재 잠금을 잡지 못했습니다.');
}

/** 만들다 만 적재본을 치운다(잠금을 잡은 뒤에 부른다). @returns 치운 수 */
export async function cleanCandidates(dir: string) {
  const stale = (await readdir(join(dir, 'loads')).catch(() => [])).filter((n) => n.startsWith('.tmp-'));
  for (const n of stale) await rm(join(dir, 'loads', n), { recursive: true, force: true });
  return stale.length;
}

/** 새 적재본을 만들 자리. commit()이 불리기 전에는 적재본 목록에 나타나지 않는다. */
export async function candidate(dir: string, id: string) {
  const tmp = join(dir, 'loads', '.tmp-' + id);
  await mkdir(tmp, { recursive: true });
  return {
    dir: tmp, data: join(tmp, 'data.nq'), model: join(tmp, 'model.nq'), derived: join(tmp, 'derived.nq'), rules: join(tmp, 'rules.json'),
    async commit(manifest: LoadManifest) {
      await writeFile(join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
      await rename(tmp, loadDir(dir, id));
    },
    abort: () => rm(tmp, { recursive: true, force: true }),
  };
}
