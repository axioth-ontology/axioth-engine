// R2RML 실행: 계획(@axioth/core/r2rml-plan)의 SQL을 읽기 전용 세션에서 돌려 쿼드를 한 줄씩 흘려보낸다.
// 큰 테이블도 메모리를 일정하게 쓰도록 커서(DECLARE … CURSOR, FETCH)로 나눠 읽는다. 새 의존성은 없다.
import { R2rmlError, type PlanStep, type SkipReason } from '@axioth/core/r2rml-plan';
import { quadLine, type R2rmlQuad } from '@axioth/core/r2rml-values';
import type { ReadOnlySession } from '../db/session.mjs';

import type { LoadProgress } from './progress.mjs';
import { IncompleteLoad } from './coverage.mjs';

import { catalog } from '../db/catalog.mjs';
import { projection } from '../db/projection.mjs';
type Session = Pick<ReadOnlySession, 'adapter' | 'query' | 'queryText' | 'reassert'>;
interface RunOptions {
  progress?: LoadProgress;
  stage?: (name: string) => void;
  batch?: number;
  checkRow?: (step: number, quads: R2rmlQuad[]) => void;
  signal?: AbortSignal;
  emptyAsNull?: boolean;
  line?: (quad: R2rmlQuad) => string;
}
interface Skipped { column: string; datatype: string; reason?: Exclude<SkipReason, 'number'>; rows: number }
export interface PlanCount { map: string; rows: number; quads: number; skipped?: Skipped[] }

/** 한 번에 가져오는 행 수. */
export const BATCH = 2000;

// PostgreSQL 타입 OID → 자연 매핑의 종류. 여기 없는 타입(uuid, json, 배열, enum, interval …)은 글자로 다룬다.
const KINDS = new Map([
  [16, 'boolean'], [17, 'binary'], [20, 'integer'], [21, 'integer'], [23, 'integer'], [26, 'integer'], [700, 'double'], [701, 'double'], [1700, 'decimal'],
  [1082, 'date'], [1083, 'time'], [1266, 'timetz'], [1114, 'timestamp'], [1184, 'timestamptz'],
]);
export const kindOfType = (oid: number) => KINDS.get(oid) ?? 'string';

/**
 * 매핑의 SQL을 실행하기 직전마다 부른다. 그 SQL은 그대로 실행되므로, 앞선 문장이 함수 호출(set_config)로 바꿔 놓았을 수 있는 것을 되돌린다.
 *   세션의 읽기 전용 기본값과 시간 제한(session.reassert)
 *   값의 글 표기: 날짜는 ISO, 시간대는 UTC, 이진은 16진수. 세션과 데이터베이스의 설정과 무관하게 같은 글이 나온다.
 * 표기 설정은 트랜잭션 안에서만 듣는다(is_local). 세션을 닫으면 사라진다.
 */
export async function pin(session: Session) {
  await session.reassert();
  await session.query(`SELECT set_config('DateStyle', 'ISO, YMD', true), set_config('TimeZone', 'UTC', true), set_config('bytea_output', 'hex', true),
                              set_config('IntervalStyle', 'iso_8601', true), set_config('extra_float_digits', '1', true)`);
}

/**
 * 계획의 모든 질의가 실행되는지 행을 읽기 전에 확인한다. 없는 테이블과 열, 잘못된 SQL이 여기서 드러난다.
 * R2RML 뷰(rr:sqlQuery)의 결과에 같은 이름의 열이 둘 있으면, 그 열을 쓰지 않더라도 유효한 매핑이 아니다(권고안 5.2절).
 * @returns {Promise<string[][]>} 단계마다 열의 종류
 */
