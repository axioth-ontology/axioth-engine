# @axioth/core

`axioth` 명령줄 도구와 Axioth 사이트가 함께 쓰는 순수 로직이다. 파일을 읽거나 네트워크를 쓰지 않고(아래 `public-terms` 하나만 예외), 브라우저와 Node 양쪽에서 돈다.

| 가져오는 경로 | 내용 |
| --- | --- |
| `@axioth/core/ddl` | SQL DDL(`CREATE TABLE`, 외래 키, `COMMENT ON`)과 `INSERT` 문 파서 |
| `@axioth/core/draft` | 스키마에서 온톨로지 초안, R2RML 매핑, 예시 RDF, 기본 테스트 질의 만들기 |
| `@axioth/core/cq/*` | 질문 보드: 질문 × 용어 분석(`analyze.mjs`), 온톨로지·제약·데이터 읽기(`ontology.mjs`), 질의에서 용어 뽑기(`sparql-terms.mjs`), 범위 검사(`scope.mjs`), 보고서(`report.mjs`), 두 시점 비교(`compare.mjs`), 보드 문서와 화면(`board-html.mjs`, `board-client.js`, `board.css`, `board-tokens.css`) |
| `@axioth/core/cq/public-terms.mjs` | 같은 이름의 공개 온톨로지 용어 찾기. 부를 때만 Axioth 공개 API에 용어 이름을 보낸다 |
| `@axioth/core/db-schema` | 데이터베이스에서 읽은 스키마를 위 파서가 읽는 DDL로 내기(`schemaDdl`), 한도 세기(`schemaProblems`), 표본 행을 `INSERT` 문으로 내기(`rowsInsert`) |
| `@axioth/core/file-kinds` | 프로젝트 파일의 종류(`kindOf`)와 올리기가 받는 파일(`isModelFile`, `readable`) |

아직 npm에 올리지 않았다. 이 저장소 안에서는 pnpm 워크스페이스로 잇는다(`"@axioth/core": "workspace:*"`).

## 원본 그대로 쓴다

빌드 단계가 없다. `cq/`와 `file-kinds`는 JSDoc을 단 ESM(`.mjs`, `.js`)이고 `ddl`, `draft`는 TypeScript다.

- 사이트(Next.js)는 원본을 그대로 묶는다.
- Node는 `.mjs`를 바로 불러온다. `ddl`, `draft`는 타입 제거 실행(Node 22.18 이상의 기본 동작)으로 불러올 수 있다. 변환이 필요한 문법(enum, 데코레이터)은 쓰지 않는다.

npm에 올릴 때는 TypeScript 파일을 JavaScript로 내보내는 빌드를 더해야 한다.

## 테스트

```bash
pnpm run test:cli
```

질문 보드 계산의 테스트는 도서관 예제와 함께 `packages/axioth/test/cq.test.mjs`에 있다.
