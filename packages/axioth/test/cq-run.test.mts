// axioth cq run: 적재본에 질문을 실행한 판정이 브라우저의 길(파일을 한 저장소에 넣고 infer()로 추론한 뒤 같은 함수로 판정)과 같은지,
// 보고서에 추론 설정이 적히고 설정이 다르면 basis가 달라지는지, 추론에 기대는 질문을 가려내는지, SHACL이 정의역·치역으로 얻은 타입을 보지 않는지,
// 그리고 쓴 보고서를 axioth push가 올리는 파일로 보는지 확인한다. 데이터베이스 없이 돈다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import oxigraph from 'oxigraph';
import { coreShacl, loadFiles, report, runAll, shapeQueries } from '@axioth/core/cq/run.mjs';
import { INFERENCE_KEY, changedSince, inputBasis, readVerification } from '@axioth/core/cq/verdict.mjs';
import { isModelFile, kindOf } from '@axioth/core/file-kinds';
import { infer as browserInfer } from './helpers/browser-infer.mjs';
import { sha256 } from '../src/inference.mjs';
import { PREFIXES, makeLoad, sandbox } from './helpers/loads.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const E = 'http://e/';
const SH = '@prefix sh: <http://www.w3.org/ns/shacl#> .\n';

// 저자는 사람의 하위 클래스이고, 소설은 책의 하위 클래스다. wrote의 치역은 책이고, writtenBy는 그 역관계다.
const ONTOLOGY = PREFIXES + `
:Person a owl:Class . :Author a owl:Class ; rdfs:subClassOf :Person . :Book a owl:Class . :Novel a owl:Class ; rdfs:subClassOf :Book .
:wrote a owl:ObjectProperty ; rdfs:domain :Author ; rdfs:range :Book .
:writtenBy a owl:ObjectProperty ; owl:inverseOf :wrote .
:title a owl:DatatypeProperty .
`;
// x9는 책이라고 적히지 않았는데 wrote의 목적어다(잘못 이어진 자료). 치역 추론은 이것을 책으로 만든다.
const DATA = `
:a1 a :Author ; :wrote :n1, :b1 . :a2 a :Author ; :wrote :x9 . :p3 a :Person .
:n1 a :Novel ; :title "밤" . :b1 a :Book ; :title "낮" . :b2 a :Book .
`;
const SHAPES = PREFIXES + SH + `
:WroteBook a sh:NodeShape ; sh:targetSubjectsOf :wrote ; :code "S-01" ; sh:property [ sh:path :wrote ; sh:class :Book ] .
:BookTitle a sh:NodeShape ; sh:targetClass :Book ; :code "S-02" ; sh:property [ sh:path :title ; sh:minCount 1 ] .
:PersonNotBook a sh:NodeShape ; sh:targetClass :Person ; :code "L-01" ;
  sh:sparql [ a sh:SPARQLConstraint ; sh:message "사람이면서 책" ; sh:select """PREFIX : <http://e/>
    SELECT $this WHERE { $this a :Book }""" ] .
`;
const QUERIES = {
  'people.rq': 'PREFIX : <http://e/>\nSELECT ?p WHERE { ?p a :Person }',
  'by.rq': 'PREFIX : <http://e/>\nASK { :n1 :writtenBy :a1 }',
  'works.rq': 'PREFIX : <http://e/>\nSELECT ?b WHERE { ?who :wrote ?b }',
  'titles.rq': 'PREFIX : <http://e/>\nSELECT ?t WHERE { ?b :title ?t }',
  'broken.rq': 'SELECT ?x WHERE { ?x ?p',
};
const MANIFEST = [
  { id: 'CQ-01', question: '사람은 누구인가', file: 'people.rq', expected: { var: 'p', values: ['a1', 'a2', 'p3'] } },
  { id: 'CQ-02', question: '밤은 누가 썼나', file: 'by.rq', expected: { boolean: true } },
  { id: 'CQ-03', question: 'a1이 쓴 것', file: 'works.rq', defaults: { who: 'a1' }, expected: { var: 'b', values: ['b1', 'n1'] } },
  { id: 'CQ-04', question: '제목', file: 'titles.rq', expected: { var: 't', contains: ['밤'] } },
  { id: 'CQ-05', question: '쓴 것은 책이어야 한다', shape: 'S-01', expected: { var: 'focus', values: [] } },
  { id: 'CQ-06', question: '책에는 제목이 있어야 한다', shape: 'S-02', expected: { var: 'focus', values: ['b2'] } },
  { id: 'CQ-07', question: '사람은 책이 아니다', shape: 'L-01', expected: { var: 'focus', values: [] } },
  { id: 'CQ-08', question: '아직 만들지 않은 질문', file: 'missing.rq', implemented: false },
  { id: 'CQ-09', question: '틀린 질의', file: 'broken.rq', expected: { var: 'x', values: [] } },
];

