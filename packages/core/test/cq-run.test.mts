import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from 'oxigraph';
import { bindQuery, coreShacl, judge, loadFiles, report, runAll, shapeQueries, termFor, withoutValues } from '@axioth/core/cq/run.mjs';

const KM = 'https://example.org/music/';
const P = '@prefix km: <https://example.org/music/> .\n@prefix owl: <http://www.w3.org/2002/07/owl#> .\n@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n@prefix sh: <http://www.w3.org/ns/shacl#> .\n';
const files = [
  { path: 'ontology/o.ttl', kind: 'ontology', text: P + 'km:Work a owl:Class .\nkm:Person a owl:Class .\nkm:createdBy a owl:ObjectProperty .\n' },
  { path: 'data/d.ttl', kind: 'data', text: P + 'km:w1 a km:Work ; km:createdBy km:p1, km:p2 .\nkm:p1 a km:Person ; rdfs:label "서윤"@ko .\nkm:p2 a km:Person .\nkm:w2 a km:Work, km:Person .\n' },
  { path: 'data/bad.ttl', kind: 'data', text: 'not turtle {' },
  {
    path: 'ontology/shapes.ttl',
    kind: 'shapes',
    text:
      P +
      'km:Disjoint a sh:NodeShape ; sh:targetClass km:Work ; km:code "L-01" ;\n  sh:sparql [ a sh:SPARQLConstraint ; sh:message "작품이면서 사람" ;\n    sh:select """PREFIX km: <https://example.org/music/>\n SELECT $this WHERE { $this a km:Person }""" ] .\n' +
      'km:HasCreator a sh:NodeShape ; sh:targetClass km:Work ; km:code "S-01" ;\n  sh:property [ sh:path km:createdBy ; sh:minCount 1 ] .\n',
  },
  { path: 'queries/q1.rq', kind: 'query', text: 'PREFIX km: <https://example.org/music/>\nSELECT DISTINCT ?person WHERE { ?work km:createdBy ?person } ORDER BY ?person' },
  { path: 'queries/q2.rq', kind: 'query', text: 'PREFIX km: <https://example.org/music/>\nASK { ?w a km:Work }' },
];

function store() {
  const s = new Store();
  return { s, ...loadFiles(s, files) };
}

test('files load by kind, failures are listed', () => {
  const { loaded, errors } = store();
  assert.deepEqual(loaded.map((l) => [l.path, l.triples]), [['ontology/o.ttl', 3], ['data/d.ttl', 8]]);
  assert.equal(errors[0].path, 'data/bad.ttl');
});

test('inputs become terms the way the backend reads them, bound with VALUES', () => {
  const { s } = store();
  assert.equal(termFor('w1', { ownNs: KM, store: s }), `<${KM}w1>`);
  assert.equal(termFor('KR', { ownNs: KM, store: s }), '"KR"');
  assert.equal(termFor('2026-01-01', { ownNs: KM, store: s }), '"2026-01-01"^^<http://www.w3.org/2001/XMLSchema#date>');
  assert.equal(termFor('https://x.org/a', { ownNs: KM }), '<https://x.org/a>');
  assert.equal(bindQuery('SELECT * {}', {}, {}), 'SELECT * {}');
  const w1 = `<${KM}w1>`;
  assert.equal(bindQuery('SELECT ?x { ?work ?p ?x }', { work: 'w1' }, { ownNs: KM, store: s }), `SELECT ?x { VALUES (?work) { (${w1}) }  ?work ?p ?x }`);
  assert.equal(
    bindQuery('# a { comment\nSELECT ?x WHERE { ?x ?p ?o FILTER(?x = ?work) }', { work: 'w1' }, { ownNs: KM, store: s }),
    `# a { comment\nSELECT ?x WHERE { VALUES (?work) { (${w1}) }  ?x ?p ?o FILTER(?x = ?work) }`,
  );
  // An input used only in a filter is bound before the filter runs.
  assert.equal(s.query(bindQuery('ASK { ?x a ?c FILTER(?x = ?work) }', { work: 'w1' }, { ownNs: KM, store: s })), true);
  assert.equal(s.query(bindQuery('ASK { ?x a ?c FILTER(?x = ?work) }', { work: 'nobody' }, { ownNs: KM, store: s })), false);
});

