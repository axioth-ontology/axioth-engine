// 추론 규칙 컴파일러: 설정 읽기, 모델에서 공리 읽기(두 가지 연쇄 표기 포함), 규칙으로 컴파일하기, SPARQL로 쓰기. 저장소 없이 돈다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type InferenceConfig, PROFILES, SWITCHES, compileRules, inferenceSettings, readAxioms, ruleSetHash, ruleUpdate, termSparql } from '@axioth/core/inference';

const P = '@prefix : <http://e/> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix owl: <http://www.w3.org/2002/07/owl#> .\n';
type ModelFiles = Parameters<typeof readAxioms>[0];
const model = (text: string, extra: ModelFiles = []): ModelFiles => [{ path: 'ontology/m.ttl', kind: 'ontology', text: P + text }, ...extra];
const compile = async (text: string, settings: InferenceConfig = {}, extra?: ModelFiles) => compileRules((await readAxioms(model(text, extra))).axioms, inferenceSettings(settings));
const ids = (c: ReturnType<typeof compileRules>) => c.rules.map((r) => r.id);

test('profiles and switches decide which rules run; mistakes in the settings are named', () => {
  assert.deepEqual(Object.keys(PROFILES), ['none', 'rdfs', 'rdfs-plus']);
  assert.equal(inferenceSettings().profile, 'rdfs-plus');
  assert.ok(Object.values(inferenceSettings().rules).every(Boolean));
  assert.deepEqual(Object.entries(inferenceSettings({ profile: 'rdfs' }).rules).filter(([, v]) => v).map(([k]) => k), ['subclass', 'subproperty', 'domainRange']);
  assert.ok(Object.values(inferenceSettings({ profile: 'none', rules: { chains: true } }).rules).every((v) => !v));
  // 명령줄의 프로필이 설정보다 먼저고, 스위치는 프로필 위에서 끄고 켠다.
  const s = inferenceSettings({ profile: 'rdfs-plus', rules: { domainRange: false, transitive: false }, exclude: ['http://e/relatedTo'], maxDerived: 2_000_000 }, 'rdfs');
  assert.deepEqual([s.profile, s.rules.domainRange, s.rules.subclass, s.rules.inverse, s.exclude, s.maxDerived], ['rdfs', false, true, false, ['http://e/relatedTo'], 2_000_000]);
  assert.equal(inferenceSettings({ profile: 'rdfs', rules: { chains: true } }).rules.chains, true);
  assert.throws(() => inferenceSettings({ profile: 'owl-dl' }), /프로필은 none, rdfs, rdfs-plus/);
  assert.throws(() => inferenceSettings({ rules: { sameAs: true } }), /모르는 추론 규칙 스위치입니다: sameAs/);
  assert.throws(() => inferenceSettings({ exclude: 'http://e/p' }), /exclude/);
  assert.throws(() => inferenceSettings({ maxDerived: 0 }), /maxDerived/);
  assert.equal(SWITCHES.length, 8);
});