/** 프로젝트 폴더에 모델, 셰이프, 질의, 질문 목록을 쓰고, 같은 모델과 자료로 적재본을 만든다. */
type Options = Pick<Parameters<typeof makeLoad>[1], 'inference' | 'profile' | 'sample'> & {
  manifest?: import('@axioth/core/cq/verdict.mjs').ManifestEntry[];
};
async function project(t: import('node:test').TestContext, { inference, profile, manifest = MANIFEST, sample }: Options = {}) {
  const box = sandbox(t);
  const write = (path: string, text: string) => { mkdirSync(dirname(join(box.project, path)), { recursive: true }); writeFileSync(join(box.project, path), text); };
  write('ontology/model.ttl', ONTOLOGY);
  write('ontology/shapes.ttl', SHAPES);
  for (const [name, text] of Object.entries(QUERIES)) write('queries/' + name, text);
  write('queries/manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  const load = await makeLoad(box.project, { data: DATA, model: [{ path: 'ontology/model.ttl', kind: 'ontology', text: ONTOLOGY }], inference, profile, sample });
  return { ...box, load, write };
}
const cq = (box: ReturnType<typeof sandbox>, ...args: string[]) => spawnSync(process.execPath, [bin, 'cq', 'run', ...args], { cwd: box.project, env: box.env, encoding: 'utf8' });
interface LocalReport {
  results: Row[];
  values: 'included' | 'omitted';
  engine: string;
  basis: Record<string, string>;
  inputs: [string, string, string][];
  loaded: { load: { id: string, modelCurrent: boolean } };
  inference: { profile: string, derived: number, ruleSetHash: string | null, rules: object };
  shacl: { scope: string, derived: number };
  inferenceCompare?: { without: { results: Row[] }, dependsOnInference: { id: string, verdictChanged: boolean }[] };
}
const readReport = (text: string): LocalReport => JSON.parse(text);
const jsonOf = (r: ReturnType<typeof cq>) => { assert.ok(r.stdout.startsWith('{'), r.stderr + r.stdout); return readReport(r.stdout); };

/** 브라우저의 길: 같은 파일을 저장소 하나의 기본 그래프에 넣고, infer()로 추론하고, 같은 함수로 판정한다(Workspace 실행 탭의 순서). */
async function browserPath({ inference }: { inference: boolean }) {
  const files = [
    { path: 'ontology/model.ttl', kind: 'ontology', text: ONTOLOGY },
    { path: 'data/data.ttl', kind: 'data', text: PREFIXES + DATA },
    { path: 'ontology/shapes.ttl', kind: 'shapes', text: SHAPES },
    ...Object.entries(QUERIES).map(([name, text]) => ({ path: 'queries/' + name, kind: 'query', text })),
  ];
  const store = new oxigraph.Store();
  assert.deepEqual(loadFiles(store, files).errors, []);
  if (inference) browserInfer(store);
  const shapeFiles = files.filter((f) => f.kind === 'shapes');
  const core = await coreShacl(store, shapeFiles);
  return report(runAll({ list: MANIFEST, manifestPath: 'queries/manifest.json', files, store, ownNs: E, shapes: shapeQueries(shapeFiles), core }), {}).results;
}
type Row = import('@axioth/core/cq/verdict.mjs').VerdictResult & {
  count?: number | null, differenceCount?: object, shape?: string, errorKind?: string
};
const byId = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.id, r]));

