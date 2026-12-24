// 스냅샷을 Workspace 프로젝트에 올리고, 올라간 것을 확인하고, 내린다. 기존 파일 API만 쓴다.
//
// 섞이지 않게 하는 방법
// - 조각, manifest, 남는 옛 조각의 삭제를 요청 하나로 보낸다(예산이 요청 하나에 들어가게 정해져 있다). 서버가 받기 전에 실패하면 옛 발행본이 그대로다.
// - 서버는 파일을 하나씩 바꾸므로, 도중에 멈추면 옛 조각과 새 조각이 함께 있을 수 있다. 그래서 끝난 뒤 프로젝트의 파일 목록을 SHA-256으로 확인하고,
//   섞였으면 다시 보내고, 그래도 안 되면 스냅샷을 통째로 내린다.
// - 내리지도 못했으면(연결이 끊김) 그렇다고 알린다. manifest를 읽는 쪽은 조각의 해시가 어긋난 스냅샷을 보여 주지 않는다(@axioth/core/snapshot의 checkParts).
import { SNAPSHOT_MANIFEST, isSnapshotPath } from '@axioth/core/snapshot';

const SUPPORT_PROBE = 'data/snapshot/check.json';
const snapshotOf = (files) => new Map(files.filter((f) => isSnapshotPath(f.path)).map((f) => [f.path, f.sha256]));
const same = (a, b) => a.size === b.size && [...a].every(([path, sha]) => b.get(path) === sha);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * 이 Workspace가 스냅샷의 manifest를 아는가: 알면 그 파일의 종류가 snapshot이다. 모르면 화면이 표본을 전체처럼 센다.
 * 이미 발행한 것이 있으면 그 종류를 보고, 없으면 빈 파일 하나를 올렸다 지워 확인한다(자료는 보내지 않는다).
 */
export async function readsManifest(ws, project, files) {
  if (files.some((f) => f.path === SNAPSHOT_MANIFEST && f.kind === 'snapshot')) return true;
  const put = await ws.putFiles(project, { files: [{ path: SUPPORT_PROBE, text: '{}\n', kind: 'snapshot' }] });
  await ws.putFiles(project, { remove: [SUPPORT_PROBE] });
  return put.files.find((f) => f.path === SUPPORT_PROBE)?.kind === 'snapshot';
}

/**
 * @param {import('../workspace/sdk.mjs').Workspace} ws @param {string} project
 * @param {{ path: string, text: string, sha256: string, kind: string }[]} files 조각들과 manifest(마지막)
 * @returns {Promise<{ outcome: 'published' | 'unchanged' | 'removed' | 'unknown', error?: Error, previous: boolean }>}
 *   unchanged: 실패했고 옛 상태 그대로다. removed: 실패했고, 섞인 것을 내렸다. unknown: 실패했고 지금 상태를 확인하지 못했거나 섞인 것을 내리지 못했다.
 */
export async function sendSnapshot(ws, project, files, { attempts = 3, wait = 1000 } = {}) {
  const want = new Map(files.map((f) => [f.path, f.sha256]));
  const before = snapshotOf(await ws.listFiles(project));
  const previous = before.size > 0;
  const body = { files: files.map(({ path, text, kind }) => ({ path, text, kind })), remove: [...before.keys()].filter((p) => !want.has(p)) };
  let error, now = null;
  for (let i = 0; i < attempts; i++) {
    if (i) await pause(wait * i);
    let answered = null;
    error = undefined;
    try { answered = (await ws.putFiles(project, body)).files; } catch (e) { error = e; }
    // 답을 받지 못했어도 서버는 끝까지 했을 수 있다: 답이 아니라 프로젝트의 파일을 보고 정한다.
    now = Array.isArray(answered) ? snapshotOf(answered) : await ws.listFiles(project).then(snapshotOf, () => null);
    if (now && same(now, want)) return { outcome: 'published', previous };
    // 서버가 받지 않겠다고 답한 것은 다시 보내도 같다.
    if (error?.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) break;
  }
  error ??= new Error('올린 뒤 확인한 파일이 보낸 것과 다릅니다(다른 사람이 동시에 발행했을 수 있습니다)');
  if (now && same(now, before)) return { outcome: 'unchanged', error, previous };
  return { outcome: await takeDown(ws, project, [...want.keys(), ...before.keys()], { attempts, wait }) ? 'removed' : 'unknown', error, previous };
}

/** 프로젝트에서 스냅샷을 내린다. @returns {Promise<boolean>} 하나도 남지 않은 것을 확인했는가 */
export async function takeDown(ws, project, paths = [], { attempts = 3, wait = 1000 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (i) await pause(wait * i);
    try {
      const there = [...snapshotOf(await ws.listFiles(project)).keys()];
      const left = await ws.putFiles(project, { remove: [...new Set([...paths, ...there])] });
      if (!snapshotOf(left.files).size) return true;
    } catch { /* 다시 해 본다 */ }
  }
  return false;
}