test('axioms are read from the model: hierarchies, equivalences, domains, inverses, characteristics, and chains in both notations', async () => {
  const rules = { path: 'rules.json', kind: 'rules' as const, text: JSON.stringify({
    subclasses: { Reader: 'Person' }, properties: { borrowed: { subPropertyOf: 'uses', inverse: 'borrowedBy' }, plain: {} },
    chains: [{ id: 'c1', left: 'borrowed', right: 'writtenBy', result: 'readsAuthor' }, { left: 'http://x/a', right: 'http://x/b', result: 'http://x/c' }, { left: 'only-left' }],
  }, null, 1) };
  const { axioms, warnings } = await readAxioms(model(`
    :Book a owl:Class . :Novel rdfs:subClassOf :Book . :uses a owl:ObjectProperty . :Person a owl:Class . :borrowed a owl:ObjectProperty .
    :Tome owl:equivalentClass :Book . :wrote owl:equivalentProperty :authored .
    :writtenBy rdfs:domain :Book ; rdfs:range :Person ; owl:inverseOf :wrote .
    :near a owl:SymmetricProperty . :partOf a owl:TransitiveProperty .
    :grandparent owl:propertyChainAxiom ( :parent :parent ) . :uncle owl:propertyChainAxiom ( :parent :sibling :male ) .
    :bad owl:propertyChainAxiom ( :parent [ owl:inverseOf :child ] ) . :one owl:propertyChainAxiom ( :parent ) .
    :title rdfs:label "not an axiom" .`, [rules]));
  const by = (type: string) => axioms.filter((a) => a.type === type).map((a) => a.text).sort();
  assert.deepEqual(by('subClassOf'), ['Novel ⊑ Book', 'Reader ⊑ Person']);
  assert.deepEqual(by('subPropertyOf'), ['borrowed ⊑ uses']);
  assert.deepEqual(by('equivalentClass'), ['Tome ≡ Book']);
  assert.deepEqual(by('equivalentProperty'), ['wrote ≡ authored']);
  assert.deepEqual([by('domain'), by('range')], [['domain(writtenBy) = Book'], ['range(writtenBy) = Person']]);
  assert.deepEqual(by('inverseOf'), ['borrowed ≡ borrowedBy⁻', 'writtenBy ≡ wrote⁻']);
  assert.deepEqual([by('symmetric'), by('transitive')], [['near 대칭'], ['partOf 이행']]);
  // owl:propertyChainAxiom(길이 둘과 셋)과 rules.json의 chains(짧은 이름은 모델의 이름 공간에, 온전한 IRI는 그대로).
  assert.deepEqual(by('chain'), ['a ∘ b ⊑ c', 'borrowed ∘ writtenBy ⊑ readsAuthor', 'parent ∘ parent ⊑ grandparent', 'parent ∘ sibling ∘ male ⊑ uncle']);
  assert.deepEqual(axioms.find((a) => a.text === 'borrowed ∘ writtenBy ⊑ readsAuthor')?.terms, ['http://e/readsAuthor', ['http://e/borrowed', 'http://e/writtenBy']]);
  // 어디에 적혀 있는지: 파일과 줄.
  assert.deepEqual([axioms.find((a) => a.text === 'Novel ⊑ Book')?.file, axioms.find((a) => a.text === 'Novel ⊑ Book')?.line], ['ontology/m.ttl', 3]);
  assert.deepEqual([axioms.find((a) => a.text === 'Reader ⊑ Person')?.file, axioms.find((a) => a.text === 'Reader ⊑ Person')?.line], ['rules.json', 3]);
  // 다루지 않는 연쇄는 이유와 함께 뺀다.
  assert.equal(warnings.filter((w) => /속성 연쇄는 이름 있는 속성 둘 이상/.test(w)).length, 2);
  // 읽지 못한 파일과 이름 공간을 알 수 없는 rules.json.
  const odd = await readAxioms([{ path: 'broken.ttl', kind: 'ontology', text: 'this is { not turtle' }, { path: 'x.jsonld', kind: 'ontology', text: '{}' }, { path: 'rules.json', kind: 'rules', text: '{"subclasses":{"A":"B","http://x/C":"http://x/D"}}' }, { path: 'bad/rules.json', kind: 'rules', text: 'nope' }]);
  assert.deepEqual(odd.axioms.map((a) => a.text), ['C ⊑ D']);
  assert.equal(odd.warnings.length, 4);
});

test('hierarchies are closed before compiling: one rule per super term, through equivalences and blank nodes, without loops', async () => {
  const c = await compile(`:A rdfs:subClassOf :B . :B rdfs:subClassOf :C . :C rdfs:subClassOf :A .
    :X owl:equivalentClass :Y . :Y rdfs:subClassOf :Z .
    :R rdfs:subClassOf [ a owl:Restriction ; rdfs:subClassOf :Top ] .
    :p rdfs:subPropertyOf :q . :q rdfs:subPropertyOf :r . :q2 owl:equivalentProperty :q .`);
  const rule = (id: string) => {
    const found = c.rules.find((r) => r.id === id);
    assert.ok(found, id);
    assert.ok(found.values && found.axioms);
    return { values: found.values, axioms: found.axioms };
  };
  // 순환 A ⊑ B ⊑ C ⊑ A: 저마다 나머지 둘의 상위다. 자기 자신은 아니다.
  assert.deepEqual(rule('cax-sco → A').values.iris, ['http://e/B', 'http://e/C']);
  assert.deepEqual(rule('cax-sco → C').values.iris, ['http://e/A', 'http://e/B']);
  // 동치는 양쪽 하위 관계다. X ≡ Y ⊑ Z 이면 X도 Z의 하위다.
  assert.deepEqual(rule('cax-sco → Z').values.iris, ['http://e/X', 'http://e/Y']);
  assert.deepEqual([rule('cax-sco → X').values.iris, rule('cax-sco → Y').values.iris], [['http://e/Y'], ['http://e/X']]);
  // 빈 노드(제한)를 거쳐 이어진다. 빈 노드 자체는 규칙에 나오지 않는다.
  assert.deepEqual(rule('cax-sco → Top').values.iris, ['http://e/R']);
  assert.ok(c.rules.every((r) => !JSON.stringify([r.head, r.body, r.values]).includes('_:')));
  assert.deepEqual(rule('prp-spo1 → r').values.iris, ['http://e/p', 'http://e/q', 'http://e/q2']);
  assert.deepEqual(rule('prp-spo1 → q').values.iris, ['http://e/p', 'http://e/q2']);
  // 하위 용어마다 어느 공리의 길로 닿았는지 적혀 있다.
  assert.equal(rule('cax-sco → C').axioms['http://e/A'].text, 'A ⊑ B ⊑ C');
  assert.equal(rule('cax-sco → Z').axioms['http://e/X'].text, 'X ⊑ Y ⊑ Z');
  // 닫힘으로 생긴 계층 사실(모델에 적히지 않은 것)도 규칙이다.
  const schema = c.rules.filter((r) => r.layer === 'schema').map((r) => `${r.head.s} ${r.head.p.includes('subClassOf') ? '⊑' : '⊑p'} ${r.head.o}`);
  assert.ok(schema.includes('<http://e/A> ⊑ <http://e/C>') && schema.includes('<http://e/X> ⊑ <http://e/Y>') && schema.includes('<http://e/Y> ⊑ <http://e/X>') && schema.includes('<http://e/p> ⊑p <http://e/r>'));
  assert.ok(!schema.includes('<http://e/A> ⊑ <http://e/B>') && !schema.includes('<http://e/A> ⊑ <http://e/A>'));
  // 순서: 계층 → 속성 → 정의역·치역 → 타입.
  const layers = c.rules.map((r) => r.layer);
  assert.deepEqual([...new Set(layers)], ['schema', 'property', 'type']);
  assert.equal(c.loop, false);
});

