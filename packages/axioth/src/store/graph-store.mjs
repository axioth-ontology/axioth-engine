// GraphStore: 적재본을 넣고, 질의하고, 지우고, 세는 저장소의 약속. 뒤에 어떤 엔진이 있든 명령은 이 약속만 쓴다.
//
//   put(id, files)        적재본 하나를 넣는다. files: { data, model?, derived? } (N-Quads 파일 경로)
//   has(id)               그 적재본이 들어 있는가
//   count(id, graph)      그 적재본의 한 그래프에 든 트리플 수(같은 트리플은 한 번만 센다)
//   query(id, sparql, { graphs? })  그 적재본에 읽기 질의. 기본 데이터셋은 그 적재본의 모든 그래프의 합집합이고, graphs를 주면 그 그래프들만이다
//                         → { form: 'SELECT', variables, rows } | { form: 'ASK', value } | { form: 'CONSTRUCT' | 'DESCRIBE', ntriples }
//                         rows는 SPARQL JSON 결과의 bindings 꼴이다: { 변수: { type, value, datatype?, 'xml:lang'? } }
//                         maxRows를 주면 SELECT의 결과를 그 수까지만 만들고(엔진이 일찍 멈춘다) 더 있었는지를 truncated로 알린다
//                         저장소는 질의가 볼 데이터셋을 스스로 정한다: 질의의 FROM, FROM NAMED가 그것을 바꾸지 못하고, GRAPH로도 그 밖의 그래프를 읽지 못한다.
//                         SERVICE는 실행하지 않는다(바깥으로 요청이 나가지 않는다). 새 엔진을 붙일 때 이 두 가지는 test/store-contract.test.mjs가 지킨다
//   derive(id, plan)      컴파일된 추론 규칙(@axioth/core/inference)을 실행해 파생 사실을 파생 그래프에만 쓴다 → { derived, rounds, capped, seconds, perRule }
//                         저장소를 바꾸는 길은 이것 하나다. 규칙은 우리가 모델에서 만든 것만 받고, 질의의 길로는 갱신이 들어오지 않는다
//   view(id, { graphs? }) 그 적재본을 읽기만 하는 창 { query(sparql), dump() }. 기다리지 않고 답한다(CQ 실행이 브라우저의 저장소처럼 쓴다).
//                         기본 데이터셋은 query와 같다. 저장소가 같은 프로세스 안에 있을 때만 줄 수 있는 것이라, 바깥 엔진을 붙일 때는 CQ 실행 쪽을 기다리는 꼴로 바꿔야 한다
//   dump(id, graph, write) 그래프 하나의 사실을 N-Quads 글로 넘긴다(파생 사실을 파일로 내려 쓸 때)
//   remove(id)            적재본을 저장소에서 뺀다
//   close()               저장소를 닫는다
//
// 질의가 읽기 전용인지는 저장소 앞에서 @axioth/core/sparql-read가 본다. 저장소는 갱신을 실행하는 길 자체를 열어 두지 않는다.
// 지금 구현은 내장 WASM Oxigraph 하나다(wasm.mjs). 큰 데이터용 네이티브 Oxigraph는 같은 약속으로 뒤에 더한다.

/** 적재본의 그래프 이름. */
export const dataGraph = (id) => `urn:axioth:load:${id}:data`;
export const modelGraph = (hash) => `urn:axioth:model:${hash}`;
export const derivedGraph = (id) => `urn:axioth:load:${id}:derived`;
/** SHACL 검증에만 쓰는 임시 그래프: 계층 규칙만으로 얻은 사실. 파일로 남기지 않는다. */
export const shaclGraph = (id) => `urn:axioth:load:${id}:shacl`;

/** @param {'wasm'} [kind] */
export async function openStore(kind = 'wasm') {
  if (kind !== 'wasm') throw new Error(`저장소 종류 ${kind}는 아직 없습니다. 지금은 wasm만 있습니다.`);
  return (await import('./wasm.mjs')).wasmStore();
}
