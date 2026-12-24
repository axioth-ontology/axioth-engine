# @axioth/core

`axioth` 명령줄 도구와 [Axioth Hub](https://github.com/KIMROTTI/axioth-ontology-hub) 사이트, Axioth Workspace가 함께 쓰는 순수 로직이다. 파일을 읽거나 네트워크를 쓰지 않고(아래 `public-terms` 하나만 예외), 브라우저와 Node 양쪽에서 돈다.

| 가져오는 경로 | 내용 |
| --- | --- |
| `@axioth/core/content-hash` | 모델·매핑 파일의 내용 해시(`contentHash`): 만든 날짜와 줄바꿈만 다른 파일을 같다고 본다. `axioth load`가 적재본에 적고, 페이지가 프로젝트의 지금 파일로 같은 값을 만들어 견준다. 규칙은 [axioth README의 "무엇으로 만든 적재본인가"](../axioth/README.md#무엇으로-만든-적재본인가)에 있다 |
| `@axioth/core/ddl` | SQL DDL(`CREATE TABLE`, 외래 키, `COMMENT ON`)과 `INSERT` 문 파서 |
| `@axioth/core/draft` | 스키마에서 온톨로지 초안, R2RML 매핑, 예시 RDF, 기본 테스트 질의 만들기 |
| `@axioth/core/cq/*` | 질문 보드: 질문 × 용어 분석(`analyze.mjs`), 온톨로지·제약·데이터 읽기(`ontology.mjs`), 질의에서 용어 뽑기(`sparql-terms.mjs`), 범위 검사(`scope.mjs`), 보고서(`report.mjs`), 두 시점 비교(`compare.mjs`), 보드 문서와 화면(`board-html.mjs`, `board-client.js`, `board.css`, `board-tokens.css`) |
| `@axioth/core/cq/run.mjs` | 역량 질문의 실행과 판정: 입력값 묶기(`bindQuery`), 실행(`execute`), 기대한 답과 견주기(`judge`), 셰이프의 위반 질의(`shapeQueries`), SHACL Core(`coreShacl`), 질문 목록 전체 실행(`runAll`), 판정 보고서(`report`), 추론에 기대는 질문(`inferenceDependent`). Oxigraph Store처럼 생긴 저장소를 받는다. Workspace의 실행 탭과 `axioth cq run`이 같이 쓴다 |
| `@axioth/core/cq/verdict.mjs` | 질문 목록(manifest)과 판정 보고서의 형식: 읽고 쓰기, 판정의 기준(`withBasis`, `changedSince`, `inputBasis`), 질문의 상태(`stateOf`, `verdictOf`) |
| `@axioth/core/cq/public-terms.mjs` | 같은 이름의 공개 온톨로지 용어 찾기. 부를 때만 Axioth 공개 API에 용어 이름을 보낸다 |
| `@axioth/core/db-schema` | 데이터베이스에서 읽은 스키마를 위 파서가 읽는 DDL로 내기(`schemaDdl`), 한도 세기(`schemaProblems`), 표본 행을 `INSERT` 문으로 내기(`rowsInsert`) |
| `@axioth/core/r2rml-plan` | R2RML 실행 계획: 매핑 문서를 읽고 검사해(`readR2rml`) 실행할 SQL과 "행 → 쿼드" 함수로 바꾼다(`planR2rml`). 데이터베이스에 접속하지 않는다 |
| `@axioth/core/r2rml-values` | SQL 값 → RDF 용어: 자연 매핑과 XSD 정규형(`naturalLexical`), IRI 안전 변환(`iriSafe`), N-Quads 한 줄 쓰기(`quadLine`) |
| `@axioth/core/r2rml` | R2RML 매핑과 코드 표를 화면에 보이려고 읽기(`readMapping`, `readCodes`, `readSources`). 사람이 볼 요약이고, 실행에는 위의 `r2rml-plan`을 쓴다 |
| `@axioth/core/inference` | 추론 규칙 컴파일러: 모델 파일과 `rules.json`에서 공리를 읽고(`readAxioms`), 계층을 닫아 공리마다의 규칙으로 바꾸고(`compileRules`), SPARQL 갱신으로 쓴다(`ruleUpdate`). 사실 하나의 근거를 한 단계 되짚는 `explainTriple`도 여기 있다 |
| `@axioth/core/sparql-read` | 읽기 전용 SPARQL 검사: 질의가 읽기만 하는지 글에서 가려낸다(`checkQuery`, `bare`). 바꾸는 질의와 바깥을 읽는 질의(SERVICE, FROM)를 거른다 |
| `@axioth/core/pairing` | 페이지가 이 컴퓨터의 `axioth serve`와 짝짓는 함수(`pairWithLocal`). 포트 번호 하나로 주소를 정해 요청과 증명에 같이 쓰고, 열쇠를 만드는 계산은 버전에 묶인 상수이며, 서버의 증명이 맞아야만 토큰을 돌려준다. 브라우저와 Node에서 돈다(WebCrypto, fetch). AI 연결을 30일 기억하는 함수도 여기 있다(`reconnectLocal`, `rememberedLocal`, `forgetLocal`. 토큰은 저장하지 않는다) |
| `@axioth/core/snapshot` | 데이터 스냅샷(`axioth.snapshot/1`)의 경로와 한도, manifest 검사(`checkManifest`), 프로젝트의 파일이 manifest와 맞는지(`checkParts`), 스냅샷의 경로인지(`isSnapshotPath`). `axioth publish`가 만들고 Workspace와 Studio가 읽는다 |
| `@axioth/core/file-kinds` | 프로젝트 파일의 종류(`kindOf`)와 올리기가 받는 파일(`isModelFile`, `readable`) |

아직 npm에 올리지 않았다. 이 저장소 안에서는 pnpm 워크스페이스로 잇는다(`"@axioth/core": "workspace:*"`). 밖에서는 이 저장소의 커밋 하나에 고정해 가져다 쓴다.

## 원본 그대로 쓴다

빌드 단계가 없다. `cq/`와 `file-kinds`는 JSDoc을 단 ESM(`.mjs`, `.js`)이고 `ddl`, `draft`는 TypeScript다.

- 사이트(Next.js)는 원본을 그대로 묶는다.
- Node는 `.mjs`를 바로 불러온다. `ddl`, `draft`는 타입 제거 실행(Node 22.18 이상의 기본 동작)으로 불러올 수 있다. 변환이 필요한 문법(enum, 데코레이터)은 쓰지 않는다.

npm에 올릴 때는 TypeScript 파일을 JavaScript로 내보내는 빌드를 더해야 한다.

## 테스트

```bash
pnpm test
```

질문 보드 계산의 테스트는 도서관 예제와 함께 `packages/axioth/test/cq.test.mjs`에 있다.
