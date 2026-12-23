// W3C RDB2RDF 테스트 케이스의 R2RML 케이스 전부를 PostgreSQL에 대고 돌린다.
//   케이스마다: 임시 DB 생성 → create.sql 적용 → 매핑 실행 → 기대한 N-Quads와 RDF 데이터셋 동형 비교(빈 노드를 맞춰 본다).
//   오류가 나야 하는 케이스(hasExpectedOutput false)는 오류가 나는지 본다.
// 결과는 test/w3c/results.json에 적어 둔 것과 같아야 한다. 통과하던 케이스가 실패해도, 실패로 적어 둔 케이스가 통과해도 이 테스트가 실패한다.
// 목록을 다시 쓰려면: AXIOTH_W3C_WRITE=1 AXIOTH_TEST_PG_URL=… node --test packages/axioth/test/r2rml.w3c.test.mjs
// 케이스 파일은 저장소에 없다. 처음 돌릴 때 W3C에서 받는다(test/w3c/suite.mjs).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { isomorphic } from 'rdf-isomorphic';
import { planR2rml, readR2rml } from '@axioth/core/r2rml-plan';
import { openReadOnly } from '../src/db/session.mjs';
import { runPlan } from '../src/r2rml/execute.mjs';
import { dataset, required, skip, sql, tempDatabase } from './helpers/pg.mjs';
import { BASE, SUITE_SHA256, SUITE_URL, forPostgres, loadSuite, r2rmlCases } from './w3c/suite.mjs';

const RESULTS = new URL('./w3c/results.json', import.meta.url);
/** 돌리지 않는 케이스와 그 이유. 이유 없이 빼지 않는다. 지금은 없다. */
const EXCLUDED = {};

let cases = [];
let unavailable = skip;
before(async () => {
  if (skip) return;
  try {
    cases = r2rmlCases(await loadSuite());
  } catch (e) {
    // 받지 못했으면(네트워크 없음) 건너뛴다. CI에서는 실패다.
    if (required) throw e;
    unavailable = `W3C 테스트 묶음을 받지 못해 건너뜁니다: ${e.message}`;
  }
});

/** 케이스 하나를 돌린다. @returns {Promise<{ result: 'pass' | 'fail', detail: string }>} */
async function run(c) {
  const db = await tempDatabase('w3c');
  try {
    await sql(forPostgres(c.sql), db.name);
    let output = '', error = null;
    try {
      const steps = planR2rml(readR2rml([{ path: c.mappingFile, text: c.mapping }]), { base: BASE });
      const session = await openReadOnly(db.conn);
      try { await runPlan(session, steps, (text) => { output += text; }); } finally { await session.close(); }
    } catch (e) {
      error = e;
    }
    const why = error && `${error.name === 'error' ? 'PostgreSQL' : error.name}: ${String(error.message).split('\n')[0]}`;
    if (c.expected === null) return error ? { result: 'pass', detail: why } : { result: 'fail', detail: '오류가 나야 하는데 결과를 냈다' };
    if (error) return { result: 'fail', detail: why };
    const actual = dataset(output), expected = dataset(c.expected);
    return isomorphic(actual, expected) ? { result: 'pass', detail: `쿼드 ${expected.length}개` } : { result: 'fail', detail: `기대 ${expected.length}개, 실제 ${actual.length}개의 쿼드가 같은 데이터셋이 아니다` };
  } finally {
    await db.drop();
  }
}

test('W3C R2RML test cases', { skip }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.ok(cases.length >= 60, `케이스가 ${cases.length}개뿐이다`);
  const recorded = Object.fromEntries(JSON.parse(readFileSync(RESULTS, 'utf8')).cases.map((c) => [c.id, c]));
  const outcome = [];
  for (const c of cases) {
    const row = { id: c.id, title: c.title, expects: c.expected === null ? 'error' : 'output' };
    if (EXCLUDED[c.id]) { outcome.push({ ...row, result: 'excluded', detail: EXCLUDED[c.id] }); continue; }
    const r = await run(c);
    outcome.push({ ...row, ...r });
    if (process.env.AXIOTH_W3C_WRITE) continue;
    await t.test(c.id, () => {
      assert.ok(recorded[c.id], `${c.id}이 results.json에 없다. AXIOTH_W3C_WRITE=1로 다시 쓴다.`);
      assert.equal(r.result, recorded[c.id].result, `${c.id} (${c.title}): ${r.detail}`);
    });
  }
  const count = (result) => outcome.filter((c) => c.result === result).length;
  const summary = { total: outcome.length, pass: count('pass'), fail: count('fail'), excluded: count('excluded') };
  if (process.env.AXIOTH_W3C_WRITE) {
    writeFileSync(RESULTS, JSON.stringify({ suite: SUITE_URL, sha256: SUITE_SHA256, database: 'PostgreSQL', summary, cases: outcome }, null, 2) + '\n');
    return;
  }
  // 적어 둔 목록이 지금 묶음과 같은 케이스를 담고 있는지.
  assert.deepEqual(Object.keys(recorded).sort(), outcome.map((c) => c.id).sort());
  assert.deepEqual(JSON.parse(readFileSync(RESULTS, 'utf8')).summary, summary);
});

after(() => {});