test('without inference the local verdicts are the browser verdicts, row for row', async (t) => {
  const box = await project(t, { profile: 'none' });
  const r = cq(box, '--json', '--no-save', '--include-values');
  assert.equal(r.status, 1, r.stderr);
  const body = jsonOf(r);
  assert.deepEqual(body.results, await browserPath({ inference: false }));
  assert.equal(body.values, 'included');
  assert.equal(body.engine, 'axioth-local');
  assert.deepEqual(body.inference, { profile: 'none', ruleSetHash: null, rules: body.inference.rules, derived: 0 });
  assert.deepEqual(body.shacl, { scope: 'asserted', derived: 0 });
  // 추론 없이는 저자가 사람으로 잡히지 않고, 역관계도 없다.
  const rows = byId(body.results);
  assert.deepEqual(rows['CQ-01'].actual, ['p3']);
  assert.equal(rows['CQ-02'].ok, false);
  assert.equal(rows['CQ-09'].errorKind, 'syntax');
});

test('with inference they match too, except where SHACL would be fooled by a range-derived type', async (t) => {
  const box = await project(t);
  const body = jsonOf(cq(box, '--json', '--no-save', '--include-values'));
  const local = byId(body.results), browser = byId(await browserPath({ inference: true }));
  for (const id of Object.keys(browser)) if (!['CQ-05', 'CQ-06'].includes(id)) assert.deepEqual(local[id], browser[id], id);
  assert.deepEqual(local['CQ-01'].actual, ['a1', 'a2', 'p3']);
  assert.equal(local['CQ-02'].ok, true);
  assert.deepEqual(local['CQ-03'].actual, ['b1', 'n1']);
  // 책이라고 적히지 않은 x9: 브라우저의 길은 치역으로 얻은 타입 때문에 통과시키고, 로컬은 위반으로 잡는다.
  assert.equal(browser['CQ-05'].ok, true);
  assert.equal(local['CQ-05'].ok, false);
  assert.deepEqual(local['CQ-05'].actual, ['a2']);
  // 같은 까닭으로 책의 제목 검사도 갈린다: 브라우저의 길은 x9를 책으로 보고 제목이 없다고 하고, 로컬은 x9를 책으로 보지 않는다.
  assert.deepEqual([browser['CQ-06'].actual, browser['CQ-06'].targets, browser['CQ-06'].ok], [['b2', 'x9'], 4, false]);
  // 계층으로 얻은 사실은 본다: 소설 n1도 책이라 제목 검사의 대상이고(제목이 있어 위반은 b2뿐), 저자도 사람이라 L-01의 대상이다.
  assert.deepEqual([local['CQ-06'].actual, local['CQ-06'].targets, local['CQ-06'].ok], [['b2'], 3, true]);
  assert.equal(local['CQ-07'].targets, 3);
  assert.equal(body.shacl.scope, 'hierarchy');
  assert.ok(body.shacl.derived > 0 && body.shacl.derived < body.inference.derived);
  assert.equal(body.inference.profile, 'rdfs-plus');
  assert.ok(body.inference.ruleSetHash);
  assert.match(body.inference.ruleSetHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(body.inference.ruleSetHash, box.load.manifest.inference.ruleSetHash);
  assert.equal(body.loaded.load.id, box.load.id);
  assert.equal(body.loaded.load.modelCurrent, true);
});

test('the report is written in the Workspace format, and its basis changes with the inference settings', async (t) => {
  const basisOf = async (options: Options) => {
    const box = await project(t, options);
    const r = cq(box);
    assert.equal(r.status, 1, r.stderr);
    const file = join(box.project, 'reports', 'cq-verification.local.json');
    const text = readFileSync(file, 'utf8');
    // axioth push가 올리는 파일이다: 종류가 판정 보고서로 잡힌다.
    assert.equal(kindOf('reports/cq-verification.local.json', text), 'verification');
    assert.equal(isModelFile('reports/cq-verification.local.json', text), true);
    return { box, text, body: readReport(text), inference: box.load.manifest.inference };
  };
  const none = await basisOf({ profile: 'none' });
  const plus = await basisOf({});
  const noInverse = await basisOf({ inference: { rules: { inverse: false } } });
  const again = await basisOf({});
  assert.equal(none.body.basis[INFERENCE_KEY], 'none');
  assert.equal(plus.body.basis[INFERENCE_KEY], plus.inference.ruleSetHash);
  assert.notEqual(plus.body.basis[INFERENCE_KEY], noInverse.body.basis[INFERENCE_KEY]);
  assert.equal(new Set([none, plus, noInverse].map((x) => JSON.stringify(x.body.basis))).size, 3);
  // 같은 설정으로 다시 만들면 같은 basis다(적재본이 달라도).
  assert.deepEqual(again.body.basis, plus.body.basis);
  assert.notEqual(again.body.loaded.load.id, plus.body.loaded.load.id);

  // basis의 나머지는 판정이 기대는 파일들이고, 연결하지 않은 폴더라 경로에 붙는 말이 없다.
  const files = ['ontology/shapes.ttl', 'queries/broken.rq', 'queries/by.rq', 'queries/manifest.json', 'queries/people.rq', 'queries/titles.rq', 'queries/works.rq'];
  assert.deepEqual(Object.keys(plus.body.basis).sort(), [...files, INFERENCE_KEY].sort());
  assert.equal(plus.body.basis['queries/by.rq'], sha256(QUERIES['by.rq']));
  assert.deepEqual(plus.body.inputs.map(([path, kind]) => [path, kind]), [['ontology/model.ttl', 'ontology'], ['ontology/shapes.ttl', 'shapes'], ...files.slice(1).map((p) => [p, p.endsWith('.json') ? 'manifest' : 'query'])]);

  // 다른 추론 설정에서 나온 판정은 이전 판정이다. 파일이 바뀌어도 그렇다.
  const now = Object.entries(plus.body.basis).filter(([path]) => path !== INFERENCE_KEY).map(([path, hash]) => ({ path, kind: path.endsWith('.ttl') ? 'shapes' : path.endsWith('.json') ? 'manifest' : 'query', sha256: hash }));
  const saved = readVerification(plus.text);
  assert.deepEqual(changedSince(saved, now, { inference: plus.inference }), []);
  assert.deepEqual(changedSince(saved, now, { inference: noInverse.inference }), [INFERENCE_KEY]);
  assert.deepEqual(changedSince(saved, now, { inference: none.inference }), [INFERENCE_KEY]);
  assert.deepEqual(changedSince(saved, now), []);
  assert.deepEqual(changedSince(saved, now.map((f) => (f.path === 'queries/by.rq' ? { ...f, sha256: 'edited' } : f)), { inference: plus.inference }), ['queries/by.rq']);
  // 보고서 자신은 입력에 들지 않는다: 한 번 더 돌려도 inputs가 같다.
  assert.deepEqual(JSON.parse(readFileSync(join(plus.box.project, 'reports', 'cq-verification.local.json'), 'utf8')).inputs, (cq(plus.box), JSON.parse(readFileSync(join(plus.box.project, 'reports', 'cq-verification.local.json'), 'utf8')).inputs));
  assert.deepEqual(plus.body.inputs, inputBasis(plus.body.inputs.map(([path, kind, hash]) => ({ path, kind, sha256: hash }))));
});

test('a published snapshot in the project folder is not an input of the verdict: publishing again does not make it old', async (t) => {
  const box = await project(t);
  const inputs = () => { const r = cq(box); assert.equal(r.status, 1, r.stderr); return JSON.parse(readFileSync(join(box.project, 'reports', 'cq-verification.local.json'), 'utf8')).inputs; };
  const ran = () => JSON.parse(readFileSync(join(box.load.dir, 'cq-last-run.json'), 'utf8')).fingerprint;
  const before = inputs(), first = ran();
  // 스냅샷은 자료다: 그 안의 글이 매핑이나 셰이프처럼 보여도 프로젝트의 파일로 읽지 않는다.
  box.write('data/snapshot.manifest.json', '{"format":"axioth.snapshot/1"}');
  box.write('data/snapshot/part-1.nt', '<http://e/a> <http://e/p> "rr:TriplesMap sh:NodeShape" .\n');
  box.write('data/snapshot/derived.nt', '<http://e/a> <http://e/p> <http://e/b> .\n');
  assert.deepEqual(inputs(), before);
  assert.equal(ran(), first);
  // 스냅샷이 아닌 자료 파일은 그대로 입력이다.
  box.write('data/mine.nt', '<http://e/a> <http://e/p> <http://e/b> .\n');
  assert.deepEqual(inputs().map(([path]: string[]) => path).filter((path: string) => path.startsWith('data/')), ['data/mine.nt']);
});

test('--compare-inference gives both verdicts and names the questions that lean on inference', async (t) => {
  const box = await project(t);
  const r = cq(box, '--compare-inference', '--json', '--no-save', '--include-values');
  const body = jsonOf(r);
  assert.ok(body.inferenceCompare);
  const without = byId(body.inferenceCompare.without.results);
  // 추론 없이 낸 판정은 추론 없이 만든 적재본의 판정과 같다.
  assert.deepEqual(body.inferenceCompare.without.results, await browserPath({ inference: false }));
  assert.deepEqual(without['CQ-01'].actual, ['p3']);
  assert.deepEqual(body.inferenceCompare.dependsOnInference, [
    { id: 'CQ-01', without: 'fail', with: 'pass', verdictChanged: true },
    { id: 'CQ-02', without: 'fail', with: 'pass', verdictChanged: true },
    // 판정은 둘 다 통과지만 검사한 대상이 달라졌다: 소설도 책으로, 저자도 사람으로 검사한다.
    { id: 'CQ-06', without: 'pass', with: 'pass', verdictChanged: false },
    { id: 'CQ-07', without: 'pass', with: 'pass', verdictChanged: false },
  ]);
  assert.deepEqual([without['CQ-06'].targets, without['CQ-07'].targets], [2, 1]);
  assert.match(r.stderr, /추론에 기대는 질문 4개: CQ-01\(실패 → 통과\), CQ-02\(실패 → 통과\), CQ-06\(통과 → 통과, 답이나 검사 대상이 달라짐\)/);
  assert.match(r.stderr, /추론 없이: 통과 4, 실패 3, 오류 1, 보류 1/);

  const plain = await project(t, { profile: 'none' });
  const refused = cq(plain, '--compare-inference');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /추론 없이 만든 것이라 견줄 것이 없습니다/);
});

