// 스냅샷 형식의 검사. 만드는 쪽과 읽는 쪽이 이 함수로 같은 답을 낸다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SNAPSHOT_DERIVED, SNAPSHOT_MANIFEST, checkManifest, checkParts, isSnapshotPath } from '@axioth/core/snapshot';

const A = 'a'.repeat(64), B = 'b'.repeat(64);
const good = () => ({
  format: 'axioth.snapshot/1', kind: 'data', loadId: 'L-1', asOf: '2026-12-23T01:10:00.000Z', publishedAt: '2026-12-23T01:14:22Z', source: { kind: 'postgres' },
  basis: { model: 'sha256:' + A, modelFiles: [{ path: 'o.ttl', sha256: A, contentHash: 'axioth-content/1:' + B }], mappings: [{ path: 'm.ttl', sha256: B }] }, inference: { profile: 'rdfs-plus', ruleSetHash: 'sha256:' + B, capped: false },
  coverage: [{ class: 'http://e/주문', total: 10, included: 4, complete: false, reasons: ['budget'] }, { class: 'http://e/None', total: 0, included: 0, complete: true, reasons: [] }],
  derived: { total: 3, included: 2, complete: false }, properties: [{ property: 'http://e/p', triples: 2, dropped: 1 }], excludedProperties: ['http://e/email'],
  parts: [{ path: 'data/snapshot/part-1.nt', sha256: A, bytes: 100, triples: 4, derived: false, classes: ['http://e/주문'] }, { path: SNAPSHOT_DERIVED, sha256: B, bytes: 50, triples: 2, derived: true }],
});

type Fixture = ReturnType<typeof good>;
type Change = (manifest: Omit<Fixture, 'source' | 'inference' | 'basis' | 'parts' | 'coverage' | 'excludedProperties' | 'asOf'> & {
  source: { kind: unknown; limitRows?: number; only?: unknown };
  inference: Fixture['inference'] & { without?: unknown };
  basis: { model: unknown; modelFiles: { sha256: unknown; contentHash: string }[]; mappings: { path: string; contentHash?: string }[] };
  parts: (Omit<Fixture['parts'][number], 'classes'> & { classes?: unknown })[];
  coverage: (Omit<Fixture['coverage'][number], 'class'> & { class: unknown })[];
  excludedProperties: unknown[];
  asOf: unknown;
  publisher?: unknown;
}) => void;
type Case = [Change, RegExp];

test('a manifest that says what it holds passes, as text or as a value, and unknown fields do not matter', () => {
  assert.deepEqual(checkManifest(good()).problems, []);
  assert.equal(checkManifest(JSON.stringify({ ...good(), later: 1 })).manifest?.loadId, 'L-1');
});

test('a manifest cannot call a sample whole, name files elsewhere, or contradict itself', () => {
  const bad = (change: Change) => { const m = good(); change(m); const r = checkManifest(m); assert.equal(r.manifest, null); return r.problems.join('; '); };
  assert.match(bad((m) => { m.coverage[0].complete = true; }), /coverage\[0\]\.complete/);
  assert.match(bad((m) => { Object.assign(m.coverage[0], { included: 10, complete: true, reasons: ['limitRows'] }); }), /coverage\[0\]\.complete/);
  assert.match(bad((m) => { m.coverage[0].included = 11; }), /do not fit/);
  assert.match(bad((m) => { m.coverage[1].class = m.coverage[0].class; }), /listed twice/);
  assert.match(bad((m) => { m.coverage = []; }), /coverage is empty/);
  assert.match(bad((m) => { m.derived.complete = true; }), /derived\.complete/);
  assert.match(bad((m) => { m.parts[1].triples = 1; }), /derived\.included/);
  for (const path of ['../x.nt', 'data/other.nt', 'data/snapshot/../x.nt', 'data/snapshot/x.ttl', 'data/snapshot/a/b.nt']) assert.match(bad((m) => { m.parts[0].path = path; }), /parts\[0\]\.path/, path);
  assert.match(bad((m) => { m.parts[0].derived = true; }), /does not match its path/);
  assert.match(bad((m) => { m.parts = Array.from({ length: 9 }, (_, i) => ({ ...m.parts[0], path: `data/snapshot/part-${i}.nt` })); }), /parts has more than 8/);
  assert.match(bad((m) => { m.asOf = 'yesterday'; }), /asOf/);
  assert.match(bad((m) => { m.format = 'axioth.snapshot/2'; }), /format/);
  for (const junk of [null, 1, [], 'not json', '[]', {}]) assert.equal(checkManifest(junk).manifest, null);
  // 어떤 항목이 빠지거나 다른 꼴이어도 던지지 않는다.
  for (const key of Object.keys(good())) for (const value of [undefined, null, 1, 'x', [null], {}]) assert.equal(checkManifest({ ...good(), [key]: value }).manifest === null || (key === 'loadId' && value === 'x') || (key === 'source' && value && typeof value === 'object' && !Array.isArray(value)), true, `${key} ${value}`);
});

