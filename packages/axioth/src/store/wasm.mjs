// 내장 WASM Oxigraph로 만든 GraphStore. 설치할 것이 없지만 메모리에만 있다:
// 적재본은 N-Quads 파일로 두고(loads.mjs), 쓸 때마다 그 파일을 다시 읽어 들인다. 적재본마다 Store 하나를 둔다.
// 32비트 WASM의 메모리 한계 안에서만 쓸 수 있다. 큰 데이터는 네이티브 Oxigraph가 맡는다(뒤에 더한다).
import { createReadStream } from 'node:fs';
import oxigraph from 'oxigraph';
import { queryForm } from '@axioth/core/sparql-read';

/** 한 번에 파서에 넘기는 글의 크기(글자). 파일 전체를 문자열 하나로 만들지 않는다. */
const CHUNK = 8 * 1024 * 1024;

/**
 * N-Quads 파일을 줄 경계에서 끊어 가며 넣는다.
 * Oxigraph는 넣을 때마다 빈 노드에 새 이름을 붙인다. 나눠 넣으면 같은 빈 노드가 갈라지므로,
 * 빈 노드가 든 줄은 따로 모아 맨 끝에 한 번에 넣는다(그 줄들이 문자열 하나에 담기지 않을 만큼 많으면 이 저장소로는 넣을 수 없다).
 */
async function loadFile(store, path, size = CHUNK) {
  const options = { format: 'application/n-quads', no_transaction: true };
  const blank = [];
  const flush = (text) => {
    if (!text) return;
    if (!text.includes('_:')) return store.load(text, options);
    // 리터럴 안의 "_:"도 걸리지만, 그 줄이 뒤의 묶음으로 갈 뿐 결과는 같다.
    const plain = [];
    for (const line of text.split('\n')) (line.includes('_:') ? blank : plain).push(line);
    store.load(plain.join('\n'), options);
  };
  let pending = '';
  for await (const chunk of createReadStream(path, { encoding: 'utf8', highWaterMark: Math.min(size, 1024 * 1024) })) {
    pending += chunk;
    if (pending.length < size) continue;
    const cut = pending.lastIndexOf('\n') + 1;
    flush(pending.slice(0, cut));
    pending = pending.slice(cut);
  }
  flush(pending);
  if (blank.length) store.load(blank.join('\n'), options);
}

/** @param {{ chunk?: number }} [options] chunk: 한 번에 파서에 넘기는 글의 크기(시험용) */
export function wasmStore({ chunk } = {}) {
  /** @type {Map<string, InstanceType<typeof oxigraph.Store>>} */
  const loads = new Map();
  const get = (id) => { const s = loads.get(id); if (!s) throw new Error(`적재본 ${id}가 저장소에 없습니다.`); return s; };
  return {
    kind: 'wasm',
    engine: 'oxigraph (wasm)',
    async put(id, files) {
      const store = new oxigraph.Store();
      await loadFile(store, files.data, chunk);
      if (files.model) await loadFile(store, files.model, chunk);
      loads.set(id, store);
    },
    has: (id) => loads.has(id),
    async count(id, graph) {
      const [row] = get(id).query(`SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
      return Number(row.get('n').value);
    },
    async query(id, sparql) {
      const form = queryForm(sparql);
      if (!form) throw new Error('SELECT, ASK, CONSTRUCT, DESCRIBE 질의가 아닙니다.');
      // 이 Store에는 이 적재본의 그래프뿐이라, 이름 그래프의 합집합이 곧 이 적재본 전체다.
      const options = { use_default_graph_as_union: true };
      if (form === 'CONSTRUCT' || form === 'DESCRIBE') return { form, ntriples: get(id).query(sparql, { ...options, results_format: 'application/n-triples' }) };
      const json = JSON.parse(get(id).query(sparql, { ...options, results_format: 'json' }));
      return form === 'ASK' ? { form, value: json.boolean } : { form, variables: json.head.vars, rows: json.results.bindings };
    },
    async remove(id) { loads.delete(id); },
    async close() { loads.clear(); },
  };
}
