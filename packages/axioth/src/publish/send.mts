interface Remote { path: string, sha256: string, kind?: string }
interface Upload extends Remote { text: string, kind: string }
interface Client {
  listFiles(id: string): Promise<Remote[]>;
  putFiles(id: string, body: { files?: Omit<Upload, 'sha256'>[], remove?: string[] }): Promise<{ files: Remote[] }>;
}
export type SendResult = { previous: boolean } & (
  | { outcome: 'published' }
  | { outcome: 'removed' | 'other' | 'unchanged' | 'unknown', error: unknown }
);

// 스냅샷을 Workspace 프로젝트에 올리고, 올라간 것을 확인하고, 내린다. 기존 파일 API만 쓴다.
//
// 이 파일이 지키는 약속
// - 조각, manifest, 남는 옛 조각의 삭제를 요청 하나로 보낸다(REQUEST_BYTES 안).
// - 답을 믿지 않고 프로젝트의 파일 목록을 SHA-256으로 확인한다. 목록이 보낸 것과 같을 때만 발행했다고 말한다.
//   다르면 목록을 다시 읽어 지울 것을 새로 정하고 다시 보낸다. 그래도 안 되면 내가 올리다 만 것을 내린다.
// - 다른 사람이 올린 온전한 것은 내리지 않는다. 내 것과 섞인 것은 누구에게도 맞지 않으므로 통째로 내린다: 그때는 남의 조각도 함께 없어진다.
// - 내리지도 못했으면(연결이 끊김) 그렇다고 알린다. 읽는 쪽은 조각의 해시가 어긋난 스냅샷을 보여 주지 않아야 한다(@axioth/core/snapshot의 checkParts).
import { SNAPSHOT_MANIFEST, isSnapshotPath } from '@axioth/core/snapshot';

/** 요청 하나의 한도(바이트). */
export const REQUEST_BYTES = 4 * 1024 * 1024;
const SUPPORT_PROBE = 'data/snapshot/check.json';
/** 프로젝트에 있는 스냅샷의 파일. 확인용 빈 파일은 자료가 아니어서 견줄 때 세지 않는다. */
const snapshotOf = (files: Remote[]) => new Map(files.filter((f) => isSnapshotPath(f.path) && f.path !== SUPPORT_PROBE).map((f) => [f.path, f.sha256]));
const pathsOf = (files: Remote[]) => files.filter((f) => isSnapshotPath(f.path)).map((f) => f.path);
const same = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([path, sha]) => b.get(path) === sha);
/** 기다리는 시간을 흩는다: 동시에 발행한 둘이 같은 박자로 다시 부딪치지 않게. */
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms * (0.5 + Math.random())));
const bodyOf = (files: Upload[], remove: string[]) => ({ files: files.map(({ path, text, kind }) => ({ path, text, kind })), remove });

/** 보낼 요청의 크기(바이트). 지울 옛 조각의 이름은 조금이라 자리만 남긴다. */
export const requestBytes = (files: Upload[]) => Buffer.byteLength(JSON.stringify(bodyOf(files, []))) + 4096;

/**
 * 이 Workspace가 스냅샷의 manifest를 아는가: 알면 그 파일의 종류가 snapshot이다.
 * 이미 발행한 것이 있으면 그 종류를 보고, 없으면 빈 파일 하나를 올렸다 지워 확인한다(자료는 보내지 않는다).
 */
export async function readsManifest(ws: Client, project: string, files: Remote[]) {
  if (files.some((f) => f.path === SNAPSHOT_MANIFEST && f.kind === 'snapshot')) return true;
  const put = await ws.putFiles(project, { files: [{ path: SUPPORT_PROBE, text: '{}\n', kind: 'snapshot' }] });
  await ws.putFiles(project, { remove: [SUPPORT_PROBE] });
  return put.files.find((f) => f.path === SUPPORT_PROBE)?.kind === 'snapshot';
}

/**
 * @param {import('../workspace/sdk.mjs').Workspace} ws @param {string} project
 * @param {{ path: string, text: string, sha256: string, kind: string }[]} files 조각들과 manifest(마지막)
 * @returns {Promise<{ outcome: 'published' | 'unchanged' | 'removed' | 'other' | 'unknown', error?: Error, previous: boolean }>}
 *   unchanged: 실패했고 옛 상태 그대로다. removed: 실패했고, 올리다 만 것을 내렸다. other: 실패했고, 다른 사람이 올린 것이 있어 그대로 두었다.
 *   unknown: 실패했고 지금 상태를 확인하지 못했거나 섞인 것을 내리지 못했다.
 */
