# axioth

Axioth의 명령줄 도구다. 세 가지 일을 한다.

| 명령 | 하는 일 | 네트워크 |
| --- | --- | --- |
| `axioth cq` | 질문 보드: 역량 질문, 질의, 온톨로지를 읽어 답할 수 있는 질문과 아직 없는 개념을 알려 준다 | 쓰지 않는다(`--public`을 줬을 때만) |
| `axioth db add`, `test`, `schema`, `sample` | 내 PostgreSQL에 읽기 전용으로 붙어 테이블, 열, 키, 주석과 표본 행을 읽는다 | 내 DB에만 접속한다. Axioth로는 아무것도 보내지 않는다 |
| `axioth connect`, `login`, `link`, `push`, `status`, `open`, `review`, `files`, `version` | 저장소의 모델 파일을 Axioth Workspace 프로젝트에 올리고 검토 결과를 읽는다 | Workspace의 `/api/v1`만 호출한다 |

`axioth --help`가 전체 명령을, `axioth cq --help`와 `axioth db --help`가 각 명령의 옵션을 보여 준다. Node.js 22 이상이 필요하다.

아직 npm에 올리지 않았다. 이 저장소에서 실행한다.

```bash
pnpm install
node packages/axioth/bin/axioth.mjs --help
```

계산과 판정(질문 보드의 분석, 파일 종류 판별)은 [`@axioth/core`](../core/README.md)에 있고, 이 패키지는 파일을 읽고 명령을 받는 일만 한다. 사이트의 질문 보드 화면도 같은 `@axioth/core`를 쓴다.

## Workspace 명령

```bash
axioth connect https://workspace.axioth.com   # 로그인하고 프로젝트를 고른 뒤 올릴 파일 목록만 보여 준다
axioth push                                   # 새 파일과 바뀐 파일을 올린다
axioth status                                 # 로그인, 연결된 프로젝트, 올릴 것
```