test('each axiom becomes a rule with fixed predicates; switches and exclusions leave rules out', async () => {
  const text = `:Novel rdfs:subClassOf :Book . :borrowed rdfs:subPropertyOf :uses . :writtenBy rdfs:domain :Book ; rdfs:range :Person ; owl:inverseOf :wrote .
    :near a owl:SymmetricProperty . :partOf a owl:TransitiveProperty . :grandparent owl:propertyChainAxiom ( :parent :parent ) .`;
  const all = await compile(text);
  assert.deepEqual(ids(all), ['prp-inv1 writtenBy ≡ wrote⁻', 'prp-inv2 writtenBy ≡ wrote⁻', 'prp-spo1 → uses', 'prp-spo2 parent ∘ parent ⊑ grandparent', 'prp-symp near 대칭', 'prp-trp partOf 이행',
    'prp-dom domain(writtenBy) = Book', 'prp-rng range(writtenBy) = Person', 'cax-sco → Book']);
  const graphs = { derived: 'urn:d', sources: ['urn:data', 'urn:model', 'urn:d'] };
  const sparql = Object.fromEntries(all.rules.map((r) => [r.id, ruleUpdate(r, graphs)]));
  const U = 'USING <urn:data> USING <urn:model> USING <urn:d>';
  assert.equal(sparql['prp-inv1 writtenBy ≡ wrote⁻'], `INSERT { GRAPH <urn:d> { ?o <http://e/wrote> ?s } } ${U} WHERE { SELECT DISTINCT ?o ?s WHERE { ?s <http://e/writtenBy> ?o FILTER(!isLiteral(?o)) FILTER NOT EXISTS { ?o <http://e/wrote> ?s } } }`);
  assert.equal(sparql['prp-trp partOf 이행'], `INSERT { GRAPH <urn:d> { ?s <http://e/partOf> ?o } } ${U} WHERE { SELECT DISTINCT ?s ?o WHERE { ?s <http://e/partOf>+ ?o FILTER(?s != ?o) FILTER NOT EXISTS { ?s <http://e/partOf> ?o } } }`);
  assert.equal(sparql['prp-spo2 parent ∘ parent ⊑ grandparent'], `INSERT { GRAPH <urn:d> { ?s <http://e/grandparent> ?o } } ${U} WHERE { SELECT DISTINCT ?s ?o WHERE { ?s <http://e/parent> ?x1 . ?x1 <http://e/parent> ?o FILTER NOT EXISTS { ?s <http://e/grandparent> ?o } } }`);
  assert.equal(sparql['prp-rng range(writtenBy) = Person'], `INSERT { GRAPH <urn:d> { ?o <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://e/Person> } } ${U} WHERE { SELECT DISTINCT ?o WHERE { ?s <http://e/writtenBy> ?o FILTER(!isLiteral(?o)) FILTER NOT EXISTS { ?o <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://e/Person> } } }`);
  assert.equal(sparql['cax-sco → Book'], `INSERT { GRAPH <urn:d> { ?x <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://e/Book> } } ${U} WHERE { SELECT DISTINCT ?x WHERE { VALUES ?sub { <http://e/Novel> } ?x <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ?sub FILTER NOT EXISTS { ?x <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://e/Book> } } }`);
  // 상한: 남은 만큼만 더하게 한다.
  assert.match(ruleUpdate(all.rules[0], { ...graphs, limit: 10 }), /\} LIMIT 10 \}$/);

  assert.deepEqual(ids(await compile(text, { profile: 'rdfs' })), ['prp-spo1 → uses', 'prp-dom domain(writtenBy) = Book', 'prp-rng range(writtenBy) = Person', 'cax-sco → Book']);
  assert.deepEqual(ids(await compile(text, { profile: 'none' })), []);
  assert.deepEqual(ids(await compile(text, { rules: { domainRange: false, chains: false, transitive: false } })), ['prp-inv1 writtenBy ≡ wrote⁻', 'prp-inv2 writtenBy ≡ wrote⁻', 'prp-spo1 → uses', 'prp-symp near 대칭', 'cax-sco → Book']);
  // 제외한 용어가 든 규칙은 빠지고, 무엇을 뺐는지 남는다.
  const cut = await compile(text, { exclude: ['http://e/partOf', 'http://e/wrote', 'http://e/Novel'] });
  assert.deepEqual(ids(cut), ['prp-spo1 → uses', 'prp-spo2 parent ∘ parent ⊑ grandparent', 'prp-symp near 대칭', 'prp-dom domain(writtenBy) = Book', 'prp-rng range(writtenBy) = Person']);
  assert.equal(cut.skipped.length, 4);
});