test('a manifest made by someone else cannot bring in what the reader would trip over', () => {
  const NOW = Date.parse('2026-12-24T00:00:00Z');
  const problems = (change: Change) => { const m = good(); change(m); return checkManifest(m, { now: NOW }).problems.join('; '); };
  assert.equal(problems(() => {}), '');
  const cases: Case[] = [
    // 적재본부터 일부인데 전체라고 하거나, 까닭이 서로 어긋난다.
    [(m) => { m.source.limitRows = 5; }, /do not agree on limitRows/], [(m) => { m.source.only = ['O']; }, /do not agree on only/], [(m) => { m.inference.capped = true; }, /do not agree on inferenceCapped/],
    [(m) => { m.coverage[0].reasons = ['budget', 'only']; }, /do not agree on only/], [(m) => { m.coverage[0].reasons = ['excluded']; }, /inference\.without is empty/], [(m) => { m.coverage[0].reasons = ['budget', 'budget']; }, /repeated reason/],
    [(m) => { m.coverage[1].reasons = ['budget']; m.coverage[1].complete = false; }, /coverage\[1\]\.reasons do not explain/], [(m) => { m.coverage[0].reasons = []; }, /coverage\[0\]\.reasons do not explain/],
    // 크기와 수.
    [(m) => { m.parts[0].bytes = 400_000_000; }, /more than 3500000 bytes/], [(m) => { m.coverage[0].included = 5; }, /do not add up/], [(m) => { Object.assign(m.coverage[0], { total: 2_000_000, included: 2_000_000, complete: true, reasons: [] }); }, /do not add up/],
    [(m) => { m.parts[0].triples = 100; }, /bytes and triples do not fit/], [(m) => { m.properties[0].triples = 3; }, /do not add up/], [(m) => { m.parts[1].triples = 0; }, /do not fit/],
    [(m) => { m.coverage = Array.from({ length: 100_000 }, (_, i) => ({ class: 'http://e/' + i, total: 0, included: 0, complete: true, reasons: [] })); }, /coverage has more than 1000/],
    // 주소와 글.
    ...['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'vbscript:x', 'http://e/\u202ex', 'http://e/' + 'x'.repeat(2000), 'http://e/a b', ['http://e/x']].map<Case>((iri) => [(m) => { m.coverage[1].class = iri; }, /class is not an IRI/]),
    [(m) => { m.properties[0].property = 'javascript:x'; }, /property is not an IRI/], [(m) => { m.excludedProperties = [{}]; }, /excludedProperties\[0\]/], [(m) => { m.excludedProperties = ['http://e/p']; }, /also listed as left out/],
    [(m) => { m.inference.without = 'http://e/x'; }, /inference\.without is not a list/], [(m) => { m.inference.without = [1]; }, /inference\.without\[0\]/], [(m) => { m.inference.profile = '<b>'; }, /profile/],
    [(m) => { m.loadId = 'L\u001b[2K'; }, /loadId/], [(m) => { m.loadId = 'L'.repeat(65); }, /loadId/], [(m) => { m.publisher = 'x'; }, /publisher/], [(m) => { m.publisher = { client: 'a\nb' }; }, /publisher/],
    [(m) => { m.source.kind = { a: 1 }; }, /source\.kind/], [(m) => { m.source.limitRows = -1; }, /limitRows is not/], [(m) => { m.source.only = 'O'; }, /source\.only/], [(m) => { m.source.only = ['a\u0007']; }, /source\.only/],
    [(m) => { m.basis.model = ['sha256:' + A]; }, /basis\.model/], [(m) => { m.basis.modelFiles[0].sha256 = [A]; }, /modelFiles\[0\]/], [(m) => { m.basis.modelFiles[0].contentHash = A; }, /modelFiles\[0\]/],
    ...['/home/me/a.ttl', '../a.ttl', 'a/../../b.ttl', 'C:\\a.ttl', ''].map<Case>((path) => [(m) => { m.basis.mappings[0].path = path; }, /mappings\[0\]/]),
    [(m) => { m.parts[0].classes = ['http://e/other']; }, /coverage does not list/], [(m) => { delete m.parts[0].classes; }, /classes is not a list/], [(m) => { m.parts[0].classes = 'x'; }, /classes is not a list/],
    // 시각.
    [(m) => { m.asOf = '2026-02-31T00:00:00Z'; }, /asOf is not/], [(m) => { m.publishedAt = '2099-01-01T00:00:00Z'; }, /in the future/], [(m) => { m.asOf = '2099-01-01T00:00:00Z'; }, /asOf is after/], [(m) => { m.asOf = ['2026-12-23T01:10:00Z']; }, /asOf is not/],
  ];
  for (const [change, message] of cases) assert.match(problems(change), message, String(change));
  assert.match(checkManifest(JSON.stringify(good()) + ' '.repeat(1_000_000)).problems[0], /longer than/);
  // 받아야 하는 것: 모르는 규칙의 내용 해시, 옛 적재본(내용 해시 없음), 일부인 까닭이 서로 맞는 것, urn과 tag.
  assert.equal(problems((m) => { m.basis.modelFiles[0].contentHash = 'axioth-content/2:' + A; delete m.basis.mappings[0].contentHash; m.coverage[1].class = 'urn:x:y'; m.excludedProperties = ['tag:e,2026:p']; }), '');
  assert.equal(problems((m) => { m.source.limitRows = 5; for (const c of m.coverage) Object.assign(c, { complete: false, reasons: [...c.reasons, 'limitRows'] }); }), '');
});

test('parts must all be there with the same bytes before anything is shown', () => {
  const m = checkManifest(good()).manifest;
  assert.ok(m);
  const files = [{ path: SNAPSHOT_MANIFEST, sha256: B }, { path: 'data/snapshot/part-1.nt', sha256: A }, { path: SNAPSHOT_DERIVED, sha256: B }, { path: 'data/mine.ttl', sha256: A }];
  assert.deepEqual(checkParts(m, files), { ok: true, missing: [], changed: [], extra: [] });
  assert.deepEqual(checkParts(m, files.map((f) => (f.path === SNAPSHOT_DERIVED ? { ...f, sha256: A } : f))), { ok: false, missing: [], changed: [SNAPSHOT_DERIVED], extra: [] });
  assert.deepEqual(checkParts(m, [files[1], { path: 'data/snapshot/part-2.nt', sha256: A }]), { ok: false, missing: [SNAPSHOT_DERIVED], changed: [], extra: ['data/snapshot/part-2.nt'] });
});

test('only the snapshot paths count as the snapshot', () => {
  for (const p of [SNAPSHOT_MANIFEST, SNAPSHOT_DERIVED, 'data/snapshot/part-1.nt']) assert.equal(isSnapshotPath(p), true, p);
  for (const p of ['data/snapshot.nt', 'data/snapshots/a.nt', 'ontology/data/snapshot/a.nt', 'data/x.ttl']) assert.equal(isSnapshotPath(p), false, p);
});
