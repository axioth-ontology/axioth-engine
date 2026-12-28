import type { RulePlan, Derivation } from './derive.mjs';
import type { Term } from '@axioth/core/inference';
import type { Quad } from 'oxigraph';

export type Binding = Record<string, Term>;
export interface AskJSON { boolean: boolean }
export interface SelectJSON { head: { vars: string[] }; results: { bindings: Binding[] } }
export type QueryResult =
  | { form: 'SELECT'; variables: string[]; rows: Binding[]; truncated?: boolean }
  | { form: 'ASK'; value: boolean }
  | { form: 'CONSTRUCT' | 'DESCRIBE'; ntriples: string };
export interface StoreFiles { data: string; model?: string | null; derived?: string | null }
export interface StoreView {
  query(sparql: string): boolean | string | Quad[] | Map<string, { termType: string; value: string }>[];
  dump(): string;
}
export interface GraphStore {
  kind: 'native' | 'wasm';
  engine: string;
  put(id: string, files: StoreFiles, options?: { index?: string | null }): Promise<void>;
  seal(id: string): Promise<void>;
  has(id: string): boolean;
  count(id: string, graph: string): Promise<number>;
  query(id: string, sparql: string, options?: { graphs?: string[]; maxRows?: number }): Promise<QueryResult>;
  derive(id: string, plan: RulePlan & { graphs: { data: string; model: string | null; derived: string } }): Promise<Derivation>;
  view(id: string, options?: { graphs?: string[] }): StoreView | Promise<StoreView>;
  dump(id: string, graph: string, write: (text: string) => void | Promise<void>): Promise<number>;
  remove(id: string): Promise<void>;
  close(): Promise<void>;
}

// GraphStore: 적재본을 넣고, 질의하고, 지우고, 세는 저장소의 약속. 뒤에 어떤 엔진이 있든 명령은 이 약속만 쓴다.
//
//   put(id, files, { index? })  적재본 하나를 넣는다. files: { data, model?, derived? } (N-Quads 파일 경로)
//                         디스크 저장소는 적재본 폴더에 만들어 둔 색인을 연다(없으면 파일로 만든다). index는 새로 만들 때 준다: 폴더면 그 안에 만들어 남기고(만들고 있는 적재본),
//                         null이면 있는 색인을 쓰지 않고 이 파일들만으로 만들어 쓰고 버린다. 내장 저장소는 늘 파일을 읽으므로 보지 않는다
//   seal(id)              새로 만든 색인을 다 만들었다고 표시한다. 표시가 없는 색인은 쓰지 않는다
//   has(id)               그 적재본이 들어 있는가
//   count(id, graph)      그 적재본의 한 그래프에 든 트리플 수(같은 트리플은 한 번만 센다)
//   query(id, sparql, { graphs? })  그 적재본에 읽기 질의. 기본 데이터셋은 그 적재본의 모든 그래프의 합집합이고, graphs를 주면 그 그래프들만이다
//                         → { form: 'SELECT', variables, rows } | { form: 'ASK', value } | { form: 'CONSTRUCT' | 'DESCRIBE', ntriples }
//                         rows는 SPARQL JSON 결과의 bindings 꼴이다: { 변수: { type, value, datatype?, 'xml:lang'? } }
//                         maxRows를 주면 SELECT의 결과를 그 수까지만 만들고(엔진이 일찍 멈춘다) 더 있었는지를 truncated로 알린다
//                         저장소는 질의가 볼 데이터셋을 스스로 정한다: 질의의 FROM, FROM NAMED가 그것을 바꾸지 못하고, GRAPH로도 그 밖의 그래프를 읽지 못한다.
//                         SERVICE는 실행하지 않는다(바깥으로 요청이 나가지 않는다). 이 두 가지는 test/store-contract.test.mjs가 지킨다
//   derive(id, plan)      컴파일된 추론 규칙(@axioth/core/inference)을 실행해 파생 사실을 파생 그래프에만 쓴다 → { derived, rounds, capped, seconds, perRule }
//                         저장소를 바꾸는 길은 이것 하나다. 규칙은 우리가 모델에서 만든 것만 받고, 질의의 길로는 갱신이 들어오지 않는다
//   view(id, { graphs? }) 그 적재본을 읽기만 하는 창 { query(sparql), dump() }. await로 받되, 받은 창은 기다리지 않고 답한다(CQ 실행이 브라우저의 저장소처럼 쓴다).
//                         기본 데이터셋은 query와 같다. 디스크 저장소는 다른 스레드에서 엔진을 돌리는 동안 부른 스레드를 세운다. 오래 떠 있는 프로세스의 주 스레드에서는 쓰지 않는다
//   dump(id, graph, write) 그래프 하나의 사실을 N-Quads 글로 넘긴다(파생 사실을 파일로 내려 쓸 때)
//   remove(id)            적재본을 저장소에서 뺀다
//   close()               저장소를 닫는다
//
// 질의가 읽기 전용인지는 저장소 앞에서 @axioth/core/sparql-read가 본다. 저장소는 갱신을 실행하는 길 자체를 열어 두지 않는다.
// 구현은 둘이다. 같은 자료와 같은 질의에 같은 답을 낸다(차례를 정하지 않은 행의 차례는 다를 수 있다).
//   wasm     내장 Oxigraph(wasm.mjs). 기본. 설치할 것이 없고, 메모리에만 있어 쓸 때마다 파일을 읽는다
//   native   디스크 저장소(native.mjs). `axioth store install`로 설치한 네이티브 Oxigraph가 적재본마다 디스크 색인을 읽는다
// 무엇으로 만들지는 적재할 때 사람이 고르고(--store, axioth store use), 읽을 때는 그 적재본을 만든 저장소를 쓴다(manifest의 store).
import { readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson } from '../config.mjs';