export async function checkPlan(session: Session, steps: readonly PlanStep[]): Promise<string[][]> {
  const db = session.adapter;
  if (db) {
    const tables = await catalog(db);
    const kinds = [];
    for (const step of steps) {
      const compiled = projection(db.my,tables,step);
      await db.read('SELECT 1 FROM (' + compiled.sql + ') AS checked WHERE 1=0');
      step.sql = compiled.sql;
      kinds.push(compiled.kinds);
    }
    return kinds;
  }
  const kinds = [];
  const seen = new Set<string>();
  for (const step of steps) {
    try {
      for (const view of step.views ?? []) {
        if (seen.has(view)) continue;
        seen.add(view);
        await pin(session);
        const { fields } = await session.queryText(`SELECT * FROM (\n${view}\n) AS axioth_view LIMIT 0`);
        const names = fields.map((f) => f.name);
        const twice = names.filter((n, i) => names.indexOf(n) !== i);
        if (twice.length) throw new R2rmlError(`rr:sqlQuery의 결과에 같은 이름의 열이 있습니다: ${[...new Set(twice)].join(', ')}`);
      }
      await pin(session);
      const { fields } = await session.queryText(`SELECT * FROM (\n${step.sql}\n) AS axioth_check LIMIT 0`);
      kinds.push(fields.map((f) => kindOfType(f.type)));
    } catch (e) {
      if (e instanceof Error) e.message = `${step.map}: ${e.message}`;
      throw e;
    }
  }
  return kinds;
}

/**
 * 계획을 실행한다. 쿼드는 write(글)로 한 묶음씩 넘긴다(write가 약속을 돌려주면 기다린다: 느린 출력에 맞춘다).
 * @param {Awaited<ReturnType<typeof import('../db/session.mjs').openReadOnly>>} session
 * @param {ReturnType<typeof import('@axioth/core/r2rml-plan').planR2rml>} steps
 * @param {(text: string) => unknown} write
 * @param {{ batch?: number, signal?: AbortSignal, emptyAsNull?: boolean, line?: (quad: object) => string }} [options] line: 쿼드 하나를 글 한 줄로(기본은 N-Quads 그대로). 적재는 그래프와 빈 노드 이름을 바꿔 쓴다.
 * @returns {Promise<{ map: string, rows: number, quads: number, skipped?: { column: string, datatype: string, reason?: 'infinity' | 'bc', rows: number }[] }[]>} 단계마다 읽은 행 수와 낸 쿼드 수.
 *   skipped: 데이터타입이 담지 못해 뺀 값이 있으면, 열과 데이터타입과 까닭마다 몇 행인가. reason이 없으면 유한하지 않은 수, infinity와 bc는 무한대와 기원전인 날짜
 */