test('a model where type facts feed property rules is run in a loop; the rule set hash follows the rules, not the load', async () => {
  assert.equal((await compile(':p rdfs:domain :C . :C rdfs:subClassOf :D .')).loop, false);
  // rdf:type의 치역을 말하는 모델: 타입 상속의 결과가 다시 치역 규칙의 전제가 된다.
  assert.equal((await compile('rdf:type rdfs:range rdfs:Class . :C rdfs:subClassOf :D .')).loop, true);
  assert.equal((await compile(':kind rdfs:subPropertyOf :sort . rdf:type rdfs:subPropertyOf :kind . :C rdfs:subClassOf :D .')).loop, true);
  const a = await compile(':A rdfs:subClassOf :B . :p owl:inverseOf :q .');
  const same = await compile(':p owl:inverseOf :q .\n\n:A rdfs:subClassOf :B .');
  const other = await compile(':A rdfs:subClassOf :B . :p owl:inverseOf :r .');
  assert.match(await ruleSetHash(a.rules), /^sha256:[0-9a-f]{64}$/);
  assert.equal(await ruleSetHash(a.rules), await ruleSetHash(same.rules));
  assert.notEqual(await ruleSetHash(a.rules), await ruleSetHash(other.rules));
  assert.notEqual(await ruleSetHash(a.rules), await ruleSetHash((await compile(':A rdfs:subClassOf :B . :p owl:inverseOf :q .', { rules: { inverse: false } })).rules));
});

test('terms are written into SPARQL safely; an IRI that could break out of a query is never compiled', async () => {
  assert.equal(termSparql({ type: 'uri', value: 'http://e/a' }), '<http://e/a>');
  assert.equal(termSparql({ type: 'literal', value: 'a "b"\\c\nd' }), '"a \\"b\\"\\\\c\\nd"');
  assert.equal(termSparql({ type: 'literal', value: 'x', 'xml:lang': 'ko' }), '"x"@ko');
  assert.equal(termSparql({ type: 'literal', value: '3', datatype: 'http://www.w3.org/2001/XMLSchema#integer' }), '"3"^^<http://www.w3.org/2001/XMLSchema#integer>');
  assert.equal(termSparql({ type: 'bnode', value: 'b1' }), null);
  assert.equal(termSparql({ type: 'uri', value: 'http://e/a> } ; DROP ALL ; INSERT { <x' }), null);
  // rules.json은 글이라 무엇이든 적을 수 있다: 질의를 깨뜨릴 글자가 든 이름은 규칙이 되지 않는다.
  const { axioms } = await readAxioms([{ path: 'rules.json', kind: 'rules' as const, text: JSON.stringify({ subclasses: { 'http://e/A> } ; DROP ALL ; INSERT { <http://e/x': 'http://e/B', 'http://e/Ok': 'http://e/B' }, chains: [{ left: 'http://e/a b', right: 'http://e/c', result: 'http://e/d' }] }) }]);
  assert.deepEqual(axioms.map((a) => a.text), ['Ok ⊑ B']);
});
