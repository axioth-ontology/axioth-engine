// 지금 쓰는 적재본을 일꾼(워커 스레드) 하나에 넣어 두고 질의를 넘긴다.
//   한 번만 넣는다       요청마다 파일을 다시 읽지 않는다.
//   포인터가 바뀌면      새 일꾼에 새 적재본을 다 넣은 뒤에 갈아탄다. 그동안의 질의는 옛 일꾼이 답한다(잠깐 두 벌이 메모리에 있다).
//   시간 제한            한 번에 하나씩 일을 주고, 정한 시간을 넘기면 일꾼을 끝내고 새로 띄운다(내장 저장소의 질의는 달리 끊을 수 없다).
import { randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { isSnapshotIri } from '@axioth/core/snapshot';
import { isPartial, readCurrent, readManifest } from '../loads.mjs';
import { dropScratch } from '../store/graph-store.mjs';

export class Timeout extends Error {}
export class NoLoad extends Error {}
/** 이 적재본에서는 범위 hierarchy로 답할 수 없다. */
export class NoHierarchy extends Error {}

/**
 * @param {string} dir 적재본 보관 폴더
 * @param {{ timeoutSeconds: number, startSeconds?: number, hierarchySeconds?: number }} options hierarchySeconds: 범위 hierarchy의 사실을 처음 만들 때의 시간 제한
 */
export function graphHost(dir, { timeoutSeconds, pinned, startSeconds = 600, hierarchySeconds = 120 }) {
  /** @type {{ id: string, manifest: object, worker: Worker, busy: boolean, queue: Function[], dead: boolean, pending: Map<number, { resolve: Function, reject: Function }>, seq: number } | null} */
  let active = null;
  let switching = null; // 갈아타는 중이면 그 약속
  let closed = false;
  /** 떠 있는 일꾼과, 끝나고 그 자리를 치우는 일. */
  const running = new Map();
  /** 계층을 시간 안에 만들지 못한 적재본: 다시 해도 같으므로, 물을 때마다 일꾼을 붙잡았다 끝내지 않는다. */
  const tooSlow = new Set();

  function spawn(id) {
    return new Promise((resolve, reject) => {
      (async () => {
        const manifest = await readManifest(dir, id);
        const scratch = randomBytes(6).toString('hex');
        const worker = new Worker(new URL('./graph-worker.mjs', import.meta.url), { workerData: { dir, id, scratch } });
        // 일꾼은 도중에 끊기므로, 디스크 저장소가 만들어 둔 사본은 여기서 치운다.
        running.set(worker, new Promise((done) => { worker.once('exit', () => dropScratch(dir, scratch).then(() => { running.delete(worker); done(undefined); })); }));
        const slot = { id, manifest, worker, busy: false, queue: [], dead: false, pending: new Map(), seq: 0 };
        const start = setTimeout(() => { worker.terminate(); reject(new Error(`적재본 ${id}를 ${startSeconds}초 안에 넣지 못했습니다.`)); }, startSeconds * 1000);
        worker.on('message', (m) => {
          if (m.ready) { clearTimeout(start); return resolve(slot); }
          const p = slot.pending.get(m.seq);
          if (!p) return;
          slot.pending.delete(m.seq);
          m.ok ? p.resolve(m.result) : p.reject(new Error(m.error));
        });
        const gone = (e) => {
          clearTimeout(start);
          slot.dead = true;
          for (const p of slot.pending.values()) p.reject(e);
          slot.pending.clear();
          reject(e);
        };
        worker.on('error', (e) => gone(new Error(`그래프 일꾼이 멈췄습니다: ${String(e.message).split('\n')[0]}`)));
        worker.on('exit', () => gone(new Error('그래프 일꾼이 끝났습니다.')));
      })().catch(reject);
    });
  }

  /** 포인터를 읽어, 넣어 둔 것과 다르면 갈아탄다. 넣어 둔 것이 없으면 기다리고, 있으면 뒤에서 갈아탄다. */
  async function sync() {
    if (closed) throw new Error('닫혔습니다.');
    const pointer = pinned ? { id: pinned } : await readCurrent(dir);
    // 포인터를 읽는 사이에 닫혔으면 일꾼을 띄우지 않는다: close()는 이미 지나가서 아무도 끝내지 않는다.
    if (closed) throw new Error('닫혔습니다.');
    if (!pointer?.id) { if (active && !active.dead) return active; throw new NoLoad('적재본이 없습니다. axioth load로 만드세요.'); }
    if (active && !active.dead && active.id === pointer.id) return active;
    switching ??= spawn(pointer.id).then((slot) => {
      const old = active;
      active = slot;
      // 옛 일꾼은 하던 일을 마치면 끝낸다.
      if (old && !old.dead) { const finish = () => old.worker.terminate(); old.busy || old.queue.length ? old.queue.push(() => { finish(); }) : finish(); }
      return slot;
    }).finally(() => { switching = null; });
    if (active && !active.dead) { switching.catch(() => {}); return active; }
    return switching;
  }

  /** 일꾼에 일을 하나 준다. 한 번에 하나씩 하고, 시간은 그 일이 시작될 때부터 잰다. */
  function run(slot, op, args, seconds = timeoutSeconds) {
    return new Promise((resolve, reject) => {
      const start = () => {
        if (slot.dead) return reject(new Error('그래프 일꾼이 끝났습니다.'));
        slot.busy = true;
        const seq = ++slot.seq;
        const timer = setTimeout(() => {
          // 끊을 수 없으니 통째로 끝낸다. 다음 요청이 새 일꾼을 띄운다.
          slot.dead = true;
          slot.worker.terminate();
          if (active === slot) active = null;
          slot.pending.delete(seq);
          const waiting = slot.queue.splice(0);
          reject(new Timeout(`질의가 ${seconds}초를 넘겨 멈췄습니다.`));
          for (const next of waiting) next();
        }, seconds * 1000);
        const done = (settle) => (value) => { clearTimeout(timer); slot.busy = false; settle(value); const next = slot.queue.shift(); if (next) next(); };
        slot.pending.set(seq, { resolve: done(resolve), reject: done(reject) });
        slot.worker.postMessage({ seq, op, args });
      };
      slot.busy ? slot.queue.push(start) : start();
    });
  }

  return {
    /** 지금 답하는 적재본의 manifest와 표시(일부만 추론됨, 표본). settings: 무슨 설정으로 만들었는지도(describeSettings). 적재본이 없으면 NoLoad. */
    async current({ settings = false } = {}) {
      const { manifest } = await sync();
      const load = describe(manifest);
      if (!settings) return load;
      const { base, inference } = describeSettings(manifest);
      return { ...load, base, inference: load.inference && { ...load.inference, ...inference } };
    },
    /** @returns {Promise<{ result: any, load: ReturnType<typeof describe> }>} */
    async ask(op, args) {
      let slot = await sync();
      // A metric must never use the outgoing load while a new one is opening.
      if (args?.requireCurrent) {
        if (switching) slot = await switching;
        if ((await readCurrent(dir))?.id !== slot.id) throw { status: 409, error: 'load_changed' };
      }
      const load = describe(slot.manifest);
      if (args?.scope !== 'hierarchy') return { result: await run(slot, op, args), load };
      // 처음이면 계층의 사실을 만든다. 질의의 시간에 넣지 않는다. 둘을 함께 줄 세운다: 그 사이에 적재본이 바뀌어도 같은 일꾼이 답한다.
      const refuse = (why) => { throw new NoHierarchy(`이 적재본에서는 계층으로 얻은 사실만 따로 볼 수 없습니다: ${why}. 범위를 all이나 asserted로 물으세요.`); };
      if (tooSlow.has(slot.id)) refuse(`${hierarchySeconds}초 안에 만들지 못했습니다`);
      const ready = run(slot, 'hierarchy', {}, hierarchySeconds), answer = run(slot, op, args);
      answer.catch(() => {});
      const { complete } = await ready.catch((e) => { if (!(e instanceof Timeout)) throw e; tooSlow.add(slot.id); return refuse(`${hierarchySeconds}초 안에 만들지 못했습니다`); });
      if (!complete) refuse('추론의 상한에 걸려 끝까지 만들지 못했습니다');
      return { result: await answer, load };
    },
    /** 포인터가 바뀌었는지 보고 미리 갈아탄다(요청이 없을 때도). */
    refresh: () => sync().then(() => {}, () => {}),
    async close() {
      closed = true;
      await switching?.then((s) => s.worker.terminate(), () => {});
      active = null;
      const left = [...running];
      for (const [worker] of left) worker.terminate();
      await Promise.all(left.map(([, gone]) => gone));
    },
  };
}

// 절대 경로나 폴더 밖을 가리키는 경로가 manifest에 있어도 파일 이름만 내보낸다: 이 컴퓨터의 폴더 구조가 페이지로 가지 않는다.
const shown = (path) => (/^([\\/]|[A-Za-z]:)|(^|[\\/])\.\.([\\/]|$)/.test(path) ? path.split(/[\\/:]/).at(-1) : path);
// 적어 두지 않은 것은 null이다. 빈 목록은 "그런 파일 없이 만들었다"는 뜻이라 다르다.
const filesFrom = (files) => (Array.isArray(files) ? files.map((f) => ({ path: shown(String(f.path)), sha256: f.sha256 ?? null, contentHash: f.contentHash ?? null })) : null);

/** 응답에 싣는 적재본의 요약: 어느 적재본이, 언제 기준으로, 무엇으로 만들었고, 온전한지. */
export function describe(m) {
  return {
    id: m.id, asOf: m.asOf, createdAt: m.createdAt, ...(m.dataFrom ? { dataFrom: m.dataFrom } : {}),
    triples: m.triples, store: m.store,
    // 무엇으로 만들었나: 페이지가 프로젝트의 지금 파일과 견준다(@axioth/core/content-hash). 옛 적재본에는 contentHash가 없다(null).
    files: { mappings: filesFrom(m.mappings), model: filesFrom(m.model?.files) },
    // 일부만 추론된 적재본과 표본 적재본은 답이 전체와 다를 수 있다.
    partial: isPartial(m), sample: Boolean(m.limitRows), ...(m.limitRows ? { limitRows: m.limitRows } : {}),
    inference: m.inference ? { profile: m.inference.profile, derived: m.inference.derived, ruleSetHash: m.inference.ruleSetHash ?? null, capped: m.inference.capped ?? null } : null,
    warnings: m.warnings ?? [],
  };
}

// 이름으로 쓰는 IRI만 내보낸다: 이 컴퓨터의 자리(file:), 접속 주소(postgres:), 비밀번호가 든 주소는 null로 바꾼다.
const shownIri = (iri) => (isSnapshotIri(iri) && !/^https?:\/\/[^/?#]*@/i.test(iri) ? iri : null);

/** 이 적재본을 만든 설정: 기준 IRI와 추론의 규칙 스위치, 뺀 용어, 파생 상한. 적어 두지 않은 것과 내보내지 않는 것은 null이다. */
export function describeSettings(m) {
  const i = m.inference;
  return { base: shownIri(m.base), inference: i ? { rules: i.rules ?? null, exclude: Array.isArray(i.exclude) ? i.exclude.map(shownIri) : null, maxDerived: i.maxDerived ?? null } : null };
}
