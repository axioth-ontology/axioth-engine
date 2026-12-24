// 스냅샷 형식의 검사. 만드는 쪽과 읽는 쪽이 이 함수로 같은 답을 낸다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SNAPSHOT_DERIVED, SNAPSHOT_MANIFEST, checkManifest, checkParts, isSnapshotPath } from '@axioth/core/snapshot';

const A = 'a'.repeat(64), B = 'b'.repeat(64);
const good = () => ({
  format: 'axioth.snapshot/1', kind: 'data', loadId: 'L-1', asOf: '2026-12-23T01:10:00.000Z', publishedAt: '2026-12-23T01:14:22Z', source: { kind: 'postgres', fingerprint: 'sha256:' + A },
  basis: { model: 'sha256:' + A, modelFiles: [{ path: 'o.ttl', sha256: A }], mappings: [] }, inference: { profile: 'rdfs-plus', ruleSetHash: 'sha256:' + B, capped: false },
  coverage: [{ class: 'http://e/주문', total: 10, included: 4, complete: false, reasons: ['budget'] }, { class: 'http://e/None', total: 0, included: 0, complete: true, reasons: [] }],
  derived: { total: 3, included: 2, complete: false }, properties: [{ property: 'http://e/p', triples: 4, dropped: 1 }], excludedProperties: ['http://e/email'],
  parts: [{ path: 'data/snapshot/part-1.nt', sha256: A, bytes: 10, triples: 4, derived: false }, { path: SNAPSHOT_DERIVED, sha256: B, bytes: 5, triples: 2, derived: true }],
});

test('a manifest that says what it holds passes, as text or as a value, and unknown fields do not matter', () => {
  assert.deepEqual(checkManifest(good()).problems, []);
  assert.equal(checkManifest(JSON.stringify({ ...good(), later: 1 })).manifest.loadId, 'L-1');
});

test('a manifest cannot call a sample whole, name files elsewhere, or contradict itself', () => {
  const bad = (change) => { const m = good(); change(m); const r = checkManifest(m); assert.equal(r.manifest, null); return r.problems.join('; '); };
  assert.match(bad((m) => { m.coverage[0].complete = true; }), /coverage\[0\]\.complete/);
  assert.match(bad((m) => { Object.assign(m.coverage[0], { included: 10, complete: true, reasons: ['limitRows'] }); }), /coverage\[0\]\.complete/);
  assert.match(bad((m) => { m.coverage[0].included = 11; }), /do not fit/);
  assert.match(bad((m) => { m.coverage[1].class = m.coverage[0].class; }), /listed twice/);
  assert.match(bad((m) => { m.coverage = []; }), /coverage is empty/);
  assert.match(bad((m) => { m.derived.complete = true; }), /derived\.complete/);
  assert.match(bad((m) => { m.parts[1].triples = 1; }), /derived\.included/);
  for (const path of ['../x.nt', 'data/other.nt', 'data/snapshot/../x.nt', 'data/snapshot/x.ttl', 'data/snapshot/a/b.nt']) assert.match(bad((m) => { m.parts[0].path = path; }), /parts\[0\]\.path/, path);
  assert.match(bad((m) => { m.parts[0].derived = true; }), /does not match its path/);
  assert.match(bad((m) => { m.parts = Array.from({ length: 9 }, (_, i) => ({ ...m.parts[0], path: `data/snapshot/part-${i}.nt` })); }), /more than 8 parts/);
  assert.match(bad((m) => { m.asOf = 'yesterday'; }), /asOf/);
  assert.match(bad((m) => { m.format = 'axioth.snapshot/2'; }), /format/);
  for (const junk of [null, 1, [], 'not json', '[]', {}]) assert.equal(checkManifest(junk).manifest, null);
  // 어떤 항목이 빠지거나 다른 꼴이어도 던지지 않는다.
  for (const key of Object.keys(good())) for (const value of [undefined, null, 1, 'x', [null], {}]) assert.equal(checkManifest({ ...good(), [key]: value }).manifest === null || ['properties', 'excludedProperties', 'source', 'loadId'].includes(key), true, `${key} ${value}`);
});

test('parts must all be there with the same bytes before anything is shown', () => {
  const m = checkManifest(good()).manifest;
  const files = [{ path: SNAPSHOT_MANIFEST, sha256: B }, { path: 'data/snapshot/part-1.nt', sha256: A }, { path: SNAPSHOT_DERIVED, sha256: B }, { path: 'data/mine.ttl', sha256: A }];
  assert.deepEqual(checkParts(m, files), { ok: true, missing: [], changed: [], extra: [] });
  assert.deepEqual(checkParts(m, files.map((f) => (f.path === SNAPSHOT_DERIVED ? { ...f, sha256: A } : f))), { ok: false, missing: [], changed: [SNAPSHOT_DERIVED], extra: [] });
  assert.deepEqual(checkParts(m, [files[1], { path: 'data/snapshot/part-2.nt', sha256: A }]), { ok: false, missing: [SNAPSHOT_DERIVED], changed: [], extra: ['data/snapshot/part-2.nt'] });
});

test('only the snapshot paths count as the snapshot', () => {
  for (const p of [SNAPSHOT_MANIFEST, SNAPSHOT_DERIVED, 'data/snapshot/part-1.nt']) assert.equal(isSnapshotPath(p), true, p);
  for (const p of ['data/snapshot.nt', 'data/snapshots/a.nt', 'ontology/data/snapshot/a.nt', 'data/x.ttl']) assert.equal(isSnapshotPath(p), false, p);
});
