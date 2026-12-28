import { IncompleteLoad, rowCoverage } from './coverage.mjs';
import { storageError } from '../storage-error.mjs';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { planR2rml, readR2rml } from '@axioth/core/r2rml-plan';
import { quadLine, type Term } from '@axioth/core/r2rml-values';
import { version } from '../build-info.mjs';
import { describe, scrub, type Connection, type ResolvedConnection } from '../db/connections.mjs';
import { openReadOnly, type ReadOnlySession as Session } from '../db/session.mjs';
import { FORMAT, candidate, cleanCandidates, listLoads, lock, newId, prune, setCurrent } from '../loads.mjs';
import { fileHashes, modelPartsOf, modelQuads, runInference, sha256 } from '../inference.mjs';
import { writeOut } from '../out-file.mjs';
import { type PlanCount, runPlan, skippedWarnings } from './execute.mjs';
import { chooseStore, dataGraph, largeHint, modelGraph, openStore } from '../store/graph-store.mjs';

import type { LoadProgress } from './progress.mjs';
import type { inferenceSettings } from '@axioth/core/inference';

interface LoadValues { only?: string[]; store?: string; 'allow-partial'?: boolean }
export interface PrepareOptions {
  found: Parameters<typeof modelPartsOf>[0];
  mappings: Parameters<typeof fileHashes>[0];
  base: string;
  limitRows?: number;
  values?: LoadValues;
}
interface LoadReport { progress?: LoadProgress; stage?: string; attempts?: number }
export interface MaterializeOptions {
  prepared: ReturnType<typeof prepareLoad>;
  conn: Connection & Partial<Pick<ResolvedConnection, 'name' | 'source'>>;
  dir: string;
  inferring: ReturnType<typeof inferenceSettings>;
  values?: LoadValues;
  timeout?: number;
  keep?: number;
  job?: {
    report?: LoadReport;
    local?: { signal: AbortSignal; emptyAsNull?: boolean; snapshot?: (id: string) => unknown };
    connect(open: () => Promise<Session>): Promise<Session>;
  } | null;
  console?: { log(message: string): void; error(message: string): void };
}

// Execution has no dependency on Workspace credentials, publishing or file discovery.
export function prepareLoad({ found, mappings, base, limitRows, values = {} }: PrepareOptions) {
  const { files: modelFiles_, hash: modelHash } = modelPartsOf(found);

  const mapping = readR2rml(mappings);
  const steps = planR2rml(mapping, { base, only: values.only ?? [], limitRows });
  if (!steps.length) throw new Error('실행할 TriplesMap이 없습니다.');
  const warnings = [];
  if (limitRows) warnings.push(`표본 적재입니다: 논리 테이블마다 앞의 ${limitRows.toLocaleString('en')}행만 읽었습니다. 건수와 관계가 전체와 다릅니다.`);
  if (values.only?.length) warnings.push(`TriplesMap ${values.only.join(', ')}만 실행했습니다.`);
  if (!modelFiles_.length) warnings.push('온톨로지 파일을 찾지 못했습니다. 모델 그래프 없이 적재했습니다.');

  const logical = mapping.maps.map(m => m.logical);
  const tables = [...new Set(logical.filter(l => 'table' in l).map(l => l.table).filter(Boolean))];
  const queries = new Set(logical.filter(l => 'sql' in l).map(l => l.sql).filter(Boolean)).size;
  return { mappings, base, limitRows, steps, warnings, modelFiles_, modelHash, tables, queries };
}

