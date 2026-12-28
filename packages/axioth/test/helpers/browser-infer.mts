// Axioth Hub 사이트의 브라우저 추론(KIMROTTI/axioth-ontology-hub, src/lib/rdfrun.ts의 infer)을 옮긴 고정본.
// axioth의 추론과 판정이 브라우저의 것과 같은지 견주는 테스트만 쓴다. 규칙을 바꾸지 않는다: 사이트의 규칙이 바뀌면 다시 옮긴다.
// 가벼운 추론: RDFS와 OWL RL 일부 규칙을 SPARQL 갱신으로 반복 적용해, 새로 생기는 트리플이 없을 때까지 저장소에 더한다.
// 상위 클래스·상위 속성 상속, 정의역·치역으로 정해지는 타입, 역관계, 대칭, 이행, 같은 클래스·속성. 모순 검사나 개체 동일성(sameAs)은 하지 않는다.
const P = 'PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> PREFIX owl: <http://www.w3.org/2002/07/owl#> ';
const RULES = [
  'INSERT { ?a rdfs:subClassOf ?b . ?b rdfs:subClassOf ?a } WHERE { ?a owl:equivalentClass ?b FILTER(isIRI(?a) && isIRI(?b)) }',
  'INSERT { ?a rdfs:subPropertyOf ?b . ?b rdfs:subPropertyOf ?a } WHERE { ?a owl:equivalentProperty ?b }',
  'INSERT { ?a rdfs:subClassOf ?c } WHERE { ?a rdfs:subClassOf ?b . ?b rdfs:subClassOf ?c FILTER(isIRI(?c) && ?a != ?c) }',
  'INSERT { ?a rdfs:subPropertyOf ?c } WHERE { ?a rdfs:subPropertyOf ?b . ?b rdfs:subPropertyOf ?c FILTER(?a != ?c) }',
  'INSERT { ?x a ?c } WHERE { ?x a ?d . ?d rdfs:subClassOf ?c FILTER(isIRI(?c)) }',
  'INSERT { ?s ?q ?o } WHERE { ?p rdfs:subPropertyOf ?q . ?s ?p ?o FILTER(isIRI(?q)) }',
  'INSERT { ?s a ?c } WHERE { ?p rdfs:domain ?c . ?s ?p ?o FILTER(isIRI(?c)) }',
  'INSERT { ?o a ?c } WHERE { ?p rdfs:range ?c . ?s ?p ?o FILTER(isIRI(?c) && !isLiteral(?o)) }',
  // 역관계는 한 번 선언하면 양쪽으로 따른다(OWL 2 RL의 prp-inv1, prp-inv2): p의 사실에서 q의 사실을, q의 사실에서 p의 사실을.
  'INSERT { ?o ?q ?s } WHERE { ?p owl:inverseOf ?q . ?s ?p ?o FILTER(!isLiteral(?o)) }',
  'INSERT { ?o ?p ?s } WHERE { ?p owl:inverseOf ?q . ?s ?q ?o FILTER(!isLiteral(?o)) }',
  'INSERT { ?o ?p ?s } WHERE { ?p a owl:SymmetricProperty . ?s ?p ?o FILTER(!isLiteral(?o)) }',
];
const MAX_INFERRED = 300_000;

/** 저장소에 추론한 트리플을 더하고, 더한 수를 돌려준다. 너무 많이 늘어나면 멈춘다. @param {import('oxigraph').Store} store @returns {number} */
export function infer(store: import('oxigraph').Store) {
  const start = store.size;
  for (let round = 0; round < 8; round++) {
    const before = store.size;
    for (const r of RULES) store.update(P + r);
    // 이행 속성은 속성마다 경로식으로 펼친다(SPARQL은 경로에 변수를 받지 않는다).
    const trans = store.query(P + 'SELECT DISTINCT ?p WHERE { ?p a owl:TransitiveProperty FILTER(isIRI(?p)) }');
    if (!Array.isArray(trans)) throw new Error('Expected SELECT results');
    for (const row of trans) {
      const p = row instanceof Map && row.get('p')?.value;
      if (!p) throw new Error('Missing ?p');
      store.update(`${P}INSERT { ?s <${p}> ?o } WHERE { ?s <${p}>+ ?o FILTER(?s != ?o) }`);
    }
    if (store.size === before || store.size - start > MAX_INFERRED) break;
  }
  return store.size - start;
}