test('judging values, contains and boolean like check_expectation', () => {
  const rows = (...xs: string[]) => ({ kind: 'select' as const, rows: xs.map((v) => ({ p: { value: KM + v } })) });
  assert.deepEqual(judge({ expected: { var: 'p', values: ['p1', 'p2'] } }, rows('p2', 'p1', 'p1'), KM), { ok: true, expected: ['p1', 'p2'], actual: ['p1', 'p2'] });
  assert.equal(judge({ expected: { var: 'p', values: ['p1'] } }, rows('p1', 'p2'), KM).ok, false);
  assert.equal(judge({ expected: { var: 'p', contains: ['p1'] } }, rows('p1', 'p2'), KM).ok, true);
  assert.equal(judge({ expected: { boolean: false } }, { kind: 'ask', value: false }, KM).ok, true);
  assert.equal(judge({}, rows(), KM).ok, false);
});

test('CQs run with defaults; shape CQs run their SPARQL constraint or core SHACL', async () => {
  const { s } = store();
  const shapes = shapeQueries(files.filter((f) => f.kind === 'shapes'));
  assert.ok(shapes['L-01'].query?.includes('SELECT DISTINCT (?this AS ?focus) ?value WHERE {'));
  assert.equal(shapes['S-01'].query, null);
  const core = await coreShacl(s, files.filter((f) => f.kind === 'shapes'));
  assert.equal(core.conforms, false);
  assert.deepEqual(core.results.map((r) => [r.code, r.focus]), [['S-01', KM + 'w2']]);
  const list = [
    { id: 'CQ-01', file: 'q1.rq', defaults: { work: 'w1' }, expected: { var: 'person', values: ['p1', 'p2'] } },
    { id: 'CQ-02', file: 'q2.rq', expected: { boolean: true } },
    { id: 'CQ-03', shape: 'L-01', expected: { var: 'focus', values: [] } },
    { id: 'CQ-04', shape: 'S-01', implemented: false, expected: { var: 'focus', values: ['w2'] } },
    { id: 'CQ-05', file: 'missing.rq' },
  ];
  const run = runAll({ list, manifestPath: 'queries/manifest.json', files, store: s, ownNs: KM, shapes, core });
  assert.deepEqual(run.results.map((r) => [r.id, r.ok]), [['CQ-01', true], ['CQ-02', true], ['CQ-03', false], ['CQ-04', true], ['CQ-05', false]]);
  assert.deepEqual(run.results[2].actual, ['w2']);
  assert.equal(run.results[4].error, 'missing queries/missing.rq');
  const r = report(run, { files: 2 });
  assert.equal(r.engine, 'workspace-browser');
  assert.deepEqual(Object.keys(r.results[0]), ['id', 'ok', 'implemented', 'expected', 'actual','difference']);
  assert.equal(r.results[3].implemented, false);
});

test('C9 surplus, explicit empty set, no expectation and no targets are distinct',()=>{
 const s=new Store();
 s.load('<urn:order> <urn:customer> "C7", "C9" .',{format:'text/turtle'});
 const queries=[{path:'queries/order.rq',text:'SELECT ?id WHERE { ?o <urn:customer> ?id }'},{path:'queries/empty.rq',text:'SELECT ?id WHERE { ?o <urn:none> ?id }'}];
 const shapes=shapeQueries([{path:'s.ttl',text:P+'km:Missing a sh:NodeShape ; sh:targetClass km:Missing ; km:code "S" .'}]);
 const list=[{id:'Q',file:'order.rq',expected:{var:'id',values:['C7']}},{id:'empty',file:'empty.rq',expected:{var:'id',values:[]}},{id:'none',file:'order.rq'},{id:'shape',shape:'S',expected:{var:'focus',values:[]}}];
 const run=()=>runAll({store:s,manifestPath:'queries/manifest.json',files:queries,list,shapes,core:{results:[]}});
 const first=report(run(),{}).results;
 assert.deepEqual(first[0].difference?.extra,['C9']);
 assert.equal(first[1].ok,true);
 assert.equal(first[2].unverified,true);
 assert.equal(first[3].targets,0);
 assert.equal(first[3].ok,false);
 s.update('DELETE DATA { <urn:order> <urn:customer> "C9" }');
 assert.equal(run().results[0].ok,true);
});