export async function sendSnapshot(ws: Client, project: string, files: Upload[], { attempts = 4, wait = 1000 } = {}): Promise<SendResult> {
  const want = new Map(files.map((f) => [f.path, f.sha256]));
  const list = () => ws.listFiles(project);
  let there = await list();
  const before = snapshotOf(there);
  const previous = before.size > 0;
  let error;
  let touched = false; // 내 요청이 조금이라도 들어갔을 수 있는가
  let finished = false; // 마지막 요청을 서버가 끝까지 했다고 답했는가
  for (let i = 0; i < attempts; i++) {
    if (i) {
      await pause(wait * i);
      // 그 사이 프로젝트가 달라졌을 수 있다: 지울 것을 지금 있는 것으로 다시 정한다.
      try { there = await list(); } catch (e) { error = e; finished = false; continue; }
      if (same(snapshotOf(there), want)) return { outcome: 'published', previous };
    }
    finished = false;
    error = undefined;
    try {
      const answer = await ws.putFiles(project, bodyOf(files, pathsOf(there).filter((p) => !want.has(p))));
      touched = finished = true;
      there = Array.isArray(answer.files) ? answer.files : await list();
      if (same(snapshotOf(there), want)) return { outcome: 'published', previous };
    } catch (e) {
      error = e;
      // 서버가 받지 않겠다고 답한 것은 하나도 들어가지 않았고, 다시 보내도 같다. 그 밖에는 들어갔을 수 있다.
      if (!finished && e && typeof e === "object" && "status" in e && typeof e.status === "number" && e.status >= 400 && e.status < 500 && ![408, 429].includes(e.status)) break;
      touched = true;
    }
  }
  error ??= new Error('올린 뒤 확인한 파일이 보낸 것과 다릅니다(다른 사람이 동시에 발행했을 수 있습니다)');

  // 끝내지 못했다. 지금 무엇이 있는지 보고, 내가 올리다 만 것만 내린다.
  // 내리기도 도중에 끊길 수 있다. 내리라고 보낸 목록을 기억해, 남은 것이 그 목록의 것이면 남의 것으로 보지 않고 계속 내린다.
  const asked = new Map<string, string>(); // 경로 → 내리라고 보냈을 때의 해시
  for (let i = 0; i < attempts; i++) {
    if (i) await pause(wait * i);
    try {
      const now = await list(), have = snapshotOf(now);
      if (touched && same(have, want)) return { outcome: 'published', previous };
      if (same(have, before)) return { outcome: 'unchanged', error, previous };
      if (!have.size) return { outcome: touched ? 'removed' : 'other', error, previous };
      const mine = [...have].some(([path, sha]) => want.get(path) === sha && before.get(path) !== sha);
      // 내가 아는 것만 남았는가: 발행하기 전의 것, 내가 보낸 것, 내가 내리라고 한 것. 온전하지 않은 나머지다(온전한 옛 상태는 위에서 끝났다).
      const leftover = [...have].every(([path, sha]) => [before, want, asked].some((known) => known.get(path) === sha));
      const manifest = have.get(SNAPSHOT_MANIFEST);
      // 내 요청이 끝까지 된 뒤에 남의 manifest가 있으면, 남이 더 나중에 올린 것이다. 그쪽이 확인하고 맞춘다.
      const theirs = finished && manifest && manifest !== want.get(SNAPSHOT_MANIFEST) && manifest !== before.get(SNAPSHOT_MANIFEST);
      if (!touched || theirs || !(mine || leftover)) return { outcome: 'other', error, previous };
      // 내리다 끊긴 뒤에 남의 manifest가 남아 있으면, 내 것만 지워지고 남의 것은 온전할 수 있다. 지우지도, 온전하다고 하지도 않는다.
      if (!mine && manifest && manifest !== want.get(SNAPSHOT_MANIFEST) && manifest !== before.get(SNAPSHOT_MANIFEST)) return { outcome: 'unknown', error, previous };
      for (const [path, sha] of have) asked.set(path, sha);
      await ws.putFiles(project, { remove: pathsOf(now) });
      if (!snapshotOf(await list()).size) return { outcome: 'removed', error, previous };
    } catch { /* 다시 해 본다 */ }
  }
  return { outcome: 'unknown', error, previous };
}

/** 프로젝트에서 스냅샷을 내린다(사람이 내리라고 한 것이라 누가 올렸든 내린다). @returns {Promise<boolean>} 하나도 남지 않은 것을 확인했는가 */
export async function takeDown(ws: Client, project: string, { attempts = 3, wait = 1000 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (i) await pause(wait * i);
    try {
      const paths = pathsOf(await ws.listFiles(project));
      if (paths.length) await ws.putFiles(project, { remove: paths });
      if (!pathsOf(await ws.listFiles(project)).length) return true;
    } catch { /* 다시 해 본다 */ }
  }
  return false;
}
