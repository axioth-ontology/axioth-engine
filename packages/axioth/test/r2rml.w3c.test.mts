// W3C RDB2RDF 테스트 케이스의 R2RML 케이스 전부를 PostgreSQL에 대고 돌린다.
//   케이스마다: 임시 DB 생성 → create.sql 적용 → 매핑 실행 → 기대한 N-Quads와 RDF 데이터셋 동형 비교(빈 노드를 맞춰 본다).
//   오류가 나야 하는 케이스(hasExpectedOutput false)는 오류가 나는지, 그리고 그 오류가 적어 둔 종류인지 본다:
//   매핑 오류(R2rmlError), 자료 오류(R2rmlDataError), PostgreSQL이 낸 오류(SQLSTATE까지). 다른 오류로 실패하면 통과가 아니다.
// 결과는 test/w3c/results.json에 적어 둔 것과 같아야 한다. 통과하던 케이스가 실패해도, 실패로 적어 둔 케이스가 통과해도 이 테스트가 실패한다.
// 목록을 다시 쓰려면: AXIOTH_W3C_WRITE=1 AXIOTH_TEST_PG_URL=… node --test packages/axioth/test/r2rml.w3c.test.mjs
// 케이스 파일은 저장소에 없다. 처음 돌릴 때 W3C에서 받는다(test/w3c/suite.mjs).
import './helpers/guard.mjs';
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { isomorphic } from 'rdf-isomorphic';
import { planR2rml, readR2rml } from '@axioth/core/r2rml-plan';
import { openReadOnly } from '../src/db/session.mjs';
import { runPlan } from '../src/r2rml/execute.mjs';
import { dataset, mustNotSkip, required, skip, sql, tempDatabase } from './helpers/pg.mjs';
import { BASE, SUITE_SHA256, SUITE_URL, forPostgres, loadSuite, r2rmlCases } from './w3c/suite.mjs';

const RESULTS = new URL('./w3c/results.json', import.meta.url);
/** 돌리지 않는 케이스와 그 이유. 이유 없이 빼지 않는다. 지금은 없다. */
const EXCLUDED: Record<string, string> = {};

let cases: ReturnType<typeof r2rmlCases> = [];
let unavailable: string | boolean = skip;
before(async () => {
  if (skip) return;
  try {
    cases = r2rmlCases(await loadSuite());
  } catch (e) {
    // 받지 못했으면(네트워크 없음) 건너뛴다. CI에서는 실패다.
    if (required || !(e instanceof Error)) throw e;
    unavailable = `W3C 테스트 묶음을 받지 못해 건너뜁니다: ${e.message}`;
  }
});

/** 오류가 어떤 종류인가: 우리 검사가 낸 것, PostgreSQL이 낸 것(SQLSTATE), 그 밖(환경 문제나 실행기의 고장). */
function errorKind(e: Error & { code?: unknown, severity?: unknown }) {
  if (e.name === 'R2rmlError' || e.name === 'R2rmlDataError') return { kind: e.name };
  if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && e.severity) return { kind: 'PostgreSQL', sqlstate: e.code };
  return { kind: 'other', name: e.name };
}

/** 케이스 하나를 돌린다. @returns {Promise<{ result: 'pass' | 'fail', error?: object, detail: string }>} */
async function run(c: typeof cases[number]) {
  const db = await tempDatabase('w3c');
  try {
    await sql(forPostgres(c.sql), db.name);
    let output = '', error = null;
    try {
      const steps = planR2rml(readR2rml([{ path: c.mappingFile, text: c.mapping }]), { base: BASE });
      assert.ok(db.conn.user);
      const session = await openReadOnly({ ...db.conn, user: db.conn.user });
      try { await runPlan(session, steps, (text) => { output += text; }); } finally { await session.close(); }
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      error = e;
    }
    const why = error && String(error.message).split('\n')[0];
    if (c.expected === null) {
      if (!error) return { result: 'fail', detail: '오류가 나야 하는데 결과를 냈다' };
      const kind = errorKind(error);
      // 매핑이나 자료나 SQL이 틀려서 난 오류만 통과다. 접속 실패나 실행기의 고장은 통과가 아니다.
      return { result: kind.kind === 'other' ? 'fail' : 'pass', error: kind, detail: why };
    }
    if (error) return { result: 'fail', error: errorKind(error), detail: why };
    const actual = dataset(output), expected = dataset(c.expected);
    return isomorphic(actual, expected) ? { result: 'pass', detail: `쿼드 ${expected.length}개` } : { result: 'fail', detail: `기대 ${expected.length}개, 실제 ${actual.length}개의 쿼드가 같은 데이터셋이 아니다` };
  } finally {
    await db.drop();
  }
}

mustNotSkip(test);

test('W3C R2RML test cases', { skip }, async (t) => {
  if (typeof unavailable === 'string') return t.skip(unavailable);
  assert.ok(cases.length >= 60, `케이스가 ${cases.length}개뿐이다`);
  const recorded = Object.fromEntries(JSON.parse(readFileSync(RESULTS, 'utf8')).cases.map((c: { id: string, result: string, error?: unknown }) => [c.id, c]));
  const outcome: { id: string, title: string, expects: string, result: string, detail: string | null, error?: object }[] = [];
  for (const c of cases) {
    const row = { id: c.id, title: c.title, expects: c.expected === null ? 'error' : 'output' };
    if (EXCLUDED[c.id]) { outcome.push({ ...row, result: 'excluded', detail: EXCLUDED[c.id] }); continue; }
    const r = await run(c);
    outcome.push({ ...row, ...r });
    if (process.env.AXIOTH_W3C_WRITE) continue;
    await t.test(c.id, () => {
      assert.ok(recorded[c.id], `${c.id}이 results.json에 없다. AXIOTH_W3C_WRITE=1로 다시 쓴다.`);
      assert.equal(r.result, recorded[c.id].result, `${c.id} (${c.title}): ${r.detail}`);
      // 오류 케이스: 적어 둔 그 종류의 오류여야 한다.
      assert.deepEqual(r.error ?? null, recorded[c.id].error ?? null, `${c.id} (${c.title}): ${r.detail}`);
    });
  }
  const count = (result: string) => outcome.filter((c) => c.result === result).length;
  const summary = { total: outcome.length, pass: count('pass'), fail: count('fail'), excluded: count('excluded') };
  if (process.env.AXIOTH_W3C_WRITE) {
    writeFileSync(RESULTS, JSON.stringify({ suite: SUITE_URL, sha256: SUITE_SHA256, database: 'PostgreSQL 16, 17, 18', summary, cases: outcome }, null, 2) + '\n');
    return;
  }
  // 적어 둔 목록이 지금 묶음과 같은 케이스를 담고 있는지.
  assert.deepEqual(Object.keys(recorded).sort(), outcome.map((c) => c.id).sort());
  assert.deepEqual(JSON.parse(readFileSync(RESULTS, 'utf8')).summary, summary);
});

