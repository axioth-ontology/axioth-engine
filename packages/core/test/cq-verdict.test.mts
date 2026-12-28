import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerOf,
  changedSince,
  compareValues,
  fromFlow,
  inputBasis,
  nextCqId,
  queryTemplate,
  readManifest,
  readVerification,
  stateOf,
  withBasis,
  writeManifest,
} from '@axioth/core/cq/verdict.mjs';

const manifest = [
  { id: 'CQ-01', file: 'cq-01.rq', question: 'q1', expected: { var: 'x', values: ['a', 'b'] } },
  { id: 'CQ-02', shape: 'S-01', question: 'q2' },
  { id: 'CQ-09', file: 'cq-09.rq', question: 'q9', implemented: false, expected: { var: 'x', contains: ['z'] } },
];
const report = JSON.stringify({
  checkedAt: '2026-12-14T10:00:00+09:00',
  modelHash: 'abc',
  durationMs: 10,
  results: [
    { id: 'CQ-01', ok: false, implemented: true, expected: ['a', 'b'], actual: ['a', 'c'] },
    { id: 'CQ-02', ok: true, implemented: true },
    { id: 'CQ-09', ok: false, implemented: false, expected: ['z'], actual: [] },
  ],
});

test('the manifest keeps the backend layout byte for byte', () => {
  const text = writeManifest(manifest);
  assert.equal(writeManifest(readManifest(text)), text);
  assert.match(text, /^\[\n  \{\n    "id": "CQ-01",/);
  assert.throws(() => readManifest('{"x":1}'));
});

test('states come from the report and the implemented flag', () => {
  const v = readVerification(report);
  assert.deepEqual(manifest.map((e) => stateOf(e, v)), ['fail', 'pass', 'todo']);
  assert.equal(stateOf({ id: 'CQ-99' }, v), 'none');
  assert.equal(stateOf({ id: 'CQ-99', implemented: false }, null), 'todo');
  assert.throws(() => readVerification('{"checkedAt":"x"}'));
});

test('expected values are compared the way the backend judges', () => {
  const v = readVerification(report);
  assert.deepEqual(compareValues(manifest[0], v.results.get('CQ-01')), { mode: 'values', found: ['a'], missing: ['b'], extra: ['c'], judged: true });
  assert.deepEqual(compareValues(manifest[2], v.results.get('CQ-09')).missing, ['z']);
  assert.equal(compareValues({ expected: { boolean: true } }, { actual: true }).expected, true);
});

test('a report records what it judged and notices later changes', () => {
  const files = [
    { path: 'q/manifest.json', kind: 'manifest', sha256: '1' },
    { path: 'q/cq-01.rq', kind: 'query', sha256: '2' },
    { path: 'o/music.ttl', kind: 'ontology', sha256: '3' },
  ];
  const v = readVerification(withBasis(report, files));
  assert.ok(v.basis);
  assert.deepEqual(Object.keys(v.basis), ['q/manifest.json', 'q/cq-01.rq']);
  assert.deepEqual(changedSince(v, files), []);
  const later = [...files.slice(0, 1), { ...files[1], sha256: '9' }, files[2], { path: 'q/new.rq', kind: 'query', sha256: '4' }];
  assert.deepEqual(changedSince(v, later), ['q/cq-01.rq', 'q/new.rq']);
  assert.deepEqual(changedSince(readVerification(report), later), []);
});

test('ids, answers and templates follow the project', () => {
  assert.equal(nextCqId(manifest), 'CQ-10');
  assert.equal(nextCqId([]), 'CQ-01');
  assert.deepEqual(answerOf(manifest[0], 'backend/queries/manifest.json'), { type: 'query', path: 'backend/queries/cq-01.rq' });
  assert.deepEqual(answerOf(manifest[1], 'queries/manifest.json'), { type: 'shape', code: 'S-01' });
  const tpl = queryTemplate([{ kind: 'query', text: 'PREFIX km: <https://e/k/>\nSELECT * {}' }]);
  assert.match(tpl, /^PREFIX km: <https:\/\/e\/k\/>\nSELECT \?answer WHERE/);
});

test('workspace questions move to a manifest and query files', () => {
  const statusOf = (q: { held?: boolean; ok?: boolean }) => (q.held ? 'held' : q.ok ? 'accepted' : 'draft');
  const { entries, queries } = fromFlow(
    [
      { id: 'Q1', text: '주문은?', ok: true, priority: 'must', sparql: 'SELECT ?o WHERE { ?o a :Order }' },
      { id: 'Q2', text: '초안', priority: 'could' },
      { id: 'Q3', text: '제외', held: true },
    ],
    statusOf,
  );
  assert.deepEqual(entries, [
    { id: 'Q1', question: '주문은?', layer: 'domain', implemented: true, priority: 'must', file: 'q1.rq' },
    { id: 'Q2', question: '초안', layer: 'domain', implemented: false, priority: 'could' },
  ]);
  assert.deepEqual(queries, [{ path: 'queries/q1.rq', text: 'SELECT ?o WHERE { ?o a :Order }\n', kind: 'query' }]);
});

test('the inputs of a verdict leave out reports and the published snapshot, whatever kind the files are stored as', () => {
  const f = (path: string, kind: string) => ({ path, kind, sha256: 'x' });
  const kept = [f('data/mine.nt', 'data'), f('data/snapshots/a.nt', 'data'), f('queries/q.rq', 'query')];
  const left = [f('reports/r.json', 'verification'), f('data/snapshot.manifest.json', 'snapshot'), f('data/snapshot.manifest.json', 'json'), f('data/snapshot/part-1.nt', 'data'), f('data/snapshot/derived.nt', 'data')];
  assert.deepEqual(inputBasis([...left, ...kept]), kept.map((x) => [x.path, x.kind, x.sha256]));
});