test('what the run stood on is said: sample loads, a model edited after the load, the Workspace path prefix', async (t) => {
  const box = await project(t, { sample: true, manifest: MANIFEST.filter((e) => ['CQ-02', 'CQ-03', 'CQ-08'].includes(e.id)) });
  const ok = cq(box);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /통과  CQ-02  밤은 누가 썼나\n통과  CQ-03  a1이 쓴 것\n보류  CQ-08/);
  assert.match(ok.stdout, /질문 3개: 통과 2, 실패 0, 오류 0, 보류 1\. 적재본 L-/);
  assert.match(ok.stdout, /주의: 표본 적재본에 실행한 판정입니다/);
  // 보고서에는 자료의 값이 들어 있다: 프로젝트 폴더 안에 쓰면 그렇다고 알린다.
  assert.match(ok.stdout, /reports\/cq-verification\.local\.json\n  자료의 값은 넣지 않았습니다\(판정과 건수만\)\. 답의 값까지 넣으려면 --include-values\./);
  assert.doesNotMatch(ok.stderr, /데이터베이스에서 읽은 값/);
  assert.equal(JSON.parse(readFileSync(join(box.project, 'reports', 'cq-verification.local.json'), 'utf8')).loaded.load.sample, true);

  // 모델을 고치면 적재본의 모델과 달라진다: 판정은 내되 알린다.
  box.write('ontology/model.ttl', ONTOLOGY + ':Extra a owl:Class .\n');
  // Workspace에 연결된 폴더면 basis의 경로가 올라가는 경로와 같아진다.
  writeFileSync(join(box.project, '.axioth', 'project.json'), JSON.stringify({ url: 'https://workspace.example', project: 'p1', name: 'demo', dir: '.', as: 'lib' }));
  const out = join(box.dir, 'elsewhere', 'report.json');
  const edited = cq(box, '--out', out);
  assert.match(edited.stdout, /주의: 모델 파일이 이 적재본을 만든 뒤에 바뀌었습니다/);
  const body = readReport(readFileSync(out, 'utf8'));
  assert.equal(body.loaded.load.modelCurrent, false);
  assert.ok(Object.keys(body.basis).includes('lib/queries/manifest.json'));
  assert.ok(body.inputs.every(([path]: string[]) => path.startsWith('lib/')));
  assert.ok(!body.inputs.some(([path]: string[]) => path.includes('cq-verification')));

  // 폴더에 쓴 보고서는 axioth push가 올리는 파일에 든다(서버는 가짜다: 올릴 목록만 본다). 경로는 basis에 적은 것과 같은 말이 붙는다.
  const mock = join(box.dir, 'mock.mjs');
  writeFileSync(mock, 'globalThis.fetch = async () => Response.json({ files: [] });');
  const pushed = spawnSync(process.execPath, ['--import', mock, bin, 'push', '--dry-run'], { cwd: box.project, encoding: 'utf8', input: '', env: { ...box.env, AXIOTH_URL: 'https://workspace.example', AXIOTH_TOKEN: 'axw_' + 'a'.repeat(64) } });
  assert.equal(pushed.status, 0, pushed.stderr + pushed.stdout);
  assert.match(pushed.stdout, /^\+ lib\/reports\/cq-verification\.local\.json$/m);
  assert.match(pushed.stdout, /^\+ lib\/queries\/manifest\.json$/m);
});

