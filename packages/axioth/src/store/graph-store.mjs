// GraphStore: 적재본을 넣고, 질의하고, 지우고, 세는 저장소의 약속. 뒤에 어떤 엔진이 있든 명령은 이 약속만 쓴다.
//
//   put(id, files)        적재본 하나를 넣는다. files: { data: N-Quads 파일 경로, model?: N-Quads 파일 경로 }
//   has(id)               그 적재본이 들어 있는가
//   count(id, graph)      그 적재본의 한 그래프에 든 트리플 수(같은 트리플은 한 번만 센다)
//   query(id, sparql)     그 적재본에 읽기 질의. 기본 데이터셋은 그 적재본의 그래프들(data, model)의 합집합이다
//                         → { form: 'SELECT', variables, rows } | { form: 'ASK', value } | { form: 'CONSTRUCT' | 'DESCRIBE', ntriples }
//                         rows는 SPARQL JSON 결과의 bindings 꼴이다: { 변수: { type, value, datatype?, 'xml:lang'? } }
//   remove(id)            적재본을 저장소에서 뺀다
//   close()               저장소를 닫는다
//
// 질의가 읽기 전용인지는 저장소 앞에서 @axioth/core/sparql-read가 본다. 저장소는 갱신을 실행하는 길 자체를 열어 두지 않는다.
// 지금 구현은 내장 WASM Oxigraph 하나다(wasm.mjs). 큰 데이터용 네이티브 Oxigraph는 같은 약속으로 뒤에 더한다.

/** 적재본의 그래프 이름. */
export const dataGraph = (id) => `urn:axioth:load:${id}:data`;
export const modelGraph = (hash) => `urn:axioth:model:${hash}`;

/** @param {'wasm'} [kind] */
export async function openStore(kind = 'wasm') {
  if (kind !== 'wasm') throw new Error(`저장소 종류 ${kind}는 아직 없습니다. 지금은 wasm만 있습니다.`);
  return (await import('./wasm.mjs')).wasmStore();
}
