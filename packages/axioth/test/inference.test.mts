// 적재 시점 추론을 내장 저장소에서 돌려 확인한다: 규칙마다 기대한 파생과 나오면 안 되는 것, 기존 브라우저 추론(infer)과의 동등성,
// 순환과 상한에서의 끝남, 빈 노드, 파일로 내려 쓰고 다시 읽기, 설명, axioth infer·explain·query. 데이터베이스 없이 돈다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataFactory, Parser } from 'n3';
import oxigraph from 'oxigraph';
import { isomorphic } from 'rdf-isomorphic';
import { defaultMaxDerived, explainTriple } from '@axioth/core/inference';
import { infer as browserInfer } from './helpers/browser-infer.mjs';
import { graphsOf, listLoads, readCurrent } from '../src/loads.mjs';
import { openStore } from '../src/store/graph-store.mjs';
import { PREFIXES, makeLoad, sandbox, triplesOf } from './helpers/loads.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
function selectResult(result: import('../src/store/graph-store.mjs').QueryResult) {
  assert.ok(result.form === 'SELECT');
  return result;
}

function askResult(result: import('../src/store/graph-store.mjs').QueryResult) {
  assert.ok(result.form === 'ASK');
  return result;
}

const E = 'http://e/', TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';

/** 파생 사실을 "s p o" 짧은 글로(http://e/ 와 rdf:type을 줄인다). */
const short = (line: string) => line.replace(/ \.$/, '').replaceAll(`<${E}`, ':').replaceAll(`<${TYPE}>`, 'a').replaceAll(`<${RDFS}`, 'rdfs:').replace(/>/g, '').replace(/\^\^<?http:\/\/www\.w3\.org\/2001\/XMLSchema#(\w+)/, '^^xsd:$1');
const derivedOf = (load: Awaited<ReturnType<typeof makeLoad>>) => (load.files.derived && existsSync(load.files.derived) ? triplesOf(readFileSync(load.files.derived, 'utf8')).map(short).sort() : []);

/** 모델과 자료로 적재본을 만들어 파생 사실만 돌려준다. */
async function derive(t: import('node:test').TestContext, model: Parameters<typeof makeLoad>[1]['model'], data: string, options: Partial<Parameters<typeof makeLoad>[1]> = {}) {
  const { project } = sandbox(t);
  return derivedOf(await makeLoad(project, { model, data, ...options }));
}

test('each rule derives exactly what it should, and nothing it should not', async (t) => {
  const cases: [string, string, string, string[]][] = [
    ['타입 상속(cax-sco)과 하위 클래스 전이(scm-sco): 깊이 둘, 다른 가지는 건드리지 않는다',
      ':Novel rdfs:subClassOf :Book . :Book rdfs:subClassOf :Work . :Song rdfs:subClassOf :Work . :Person a owl:Class .',
      ':n a :Novel . :b a :Book . :p a :Person . :n :title "N" .',
      [':Novel rdfs:subClassOf :Work', ':b a :Work', ':n a :Book', ':n a :Work']],
    ['상위 속성으로 전파(prp-spo1)와 하위 속성 전이(scm-spo): 리터럴 값도 따라간다',
      ':borrowed rdfs:subPropertyOf :used . :used rdfs:subPropertyOf :touched . :nick rdfs:subPropertyOf :label .',
      ':r :borrowed :b . :r :nick "R" . :r :other :b .',
      [':borrowed rdfs:subPropertyOf :touched', ':r :label "R"', ':r :touched :b', ':r :used :b']],
    ['정의역(prp-dom)과 치역(prp-rng): 리터럴 목적어에는 치역의 타입을 붙이지 않는다',
      ':wrote rdfs:domain :Author ; rdfs:range :Work . :age rdfs:domain :Person ; rdfs:range :Number .',
      ':k :wrote :b . :k :age 40 . :k :wrote "a title" .',
      [':b a :Work', ':k a :Author', ':k a :Person']],
    ['동치 클래스(cax-eqc)와 동치 속성(prp-eqp): 양쪽으로',
      ':Tome owl:equivalentClass :Book . :wrote owl:equivalentProperty :authored .',
      ':t a :Tome . :b a :Book . :k :wrote :t . :l :authored :b .',
      [':Book rdfs:subClassOf :Tome', ':Tome rdfs:subClassOf :Book', ':authored rdfs:subPropertyOf :wrote', ':b a :Tome', ':k :authored :t', ':l :wrote :b', ':t a :Book', ':wrote rdfs:subPropertyOf :authored']],
    ['역관계(prp-inv1, prp-inv2): 양쪽으로, 리터럴 목적어는 뒤집지 않는다',
      ':writtenBy owl:inverseOf :wrote .',
      ':b :writtenBy :k . :l :wrote :c . :b :writtenBy "anonymous" .',
      [':c :writtenBy :l', ':k :wrote :b']],
    ['대칭 관계(prp-symp): 이미 있는 쪽은 다시 만들지 않는다',
      ':near a owl:SymmetricProperty .',
      ':a :near :b . :c :near :d . :d :near :c . :a :far :z .',
      [':b :near :a']],
    ['이행 관계(prp-trp): 길을 닫되 자기 자신은 만들지 않는다. 순환에서도',
      ':partOf a owl:TransitiveProperty .',
      ':a :partOf :b . :b :partOf :c . :c :partOf :d . :x :partOf :y . :y :partOf :x .',
      [':a :partOf :c', ':a :partOf :d', ':b :partOf :d']],
    ['속성 연쇄(prp-spo2): owl:propertyChainAxiom, 길이 둘과 셋',
      ':grandparent owl:propertyChainAxiom ( :parent :parent ) . :label3 owl:propertyChainAxiom ( :parent :parent :name ) .',
      ':a :parent :b . :b :parent :c . :c :parent :d . :c :name "C" . :d :name "D" . :z :parent :a .',
      [':a :grandparent :c', ':a :label3 "C"', ':b :grandparent :d', ':b :label3 "D"', ':z :grandparent :b']],
    ['규칙이 서로의 결과를 전제로 삼는다: 역관계로 생긴 사실이 연쇄와 상위 속성과 정의역을 거친다',
      ':childOf owl:inverseOf :parent . :grandparent owl:propertyChainAxiom ( :parent :parent ) . :grandparent rdfs:subPropertyOf :ancestor . :ancestor rdfs:domain :Person . :Person rdfs:subClassOf :Agent .',
      ':c :childOf :b . :b :childOf :a .',
      [':a :ancestor :c', ':a :grandparent :c', ':a :parent :b', ':a a :Agent', ':a a :Person', ':b :parent :c']],
  ];
  for (const [name, model, data, expected] of cases) assert.deepEqual(await derive(t, model, data), [...expected].sort(), name);
});

test('rules.json is read as well: subclasses, super properties, inverses and chains', async (t) => {
  const model = [
    { path: 'ontology/m.ttl', kind: 'ontology', text: PREFIXES + ':Work a owl:Class . :Song a owl:Class . :Party a owl:Class . :performs a owl:ObjectProperty .' },
    { path: 'rules.json', kind: 'rules', text: JSON.stringify({ subclasses: { Song: 'Work', Band: 'Party' }, properties: { performs: { subPropertyOf: 'contributesTo', inverse: 'performedBy' } },
      chains: [{ id: 'label-of-song', left: 'performedBy', right: 'signedTo', result: 'releasedBy' }] }) },
  ];
  assert.deepEqual(await derive(t, model, ':s a :Song . :b a :Band ; :performs :s ; :signedTo :l .'),
    [':Band rdfs:subClassOf :Party', ':Song rdfs:subClassOf :Work', ':b :contributesTo :s', ':b a :Party', ':performs rdfs:subPropertyOf :contributesTo', ':s :performedBy :b', ':s :releasedBy :l', ':s a :Work'].sort());
});

test('profiles, switches and exclusions change what is derived', async (t) => {
  const model = ':Novel rdfs:subClassOf :Book . :wrote rdfs:domain :Author ; owl:inverseOf :writtenBy . :partOf a owl:TransitiveProperty . :gp owl:propertyChainAxiom ( :p :p ) .';
  const data = ':n a :Novel . :k :wrote :n . :a :partOf :b . :b :partOf :c . :x :p :y . :y :p :z .';
  const full = [':a :partOf :c', ':k a :Author', ':n :writtenBy :k', ':n a :Book', ':x :gp :z'];
  assert.deepEqual(await derive(t, model, data), full);
  assert.deepEqual(await derive(t, model, data, { profile: 'rdfs' }), [':k a :Author', ':n a :Book']);
  assert.deepEqual(await derive(t, model, data, { profile: 'none' }), []);
  assert.deepEqual(await derive(t, model, data, { inference: { rules: { domainRange: false, chains: false } } }), [':a :partOf :c', ':n :writtenBy :k', ':n a :Book']);
  assert.deepEqual(await derive(t, model, data, { inference: { exclude: [E + 'partOf', E + 'Book'] } }), [':k a :Author', ':n :writtenBy :k', ':x :gp :z']);
});

// 브라우저 추론: 모델과 자료를 한 그래프에 넣고 사이트의 infer()(helpers/browser-infer.mjs의 고정본)를 돌린다.
function oldInference(modelTurtle: string, dataTurtle: string) {
  const store = new oxigraph.Store();
  store.load(modelTurtle, { format: 'text/turtle', base_iri: 'file:///m.ttl' });
  store.load(dataTurtle, { format: 'text/turtle', base_iri: 'file:///d.ttl' });
  browserInfer(store);
  return new Parser({ format: 'N-Triples' }).parse(store.dump({ format: 'application/n-triples', from_graph_name: oxigraph.defaultGraph() }));
}
/** 새 추론: 적재본의 모든 그래프(원본, 모델, 파생)의 사실을 한데 모은다. */
function newInference(load: Awaited<ReturnType<typeof makeLoad>>) {
  const text = [load.files.data, load.files.model, load.files.derived].filter((f): f is string => !!f && existsSync(f)).map((f) => readFileSync(f, 'utf8')).join('');
  const seen = new Map();
  for (const q of new Parser({ format: 'N-Quads' }).parse(text)) seen.set(`${q.subject.id} ${q.predicate.id} ${q.object.id}`, DataFactory.quad(q.subject, q.predicate, q.object));
  return [...seen.values()];
}

test('with chains off, the result equals the browser\'s infer() on the same model and data', async (t) => {
  const library = fileURLToPath(new URL('./fixtures/library/', import.meta.url));
  const fixtures = {
    // 저장소의 도서관 예시: 온톨로지와 예시 자료.
    library: [readFileSync(library + 'library.ttl', 'utf8'), readFileSync(library + 'sample-data.ttl', 'utf8')],
    // 규칙이 서로 물리는 모델: 순환, 동치, 빈 노드를 거치는 계층, 역관계·대칭·이행의 조합, 리터럴, 모델 안의 개체.
    tangled: [PREFIXES + `
      :Novel rdfs:subClassOf :Book . :Book rdfs:subClassOf :Work . :Work rdfs:subClassOf :Thing . :Tome owl:equivalentClass :Book . :Opus owl:equivalentClass :Work .
      :Loop1 rdfs:subClassOf :Loop2 . :Loop2 rdfs:subClassOf :Loop3 . :Loop3 rdfs:subClassOf :Loop1 .
      :Rare rdfs:subClassOf [ a owl:Restriction ; owl:onProperty :age ; owl:someValuesFrom xsd:integer ] ; rdfs:subClassOf :Book .
      :wrote rdfs:subPropertyOf :made ; rdfs:domain :Author ; rdfs:range :Work ; owl:inverseOf :writtenBy . :made rdfs:subPropertyOf :touched ; rdfs:domain :Maker .
      :authored owl:equivalentProperty :wrote . :writtenBy rdfs:subPropertyOf :madeBy .
      :near a owl:SymmetricProperty ; rdfs:subPropertyOf :related . :related a owl:SymmetricProperty , owl:TransitiveProperty .
      :partOf a owl:TransitiveProperty ; rdfs:range :Whole ; owl:inverseOf :hasPart . :Whole rdfs:subClassOf :Thing .
      :Author rdfs:subClassOf :Person . :Maker rdfs:subClassOf :Person . :Person rdfs:subClassOf :Agent .
      :age rdfs:domain :Person ; rdfs:range xsd:integer . :title rdfs:subPropertyOf rdfs:label .
      :classic a :Novel ; :title "A model individual" .`,
    PREFIXES + `
      :n1 a :Novel ; :title "N1"@en ; :partOf :series . :series :partOf :shelf . :shelf :partOf :library . :library :partOf :series .
      :t1 a :Tome . :o1 a :Opus . :l1 a :Loop2 . :r1 a :Rare ; :age 7 .
      :kim :wrote :n1 ; :age 40 ; :near :lee . :lee :authored :t1 ; :near :park . :park :related :choi . :b2 :writtenBy :lee .
      :kim :wrote "not a resource" . :n1 :near :n1 .`],
  };
  const derivedCounts: Record<string, number> = {};
  for (const [name, [model, data]] of Object.entries(fixtures)) {
    const { project } = sandbox(t);
    const load = await makeLoad(project, { model: [{ path: 'ontology/m.ttl', kind: 'ontology', text: model }], data: data.replace(PREFIXES, ''), inference: { rules: { chains: false } } });
    const mine = newInference(load), theirs = oldInference(model, data.startsWith('@prefix') ? data : PREFIXES + data);
    assert.ok(theirs.length > (name === 'library' ? 30 : 150), `${name}: 비교할 것이 ${theirs.length}개뿐이다`);
    if (!isomorphic(mine, theirs)) {
      const key = (q: import('n3').Quad) => `${q.subject.id} ${q.predicate.id} ${q.object.id}`;
      const a = new Set(mine.map(key)), b = new Set(theirs.map(key));
      assert.fail(`${name}: 새 추론에만 ${[...a].filter((k) => !b.has(k) && !k.includes('_:')).slice(0, 8).join(' | ')} // 기존 추론에만 ${[...b].filter((k) => !a.has(k) && !k.includes('_:')).slice(0, 8).join(' | ')}`);
    }
    assert.equal(mine.length, theirs.length, name);
    derivedCounts[name] = load.manifest.inference.derived;
  }
  // 얼마나 견줬는지: 얽힌 모델은 파생이 많고, 도서관 예시의 자료(다섯 줄)는 규칙에 걸리는 것이 적다.
  assert.ok(derivedCounts.tangled > 60, `tangled 파생 ${derivedCounts.tangled}`);
  assert.ok(derivedCounts.library >= 0);
  t.diagnostic(`derived: ${JSON.stringify(derivedCounts)}`);
});

test('owl:inverseOf declared once is followed in both directions, here and in the browser\'s infer()', async (t) => {
  // 권고안의 prp-inv1과 prp-inv2: "p inverseOf q" 하나로 p의 사실에서 q의 사실을, q의 사실에서 p의 사실을 만든다.
  // infer()는 한때 적힌 방향으로만 따랐다(두 규칙이 변수 이름만 다른 같은 규칙이었다). 그 회귀를 막는다.
  const model = PREFIXES + ':wrote owl:inverseOf :writtenBy .', data = PREFIXES + ':kim :wrote :one . :two :writtenBy :lee . :three :writtenBy "a name, not a person" .';
  const load = await makeLoad(sandbox(t).project, { model: [{ path: 'ontology/m.ttl', kind: 'ontology', text: model }], data: data.replace(PREFIXES, '') });
  const key = (q: import('n3').Quad) => `${q.subject.value.replace(E, ':')} ${q.predicate.value.replace(E, ':')} ${q.object.value.replace(E, ':')}`;
  const theirs = oldInference(model, data).map(key).sort(), mine = newInference(load).map(key).sort();
  assert.deepEqual(mine, theirs);
  for (const fact of [':one :writtenBy :kim', ':lee :wrote :two']) assert.ok(theirs.includes(fact), fact);
  // 리터럴은 어느 쪽으로도 뒤집지 않는다.
  assert.equal(theirs.length, 4 + 2);
  assert.deepEqual(derivedOf(load), [':lee :wrote :two', ':one :writtenBy :kim']);
});

test('cycles end at a fixed point', async (t) => {
  const model = `:A rdfs:subClassOf :B . :B rdfs:subClassOf :C . :C rdfs:subClassOf :A . :X owl:equivalentClass :Y . :Y owl:equivalentClass :X .
    :p rdfs:subPropertyOf :q . :q rdfs:subPropertyOf :p . :p owl:inverseOf :p . :t a owl:TransitiveProperty , owl:SymmetricProperty . :t owl:inverseOf :u . :u owl:inverseOf :t .
    :loop owl:propertyChainAxiom ( :loop :loop ) .`;
  const data = ':i a :A . :j a :X . :m :p :n . :a :t :b . :b :t :c . :c :t :a . :s1 :loop :s2 . :s2 :loop :s3 . :s3 :loop :s1 .';
  const { project } = sandbox(t);
  const load = await makeLoad(project, { model, data });
  const inference = load.manifest.inference;
  assert.equal(inference.capped, null);
  assert.ok(inference.rounds >= 2 && inference.rounds <= 8, `회차 ${inference.rounds}`);
  const derived = derivedOf(load);
  // 순환하는 계층: 저마다 나머지의 타입을 얻는다. 자기 자신을 가리키는 계층 사실은 없다.
  for (const fact of [':i a :B', ':i a :C', ':j a :Y', ':n :p :m', ':m :q :n', ':n :q :m', ':b :t :a', ':a :t :c', ':a :u :b', ':s1 :loop :s3']) assert.ok(derived.includes(fact), fact);
  assert.ok(!derived.some((d) => /^(:\w+) rdfs:subClassOf \1$/.test(d)));
  // 이행은 자기 자신을 만들지 않지만, 연쇄 loop ∘ loop ⊑ loop는 세 마디의 순환에서 자기 자신에 닿는다(연쇄에는 그 제한이 없다).
  assert.ok(!derived.includes(':a :t :a') && derived.includes(':s1 :loop :s1'));
  // 다시 돌려도 같은 것이 나온다.
  assert.deepEqual(derivedOf(await makeLoad(sandbox(t).project, { model, data })), derived);
});

test('the limits stop a run and say where: total derived, rounds, and the time of one rule', async (t) => {
  const model = ':Item rdfs:subClassOf :Thing . :next owl:inverseOf :prev . :after a owl:TransitiveProperty . :next rdfs:subPropertyOf :after .';
  const data = Array.from({ length: 40 }, (_, i) => `:i${i} a :Item ; :next :i${i + 1} .`).join(' ');
  // 파생 총량: 딱 그만큼만 만들고 멈춘다.
  const byTotal = await makeLoad(sandbox(t).project, { model, data, inference: { maxDerived: 25 } });
  assert.ok(byTotal.manifest.inference.capped && 'maxDerived' in byTotal.manifest.inference);
  assert.equal(byTotal.manifest.inference.capped.by, 'maxDerived');
  assert.ok(byTotal.manifest.inference.capped.rule);
  assert.equal(byTotal.manifest.inference.derived, 25);
  assert.equal(byTotal.manifest.inference.maxDerived, 25);
  assert.match(byTotal.manifest.warnings.join('\n'), /추론이 상한에 걸려 일부만 되었습니다: 파생 사실이 상한 25개를 넘었습니다 \(규칙: /);
  // 기본 상한: 원본의 두 배, 다만 10만 아래로는 내려가지 않고 500만을 넘지 않는다.
  assert.deepEqual([80, 60_000, 1_000_000, 4_000_000].map(defaultMaxDerived), [100_000, 120_000, 2_000_000, 5_000_000]);
  // 넉넉하면 끝까지 간다: 타입 40, 역관계 40, 상위 속성 40, 이행으로 닫힌 것 780.
  const whole = await makeLoad(sandbox(t).project, { model, data });
  assert.ok('maxDerived' in whole.manifest.inference);
  assert.deepEqual([whole.manifest.inference.maxDerived, whole.manifest.inference.capped], [100_000, null]);
  assert.equal(whole.manifest.inference.derived, 40 + 40 + 40 + (41 * 40 / 2 - 40));
  // 회차.
  const byRounds = await makeLoad(sandbox(t).project, { model, data, inference: { maxDerived: 5000 }, limits: { rounds: 1 } });
  assert.deepEqual(byRounds.manifest.inference.capped, { by: 'rounds', rule: null });
  assert.match(byRounds.manifest.warnings.join('\n'), /1회차 돌려도 끝나지 않았습니다/);
  // 규칙 하나의 시간: 넘긴 규칙이 끝난 뒤에 멈춘다.
  const byTime = await makeLoad(sandbox(t).project, { model, data, inference: { maxDerived: 5000 }, limits: { ruleSeconds: -1 } });
  assert.equal(byTime.manifest.inference.capped?.by, 'ruleSeconds');
  assert.ok(byTime.manifest.inference.derived < whole.manifest.inference.derived);
});

test('the manifest records the inference, the source graph is untouched, and derived facts read back from their file as they were', async (t) => {
  const { project } = sandbox(t);
  const model = ':Novel rdfs:subClassOf :Book . :writtenBy owl:inverseOf :wrote . :note owl:inverseOf :noteOf . :Book rdfs:subClassOf :Work .';
  const data = ':n a :Novel ; :writtenBy :k ; :note _:memo . _:memo :text "fragile" . :m :note _:memo . :other :note [ :text "second" ] .';
  const load = await makeLoad(project, { model, data });
  const i = load.manifest.inference;
  assert.ok('ruleCount' in i && i.ruleSetHash);
  assert.deepEqual([i.profile, i.graph, i.derived, i.capped, i.ruleCount], ['rdfs-plus', `urn:axioth:load:${load.id}:derived`, 7, null, 7]);
  assert.match(i.ruleSetHash, /^sha256:[0-9a-f]{64}$/);
  assert.ok(Object.values(i.rules).every(Boolean));
  // 규칙마다 만든 수: 아무것도 만들지 않은 규칙은 적지 않는다.
  assert.deepEqual(i.perRule.map((r) => [r.rule, r.axiom, r.derived]).sort(), [['cax-sco', 'Novel ⊑ Book', 1], ['cax-sco', 'Book, Novel ⊑ Work', 1], ['prp-inv1', 'note ≡ noteOf⁻', 3], ['prp-inv1', 'writtenBy ≡ wrote⁻', 1], ['scm-sco', 'Novel ⊑ Book ⊑ Work', 1]].sort());
  assert.equal(load.manifest.triples.derived, 7);
  assert.ok(typeof i.seconds === 'number' && i.rounds >= 1);
  // 원본 파일에는 파생이 한 줄도 없고, 파생 파일의 모든 줄은 파생 그래프에 있다.
  assert.ok(load.files.derived);
  const source = readFileSync(load.files.data, 'utf8'), derived = readFileSync(load.files.derived, 'utf8');
  assert.equal(source.split('\n').length - 1, 7);
  assert.ok(!source.includes('wrote') && !source.includes(':derived'));
  assert.ok(derived.trim().split('\n').every((l) => l.endsWith(` <urn:axioth:load:${load.id}:derived> .`)));

  // 다시 읽기: 파일 셋을 새 저장소에 넣으면 그래프마다 수가 같고, 파생에 든 빈 노드가 원본의 빈 노드와 같은 마디다.
  const store = await openStore();
  try {
    await store.put(load.id, load.files);
    const graphs = graphsOf(load.manifest);
    assert.ok(graphs.derived);
    assert.equal(await store.count(load.id, graphs.derived), 7);
    assert.equal(await store.count(load.id, load.manifest.graph), 7);
    // _:memo noteOf :n (파생) 과 _:memo text "fragile" (원본)이 한 마디에서 만난다.
    const joined = await store.query(load.id, `SELECT ?who ?text WHERE { ?memo <${E}noteOf> ?who ; <${E}text> ?text } ORDER BY ?who`);
    assert.ok(joined.form === 'SELECT');
    assert.deepEqual(joined.rows.map((r) => [r.who.value, r.text.value]), [[E + 'm', 'fragile'], [E + 'n', 'fragile'], [E + 'other', 'second']]);
    // 범위: 원본만 보면 파생으로 이은 것이 없다.
    assert.equal(selectResult(await store.query(load.id, `SELECT ?who WHERE { ?memo <${E}noteOf> ?who }`, { graphs: graphs.asserted })).rows.length, 0);
    assert.equal(askResult(await store.query(load.id, `ASK { <${E}n> a <${E}Work> }`)).value, true);
    assert.equal(askResult(await store.query(load.id, `ASK { <${E}n> a <${E}Work> }`, { graphs: graphs.asserted })).value, false);
  } finally { await store.close(); }
  // 파생 파일의 빈 노드 이름은 원본 파일의 것과 같다.
  const names = (text: string) => new Set([...text.matchAll(/_:(\S+)/g)].map((m) => m[1]));
  assert.ok([...names(derived)].length === 2 && [...names(derived)].every((n) => names(source).has(n)));
  // 표본 적재본에서 추론한 결과에는 그렇다고 적힌다.
  const sample = await makeLoad(sandbox(t).project, { model, data, sample: true });
  assert.ok('sample' in sample.manifest.inference);
  assert.equal(sample.manifest.inference.sample, true);
  assert.match(sample.manifest.warnings.join('\n'), /표본 적재본에서 추론한 결과입니다. 전체에서 추론한 것과 다릅니다/);
  // 추론을 끈 적재본에는 파생 파일이 없다.
  const off = await makeLoad(sandbox(t).project, { model, data, profile: 'none' });
  assert.deepEqual([off.manifest.inference.profile, off.manifest.inference.derived, off.manifest.inference.graph, existsSync(join(off.dir, 'loads', off.id, 'derived.nq'))], ['none', 0, null, false]);
});

test('explain says whether a fact is asserted or derived, and walks back one step to the rule, the axiom and the premises', async (t) => {
  const { project, env } = sandbox(t);
  const model = ':Novel rdfs:subClassOf :Book . :Book rdfs:subClassOf :Work . :childOf owl:inverseOf :parent . :grandparent owl:propertyChainAxiom ( :parent :parent ) . :partOf a owl:TransitiveProperty . :wrote rdfs:domain :Author .';
  const data = ':n a :Novel . :c :childOf :b . :b :childOf :a . :x :partOf :y . :y :partOf :z . :z :partOf :w . :k :wrote :n ; :name "Kim"@ko .';
  const load = await makeLoad(project, { model, data });
  const rules = JSON.parse(readFileSync(join(load.dir, 'loads', load.id, 'rules.json'), 'utf8')).rules;
  const graphs = graphsOf(load.manifest);
  const store = await openStore();
  await store.put(load.id, load.files);
  t.after(() => store.close());
  const derivedGraph = graphs.derived; assert.ok(derivedGraph);
  const iri = (name: string) => ({ type: 'uri' as const, value: E + name });
  const explain = (s: string, p: string, o: string | { type: 'literal' | 'bnode'; value: string; 'xml:lang'?: string }) => explainTriple(rules, { s: iri(s), p: p === 'a' ? { type: 'uri', value: TYPE } : p.startsWith('rdfs:') ? { type: 'uri', value: RDFS + p.slice(5) } : iri(p), o: typeof o === 'string' ? iri(o) : o }, {
    ask: async (pattern, scope) => askResult(await store.query(load.id, `ASK { ${pattern} }`, { graphs: scope === 'derived' ? [derivedGraph] : graphs.asserted })).value,
    select: async (sparql) => selectResult(await store.query(load.id, sparql)).rows,
  });
  const steps = (r: Awaited<ReturnType<typeof explain>>) => r.derivations.map((d) => `${d.rule} [${d.axiom.text}] ← ${d.premises.map((p) => `${p.derived ? '추론' : '원본'} ${[p.s, p.p, p.o].map((x) => x.value.replace(E, ':').replace(TYPE, 'a').replace(RDFS, 'rdfs:')).join(' ')}`).join(' + ')}`).sort();

  // 원본 사실, 없는 사실.
  assert.deepEqual(await explain('n', 'a', 'Novel'), { asserted: true, derived: false, derivations: [] });
  assert.deepEqual(await explain('k', 'name', { type: 'literal', value: 'Kim', 'xml:lang': 'ko' }), { asserted: true, derived: false, derivations: [] });
  assert.deepEqual(await explain('n', 'a', 'Person'), { asserted: false, derived: false, derivations: [] });
  // 타입 상속: 하위 용어마다 그 길의 공리. Work에는 Novel에서 온 길과 (파생된) Book에서 온 길이 둘 다 있다.
  assert.deepEqual(steps(await explain('n', 'a', 'Book')), ['cax-sco [Novel ⊑ Book] ← 원본 :n a :Novel']);
  assert.deepEqual(steps(await explain('n', 'a', 'Work')), ['cax-sco [Book ⊑ Work] ← 추론 :n a :Book', 'cax-sco [Novel ⊑ Book ⊑ Work] ← 원본 :n a :Novel']);
  // 역관계와, 그 결과를 전제로 삼은 연쇄: 전제가 추론이라고 표시되고, 그 전제를 다시 물으면 한 단계 더 내려간다.
  const gp = await explain('a', 'grandparent', 'c');
  assert.deepEqual(steps(gp), ['prp-spo2 [parent ∘ parent ⊑ grandparent] ← 추론 :a :parent :b + 추론 :b :parent :c']);
  assert.deepEqual(gp.derivations[0], {
    rule: 'prp-spo2', label: '속성 연쇄', axiom: { text: 'parent ∘ parent ⊑ grandparent', file: 'ontology/model.ttl', line: 2 },
    premises: [{ s: iri('a'), p: iri('parent'), o: iri('b'), derived: true }, { s: iri('b'), p: iri('parent'), o: iri('c'), derived: true }],
  });
  assert.deepEqual(steps(await explain('a', 'parent', 'b')), ['prp-inv1 [childOf ≡ parent⁻] ← 원본 :b :childOf :a']);
  // 이행: 한 단계씩. x→w는 (x→y, y→w)와 (x→z, z→w) 두 길로 설명된다.
  assert.deepEqual(steps(await explain('x', 'partOf', 'z')), ['prp-trp [partOf 이행] ← 원본 :x :partOf :y + 원본 :y :partOf :z']);
  assert.deepEqual(steps(await explain('x', 'partOf', 'w')), ['prp-trp [partOf 이행] ← 원본 :x :partOf :y + 추론 :y :partOf :w', 'prp-trp [partOf 이행] ← 추론 :x :partOf :z + 원본 :z :partOf :w']);
  // 정의역, 그리고 계층의 닫힘으로 생긴 사실.
  assert.deepEqual(steps(await explain('k', 'a', 'Author')), ['prp-dom [domain(wrote) = Author] ← 원본 :k :wrote :n']);
  assert.deepEqual(steps(await explain('Novel', 'rdfs:subClassOf', 'Work')), ['scm-sco [Novel ⊑ Book ⊑ Work] ← 원본 :Novel rdfs:subClassOf :Book + 원본 :Book rdfs:subClassOf :Work']);
  // 빈 노드가 든 사실은 물을 수 없다.
  await assert.rejects(explain('n', 'a', { type: 'bnode', value: 'b0' }), /빈 노드가 든 사실은 설명하지 못합니다/);

  // 명령줄.
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', input: '', env });
  const shown = run('explain', `<${E}a>`, `${E}grandparent`, `<${E}c>`);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, `추론으로 얻은 사실입니다: <${E}a> <${E}grandparent> <${E}c>\n\n  속성 연쇄 (prp-spo2): parent ∘ parent ⊑ grandparent  [ontology/model.ttl:2]\n    추론  <${E}a> <${E}parent> <${E}b>\n    추론  <${E}b> <${E}parent> <${E}c>\n`);
  assert.match(shown.stderr, new RegExp(`적재본 ${load.id}, 이 적재본을 만든 규칙 기준\\([0-9a-f]{12}\\)`));
  const json = JSON.parse(run('explain', `<${E}a>`, `<${E}grandparent>`, `<${E}c>`, '--json').stdout);
  assert.deepEqual([json.load, json.ruleSetHash, json.asserted, json.derived], [load.id, load.manifest.inference.ruleSetHash, false, true]);
  assert.deepEqual(json.derivations, JSON.parse(JSON.stringify(gp.derivations)));
  assert.match(run('explain', `<${E}n>`, `<${TYPE}>`, `<${E}Novel>`).stdout, /^원본 사실입니다/);
  assert.match(run('explain', `<${E}k>`, `<${E}name>`, '"Kim"@ko').stdout, /^원본 사실입니다/);
  assert.match(run('explain', `<${E}n>`, `<${TYPE}>`, `<${E}Nothing>`).stdout, /^이 적재본에 없는 사실입니다/);
  assert.doesNotMatch(run('explain', `<${E}n>`, `<${TYPE}>`, `<${E}Nothing>`).stdout, /줄인 이름/);
  assert.match(run('explain', `${E}n`, 'rdf:type', `${E}Novel`).stdout, /^이 적재본에 없는 사실입니다.*\n {2}rdf:type: 줄인 이름은 풀지 않습니다/);
  for (const [args, message] of [[['explain', 'a', 'b'], /셋을 적으세요/], [['explain', '_:b', `<${E}p>`, `<${E}o>`], /빈 노드/], [['explain', 'not an iri', `<${E}p>`, `<${E}o>`], /용어를 읽지 못했습니다/], [['explain', '"lit"', `<${E}p>`, `<${E}o>`], /주어와 술어는 IRI/]] as const) {
    const r = run(...args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, message);
  }

  // axioth query의 범위.
  const count = (...more: string[]) => run('query', '-e', `SELECT (COUNT(*) AS ?n) WHERE { ?s <${E}parent> ?o }`, ...more);
  assert.equal(count().stdout.split('\n')[1], '2');
  assert.match(count().stderr, /추론으로 얻은 사실 \d+개를 함께 봤습니다/);
  assert.equal(count('--scope', 'asserted').stdout.split('\n')[1], '0');
  assert.match(count('--scope', 'asserted').stderr, /추론으로 얻은 사실은 빼고 봤습니다/);
  assert.match(count('--scope', 'derived').stderr, /--scope는 all이나 asserted/);
});

test('axioth infer re-runs inference on a load\'s facts with the model and settings as they are now, as a new load', async (t) => {
  const { project, env } = sandbox(t);
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', input: '', env });
  const data = ':n a :Novel . :b a :Book . :k :wrote :n . :a :next :b1 . :b1 :next :c1 . :c1 :next :d1 .';
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ keep: 10 }));
  const first = await makeLoad(project, { model: ':Novel rdfs:subClassOf :Book .', data });
  assert.deepEqual(derivedOf(first), [':n a :Book']);
  const dir = first.dir;
  const latest = async () => (await listLoads(dir)).at(-1);
  const derivedIn = (m: { id: string }) => triplesOf(readFileSync(join(dir, 'loads', m.id, 'derived.nq'), 'utf8')).map(short).sort();

  // 모델이 바뀌었다: 프로젝트 폴더의 파일을 지금 것으로 읽는다. 데이터베이스는 필요 없다.
  mkdirSync(join(project, 'ontology'), { recursive: true });
  writeFileSync(join(project, 'ontology', 'model.ttl'), PREFIXES + ':Novel rdfs:subClassOf :Book . :Book rdfs:subClassOf :Work . :wrote owl:inverseOf :writtenBy . :next a owl:TransitiveProperty .');
  const again = run('infer');
  assert.equal(again.status, 0, again.stderr);
  const second = await latest();
  assert.ok(second?.model && second.inference);
  assert.match(again.stdout, new RegExp(`적재본 ${second.id}: ${first.id}의 사실 6개에서 추론 8개\\(rdfs-plus\\)`));
  assert.deepEqual(derivedIn(second), [':Novel rdfs:subClassOf :Work', ':a :next :c1', ':a :next :d1', ':b :a :Work'.replace(':a :Work', 'a :Work'), ':b1 :next :d1', ':n :writtenBy :k', ':n a :Book', ':n a :Work'].sort());
  // 새 적재본: 원본은 같은 그래프와 같은 파일(이름만 하나 더), 기준 시각도 그대로. 지금 쓰는 것이 되고 이전 것으로 되돌릴 수 있다.
  assert.deepEqual([second.dataFrom, second.graph, second.asOf, second.triples.distinct], [first.id, first.manifest.graph, first.manifest.asOf, 6]);
  assert.notEqual(second.model.hash, first.manifest.model.hash);
  assert.equal(second.inference.graph, `urn:axioth:load:${second.id}:derived`);
  assert.equal(statSync(join(dir, 'loads', second.id, 'data.nq')).ino, statSync(first.files.data).ino);
  assert.deepEqual(await readCurrent(dir).then((p) => { assert.ok(p); return [p.id, p.previous]; }), [second.id, first.id]);
  assert.equal(readFileSync(first.files.data, 'utf8'), readFileSync(join(dir, 'loads', second.id, 'data.nq'), 'utf8'));
  assert.match(run('loads').stdout, new RegExp(`\\* ${second.id}  사실 6개 \\+ 추론 8개, .*원본: ${first.id}\\n  ${first.id}  사실 6개 \\+ 추론 1개`));

  // 프로필을 명령줄에서, 그리고 지금 쓰는 것이 아닌 적재본에서.
  const rdfs = run('infer', '--from', first.id, '--inference', 'rdfs');
  assert.equal(rdfs.status, 0, rdfs.stderr);
  const third = await latest();
  assert.ok(third?.inference);
  assert.deepEqual([third.inference.profile, third.dataFrom, derivedIn(third)], ['rdfs', first.id, [':Novel rdfs:subClassOf :Work', ':b a :Work', ':n a :Book', ':n a :Work']]);
  // 추론한 적재본에서 다시 추론해도 원본은 처음 적재본의 것이다.
  assert.equal(run('infer', '--inference', 'none').status, 0);
  const none = await latest();
  assert.ok(none?.inference);
  assert.deepEqual([none.dataFrom, none.inference.derived, existsSync(join(dir, 'loads', none.id, 'derived.nq'))], [first.id, 0, false]);

  // 프로젝트 설정의 상한에 걸리면: 적재본은 남지만 지금 쓰는 것이 되지 않는다.
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ inference: { profile: 'rdfs-plus', maxDerived: 3 }, keep: 10 }));
  const before = await readCurrent(dir);
  const capped = run('infer', '--from', first.id);
  assert.equal(capped.status, 1);
  assert.match(capped.stdout, /주의: 추론이 상한에 걸려 일부만 되었습니다: 파생 사실이 상한 3개를 넘었습니다/);
  assert.match(capped.stderr, /^axioth: 추론이 상한에 걸려 적재본 L-\S+를 지금 쓰는 것으로 올리지 않았습니다\. 지금 쓰는 적재본은 그대로입니다\./);
  const partial = await latest();
  assert.ok(partial?.inference?.capped);
  assert.deepEqual([partial.inference.capped.by, partial.inference.derived], ['maxDerived', 3]);
  assert.deepEqual(await readCurrent(dir), before);
  assert.match(run('loads').stdout, new RegExp(`  ${partial.id}  사실 6개 \\+ 추론 3개, .*추론 일부`));
  // 골라 쓰려 해도 허락이 있어야 한다.
  const refused = run('loads', 'use', partial.id);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /추론이 상한에 걸려 일부만 된 적재본입니다\. 그래도 쓰려면 --allow-partial/);
  assert.deepEqual(await readCurrent(dir), before);
  assert.equal(run('loads', 'use', partial.id, '--allow-partial').status, 0);
  assert.match(run('query', '-e', 'ASK { ?s ?p ?o }').stderr, /추론이 일부만 된 적재본입니다/);
  // --allow-partial을 주면 바로 올린다. 되돌리기는 일부만 된 적재본으로도 돌아간다(이미 허락한 것이다).
  const allowed = run('infer', '--from', first.id, '--allow-partial');
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal((await readCurrent(dir))?.id, (await latest())?.id);
  assert.equal(run('loads', 'rollback').status, 0);
  assert.equal((await readCurrent(dir))?.id, partial.id);

  // 잘못 적은 설정은 아무것도 하기 전에 알린다.
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ inference: { rules: { sameAs: true } } }));
  assert.match(run('infer').stderr, /모르는 추론 규칙 스위치입니다: sameAs/);
  assert.match(run('infer', '--inference', 'owl').stderr, /프로필은 none, rdfs, rdfs-plus/);
  writeFileSync(join(project, '.axioth', 'project.json'), '{}');
  assert.match(run('infer', '--from', 'L-20200101-000000000-aaaa').stderr, /적재본 L-20200101-000000000-aaaa가 없습니다/);
  assert.equal(run('infer', '--help').status, 0);
});
