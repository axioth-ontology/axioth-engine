import { defaultGraphs } from './graph-store.mjs';
import type { Store } from 'oxigraph';
import type { Term } from '@rdfjs/types';
import type { GraphStore, StoreView, SelectJSON, AskJSON } from './graph-store.mjs';
interface WasmStore extends GraphStore {
  kind: 'wasm';
  view(id: string, options?: { graphs?: string[] }): StoreView;
}

// 내장 WASM Oxigraph로 만든 GraphStore. 설치할 것이 없지만 메모리에만 있다:
// 적재본은 N-Quads 파일로 두고(loads.mjs), 쓸 때마다 그 파일을 다시 읽어 들인다. 적재본마다 Store 하나를 둔다.
// 32비트 WASM의 메모리 한계 안에서만 쓸 수 있다. 큰 데이터는 디스크 저장소가 맡는다(native.mjs).
import { createReadStream } from 'node:fs';
import { Parser } from 'n3';
import oxigraph from 'oxigraph';
import { ruleAsk, ruleUpdate } from '@axioth/core/inference';
import { cappedSelect, queryForm } from '@axioth/core/sparql-read';
import { runRules } from './derive.mjs';

/** 한 번에 파서에 넘기는 글의 크기(글자). 파일 전체를 문자열 하나로 만들지 않는다. */
const CHUNK = 8 * 1024 * 1024;
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';

/**
 * N-Quads 파일을 줄 경계에서 끊어 가며 넣는다.
 * Oxigraph는 글로 넣을 때마다 빈 노드에 새 이름을 붙인다. 그대로 두면 나눠 넣은 조각 사이에서, 그리고 원본 파일과 파생 파일 사이에서
 * 같은 빈 노드가 갈라진다. 그래서 빈 노드가 든 줄은 따로 읽어 이름을 지킨 채 하나씩 넣는다(add는 준 이름을 그대로 쓴다).
 * 파일에 적힌 이름이 곧 저장소 안의 이름이므로, 파생 사실을 내려 쓴 파일을 다시 읽어도 원본의 빈 노드와 이어진다.
 */