test('a report without values keeps verdicts and counts and drops every answer, compared value and engine message', () => {
  const body = {
    checkedAt: 'now', engine: 'axioth-local', basis: { 'q.rq': 'h' }, trace: [{ nodes: ['SECRET-6'] }], values: 'omitted', note: 'SECRET-7',
    results: [
      { id: 'A', ok: false, implemented: true, expected: ['x'], actual: ['SECRET-1', 'x'], sample: [{ v: 'SECRET-5' }], query: 'SELECT "SECRET-8"', rows: 2, difference: { mode: 'values', found: ['x'], missing: [], extra: ['SECRET-1'], judged: true } },
      { id: 'B', ok: true, implemented: true, expected: true, actual: true, difference: { boolean: true, expected: true, actual: true } },
      { id: 'C', ok: false, implemented: true, expected: null, actual: null, error: 'Cannot compare "SECRET-2" with 5', errorKind: 'run' },
      { id: 'D', ok: false, implemented: true, expected: null, actual: null, error: 'error at 2:3: expected one of "{"', errorKind: 'syntax' },
      { id: 'E', ok: false, implemented: true, expected: null, actual: null, error: 'SHACL unavailable', errorKind: 'run', shape: 'S', targets: 3 },
    ],
    inferenceCompare: { without: { results: [{ id: 'A', ok: false, implemented: true, expected: ['x'], actual: ['SECRET-3'] }] }, dependsOnInference: [{ id: 'A', without: 'fail', with: 'pass', verdictChanged: true, why: 'SECRET-4' }, { id: 'B', without: 'SECRET-9', with: 'pass' }] },
  };
  const out = withoutValues(body);
  assert.ok(out.inferenceCompare);
  assert.ok(!JSON.stringify(out).includes('SECRET'));
  assert.deepEqual([out.values, out.basis, out.engine, out.inferenceCompare.dependsOnInference], ['omitted', { 'q.rq': 'h' }, 'axioth-local', [{ id: 'A', without: 'fail', with: 'pass', verdictChanged: true }]]);
  assert.deepEqual(out.results, [
    { id: 'A', ok: false, implemented: true, expected: ['x'], count: 2, differenceCount: { mode: 'values', found: 1, missing: 0, extra: 1, judged: true } },
    { id: 'B', ok: true, implemented: true, expected: true, count: null },
    { id: 'C', ok: false, implemented: true, expected: null, count: null, error: 'run error (message omitted)', errorKind: 'run' },
    { id: 'D', ok: false, implemented: true, expected: null, count: null, error: 'error at 2:3: expected one of "{"', errorKind: 'syntax' },
    { id: 'E', ok: false, implemented: true, expected: null, shape: 'S', targets: 3, count: null, error: 'SHACL unavailable', errorKind: 'run' },
  ]);
  assert.deepEqual(out.inferenceCompare.without.results, [{ id: 'A', ok: false, implemented: true, expected: ['x'], count: 1 }]);
  // 아는 항목만 남는다: 모르는 항목(다른 판의 도구가 쓴 것)은 무엇이 들었든 버린다. 값을 뺐다는 표시가 미리 적혀 있어도 내용을 믿지 않는다.
  assert.deepEqual(Object.keys(out).sort(), ['basis', 'checkedAt', 'durationMs', 'engine', 'inferenceCompare', 'loaded', 'modelHash', 'results', 'values']);
  // 이미 값을 뺀 보고서를 다시 넣어도 건수가 남는다.
  assert.deepEqual(withoutValues(out).results, out.results);
  // 꼴이 다른 것은 옮기지 않는다: 문법 오류라고 적힌 다른 글, 수가 아닌 건수, 글이 아닌 id.
  const odd = withoutValues({ results: [{ id: 'X', ok: 'yes', error: 'SECRET in a syntax error', errorKind: 'syntax', count: 'SECRET', differenceCount: { mode: 'values', found: 'SECRET', missing: 0, extra: 0 }, expected: [{ v: 'SECRET' }], shape: { code: 'SECRET' } }, { id: { v: 'SECRET' } }, null, 'SECRET'] });
  assert.deepEqual(odd.results, [{ id: 'X', ok: false, implemented: true, expected: null, count: null, error: 'run error (message omitted)', errorKind: 'syntax' }]);
  // 질문 목록에 적힌 것은 줄이지 않는다: 수로 적은 기대한 답과 긴 id.
  const long = 'CQ-' + 'x'.repeat(300);
  assert.deepEqual(withoutValues({ results: [{ id: long, ok: true, expected: [1, 2] }] }).results, [{ id: long, ok: true, implemented: true, expected: [1, 2], count: null }]);
  // 원래 보고서는 그대로다.
  assert.deepEqual(body.results[0].actual, ['SECRET-1', 'x']);
});