test('by default the report holds no value read from the data: verdicts and counts only, and it says so; values come only when asked for, with a warning', async (t) => {
  // 기대한 답에 없는 값만 나오는 질문들: 보고서의 어디에든 자료의 값이 있으면 이 글자들로 드러난다.
  const manifest = [
    { id: 'T-1', question: '제목', file: 'titles.rq', expected: { var: 't', values: ['없는 제목'] } },
    { id: 'T-2', question: '제목이 하나라도', file: 'titles.rq', expected: { var: 't', contains: ['없는 제목'] } },
    { id: 'T-3', question: '기대한 답 없이', file: 'titles.rq' },
    { id: 'T-4', question: '쓴 것은 책이어야 한다', shape: 'S-01', expected: { var: 'focus', values: [] } },
    { id: 'T-5', question: '책에는 제목이', shape: 'S-02', expected: { var: 'focus', values: ['없는 책'] } },
    { id: 'T-6', question: '밤은 누가 썼나', file: 'by.rq', expected: { boolean: false } },
    { id: 'T-7', question: '틀린 질의', file: 'broken.rq', expected: { var: 'x', values: [] } },
    { id: 'T-8', question: '없는 질의', file: 'missing.rq', expected: { var: 'x', values: [] } },
    { id: 'T-9', question: 'a1이 쓴 것', file: 'works.rq', defaults: { who: 'a1' }, expected: { var: 'b', values: ['없는 책'] } },
  ];
  const box = await project(t, { manifest });
  const SECRETS = ['밤', '낮', 'n1', 'b1', 'b2', 'a2', 'x9', 'p3'];
  const leaks = (text: string) => SECRETS.filter((v) => text.includes(`"${v}"`) || text.includes(`${E}${v}`));
  const file = join(box.project, 'reports', 'cq-verification.local.json');

  const r = cq(box, '--compare-inference');
  assert.equal(r.status, 1);
  const text = readFileSync(file, 'utf8'), body = readReport(text);
  // 값이 빠졌다는 표시가 있고, 어느 행에도 답과 견준 값이 없다. 추론 없이 낸 판정도 그렇다.
  assert.equal(body.values, 'omitted');
  assert.deepEqual(leaks(text), []);
  assert.ok(body.inferenceCompare);
  for (const row of [...body.results, ...body.inferenceCompare.without.results]) assert.ok(!('actual' in row) && !('difference' in row) && !('sample' in row) && !('query' in row), JSON.stringify(row));
  // 남는 것: 판정, 건수, 기대한 답(질문 목록에 적힌 것), 견준 결과의 수.
  const rows = byId(body.results);
  assert.deepEqual(rows['T-1'], { id: 'T-1', ok: false, implemented: true, expected: ['없는 제목'], count: 2, differenceCount: { mode: 'values', found: 0, missing: 1, extra: 2, judged: true } });
  assert.deepEqual(rows['T-2'].differenceCount, { mode: 'contains', found: 0, missing: 1, extra: 0, judged: true });
  assert.deepEqual([rows['T-3'].unverified, rows['T-3'].count, rows['T-3'].expected], [true, 2, null]);
  assert.deepEqual([rows['T-4'].ok, rows['T-4'].count, rows['T-4'].targets, rows['T-4'].shape], [false, 1, 2, 'S-01']);
  assert.deepEqual([rows['T-6'].ok, rows['T-6'].expected, rows['T-6'].count, 'differenceCount' in rows['T-6']], [false, false, null, false]);
  assert.ok(rows['T-7'].error);
  assert.deepEqual([rows['T-7'].errorKind, /^error at 1:\d+/.test(rows['T-7'].error)], ['syntax', true]);
  assert.deepEqual([rows['T-8'].errorKind, rows['T-8'].error], ['missing', 'missing queries/missing.rq']);
  assert.deepEqual(rows['T-9'].differenceCount, { mode: 'values', found: 0, missing: 1, extra: 2, judged: true });
  // 화면에도, 표준 출력의 JSON에도 값이 없다. 값이 빠진 보고서로도 추론에 기대는 질문은 가려진다.
  assert.deepEqual([leaks(r.stdout), leaks(r.stderr)], [[], []]);
  assert.deepEqual(leaks(cq(box, '--json', '--no-save').stdout), []);
  assert.ok(body.inferenceCompare.dependsOnInference.some((d) => d.id === 'T-6' && d.verdictChanged));
  // 판정의 기준과 낡음 판단은 그대로 선다.
  const now = Object.entries(body.basis).filter(([path]) => path !== INFERENCE_KEY).map(([path, hash]) => ({ path, kind: path.endsWith('.ttl') ? 'shapes' : path.endsWith('.json') ? 'manifest' : 'query', sha256: hash }));
  assert.deepEqual(changedSince(readVerification(text), now, { inference: box.load.manifest.inference }), []);
  assert.deepEqual(changedSince(readVerification(text), now, { inference: { profile: 'none' } }), [INFERENCE_KEY]);
  assert.ok(body.inputs.length > 5 && body.inference.ruleSetHash);
  assert.equal(isModelFile('reports/cq-verification.local.json', text), true);

  // 달라고 하면 값이 들어가고, 그 파일이 가는 곳으로 값도 간다고 알린다.
  const asked = cq(box, '--include-values');
  const full = readFileSync(file, 'utf8');
  assert.equal(readReport(full).values, 'included');
  assert.deepEqual(byId(readReport(full).results)['T-1'].actual, ['낮', '밤']);
  assert.ok(leaks(full).length > 3);
  assert.match(asked.stderr, /주의: 이 보고서에는 질문의 답\(데이터베이스에서 읽은 값\)이 들어 있습니다\. 이 파일을 커밋하거나 axioth push로 Workspace 서버에 올리면 그 값도 함께 나갑니다\./);
  assert.doesNotMatch(asked.stdout, /자료의 값은 넣지 않았습니다/);
  // 값을 넣은 보고서와 뺀 보고서의 판정은 같다.
  assert.deepEqual(readReport(full).results.map((x) => [x.id, x.ok, x.unverified ?? false, x.errorKind ?? null]), body.results.map((x) => [x.id, x.ok, x.unverified ?? false, x.errorKind ?? null]));
});

test('mistakes are named: no question list, no load, an unknown load', async (t) => {
  const box = sandbox(t);
  const none = cq(box);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /질문 목록\(queries\/manifest\.json\)을 .*에서 찾지 못했습니다/);
  mkdirSync(join(box.project, 'queries'));
  writeFileSync(join(box.project, 'queries', 'manifest.json'), JSON.stringify([{ id: 'Q', file: 'q.rq' }]));
  assert.match(cq(box).stderr, /적재본이 없습니다/);
  assert.match(cq(box, '--load', 'L-20260101-000000000-abcd').stderr, /적재본 L-20260101-000000000-abcd가 없습니다/);
  writeFileSync(join(box.project, 'queries', 'manifest.json'), '{"x":1}');
  assert.match(cq(box).stderr, /질문 목록 queries\/manifest\.json을 읽지 못했습니다/);
  assert.equal(existsSync(join(box.project, 'reports')), false);
  const help = cq(box, '--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--compare-inference/);
});