export async function materialize({ prepared, conn, dir, inferring, values = {}, timeout, keep, job, console = { log() {}, error() {} } }: MaterializeOptions) {
  const report = job?.report ?? {};
  const local = job?.local;
  const { mappings, base, limitRows, steps, warnings, modelFiles_, modelHash } = prepared;
  local?.signal.throwIfAborted();
  // 저장소도 DB를 읽기 전에 연다: 디스크 저장소가 설치되어 있지 않으면 여기서 멈춘다.
  if (local?.snapshot) report.stage = 'validate';
  const kind = await chooseStore(dir, values.store);
  const store = await openStore(kind);
  report.stage = 'lock';
  const unlock = await lock(dir);
  let made = null, session: Session | null = null, id = null;
  try {
    const stale = await cleanCandidates(dir);
    if (stale) console.error(`지난번에 만들다 만 적재본 ${stale}개를 치웠습니다.`);
    // 새 ID는 지금 있는 어느 적재본보다도 뒤에 온다(잠금을 잡은 뒤에 정한다).
    id = newId(new Date(), (await listLoads(dir)).at(-1)?.id ?? null);
    made = await candidate(dir, id);
    try {
      local?.signal.throwIfAborted();
      report.stage = 'connect';
      const open = () => {
        report.attempts = (report.attempts ?? 0) + 1;
        return openReadOnly(conn, { timeouts: timeout ? { statement: timeout } : {} });
      };
      session = job ? await job.connect(open) : await open();
      report.stage = 'read';
    } catch (e) {
      throw new Error(scrub(`${describe(conn)}에 접속하지 못했습니다: ${e instanceof Error ? e.message : String(e)}. \`axioth db test\`로 연결을 확인하세요.`, conn.password));
    }

    // The load graph is the deduplicated union for inference and unscoped reads.
    // Preserve mapped memberships separately for GRAPH, including after restore.
    const namedGraphs = new Set<string>();
    const graph: Term = { type: 'iri', value: dataGraph(id) };
    const scope = id.replace(/[^A-Za-z0-9]/g, '') + '_';
    const scoped = (t: Term): Term => (t.type === 'blank' ? { type: 'blank', value: scope + t.value } : t);
    const hash = createHash('sha256');
    let bytes = 0;
    const started = Date.now();
    let counts;
    try {
      const active = session;
      const coverage = local?.snapshot && await rowCoverage(made.dir);
      try {
        counts = await writeOut(made.data, (write) => runPlan(active, steps, (text) => { hash.update(text); bytes += Buffer.byteLength(text); return write(text); }, {
          progress: report.progress, stage: report.progress && (name => { report.stage = name; }),
          checkRow: coverage?.check, signal: local?.signal, emptyAsNull: local?.emptyAsNull, line: (q) => {
            const triple = { s: scoped(q.s), p: q.p, o: scoped(q.o) };
            const union = quadLine({ ...triple, g: graph });
            if (!q.g) return union;
            if (q.g.value.startsWith('urn:axioth:')) throw new Error('urn:axioth:는 내부 그래프에 예약되어 있습니다.');
            namedGraphs.add(q.g.value);
            return union + quadLine({ ...triple, g: q.g });
          } }));
      } finally { await coverage?.close(); }
      if (coverage && counts.some(c => c.skipped?.some(s => s.reason !== 'empty'))) throw new IncompleteLoad();
    } catch (e) {
      if (local && (e instanceof IncompleteLoad || storageError(e) ||
          (e instanceof Error && 'code' in e && e.code === '42501'))) throw e;
      if (e instanceof Error && 'code' in e && e.code === '57014') throw new Error(`시간 제한(${session.timeouts.statement}초)을 넘어 멈췄습니다. --timeout으로 늘리거나 --only로 나눠 적재하세요.`);
      throw new Error(scrub(e instanceof Error ? e.message : String(e), conn.password));
    }
    const asOf = session.asOf;
    await session.close();
    session = null;
    const emitted = counts.reduce((n, c) => n + c.quads, 0);
    const skipped = skippedWarnings(counts);
    warnings.push(...skipped);
    if (!emitted) throw new Error(['매핑이 아무 사실도 만들지 못했습니다(읽은 행이 없거나 모든 값이 비어 있습니다).', ...skipped].join('\n'));

    // 2. 모델 사실.
    local?.signal.throwIfAborted();
    report.stage = 'validate';
    const modelPart = await modelQuads(modelFiles_.filter((f) => f.kind !== 'rules'), modelGraph(modelHash.slice(0, 16)), warnings);
    if (modelPart.triples) await writeFile(made.model, modelPart.text);

    // 3. 확인: 만든 파일을 저장소에 넣어 보고, 들어간 수를 실행기가 낸 수와 견준다. 맞으면 같은 저장소에서 추론을 돌린다.
    const model = modelPart.triples ? modelGraph(modelHash.slice(0, 16)) : null;
    let distinct, modelDistinct = 0, inferred;
    try {
      await store.put(id, { data: made.data, ...(model ? { model: made.model } : {}) }, { index: made.dir });
      distinct = await store.count(id, dataGraph(id));
      if (model) modelDistinct = await store.count(id, model);
      if (!(distinct > 0 && distinct <= emitted)) throw new Error(`적재본을 확인하지 못했습니다: 실행기가 낸 쿼드는 ${emitted}개인데 저장소에는 ${distinct}개가 들어갔습니다.`);
      // 4. 추론: 파생 사실을 파생 그래프에 만들고 파일로 내려 쓴다. 원본 그래프는 그대로다.
      inferred = await runInference(store, id, { files: modelFiles_, settings: inferring, graphs: { data: dataGraph(id), model }, source: distinct, out: made, sample: Boolean(limitRows) });
      if (await store.count(id, dataGraph(id)) !== distinct) throw new Error('추론이 원본 그래프를 건드렸습니다. 적재본을 버립니다.');
      await store.seal(id);
    } finally {
      await store.close();
    }
    warnings.push(...inferred.warnings);

    // TriplesMap마다: 행 수는 그 맵의 논리 테이블에서 읽은 것, 쿼드 수는 조인 단계까지 합친 것.
    const maps: PlanCount[] = [];
    for (const c of counts) { const m = maps.find((x) => x.map === c.map); if (m) m.quads += c.quads; else maps.push({ ...c }); }
    const manifest = {
      format: FORMAT, id, asOf, createdAt: new Date().toISOString(),
      source: { kind: 'postgres', connection: conn.name ?? conn.source, fingerprint: 'sha256:' + sha256(`postgres://${conn.host}:${conn.port}/${conn.database}`) },
      base, mappings: await fileHashes(mappings),
      model: { hash: 'sha256:' + modelHash, graph: modelPart.triples ? modelGraph(modelHash.slice(0, 16)) : null, files: await fileHashes(modelFiles_), triples: modelDistinct },
      executor: 'axioth ' + (await version()), store: store.engine,
      ...(values.only?.length ? { only: values.only } : {}), ...(limitRows ? { limitRows } : {}),
      graph: dataGraph(id), ...(namedGraphs.size ? { namedGraphs: [...namedGraphs].sort() } : {}), maps,
      // emitted: 실행기가 낸 줄 수(같은 사실이 여러 번 나올 수 있다). distinct: 저장소에 들어간 서로 다른 사실의 수.
      // derived: 추론으로 얻은 사실의 수(원본에 없는 것만).
      triples: { emitted, distinct, derived: inferred.inference.derived },
      inference: inferred.inference,
      data: { bytes, sha256: hash.digest('hex') },
      seconds: Math.round((Date.now() - started) / 100) / 10,
      warnings,
      ...(local?.emptyAsNull ? { emptyAsNull: true } : {}),
    };
    local?.signal.throwIfAborted();
    if (local && inferred.inference.capped) throw new Error('partial');
    await made.commit(manifest);
    made = null;
    const partial = Boolean(inferred.inference.capped);
    for (const m of maps) console.log(`${m.map}: ${m.rows.toLocaleString('en')}행 → 쿼드 ${m.quads.toLocaleString('en')}개`);
    console.log(`적재본 ${id}: 사실 ${distinct.toLocaleString('en')}개(낸 쿼드 ${emitted.toLocaleString('en')}개)${modelDistinct ? `, 모델 ${modelDistinct.toLocaleString('en')}개` : ''}${inferring.profile === 'none' ? '' : `, 추론 ${inferred.inference.derived.toLocaleString('en')}개(${inferring.profile})`}. 기준 시각 ${asOf}`);
    for (const w of warnings) console.log(`주의: ${w}`);
    // 원본은 이미 이 컴퓨터에 있으므로 DB를 다시 읽지 않는 길을 알려 준다.
    const hint = await largeHint(kind, distinct + inferred.inference.derived, 'axioth infer --store native');
    if (hint) console.log(hint);
    // 5. 여기서 지금 쓰는 적재본이 바뀐다. 추론이 일부만 된 적재본은 허락 없이는 올리지 않는다.
    if (partial && !values['allow-partial']) {
      console.error(`axioth: 추론이 상한에 걸려 적재본 ${id}를 지금 쓰는 것으로 올리지 않았습니다. 지금 쓰는 적재본은 그대로입니다.\n상한을 올리거나(설정의 inference.maxDerived) 폭발하는 속성을 빼고(inference.exclude) 다시 적재하세요. 이대로 쓰려면 --allow-partial 또는 \`axioth loads use ${id} --allow-partial\`.`);
      return 1;
    }
    local?.signal.throwIfAborted();
    report.stage = 'switch';
    const pointer = await setCurrent(dir, id, { allowPartial: true });
    await local?.snapshot?.(id);
    Object.assign(report, { rows: counts.reduce((sum, c, i) => sum + (steps[i].joinStep ? 0 : c.rows), 0), stage: 'prune', switched: true, id, asOf, triples: distinct, warnings: warnings.length });
    const gone = local ? [] : await prune(dir, keep);
    console.log(`지금 쓰는 적재본을 바꿨습니다${pointer.previous ? ` (이전: ${pointer.previous}. 되돌리려면 axioth loads rollback)` : ''}.`);
    if (gone.length) console.log(`오래된 적재본 ${gone.length}개를 지웠습니다: ${gone.join(', ')}`);
    report.stage = 'done';
    return 0;
  } catch (e) {
    if (made) await made.abort().catch(() => {});
    throw e;
  } finally {
    if (session) await session.close().catch(() => {});
    await unlock();
  }
}