async function loadFile(store: Store, path: string, size = CHUNK) {
  const options = { format: 'application/n-quads', no_transaction: true };
  const resource = (t: Term) => t.termType === 'NamedNode' ? oxigraph.namedNode(t.value) : oxigraph.blankNode(t.value);
  const node = (t: Term) => t.termType !== 'Literal' ? resource(t)
    : t.language ? oxigraph.literal(t.value, t.language) : oxigraph.literal(t.value, oxigraph.namedNode(t.datatype?.value ?? XSD_STRING));
  const named = (lines: string[]) => {
    // 빈 노드의 이름을 바꾸지 않고 읽는다.
    for (const q of new Parser({ format: 'N-Quads', blankNodePrefix: '' }).parse(lines.join('\n'))) store.add(oxigraph.quad(resource(q.subject), oxigraph.namedNode(q.predicate.value), node(q.object), q.graph.termType === 'DefaultGraph' ? oxigraph.defaultGraph() : resource(q.graph)));
  };
  const flush = (text: string) => {
    if (!text) return;
    if (!text.includes('_:')) return store.load(text, options);
    // 리터럴 안의 "_:"도 걸리지만, 그 줄이 하나씩 넣는 쪽으로 갈 뿐 결과는 같다.
    const plain: string[] = [], blank: string[] = [];
    for (const line of text.split('\n')) (line.includes('_:') ? blank : plain).push(line);
    store.load(plain.join('\n'), options);
    named(blank);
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
}

/** WASM의 메모리가 바닥나면 엔진이 뜻 모를 말(unreachable)로 멈춘다. 무슨 일인지와 할 수 있는 일을 말해 준다. */
function outOfMemory(e: unknown) {
  if (!(e instanceof WebAssembly.RuntimeError) && !/^unreachable$|out of memory|memory access out of bounds|Invalid string length|Array buffer allocation failed/i.test(String(e instanceof Error ? e.message : e))) return e;
  return new Error('내장 저장소의 메모리 한계(32비트 WASM, 4GB)를 넘었습니다. 자료를 줄이거나(--only, --limit-rows), 추론의 범위를 줄이세요(--inference rdfs 또는 none, 설정의 inference.exclude와 maxDerived), 디스크 저장소를 쓰세요: axioth store install 뒤에 axioth load --store native.');
}
function guarded(store: WasmStore): WasmStore {
  const guard = <A extends unknown[], R>(f: (...args: A) => Promise<R>) => async (...args: A) => {
    try { return await f(...args); } catch (e) { throw outOfMemory(e); }
  };
  return {
    ...store, put: guard(store.put), count: guard(store.count), query: guard(store.query),
    derive: guard(store.derive), dump: guard(store.dump), seal: guard(store.seal),
    remove: guard(store.remove), close: guard(store.close),
  };
}

function serialized(result: ReturnType<Store['query']>) {
  if (typeof result !== 'string') throw new Error('질의 결과가 문자열이 아닙니다.');
  return result;
}

function column(store: Store, query: string, key: string) {
  const rows = store.query(query);
  if (!Array.isArray(rows)) throw new Error('SELECT 결과가 아닙니다.');
  return rows.map((row) => {
    const term = row instanceof Map && row.get(key);
    if (!term) throw new Error(`질의 결과에 ${key} 열이 없습니다.`);
    return term.value;
  });
}

/**
 * 질의가 볼 데이터셋을 저장소 쪽에서 못박는다: 기본 그래프는 graphs의 합(안 주면 이 적재본의 모든 그래프의 합)이고, GRAPH로 이름을 불러 읽을 수 있는 것도 그 그래프들뿐이다.
 * 엔진은 이 옵션을 질의의 FROM, FROM NAMED보다 앞세운다. 그래서 질의 글이 무엇이든 정한 범위 밖의 그래프는 읽히지 않는다(읽기 전용 글 검사가 놓쳐도).
 * SERVICE는 이 엔진에 처리기가 없어 실행되지 않는다(오류로 끝나거나, SILENT면 빈 결과). 네트워크로 나가는 길이 없다.
 */
/** 질의가 내는 열의 차례를 물어볼 빈 저장소. */
const EMPTY = new oxigraph.Store();
const graphNames = new WeakMap<Store, string[]>(); // Store → 그 안의 그래프 이름들(한 번 세어 둔다. 파생 그래프가 생기면 다시 센다)
function dataset(store: Store, graphs?: string[]) {
  if (!graphs && !graphNames.has(store)) graphNames.set(store, column(store, 'SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }', 'g'));
  const names = graphs ?? graphNames.get(store) ?? [];
  const nodes = names.map((g) => oxigraph.namedNode(g));
  return { default_graph: defaultGraphs(names).map(g => oxigraph.namedNode(g)), named_graphs: nodes };
}

/** paramchunk: 한 번에 파서에 넘기는 글의 크기(시험용) */
export function wasmStore(options: { chunk?: number } = {}) {
  return guarded(rawStore(options));
}

function rawStore({ chunk }: { chunk?: number } = {}): WasmStore {
  const loads = new Map<string, Store>();
  const get = (id: string) => { const s = loads.get(id); if (!s) throw new Error(`적재본 ${id}가 저장소에 없습니다.`); return s; };
  const countOf = (store: Store, graph: string) => Number(column(store, `SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${graph}> { ?s ?p ?o } }`, 'n')[0]);
  return {
    kind: 'wasm',
    engine: 'oxigraph (wasm)',
    async put(id, files) {
      const store = new oxigraph.Store();
      for (const file of [files.data, files.model, files.derived]) if (file) await loadFile(store, file, chunk);
      loads.set(id, store);
    },
    has: (id) => loads.has(id),
    async count(id, graph) { return countOf(get(id), graph); },
    async query(id, sparql, { graphs, maxRows } = {}) {
      const form = queryForm(sparql);
      if (form !== 'SELECT' && form !== 'ASK' && form !== 'CONSTRUCT' && form !== 'DESCRIBE') throw new Error('SELECT, ASK, CONSTRUCT, DESCRIBE 질의가 아닙니다.');
      const options = dataset(get(id), graphs);
      if (maxRows && form === 'SELECT') {
        // 행 상한을 엔진 안에서 건다: 상한보다 하나 더까지만 만들게 감싸서 실행한다. 열의 차례는 빈 저장소에 원래 질의를 물어 얻는다.
        // 감싼 질의가 문법에 맞지 않으면(감쌀 수 없는 꼴이면) 아래에서 원래 질의를 그대로 실행한다.
        try {
          const header: SelectJSON = JSON.parse(serialized(EMPTY.query(sparql, { results_format: 'json' })));
          const variables = header.head.vars;
          const wrapped = cappedSelect(sparql, maxRows + 1, variables);
          if (wrapped) {
            const json: SelectJSON = JSON.parse(serialized(get(id).query(wrapped, { ...options, results_format: 'json' })));
            const rows = json.results.bindings;
            return { form, variables, rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
          }
        } catch (e) {
          if (!/^error at \d+:\d+/.test(String(e instanceof Error ? e.message : e))) throw e;
        }
      }
      if (form === 'CONSTRUCT' || form === 'DESCRIBE') return { form, ntriples: serialized(get(id).query(sparql, { ...options, results_format: 'application/n-triples' })) };
      const text = serialized(get(id).query(sparql, { ...options, results_format: 'json' }));
      if (form === 'ASK') {
        const json: AskJSON = JSON.parse(text);
        return { form, value: json.boolean };
      }
      const json: SelectJSON = JSON.parse(text);
      return { form, variables: json.head.vars, rows: json.results.bindings };
    },
    /** 규칙을 실행해 파생 사실을 파생 그래프에 쓴다. 원본과 모델 그래프는 읽기만 한다. 차례와 상한은 derive.mjs에 있다. */
    async derive(id, { rules, loop, graphs, limits }) {
      const store = get(id);
      const sources = [graphs.data, graphs.model, graphs.derived].filter((g): g is string => Boolean(g));
      const union = { default_graph: sources.map((g) => oxigraph.namedNode(g)) };
      const result = await runRules({ rules, loop, limits }, {
        more: (rule) => Boolean(store.query(ruleAsk(rule), union)),
        apply(rule, room) {
          const before = store.size;
          store.update(ruleUpdate(rule, { derived: graphs.derived, sources, limit: room }));
          return store.size - before;
        },
      });
      graphNames.delete(store);
      return result;
    },
    /**
     * 적재본을 읽기만 하는 창. 기다리지 않고 답하는 질의가 필요한 곳(CQ 실행: @axioth/core/cq/run.mjs)이 브라우저의 Oxigraph Store처럼 쓴다.
     * 기본 그래프는 graphs의 합이고, 안 주면 이 적재본의 모든 그래프의 합이다. graphs를 주면 그 밖의 그래프는 GRAPH로도 읽히지 않는다. 갱신하는 길은 없다.
     */
    view(id, { graphs } = {}) {
      const store = get(id);
      // 볼 그래프는 query와 같은 방식으로 저장소가 못박는다(dataset).
      const options = dataset(store, graphs);
      const safely = <T,>(f: () => T) => { try { return f(); } catch (e) { throw outOfMemory(e); } };
      return {
        query: (sparql) => safely(() => store.query(sparql, options)),
        /** 이 창이 보는 사실 전부를 N-Triples 글로(SHACL 검증기에 넘길 때). 큰 적재본에서는 메모리를 많이 쓴다. */
        dump: () => safely(() => serialized(store.query('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', { ...options, results_format: 'application/n-triples' }))),
      };
    },
    /**
     * 그래프 하나의 사실을 N-Quads 글로 넘긴다(write에 여러 번). 술어마다 나눠 내어 큰 그래프도 문자열 하나에 담지 않는다.
     * 빈 노드는 저장소 안의 이름으로 나온다: 이 저장소는 파일에 적힌 이름을 지키므로 원본 파일의 이름과 같다.
     */
    async dump(id, graph, write) {
      const store = get(id);
      const predicates = column(store, `SELECT DISTINCT ?p WHERE { GRAPH <${graph}> { ?s ?p ?o } }`, 'p').sort();
      let lines = 0;
      for (const p of predicates) {
        const text = serialized(store.query(`CONSTRUCT { ?s <${p}> ?o } WHERE { GRAPH <${graph}> { ?s <${p}> ?o } }`, { results_format: 'application/n-triples' }));
        // N-Triples의 줄 끝(" .")에 그래프를 끼워 N-Quads로. 리터럴 안의 줄바꿈은 이스케이프되어 있어 줄 끝은 이것뿐이다.
        const quads = text.replace(/ \.\n/g, ` <${graph}> .\n`);
        lines += text.length ? text.split('\n').length - 1 : 0;
        await write(quads);
      }
      return lines;
    },
    /** 메모리에만 있어 마무리할 것이 없다. */
    async seal() {},
    async remove(id) { loads.delete(id); },
    async close() { loads.clear(); },
  };
}