쓰는 법은 [Workspace CLI 문서](https://www.axioth.com/ko/docs/workspace-cli)에 있다. 이 명령들은 Workspace 앱이 `workspace.axioth.com/sdk/axioth-workspace.mjs`로 내려 주던 CLI를 옮겨 온 것이고, 명령, 옵션, 저장 파일이 같다.

- 로그인: `axioth login`은 이 컴퓨터에서 토큰을 만들고 그 SHA-256 다이제스트만 승인 화면으로 보낸다. 토큰은 브라우저 주소에 실리지 않는다.
- 저장 위치: 토큰은 `$AXIOTH_CONFIG_DIR`, 없으면 `$XDG_CONFIG_HOME/axioth`, 없으면 `~/.config/axioth`의 `credentials.json`(권한 0600)에 둔다. 폴더와 프로젝트의 연결은 저장소의 `.axioth/project*.json`에 두며 비밀값이 없다.
- 올리는 파일: 모델 파일(RDF, SPARQL, `manifest.json`, `rules.json`, 판정 보고서)만 올린다. 판단은 `@axioth/core/file-kinds`가 한다.
- 종료 코드: Workspace 명령은 실패하면 2, `axioth cq`는 오류가 있으면 1로 끝난다.

서비스 코드에서 쓰는 클라이언트도 같은 패키지에 있다.

```js
import { sync } from 'axioth';
sync('./ontology'); // AXIOTH_DSN이 있을 때만 올린다. 실패해도 서비스를 멈추지 않는다
```

## axioth db: 내 PostgreSQL 읽기

```bash
axioth db add main                    # 호스트, DB, 사용자, 비밀번호를 묻고 접속해 본 뒤 저장한다
axioth db test                        # 읽기 전용인지, 이 역할이 무엇을 할 수 있는지
axioth db schema --out schema.sql     # 테이블, 열, 키, 주석을 DDL로
axioth db schema --json               # 같은 내용을 JSON으로(타입 원래 이름, 추정 행 수 포함)
axioth db sample book -n 20 --mask email
```

`schema`가 내는 DDL은 `CREATE TABLE`과 `COMMENT ON`이고, `@axioth/core/ddl`의 파서와 Workspace의 표 구조 화면이 그대로 읽는다. 빈 PostgreSQL에서 실행할 수도 있다(기본값, 색인, 값 목록이 아닌 CHECK, enum이 아닌 사용자 정의 타입은 내지 않는다). `sample --insert`는 표본 행을 같은 파서가 읽는 `INSERT` 문으로 낸다.

### 접속 정보

- 연결은 이 컴퓨터의 설정 폴더에 `connections.json`(권한 0600)으로 저장한다. 위치는 로그인 토큰과 같다. Workspace와 프로젝트 파일에는 들어가지 않는다.
- 비밀번호를 저장하지 않으려면 `--no-save-password`로 더하고 쓸 때 `PGPASSWORD`를 준다. `db add`가 `PGPASSWORD`에서 읽은 비밀번호는 저장하지 않는다. 드라이버(`pg`)는 `~/.pgpass`도 읽는다.
- 저장 없이 쓰려면 `AXIOTH_PG_URL=postgres://사용자:비밀번호@호스트:포트/DB`를 준다(CI용). `--db <이름>`을 주지 않았을 때 이 값이 저장한 연결보다 먼저다.
- 비밀번호를 명령줄 옵션으로 받지 않는다. 터미널에서 묻거나(`--password-stdin`이면 표준 입력에서) 환경 변수로 받는다. 화면과 오류 글에는 비밀번호를 내지 않는다.
- 암호화: 내 컴퓨터(`localhost`)는 끄고, 그 밖의 호스트는 인증서까지 확인한다. `--ssl require`는 암호화만 하고 인증서를 확인하지 않는다.

### 읽기 전용

데이터베이스에 하는 일은 모두 읽기다. 다섯 겹으로 막는다.

1. `db add`와 `db test`가 연결한 역할의 권한을 살핀다. 슈퍼유저이거나 쓸 수 있는 테이블이 있으면 알리고, SELECT만 가진 전용 역할을 만드는 SQL을 보여 준다. **이것이 실제 방어선이다.**
2. 세션을 `default_transaction_read_only=on`으로 두고 `BEGIN TRANSACTION READ ONLY ISOLATION LEVEL REPEATABLE READ` 안에서만 질의한다. 이 트랜잭션의 시작 시각이 읽은 자료의 기준 시각이다.
3. 문장 시간 제한(기본 30초, `--timeout`), 잠금 대기 제한(5초), 트랜잭션을 연 채 쉬는 시간 제한(60초)을 건다.
4. 질의는 확장 프로토콜로 한 문장씩만 보낸다. 여러 문장을 한 번에 보내면 서버가 거부한다.
5. 2~4는 `SELECT` 안에서 부르는 함수의 부작용까지 막지는 못한다. 그래서 1의 전용 역할을 쓰고, 가능하면 운영 DB가 아니라 읽기 복제본에 붙인다.

### 한도

Workspace의 표 구조 화면은 DDL 10만 자, 열과 외래 키 합계 1,500개까지 받고, 테이블을 스키마 없는 짧은 이름으로 구분한다. `db schema`는 이를 넘거나 같은 이름의 테이블이 여러 스키마에 있으면 스키마별 크기를 보여 주고 멈춘다. `--schema`, `--table`로 범위를 고르거나(터미널에서는 물어본다) `--no-limit`으로 그대로 낸다. 표본은 기본 5행, 최대 2,000행이다. `--mask`로 가린 열과 이진(`bytea`) 열은 데이터베이스에서 가져오지 않는다.

### PostgreSQL에 대고 테스트하기

`packages/axioth/test/db.pg.test.mjs`는 `AXIOTH_TEST_PG_URL`(DB와 역할을 만들 수 있는 관리자 주소)이 있을 때만 돈다. 테스트가 쓰는 DB와 역할은 스스로 만들고 지운다.

```bash
docker run -d --rm --name axioth-test-pg -e POSTGRES_PASSWORD=<임의의 값> -p 127.0.0.1:54329:5432 postgres:16-alpine
AXIOTH_TEST_PG_URL=postgres://postgres:<그 값>@127.0.0.1:54329/postgres pnpm run test:cli
```

## axioth cq: 질문 보드

역량 질문(CQ)으로 온톨로지의 범위와 진척을 보여 준다. 질문 파일, 질의, 온톨로지를 읽어 다음을 계산한다.

- 질문마다: 답할 수 있는지, 준비 중이면 어떤 용어가 아직 없는지, 범위 밖이면 왜 뺐는지
- 만들 개념: 질의는 쓰는데 온톨로지에 없는 용어와, 그것이 필요한 질문 수
- 용어마다: 질문이 직접 쓰는지, 추론으로 닿는지, 제약에서만 쓰는지, 데이터만 있는지, 어디에도 닿지 않는지

읽은 파일은 이 컴퓨터 밖으로 나가지 않는다. `--public`을 주지 않으면 네트워크를 쓰지 않는다.

설치 없이 보려면 [www.axioth.com/ko/make/board](https://www.axioth.com/ko/make/board)에서 예시 보드를 보거나 파일을 넣어 본다. 같은 코드가 브라우저 안에서 돈다.

### 쓰기

```bash
node packages/axioth/bin/axioth.mjs cq --config path/to/axioth.cq.json --out board.html
```

설정 파일(경로는 `root` 기준, `root`는 설정 파일이 있는 폴더 기준):

```json
{
  "root": ".",
  "title": "도서관 질문 보드",
  "questions": "queries/questions.json",
  "queries": "queries",
  "ontology": ["ontology/library.ttl"],
  "shapes": ["ontology/shapes.ttl"],
  "data": ["mappings/*.ttl"],
  "areas": ["소장 자료", "대출", "예약"]
}
```

`areas`는 지도에서 영역을 놓을 순서다. 적지 않으면 질문 파일에 나온 순서를 따른다.

### 보드에서 보는 것

- **질문**: 묻는 사람·영역·층으로 묶은 카드. 상태로 거르고 글로 찾는다.
- **지도**: 영역마다 부채꼴 하나, 질문마다 점 하나. 안쪽 고리는 답할 수 있음, 가운데는 준비 중, 바깥 점선은 범위 밖. 아래에 묻는 사람 × 영역 표가 붙는다.
- **범위**: 만들 개념, 개념 지도(계층을 겹친 타일. 누르면 그 클래스에 붙는 속성과 질문), 질문 × 개념 격자, 속성 표, 질문 없는 데이터, 어디에도 닿지 않는 용어.
- **바뀐 것**: `--compare`를 줬을 때만. 새로 답할 수 있게 된 질문, 답할 수 없게 된 질문, 생기고 사라진 용어.
- **확인할 것**: 오류와 주의.

출력: 기본은 터미널 요약, `--md`는 PR 설명에 붙일 마크다운, `--doc`은 질문 목록까지 담은 문서, `--json`은 전체 결과, `--out`은 파일 하나짜리 HTML 보드.
오류(없는 질의 파일, 없는 제약, 겹치는 ID)가 있으면 종료 코드 1로 끝난다. `--strict`는 주의도 실패로 본다.

### 질문 표를 문서로 만들기

```bash
node packages/axioth/bin/axioth.mjs cq --config axioth.cq.json --doc > docs/questions.md
```

질문을 답할 수 있음(층별), 준비 중(아직 없는 용어와 함께), 범위 밖(뺀 이유와 함께)으로 나눈 표와, 만들 개념, 질문 없는 데이터, 닿지 않는 용어를 한 문서로 낸다. 손으로 쓰던 질문 표를 대신한다. 원본은 질문 파일 하나가 되고, 문서는 CI에서 다시 만든다.

### 공개 온톨로지와 견주기

```bash
node packages/axioth/bin/axioth.mjs cq --config axioth.cq.json --public
```

내 클래스·속성과 "만들 개념"의 이름으로, 같은 이름을 정의한 공개 온톨로지의 용어를 Axioth에 묻는다. 새로 만들기 전에 재사용할 용어가 있는지 볼 수 있다. 보드에서는 범위 탭의 표와, 개념 지도에서 타일을 눌렀을 때 나온다.

**이 옵션을 줬을 때만 네트워크를 쓴다.** 보내는 것은 용어의 끝 이름, 영어 라벨, 종류(클래스·속성)뿐이다. 네임스페이스, 정의, 질문, 질의, 데이터는 보내지 않는다. 서버는 받은 이름을 저장하지 않는다. 이름이 같다고 뜻이 같은 것은 아니므로 정의를 읽고 판단한다.

### 고친 뒤에 견주기

```bash
# 기준을 저장해 둔다
node packages/axioth/bin/axioth.mjs cq --config axioth.cq.json --json > cq-baseline.json
# 온톨로지나 질문을 고친 뒤
node packages/axioth/bin/axioth.mjs cq --config axioth.cq.json --compare cq-baseline.json --md
```

새로 답할 수 있게 된 질문, 답할 수 없게 된 질문, 새 질문과 사라진 질문, 생기고 사라진 용어를 알려 준다. `--md` 출력은 PR 설명에 그대로 붙일 수 있다. 답할 수 있던 질문이 답할 수 없게 되면 종료 코드 1로 끝나므로 CI에서 막을 수 있다.

### 질문 파일

질문의 배열이다. `test/fixtures/library/questions.json`이 예제다.

| 항목 | 뜻 |
| --- | --- |
| `id`, `title`, `question` | 번호, 짧은 제목, 질문 문장 |
| `file` | 이 질문에 답하는 SPARQL 파일 이름 |
| `shape` | 질의 대신 SHACL 제약으로 답할 때, 그 제약의 IRI·이름·코드 |
| `implemented` | `false`면 준비 중. 적지 않으면 답할 수 있음 |
| `status: "held"`, `reason` | 범위 밖으로 뺀 질문과 그 이유 |
| `needs` | 질의가 아직 없을 때 필요한 용어 이름을 직접 적는다 |
| `layer` | `model`, `domain`, `task`, `constraint` 또는 자유로운 이름 |
| `askedBy` | 묻는 사람. 보드에서 이것으로 묶는다 |
| `area` | 도메인의 영역. 이름 하나 또는 여러 개. 지도의 부채꼴이 된다 |
| `buildsOn` | 먼저 답해야 하는 질문의 ID |
| `expected.description`, `expected.values` | 어떤 답이 나오면 맞는지 |

### 계산 방식과 한계

- 질의를 실행하지 않는다. 글에서 `접두어:이름`과 `<IRI>`를 뽑는다. 변수로만 가리키는 용어(`?x a ?type`)는 찾지 못한다.
- "답할 수 있음"은 질문 파일의 `implemented`를 따른다. 실제로 통과하는지는 프로젝트의 테스트가 정한다.
- 추론은 `rdfs:subClassOf`, `rdfs:subPropertyOf`, `owl:inverseOf`, `owl:propertyChainAxiom`, `owl:equivalentClass`(제한 포함), `rdfs:domain`·`rdfs:range`를 따라간다. 프로젝트가 따로 둔 규칙 파일은 읽지 않는다.
- 개념 지도에서 속성이 어느 클래스에 붙는지는 정의역·치역 선언, 제약(대상 클래스·경로·`sh:class`), 질의에서 `?x a 클래스`로 매인 변수의 속성, R2RML 매핑과 예시 데이터에서 읽는다. 질의가 변수를 클래스로 매지 않으면 알 수 없다. 질의의 패턴은 간단한 해석기로 읽으며, 괄호나 부정이 든 경로는 건너뛴다.
- "만들 개념"의 "여기까지 만들면 답할 수 있는 질문"은 필요한 용어가 모두 생긴다는 뜻이다. 데이터와 질의가 맞는지는 보지 않는다.

## 테스트

```bash
pnpm run test:cli
```

`@axioth/core`와 이 패키지의 테스트를 함께 돌린다. Workspace 명령의 테스트는 `fetch`를 가짜로 바꿔 돌리므로 네트워크를 쓰지 않는다.