export async function runPlan(session: Session, steps: readonly PlanStep[], write: (text: string) => unknown, { progress, stage, checkRow, batch = BATCH, line = quadLine, signal, emptyAsNull = false }: RunOptions = {}) {
  const kinds = await checkPlan(session, steps);
  if (progress && !session.adapter) {
    stage?.('count');
    const sources = steps.filter(step => !step.joinStep);
    progress.tableCount = sources.length;
    // Count the approved projection (including sample LIMIT) in the cursor's
    // repeatable-read snapshot. A timeout must not poison the transaction.
    await session.query('SAVEPOINT axioth_count');
    try {
      let total = 0;
      for (const step of sources) {
        signal?.throwIfAborted();
        await pin(session);
        const { rows } = await session.queryText(`SELECT count(*) FROM (\n${step.sql}\n) AS axioth_source`);
        total += Number(rows[0][0]);
      }
      if (Number.isSafeInteger(total)) progress.totalRows = total;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === '57014')) throw error;
      await session.query('ROLLBACK TO SAVEPOINT axioth_count');
    }
    await session.query('RELEASE SAVEPOINT axioth_count');
  }
  const counts: PlanCount[] = [];
  for (const [i, step] of steps.entries()) {
    signal?.throwIfAborted();
    progress?.enter(step, i);
    stage?.(step.joinStep ? 'join' : 'read');
    const count = { map: step.map, rows: 0, quads: 0 };
    const skipped = new Map<string, Skipped>();
    const stream = session.adapter?.stream(step.sql)[Symbol.asyncIterator]();
    if (!stream) {
      await pin(session);
      await session.query(`DECLARE axioth_rows NO SCROLL CURSOR FOR\n${step.sql}`);
    }
    for (;;) {
      signal?.throwIfAborted();
      // 묶음마다 다시 건다: 앞 묶음의 행에서 불린 함수가 제한을 풀었어도 이 묶음은 제한 안에서 돈다.
      let rows: (string | null)[][];
      if (stream) {
        rows = [];
        while (rows.length < batch) {
          const next = await stream.next();
          if (next.done) break;
          rows.push(next.value);
        }
      } else {
        await pin(session);
        rows = (await session.queryText(`FETCH FORWARD ${Number(batch)} FROM axioth_rows`)).rows;
      }
      if (!rows.length) break;
      const before = count.quads;
      let text = '';
      for (const row of rows) {
        let quads;
        // 한 값을 여러 술어가 쓰더라도 한 번만 센다.
        const left = new Set<string>();
        try {
          quads = step.quads(row, kinds[i], (column, datatype, reason) => {
            const key = JSON.stringify([column, datatype, reason]);
            if (left.has(key)) return;
            left.add(key);
            if (progress) progress.skippedValues++;
            const previous = skipped.get(key);
            if (previous) previous.rows++;
            else skipped.set(key, { column, datatype, ...(reason === 'number' ? {} : { reason }), rows: 1 });
          }, emptyAsNull);
        } catch (e) {
          if (e instanceof Error) e.message = `${step.map}, ${count.rows + 1}번째 행: ${e.message}`;
          throw e;
        }
        if (step.classStep && checkRow) {
          try { checkRow(i, quads); }
          catch (error) {
            if (progress && error instanceof IncompleteLoad) progress.missingRows++;
            throw error;
          }
        }
        count.rows++;
        count.quads += quads.length;
        for (const q of quads) text += line(q);
      }
      if (text) await write(text);
      progress?.batch(Boolean(step.joinStep), rows.length, count.quads - before);
      if (rows.length < batch) break;
    }
    if (!stream) await session.query('CLOSE axioth_rows');
    counts.push({ ...count, ...(skipped.size ? { skipped: [...skipped.values()] } : {}) });
  }
  return counts;
}

// Each primary step is followed by its own joins. Local names can repeat
// across mapping documents, so they cannot identify a source or its warnings.
export function countsByMap(steps: readonly PlanStep[], counts: readonly PlanCount[]) {
  const maps: PlanCount[] = [];
  for (const [i, count] of counts.entries()) {
    if (steps[i].joinStep) maps[maps.length - 1].quads += count.quads;
    else maps.push({ ...count });
  }
  return maps;
}

const LEFT_OUT = { empty: '빈 문자열', number: '유한하지 않은 수(NaN, Infinity, -Infinity)', infinity: '무한대인 날짜(infinity, -infinity)', bc: '기원전 날짜' };
/** 뺀 값을 알리는 글: 어느 TriplesMap의 어느 열에서 몇 개인가. 값이 있던 행은 적지 않는다. @param {Awaited<ReturnType<typeof runPlan>>} counts */
export const skippedWarnings = (counts: readonly PlanCount[]) => counts.flatMap((c) => (c.skipped ?? []).map((s) => s.reason === 'empty'
  ? `${c.map}의 열 ${s.column}에서 설정에 따라 빈 문자열 ${s.rows.toLocaleString('en')}개를 리터럴에서 제외했습니다.`
  : `${c.map}의 열 ${s.column}: ${LEFT_OUT[s.reason ?? 'number']} ${s.rows.toLocaleString('en')}개를 ${s.datatype.replace('http://www.w3.org/2001/XMLSchema#', 'xsd:')}로 적을 수 없어 뺐습니다. 그 행의 다른 사실은 실었습니다.`));