// Mapped graphs are already represented in the load union. Reading both in
// the default dataset multiplies solutions on engines with bag semantics.
// Explicit scopes without the union still read only the requested graphs.
export const defaultGraphs = (graphs: string[]) => graphs.some(g => /^urn:axioth:load:[^:]+:data$/.test(g))
  ? graphs.filter(g => g.startsWith('urn:axioth:')) : graphs;

/** 적재본의 그래프 이름. */
export const dataGraph = (id: string) => `urn:axioth:load:${id}:data`;
export const modelGraph = (hash: string) => `urn:axioth:model:${hash}`;
export const derivedGraph = (id: string) => `urn:axioth:load:${id}:derived`;
/** SHACL 검증에만 쓰는 임시 그래프: 계층 규칙만으로 얻은 사실. 파일로 남기지 않는다. */
export const shaclGraph = (id: string) => `urn:axioth:load:${id}:shacl`;

export const KINDS = ['wasm', 'native'];

/** paramscratch: 디스크 저장소가 잠깐 쓰는 폴더의 이름에 넣을 말. 이 저장소를 닫지 못하고 끝낼 수 있는 쪽이 정해 두고 dropScratch로 치운다 */
export async function openStore(kind = 'wasm', { scratch }: { scratch?: string } = {}): Promise<GraphStore> {
  if (kind === 'wasm') return (await import('./wasm.mjs')).wasmStore();
  if (kind === 'native') return (await import('./native.mjs')).nativeStore({ tag: scratch });
  throw new Error(`저장소의 종류는 ${KINDS.join('이나 ')}입니다: ${kind}`);
}

/** 그 말로 만든 폴더를 치운다. @param dir 적재본 보관 폴더 @param scratch */
export async function dropScratch(dir: string, scratch: string) {
  const loads = join(dir, 'loads');
  for (const name of await readdir(loads).catch(() => [])) if (name.startsWith(`.scratch-${process.pid}-${scratch}-`)) await rm(join(loads, name), { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}

/** 이 적재본을 만든 저장소의 종류. */
export const kindOf = (manifest: { store?: string } | null | undefined) => (/\(native\)$/.test(manifest?.store ?? '') ? 'native' : 'wasm');

const CHOICE = 'store.json';
/** 이 프로젝트의 새 적재본을 만들 저장소(axioth store use). 이 컴퓨터의 자료 폴더에 적는다: 실행 파일은 컴퓨터마다 따로 설치하므로 팀이 나누는 설정이 아니다. */
export async function storeChoice(dir: string): Promise<string | null> {
  const kind = (await readJson<{ use?: string }>(join(dir, CHOICE)).catch(() => null))?.use;
  return kind && KINDS.includes(kind) ? kind : null;
}
export async function setStoreChoice(dir: string, use: string) {
  const tmp = join(dir, `${CHOICE}.${process.pid}.tmp`);
  await writeFile(tmp, JSON.stringify({ use }, null, 2) + '\n');
  await rename(tmp, join(dir, CHOICE));
}
/** 새 적재본에 쓸 저장소: 명령에 적은 것, 이 프로젝트에 정해 둔 것, 그다음은 fallback. */
export async function chooseStore(dir: string, given?: string, fallback = 'wasm') {
  if (given !== undefined && !KINDS.includes(given)) throw new Error(`--store는 ${KINDS.join('이나 ')}입니다.`);
  return given ?? await storeChoice(dir) ?? fallback;
}

/**
 * 내장 저장소로 이만큼을 넘는 사실(원본과 파생)을 담으면 디스크 저장소를 알려 준다. 실측에서 정한 수다(docs/adr/0036): 이 크기부터 질의 하나마다 다시 읽는 데 몇 초와 메모리 1GB 가까이가 든다.
 */
export const LARGE = 1_000_000;
/** 큰 적재를 만났을 때의 한 줄. 스스로 바꾸거나 내려받지 않는다. @param command 디스크 저장소로 만드는 명령 */
export async function largeHint(kind: string, facts: number, command: string) {
  if (kind !== 'wasm' || facts < LARGE) return null;
  const { engineState } = await import('./engine.mjs');
  const installed = await engineState().then((s) => s.state === 'ok', () => false);
  return `사실이 ${facts.toLocaleString('en')}개라 내장 저장소로는 질의할 때마다 모두 다시 읽습니다. 디스크 저장소를 쓰려면: ${installed ? '' : 'axioth store install && '}${command}`;
}
