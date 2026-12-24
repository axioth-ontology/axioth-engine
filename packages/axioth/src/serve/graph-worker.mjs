// 그래프 일꾼: 적재본 하나를 저장소에 넣어 두고 질의에 답한다. axioth serve가 워커 스레드로 띄운다.
// 내장 저장소의 질의는 끝날 때까지 스레드를 잡고 있고 중간에 끊을 수 없다. 그래서 따로 두고, 너무 오래 걸리면 이 스레드를 통째로 끝낸다.
// 디스크 저장소로 만든 적재본이면 질의마다 엔진 프로세스를 띄운다. 이 스레드가 끝나면 돌던 엔진도 끝난다(native-process.mjs의 지킴이). 어느 쪽이든 새 포트를 열지 않는다.
import { parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { explainTriple } from '@axioth/core/inference';
import { filesOf, graphsOf, loadDir, readManifest } from '../loads.mjs';
import { kindOf, openStore } from '../store/graph-store.mjs';

const { dir, id } = workerData;
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#', OWL = 'http://www.w3.org/2002/07/owl#', RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const manifest = await readManifest(dir, id);
const graphs = graphsOf(manifest);
const store = await openStore(kindOf(manifest));
await store.put(id, filesOf(dir, id, manifest));
const rules = manifest.inference?.derived ? JSON.parse(await readFile(join(loadDir(dir, id), 'rules.json'), 'utf8')).rules : [];
const scoped = (scope) => (scope === 'asserted' ? { graphs: graphs.asserted } : {});
const models = new Map();

const ops = {
  async query({ sparql, scope, limit }) {
    // 행 상한은 저장소가 결과를 만드는 동안에 건다(SELECT). 다 만든 뒤에 자르면 그동안 메모리가 든다.
    const r = await store.query(id, sparql, { ...scoped(scope), maxRows: limit });
    if (r.form === 'SELECT') return { form: r.form, variables: r.variables, rows: r.rows.slice(0, limit), truncated: r.truncated ?? r.rows.length > limit };
    if (r.form === 'ASK') return r;
    const lines = r.ntriples.split('\n').filter(Boolean);
    return { form: r.form, ntriples: lines.slice(0, limit).join('\n') + (lines.length ? '\n' : ''), truncated: lines.length > limit };
  },
  explain({ triple }) {
    return explainTriple(rules, triple, {
      ask: async (pattern, scope) => (scope === 'derived' && !graphs.derived ? false : (await store.query(id, `ASK { ${pattern} }`, { graphs: scope === 'derived' ? [graphs.derived] : graphs.asserted })).value),
      select: async (sparql) => (await store.query(id, sparql)).rows,
    });
  },
  /** 모델의 요약: 클래스(라벨, 객체 수)와 속성(종류, 라벨, 정의역, 치역). 한 번 만들어 둔다.
   *  labels: 'model'이면 라벨을 모델 그래프에서만 읽는다(자료의 행이 만든 라벨은 행의 값이다). */
  async model({ labels: from = 'all' } = {}) {
    if (models.has(from)) return models.get(from);
    const select = async (sparql, only) => (await store.query(id, sparql, only ? { graphs: only } : {})).rows;
    const counts = new Map((await select(`SELECT ?c (COUNT(DISTINCT ?x) AS ?n) WHERE { ?x <${RDF}type> ?c FILTER(isIRI(?c)) } GROUP BY ?c`)).map((r) => [r.c.value, Number(r.n.value)]));
    const labels = new Map();
    const labelGraphs = from === 'all' ? undefined : [manifest.model?.graph].filter(Boolean);
    if (!labelGraphs || labelGraphs.length) for (const r of await select(`SELECT ?t ?l WHERE { ?t <${RDFS}label> ?l FILTER(isIRI(?t)) }`, labelGraphs)) if (!labels.has(r.t.value) || r.l['xml:lang'] === 'en') labels.set(r.t.value, r.l.value);
    const declared = await select(`SELECT DISTINCT ?c WHERE { { ?c a <${OWL}Class> } UNION { ?c a <${RDFS}Class> } FILTER(isIRI(?c)) }`);
    const meta = new Set([OWL, RDFS, RDF].flatMap((ns) => ['Class', 'ObjectProperty', 'DatatypeProperty', 'Property', 'TransitiveProperty', 'SymmetricProperty', 'Ontology', 'Restriction', 'NamedIndividual', 'AnnotationProperty', 'FunctionalProperty'].map((n) => ns + n)));
    const classes = [...new Set([...declared.map((r) => r.c.value), ...counts.keys()])].filter((c) => !meta.has(c)).sort()
      .map((iri) => ({ iri, label: labels.get(iri) ?? null, instances: counts.get(iri) ?? 0, declared: declared.some((r) => r.c.value === iri) }));
    const props = new Map();
    for (const r of await select(`SELECT ?p ?k WHERE { VALUES ?k { <${OWL}ObjectProperty> <${OWL}DatatypeProperty> <${RDF}Property> } ?p a ?k FILTER(isIRI(?p)) }`)) {
      const kind = r.k.value === OWL + 'ObjectProperty' ? 'object' : r.k.value === OWL + 'DatatypeProperty' ? 'datatype' : 'property';
      if (!props.has(r.p.value) || kind !== 'property') props.set(r.p.value, { iri: r.p.value, kind, label: labels.get(r.p.value) ?? null, domain: [], range: [] });
    }
    for (const [key, predicate] of [['domain', RDFS + 'domain'], ['range', RDFS + 'range']]) {
      for (const r of await select(`SELECT ?p ?c WHERE { ?p <${predicate}> ?c FILTER(isIRI(?p) && isIRI(?c)) }`)) {
        if (!props.has(r.p.value)) props.set(r.p.value, { iri: r.p.value, kind: 'property', label: labels.get(r.p.value) ?? null, domain: [], range: [] });
        props.get(r.p.value)[key].push(r.c.value);
      }
    }
    // 에이전트가 질의를 스스로 만들 수 있게: 클래스의 상위 클래스(모델에 적힌 것)와, 속성마다 쓰인 사실의 수.
    const supers = new Map();
    for (const r of await select(`SELECT ?c ?d WHERE { ?c <${RDFS}subClassOf> ?d FILTER(isIRI(?c) && isIRI(?d) && ?c != ?d) }`, graphs.asserted)) supers.set(r.c.value, [...(supers.get(r.c.value) ?? []), r.d.value].sort());
    for (const c of classes) if (supers.has(c.iri)) c.subClassOf = supers.get(c.iri);
    const uses = new Map((await select('SELECT ?p (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p')).map((r) => [r.p.value, Number(r.n.value)]));
    for (const x of props.values()) x.uses = uses.get(x.iri) ?? 0;
    const model = { classes, properties: [...props.values()].sort((a, b) => (a.iri < b.iri ? -1 : 1)) };
    models.set(from, model);
    return model;
  },
};

parentPort.on('message', async ({ seq, op, args }) => {
  try {
    parentPort.postMessage({ seq, ok: true, result: await ops[op](args ?? {}) });
  } catch (e) {
    parentPort.postMessage({ seq, ok: false, error: String(e?.message ?? e).split('\n')[0] });
  }
});
parentPort.postMessage({ ready: true });
