# axioth

Axioth의 명령줄 도구다. 열두 가지 일을 한다.

| 명령 | 하는 일 | 네트워크 |
| --- | --- | --- |
| `axioth cq` | 질문 보드: 역량 질문, 질의, 온톨로지를 읽어 답할 수 있는 질문과 아직 없는 개념을 알려 준다 | 쓰지 않는다(`--public`을 줬을 때만) |
| `axioth db add`, `test`, `schema`, `sample` | 내 PostgreSQL에 읽기 전용으로 붙어 테이블, 열, 키, 주석과 표본 행을 읽는다 | 내 DB에만 접속한다. Axioth로는 아무것도 보내지 않는다 |
| `axioth r2rml` | R2RML 매핑을 그 PostgreSQL에 실행해 N-Quads로 낸다 | 내 DB에만 접속한다 |
| `axioth load`, `loads`, `infer`, `query`, `explain` | 매핑을 실행해 이 컴퓨터의 로컬 그래프에 적재하고 추론하고, 적재본을 바꾸고 되돌리고, 읽기 전용 SPARQL로 묻고, 사실의 근거를 본다 | 내 DB에 접속한다. Workspace에 연결한 폴더에서는 `load`와 `infer`가 프로젝트의 매핑과 모델을 받는다(보내는 자료는 없다). 질의는 네트워크를 쓰지 않는다 |
| `axioth store` | 큰 자료용 디스크 저장소(네이티브 Oxigraph)를 설치하고 이 프로젝트에서 쓸지 정한다. 안 써도 된다 | `install`을 실행했을 때만 Oxigraph의 공식 GitHub 릴리스에서 받는다 |
| `axioth desktop install` | Windows 또는 Linux에서 Workspace의 앱 링크를 등록한다 | 등록은 이 컴퓨터에서만 한다 |
| `axioth serve` | 이 컴퓨터의 브라우저가 로컬 그래프와 DB의 구조를 읽도록 127.0.0.1에 API를 연다. 지표 변경은 별도 허가가 필요하다 | 이 컴퓨터 안에서만 닿는다. Axioth의 서버는 닿지 않는다 |
| `axioth mcp` | 에이전트(Claude Code, Claude Desktop, Cursor)가 모델과 로컬 그래프를 읽는 MCP 서버. 행 값은 기본으로 내주지 않는다 | 쓰지 않는다. 어떤 LLM도 부르지 않는다 |
| `axioth serve --llm`, `axioth llm` | 켰을 때만: 짝지은 페이지가 보낸 글 하나를 **내 AI**(이 컴퓨터에 깔고 로그인해 둔 Codex·Claude Code, ChatGPT 로그인, 내가 넣은 API 키, 로컬 모델)로 실행해 JSON 하나를 돌려준다. 기본은 꺼져 있다 | 내가 고른 AI의 제공자에게만, 내 자격으로 간다. Axioth의 서버로 가는 것은 없다 |
| `axioth cq run` | 프로젝트의 역량 질문을 지금 쓰는 적재본에 실행해 판정하고 판정 보고서를 쓴다 | 쓰지 않는다 |
| `axioth publish --dry-run` | 지금 쓰는 적재본에서 고른 객체를 로컬 스냅샷으로 만든다 | 네트워크를 쓰지 않는다 |
| `axioth connect`, `login`, `link`, `push`, `status`, `open`, `review`, `files`, `version` | 저장소의 모델 파일을 Axioth Workspace 프로젝트에 올리고 검토 결과를 읽는다 | Workspace의 `/api/v1`만 호출한다 |

`axioth --help`가 전체 명령을, `axioth cq --help`, `axioth db --help`, `axioth r2rml --help`가 각 명령의 옵션을 보여 준다. Node.js 22 이상이 필요하다.

처음이면 [15분 따라 하기](../../docs/tutorial.md)부터 본다.

npm에는 없다. 이 저장소에서 바로 실행하거나, 설치할 수 있는 파일 하나로 묶는다.

소스에서 바로 실행하기:

```bash
pnpm install
node packages/axioth/bin/axioth.mjs --help
```

묶기. `dist/cli/`에 `axioth-cli.tar.gz`, `.sha256`, `.json`을 만들고, 저장소 밖의 빈 HOME에 놓고 돌려 본다:

```bash
pnpm run build:cli
node scripts/validate/cli-dist.mjs dist/cli/axioth-cli.tar.gz
```

묶은 파일에는 의존성이 모두 들어 있어 Node.js 22만 있으면 Linux, macOS, Windows에서 같은 파일이 돈다. 놓는 자리, 업데이트, 되돌리기, 옛 단일 파일 CLI와 다른 점은 [배포물과 설치 계약](../../docs/cli-distribution.md)에 있다.

`axioth --version`은 `axioth 0.1.0+<커밋 12자리>`를 말한다. 소스를 고친 채로 돌리면 `-dirty`가 붙는다. `/v1/status`와 적재본의 manifest도 같은 값을 쓴다.

계산과 판정(질문 보드의 분석, 역량 질문의 실행과 판정, 파일 종류 판별)은 [`@axioth/core`](../core/README.md)에 있고, 이 패키지는 파일을 읽고 명령을 받는 일만 한다. [Axioth Hub](https://www.axioth.com)의 질문 보드 화면도 같은 `@axioth/core`를 쓴다.

## Workspace 명령

| 명령 | 하는 일 |
| --- | --- |
| `axioth connect https://workspace.axioth.com` | 로그인하고 프로젝트를 고른 뒤 올릴 파일 목록만 보여 준다. 모델 파일이 없는 폴더면 다음이 `axioth load`라고 알려 준다 |
| `axioth push` | 새 파일과 바뀐 파일을 올린다 |
| `axioth status` | 로그인, 연결된 프로젝트, 올릴 것 |

쓰는 법은 [Workspace CLI 문서](https://www.axioth.com/ko/docs/workspace-cli)에 있다. 이 명령들은 Workspace 앱이 `workspace.axioth.com/sdk/axioth-workspace.mjs`로 내려 주던 CLI를 옮겨 온 것이고, 명령, 옵션, 저장 파일이 같다([다른 점](../../docs/cli-distribution.md#9-옛-cli에서-바뀌는-것)).

- 로그인: `axioth login`은 이 컴퓨터에서 토큰을 만들고 그 SHA-256 다이제스트만 승인 화면으로 보낸다. 토큰은 브라우저 주소에 실리지 않는다.
- 저장 위치: 토큰은 `$AXIOTH_CONFIG_DIR`, 없으면 `$XDG_CONFIG_HOME/axioth`, 없으면 `~/.config/axioth`의 `credentials.json`(권한 0600)에 둔다. 폴더와 프로젝트의 연결은 저장소의 `.axioth/project*.json`에 두며 비밀값이 없다.
- 모델과 질문 정의만 모은 폴더를 연결한다. 지원하는 파일은 스키마 어휘만 쓴 Turtle, 인라인 행이 없는 SPARQL 질의, 질문의 id·question·file·priority만 담은 `manifest.json` 배열과 chains만 담은 `rules.json`이다. 설명이나 주석, 질문, 버전 메모에도 실제 값을 넣지 않는다. 자유롭게 쓴 글의 출처는 자동으로 판별할 수 없다.
- `AXIOTH_TOKEN`은 기본 주소(`https://workspace.axioth.com`)와 내가 `--url`이나 `AXIOTH_URL`로 정한 주소에만 간다. `.axioth/project.json`에만 적힌 주소로는 보내지 않고 그렇게 알린다: 그 파일은 프로젝트를 고칠 수 있는 누구나 바꿀 수 있다. 저장된 로그인은 주소마다 따로여서 그대로 쓴다.
- `push`와 SDK `sync()`는 올릴 파일 전체를 먼저 검사한다. 인스턴스가 섞인 모델, 표본, 판정 보고서, 스냅샷 등은 별도 폴더에 둔다. 서버가 파일 목록에 `localOnly: true`를 주지 않으면 쓰기를 중단한다. `--prune`도 정의 파일에만 적용한다. 실패한 동기화의 오류 글은 서버로 보내지 않는다.
- 종료 코드: Workspace 명령은 실패하면 2, `axioth cq`는 오류가 있으면 1로 끝난다.

서비스 코드에서 쓰는 클라이언트도 같은 패키지에 있다.

```js
import { sync } from 'axioth';
sync('./ontology'); // AXIOTH_DSN이 있을 때만 올린다. 실패해도 서비스를 멈추지 않는다
```

## axioth db: 내 PostgreSQL 읽기

| 명령 | 하는 일 |
| --- | --- |
| `axioth db add main` | 호스트, DB, 사용자, 비밀번호를 묻고 접속해 본 뒤 저장한다 |
| `axioth db test` | 읽기 전용인지, 이 역할이 무엇을 할 수 있는지 |
| `axioth db schema --out schema.sql` | 테이블, 열, 키, 주석을 DDL로 |
| `axioth db schema --json` | 같은 내용을 JSON으로(타입 원래 이름, 추정 행 수 포함) |
| `axioth db sample book -n 20 --mask email` | 표본 20행. `email` 열은 가린다 |

`schema`가 내는 DDL은 `CREATE TABLE`과 `COMMENT ON`이고, `@axioth/core/ddl`의 파서와 Workspace의 표 구조 화면이 그대로 읽는다. 빈 PostgreSQL에서 실행할 수도 있다(기본값, 색인, 값 목록이 아닌 CHECK, enum이 아닌 사용자 정의 타입은 내지 않는다). `sample --insert`는 표본 행을 같은 파서가 읽는 `INSERT` 문으로 낸다.

### 접속 정보

- 연결은 이 컴퓨터의 설정 폴더에 `connections.json`(권한 0600)으로 저장한다. 위치는 로그인 토큰과 같다. Workspace와 프로젝트 파일에는 들어가지 않는다.
- **프로젝트의 기본 DB**: 프로젝트 폴더(`.axioth`가 있는 폴더와 그 아래)에서 `db add`를 돌리면, 프로젝트 설정(`.axioth/project.json`)에 `db`가 없을 때 이 연결의 이름을 적는다. 이미 있으면 바꾸지 않고 알린다. 다른 설정은 그대로 두고, 주소와 비밀번호는 적지 않는다. 떠 있는 `axioth serve`는 다시 띄워야 새 설정을 읽는다.
- 윗폴더의 `.axioth`에 적었으면 그 폴더가 어디인지 말한다.
- 프로젝트 폴더가 아니면 연결만 저장하고, 폴더에는 아무것도 만들지 않고, 그렇다고 알린다. 새 폴더에서 시작할 때는 `axioth db add main --project`가 지금 폴더를 프로젝트 폴더로 만들고 이름까지 적는다. 셸 구문이 없어 Windows에서도 같은 명령이다. 저절로 만들지 않는 까닭: 홈 폴더 같은 곳에 `.axioth`가 생기면 그 아래의 모든 폴더가 한 프로젝트로 읽힌다.
- `--project`는 윗폴더가 이미 프로젝트여도 **지금 폴더**에 만들고, 이제 쓰이지 않게 되는 윗폴더의 연결과 설정을 한 줄로 알린다(그 폴더의 파일은 그대로다). 홈 폴더 자체에서는 터미널에서 확인을 받고, 터미널이 아니면 아무것도 저장하지 않고 멈춘다.
- `load`, `serve`, `query`, `publish` 등 프로젝트를 읽는 명령은 윗폴더의 `.axioth`를 쓰게 되면 어느 폴더인지 표준 오류로 말한다.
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
AXIOTH_TEST_PG_URL=postgres://postgres:<그 값>@127.0.0.1:54329/postgres pnpm test
```

## axioth r2rml: 매핑 실행

| 명령 | 하는 일 |
| --- | --- |
| `axioth r2rml mappings/shop.r2rml.ttl --base https://example.org/data/ --out shop.nq` | 매핑을 실행해 N-Quads 파일로 쓴다 |
| `axioth r2rml mappings/*.ttl --base https://example.org/data/ --only Order` | TriplesMap 하나만 |
| `axioth r2rml mappings/shop.r2rml.ttl --base https://example.org/data/ --plan` | 접속하지 않고 실행할 SQL만 본다 |

[R2RML](https://www.w3.org/TR/r2rml/) 매핑을 `axioth db`의 연결에 실행해 N-Quads를 낸다. 위의 읽기 전용 세션(읽기 전용 트랜잭션, 시간 제한, 한 문장씩)에서 실행한다. 실행기를 직접 써 보는 명령이고, 결과를 로컬 그래프에 넣는 일은 하지 않는다.

**매핑에 적힌 SQL은 그대로 실행된다. 믿을 수 있는 매핑만, SELECT 권한만 가진 역할로 실행하라.** 읽기 전용 트랜잭션은 테이블을 바꾸는 문장을 막지만, SQL 안에서 부르는 함수가 하는 일까지 막지는 못한다. 무엇이 되는지는 연결한 역할의 권한이 정한다(아래 "매핑의 SQL이 할 수 있는 일").

- **계획과 실행을 나눴다.** 매핑을 읽어 SQL과 "행 → 쿼드" 함수로 바꾸는 일은 `@axioth/core/r2rml-plan`의 순수 함수가 하고(브라우저에서도 돈다), 이 패키지는 그 SQL을 실행한다. TriplesMap마다 질의 하나, 조인 조건이 있는 참조 목적어 맵마다 조인 질의 하나다.
- **큰 테이블**: 커서(`DECLARE … CURSOR`, `FETCH`)로 2,000행씩 읽고 읽는 대로 쓴다. 20만 행과 200만 행(쿼드 800만 개, 884MB)에서 최대 메모리가 232MB와 238MB로 같았고 200만 행에 8.8초가 걸렸다(개발 장비, 2026-12-23).
- **`rr:sqlQuery`**: `SELECT`, `WITH`, `VALUES`, `TABLE`로 시작하는 한 문장만 받는다(끝의 세미콜론과 그 뒤의 주석은 괜찮다). 하위 질의로 감싸 실행하므로 `INSERT`·`UPDATE`·`DELETE` 같은 문장이 숨어 있으면 PostgreSQL과 읽기 전용 트랜잭션이 막는다. 이 검사는 실수를 일찍 알려 주려는 것이고 방어선이 아니다. 결과에 같은 이름의 열이 둘 있는 질의는 그 열을 쓰지 않아도 받지 않는다(권고안 5.2절).
- **이름**: 테이블과 열 이름은 매핑에 적힌 그대로 SQL에 들어간다. 큰따옴표 없는 이름은 PostgreSQL이 소문자로 읽고, 예약어나 대문자가 든 이름은 매핑에서 큰따옴표로 감싸야 한다(`rr:column "\"Name\""`).
- **값**: SQL 타입의 자연 매핑을 따르고 XSD 정규형으로 적는다. 정수 → `xsd:integer`, `numeric` → `xsd:decimal`(`80.25`, `30.0`), `real`·`double precision` → `xsd:double`(`8.025E1`), `boolean`, `date`, `time`, `timestamp` → `xsd:dateTime`(`2009-10-10T12:12:22`), `timestamptz`는 UTC로(`…Z`), `bytea` → `xsd:hexBinary`. `char(n)`은 채움 공백까지 값이다. 그 밖의 타입(uuid, json, 배열, interval)은 데이터베이스가 적는 글 그대로의 리터럴이다. 세션의 날짜 형식과 시간대 설정에 영향받지 않는다.
- **NULL**이 낀 용어는 만들지 않고 그 트리플도 만들지 않는다. 틀(`rr:template`)에 넣는 값은 IRI 안전하게 퍼센트 인코딩한다.
- **그래프**: 그래프 맵이 하나도 없으면 기본 그래프에 넣는다. 그래프 맵이 있는데 어떤 행에서 모두 NULL이면 그 행의 그 트리플은 만들지 않는다(권고안 11.1절). 기본 그래프로 흘려보내지 않는다.
- **오류**: 없는 테이블과 열, 잘못된 SQL은 첫 행을 쓰기 전에 드러난다. IRI가 될 수 없는 값, 지정한 데이터타입에 맞지 않는 값(`rr:datatype xsd:integer`인 열의 글 등)을 만나면 그 행을 알리고 멈춘다. 유한하지 않은 수(`NaN`, `Infinity`, `-Infinity`)는 멈추지 않는다: `xsd:double`과 `xsd:float`로 나가면 `NaN`, `INF`, `-INF`로 적고, 담을 수 없는 데이터타입(`numeric` 열의 `xsd:decimal`, `rr:datatype xsd:integer` 등)이면 그 값만 빼고 열과 건수를 경고로 알린다(적재본의 manifest에도 `warnings`와 `maps[].skipped`로 남는다). IRI나 틀로 만든 글에서는 `NaN`, `INF`, `-INF`라는 글로 쓴다. 날짜와 시각 열의 `infinity`, `-infinity`(XSD에 없는 값)와 기원전 날짜(XSD의 판에 따라 같은 글이 다른 해다)도 그 값만 빼고 열마다 몇 개인지 같은 자리에 알린다(`skipped[].reason`은 `infinity`나 `bc`). 다섯 자리 연도는 그대로 적는다. `--out`은 끝까지 성공했을 때만 파일을 만든다.
- **같은 쿼드가 여러 번 나올 수 있다.** 행이 겹치거나 여러 맵이 같은 트리플을 만들면 그대로 낸다. RDF 데이터셋으로는 같다.
- **하지 않는 것**: `rr:inverseExpression`(결과에 영향이 없는 힌트라 읽지 않는다), `rr:sqlVersion`에 따른 분기(`rr:SQL2008`과 `rr:PostgreSQL`만 받는다), PostgreSQL 밖의 데이터베이스.

### 매핑의 SQL이 할 수 있는 일

`rr:sqlQuery`는 읽는 문장 하나여야 하지만 그 안에서 어떤 함수를 부르는지는 검사하지 않는다. 세 가지 길을 슈퍼유저와 SELECT만 가진 역할(`axioth db add`가 안내하는 역할)에서 돌려 본 결과다(`test/r2rml.pg.test.mjs`).

| SQL이 하려는 일 | 슈퍼유저 | SELECT만 가진 역할 |
| --- | --- | --- |
| `set_config()`로 시간 제한이나 읽기 전용 기본값을 푼다 | 부를 수 있다. 문장마다 앞에서 제한을 다시 걸므로 다음 문장에는 걸려 있다. 진행 중인 트랜잭션은 읽기 전용으로 남는다 | 같다 |
| `dblink`로 새 연결을 열어 쓴다 | **된다.** 읽기 전용 트랜잭션 밖의 연결이라 막을 수 없다 | 안 된다(연결을 열어 주지 않는다, 2F003). 열린다 해도 쓸 권한이 없다 |
| `pg_read_file()`로 서버의 파일을 읽는다 | **된다** | 안 된다(권한 없음, 42501) |

그래서 남이 준 매핑을 슈퍼유저나 쓰기 권한이 있는 역할로 실행하면 안 된다. `axioth db test`가 지금 역할이 무엇을 할 수 있는지 알려 준다.

### W3C 테스트 케이스

[W3C RDB2RDF 테스트 케이스](https://www.w3.org/2001/sw/rdb2rdf/test-cases/)의 R2RML 케이스 **63개 가운데 63개를 통과한다(실패 0, 제외 0)**. PostgreSQL 16, 17, 18에서 같다. 결과를 기대하는 케이스가 50개, 오류가 나야 하는 케이스가 13개다. 케이스별 결과는 [`test/w3c/results.json`](test/w3c/results.json)에 있고, 테스트가 이 목록과 실제 결과가 같은지 본다.

- 케이스마다 임시 DB를 만들어 `create.sql`을 넣고, 매핑을 실행해, 기대한 N-Quads와 RDF 데이터셋으로 같은지(빈 노드를 맞춰 보는 동형 비교) 본다. CI는 PostgreSQL 16에서 돌린다.
- 오류가 나야 하는 케이스는 오류의 종류까지 본다: 매핑 오류, 자료 오류, PostgreSQL이 낸 오류(SQLSTATE). 접속 실패나 실행기의 고장 같은 다른 오류로 실패하면 통과가 아니다.
- `create.sql`은 표준 SQL이라 한 곳만 PostgreSQL에 맞게 바꿔 넣는다: `VARBINARY(n)` → `BYTEA`, `X'…'` → `'\x…'::bytea`(D016). 기대 결과와 매핑은 바꾸지 않는다.
- 오류 케이스 가운데 둘은 PostgreSQL이 큰따옴표 없는 이름을 소문자로 접기 때문에 케이스가 뜻한 것과 다른 이유로 먼저 실패한다. R2RMLTC0002h(같은 이름의 열이 둘인 질의)는 큰따옴표 없이 쓴 `ID`에서, R2RMLTC0002f(큰따옴표로 만든 이름을 따옴표 없이 가리킴)는 `Name`이 아니라 `id`에서 실패한다. 둘 다 없는 열(SQLSTATE 42703)이다. 같은 이름의 열이 둘이면 받지 않는다는 것은 `test/r2rml.pg.test.mjs`에서 따로 확인한다.
- `rr:inverseExpression`이 든 케이스(R2RMLTC0014a~c)는 그 속성을 읽지 않고도 기대 결과가 나온다.
- 케이스 파일은 이 저장소에 없다. W3C 문서 이용 조건을 따르는 파일이고 테스트 묶음용 라이선스 표기를 찾지 못했다. 테스트를 돌릴 때 W3C에서 받아(`test/w3c/suite.mjs`) SHA-256이 확인해 둔 값과 같은지 본다. `AXIOTH_W3C_ZIP`에 파일 경로를 주면 받지 않고 그 파일을 쓴다.

```bash
AXIOTH_TEST_PG_URL=postgres://… node --test packages/axioth/test/r2rml.w3c.test.mjs
```

결과 목록을 다시 쓰려면 `AXIOTH_W3C_WRITE=1`을 함께 준다.

## axioth load, loads, infer, query, explain: 로컬 그래프

| 명령 | 하는 일 |
| --- | --- |
| `axioth load --base https://example.org/data/ --db main --save` | 처음: 기준 IRI와 연결 이름을 프로젝트 설정에 적어 둔다 |
| `axioth load` | 다음부터: 매핑을 실행해 새 적재본을 만들고 그것으로 바꾼다 |
| `axioth loads` | 적재본 목록. `*`가 지금 쓰는 것 |
| `axioth loads rollback` | 바로 전 적재본으로 되돌린다 |
| `axioth query queries/q1.rq` | 지금 쓰는 적재본에 읽기 전용 SPARQL |
| `axioth query -e 'SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }'` | 질의를 파일 대신 명령에 적는다 |
| `axioth query queries/q1.rq --scope asserted` | 추론으로 얻은 사실을 빼고 본다 |
| `axioth explain '<https://example.org/data/book/10>' '<https://example.org/ns#writtenBy>' '<https://example.org/data/author/1>'` | 이 사실이 적힌 것인지 추론한 것인지, 무엇에서 나왔는지 |
| `axioth infer` | 모델만 바뀌었을 때: DB를 다시 읽지 않고 추론만 다시 |

`load`는 위의 R2RML 실행기로 내 PostgreSQL을 읽어 **적재본**을 만든다. 적재본은 한 번 만들면 바뀌지 않는 자료 한 벌이고, "지금 쓰는 적재본"은 그 가운데 하나를 가리키는 포인터다.

### 매핑이 Workspace에만 있을 때

연결한 폴더(`axioth connect <프로젝트 주소>`)에 매핑이 없으면 `load`가 프로젝트의 매핑과 모델(온톨로지, 정렬, vendor, `rules.json`)을 받아 적재한다. 파일을 내려받아 옮길 필요가 없다.

- **폴더가 먼저다.** 폴더에 매핑이 있으면 폴더의 파일만 쓰고, 프로젝트의 것과 내용이 다르면 한 줄로 알린다. 견주려고 적재할 때마다 프로젝트에 한 번 묻고(5초까지), 견주지 못해도 적재는 이어진다. 매핑은 없고 온톨로지만 있으면 온톨로지는 폴더의 것을 쓴다. 명령에 매핑 파일을 적으면 묻지도 받지도 않는다.
- **두는 곳**: 자료 폴더의 `projects/<폴더의 해시>/received.json` 하나다. 프로젝트 폴더에는 아무것도 쓰지 않으므로 커밋되거나 `push`로 되돌아가지 않는다. `load`마다 새로 받아 통째로 바꾸고, 지난번과 달라진 파일을 알린다. `infer`도 폴더에 매핑과 모델이 없으면 새로 받는다.
- **받지 못하면** 다음에 할 일을 한 줄로 말하고 멈춘다. 서버에 닿지 못한 때만 지난번에 받은 것을 쓰고, 언제 받은 것인지 알린다.
- **받은 매핑의 SQL은 내 데이터베이스에서 실행된다.** 프로젝트를 고칠 수 있는 사람이 그 SQL을 정한다. SELECT 권한만 가진 역할로 연결하라(위의 "매핑의 SQL이 할 수 있는 일").

### 적재본

- **ID와 그래프**: ID는 시간순으로 정렬된다(`L-20261223-115824123-7f3a`, UTC). 원본 사실은 모두 그래프 `urn:axioth:load:<id>:data`에, 온톨로지 파일의 사실은 `urn:axioth:model:<모델 해시>`에, 추론으로 얻은 사실은 `urn:axioth:load:<id>:derived`에 넣는다. 질의는 셋을 한 그래프처럼 본다.
- **이름 있는 그래프**도 보존한다. `rr:graph`와 `rr:graphMap`이 만든 그래프는 `GRAPH <…> { … }`로 읽는다. 대상 그래프가 모두 NULL이면 그 사실은 만들지 않는다. 기본 조회와 추론은 원본 합집합을 한 번만 읽는다. 파일과 색인에는 합집합과 지정 그래프가 함께 들어가므로 디스크 사용량이 늘어난다. `urn:axioth:`는 내부 그래프용으로 예약한다. 이전 적재본에서 사라진 그래프 이름은 다시 적재해야 복구된다.
- **Workspace 로컬 적재**에서 빈 문자열 제외를 선택해도 복합 식별자에 다른 값이 있으면 템플릿의 빈 자리는 원문대로 둔다. SQL NULL은 대체하지 않는다. 제외한 리터럴은 열별로 집계해 경고에 남긴다. 표 이름은 연결 역할의 검색 경로를 따르고, 경로 밖에서는 읽을 수 있는 일반 표나 분할 표가 하나일 때만 스키마를 붙여 승인 화면에 표시한다. 같은 이름의 후보가 여럿이면 매핑에 스키마를 지정한다.
- **빈 노드**의 이름에는 적재본 ID가 붙어, 다른 적재본의 빈 노드와 이름이 겹치지 않는다.
- **manifest**(`manifest.json`): ID, 기준 시각(`asOf`: 데이터베이스를 읽은 트랜잭션의 시작), 만든 시각, 원천의 지문(호스트·포트·DB 이름의 해시)과 연결 이름, 매핑 파일과 모델 파일마다 SHA-256과 내용 해시(아래 "무엇으로 만든 적재본인가"), 모델 해시, 실행기 버전, 저장소 종류, TriplesMap마다 읽은 행 수와 낸 쿼드 수, 총 수, 자료 파일의 크기와 SHA-256, 경고, 추론(`inference`: 프로필, 켠 규칙, 규칙 집합 해시, 규칙마다 만든 수, 회차, 걸린 시간, 상한에 걸렸는지). 주소와 비밀번호는 들어가지 않는다.
- **수 대조**: 실행기가 낸 쿼드 수(저장용 합집합 사본 제외, `triples.emitted`. 같은 사실이 여러 번 나올 수 있다)와 저장소에 들어간 서로 다른 사실의 수(`triples.distinct`)를 둘 다 적는다. `distinct`가 0이거나 `emitted`보다 크면 그 적재본은 버린다.

### 바꾸기, 실패, 되돌리기

1. 새 적재본을 따로 만든다(`loads/.tmp-<id>/`). 실행기가 낸 사실을 파일로 쓰고, 그 파일을 저장소에 넣어 보고, 수를 대조한다.
2. 다 되면 폴더 이름을 바꿔 목록에 올리고, 포인터 파일(`current.json`)을 옆에 쓴 뒤 이름을 바꿔 한 번에 교체한다.
3. 그 전에 어디서 멈추든(자료 오류, 없는 열, 접속 실패, 강제 종료) 지금 쓰는 적재본과 목록은 그대로다. 만들다 만 것은 다음 `load`가 치운다. 적재는 한 번에 하나만 돈다.

- **자료 오류**(IRI가 될 수 없는 값, 지정한 데이터타입에 맞지 않는 값)를 만나면 전체를 멈춘다. 일부만 적재한 것을 올리지 않는다.
- `loads rollback`은 바로 전에 쓰던 적재본으로 포인터만 되돌린다. `loads use <id>`로 아무 적재본이나 고를 수 있다.
- **보존**: 지금 쓰는 것과 그 밖의 가장 새것 2개를 남기고 지운다(바로 전에 쓰던 것은 그 안에서 지킨다). `--keep`이나 프로젝트 설정의 `keep`으로 바꾼다.
- **`--only`**는 고른 TriplesMap만 실행한다. **`--limit-rows n`**은 TriplesMap의 논리 테이블마다 앞의 n행만 읽는 표본 적재다(어느 행이 앞인지는 정해져 있지 않다). 조인으로 잇는 관계(조인 조건이 있는 참조 목적어 맵)에서는 자식과 부모의 논리 테이블 양쪽에 n행 제한이 걸리므로, 자식 행의 짝이 부모의 그 n행 안에 없으면 이어지지 않는다. 그래서 표본의 관계 수는 전체의 비율만큼도 나오지 않을 수 있다. 표본 적재본은 manifest와 목록, 질의 결과에 표본이라고 적힌다.

### 추론

`load`는 사실을 넣은 뒤 같은 작업 안에서 규칙을 돌려, 모델이 말하는 바에 따라 나오는 사실을 미리 만들어 둔다. 질의할 때는 추론하지 않는다.

| 규칙 (OWL 2 RL의 이름) | 스위치 | 뜻 |
| --- | --- | --- |
| scm-sco, cax-sco | `subclass` | 하위 클래스 전이, 타입 상속 |
| scm-spo, prp-spo1 | `subproperty` | 하위 속성 전이, 상위 속성으로 전파 |
| prp-dom, prp-rng | `domainRange` | 정의역, 치역(목적어가 리터럴이면 붙이지 않는다) |
| cax-eqc, prp-eqp | `equivalence` | 동치 클래스, 동치 속성 |
| prp-inv1, prp-inv2 | `inverse` | 역관계(양쪽으로) |
| prp-symp | `symmetric` | 대칭 관계 |
| prp-trp | `transitive` | 이행 관계(자기 자신은 만들지 않는다) |
| prp-spo2 | `chains` | 속성 연쇄. `owl:propertyChainAxiom`과 `rules.json`의 `chains`를 둘 다 읽는다 |

넣지 않는 것: `owl:sameAs` 전파, 함수적·역함수적 속성, 클래스 식(`someValuesFrom` 등), 불일치 검출.

- **프로필**: `none`(추론 없음), `rdfs`(계층과 정의역·치역), `rdfs-plus`(위의 전부, 기본값). `axioth load --inference <프로필>`이나 프로젝트 설정으로 정한다.
- **모델에서 규칙으로**: 온톨로지·정렬·vendor 파일과 `rules.json`에서 공리를 읽어 계층을 먼저 닫고, 공리마다 술어와 클래스가 정해진 규칙으로 바꾼다(`@axioth/core/inference`). 실행 순서는 계층 사실 → 속성 규칙(변화가 없을 때까지 되풀이) → 정의역·치역 → 타입 상속이다. 규칙은 원본·모델·파생 그래프의 합을 읽고, 이미 있는 사실은 빼고, **파생 그래프에만** 쓴다. 원본 그래프는 바뀌지 않고, 적재가 끝날 때 그것을 확인한다.
- **`rules.json`**: `{ "subclasses": { "Sub": "Super" }, "properties": { "p": { "subPropertyOf": "q", "inverse": "r" } }, "chains": [{ "left": "p", "right": "q", "result": "r" }] }`. 짧은 이름은 모델에서 용어가 가장 많이 선언된 이름 공간에 붙이고, 온전한 IRI는 그대로 쓴다.
- **상한**: 파생 사실의 총량(기본은 원본의 두 배. 10만 아래로는 내려가지 않고 500만을 넘지 않는다. 디스크 저장소에서는 5,000만까지. 설정의 `maxDerived`), 속성 규칙의 회차 8, 규칙 하나의 시간 120초(디스크 저장소에서는 원본 100만 사실마다 120초). 총량은 그 수를 넘겨 만들지 않는다. 내장 저장소는 돌고 있는 규칙을 끊지 못하므로 시간 상한은 넘긴 규칙이 끝난 뒤에 듣는다.
- **상한에 걸린 적재본**은 일부만 추론된 것이라 답이 틀릴 수 있다. 목록에는 남지만 `--allow-partial` 없이는 지금 쓰는 것이 되지 않는다(`load`, `infer`, `loads use` 모두). 어느 규칙에서 걸렸는지는 manifest와 화면에 나온다.
- **표본 적재본**(`--limit-rows`)에서 추론한 결과는 전체에서 추론한 것과 다르다. manifest(`inference.sample`)와 화면에 그렇게 적힌다.
- **빈 노드**가 주어나 목적어인 파생 사실도 보관한다. 다시 읽을 때 원본의 같은 빈 노드와 이어진다(저장소가 파일에 적힌 이름을 지킨다).
- **`axioth infer [--from <id>]`**: 모델이나 추론 설정만 바뀌었을 때, 데이터베이스를 다시 읽지 않고 있는 적재본의 원본 사실에 추론만 다시 돌려 새 적재본을 만든다. 원본 파일은 복사하지 않고 같은 파일을 가리킨다. manifest의 `dataFrom`에 원래 적재본이 적힌다.
- **`axioth explain <주어> <술어> <목적어>`**: 그 사실이 원본인지 추론으로 얻은 것인지 알려 주고, 추론이면 한 단계를 되짚는다: 어떤 규칙이, 모델의 어떤 공리(파일과 줄)로, 어떤 사실에서 만들었는지. 전제가 다시 추론된 사실이면 그렇다고 표시하므로 그 사실로 한 번 더 물으면 된다. 유도 기록을 저장해 두는 것이 아니라, 그 적재본을 만든 규칙(`rules.json`)의 전제를 그래프에서 다시 찾는다. `--json`은 `{ asserted, derived, derivations: [{ rule, label, axiom: { text, file, line }, premises: [{ s, p, o, derived }] }] }`를 낸다. 빈 노드가 든 사실은 물을 수 없다.
- **프로젝트 설정**(`.axioth/project.json`의 `inference`): 팀이 같은 규칙으로 보도록 설정을 프로젝트에 둔다.

```json
{ "inference": { "profile": "rdfs-plus", "rules": { "domainRange": true, "chains": true, "transitive": true }, "exclude": ["https://example.org/ns#relatedTo"], "maxDerived": 2000000 } }
```

`rules`는 프로필이 켠 규칙을 하나씩 끄거나 켠다. `exclude`에 적은 속성이나 클래스가 든 규칙은 빠진다(사실이 폭발하는 속성을 뺄 때 쓴다).

- **실측**(개발 장비, 한 번, 2026-12-23): 원본 100만 사실에 규칙 9개(타입 상속 둘, 역관계, 치역, 연쇄, 이행 등)로 파생 80만 2천 사실. 추론 13.9초, `load` 전체 21.3초(추론 없이 5.2초), 최대 메모리 1.21GB(추론 없이 0.6GB), 파생 파일 126MB. 다시 읽어 질의하기는 6.4초·722MB. 원본 1,000만 사실은 추론 없이는 들어가지만(65초, 3.4GB) 같은 규칙으로 추론하면 내장 저장소의 메모리 한계(4GB)를 넘어 실패한다(지금 쓰는 적재본은 그대로다). 그런 자료는 [디스크 저장소](#디스크-저장소-큰-자료)로 만든다.
- **브라우저 추론과의 관계**: 연쇄를 끄면 Hub 사이트의 `infer()`와 같은 사실 집합이 나온다(고정본 `test/helpers/browser-infer.mjs`와 견주는 테스트로 확인). 역관계는 양쪽 모두 한 번의 선언으로 두 방향을 다 따른다.

### 어디에 두나

- **자료**는 프로젝트 폴더 밖, 이 컴퓨터의 자료 폴더에 둔다: `$AXIOTH_DATA_DIR`, 없으면 `$XDG_DATA_HOME/axioth`, 없으면 `~/.local/share/axioth`의 `projects/<프로젝트 폴더 경로의 해시>/`. 데이터베이스에서 읽은 행이 저장소(git) 작업 폴더에 놓여 실수로 커밋되는 일을 피한다. 적재본마다 `data.nq`, `model.nq`, `derived.nq`(추론으로 얻은 사실), `rules.json`(그 추론에 쓴 규칙), `manifest.json`이 있다.
- **설정**은 프로젝트 폴더의 `.axioth/project.json`에 둔다: `base`(기준 IRI), `db`(연결의 이름. 접속 정보는 `axioth db add`가 따로 보관한다), `keep`, `inference`(추론 설정). 명령줄 옵션이 설정보다 먼저다. 같은 파일에 Workspace 연결(`axioth link`)도 들어 있고, 서로의 항목을 지우지 않는다.
- **매핑과 온톨로지 파일**은 프로젝트 폴더(Workspace에 연결한 폴더가 있으면 그 폴더)에서 찾는다. 판단은 Workspace의 올리기와 같다(`@axioth/core/file-kinds`). 매핑 파일을 명령에 직접 적을 수도 있다. **Workspace에만 있는 파일을 받아 오지는 않는다**: Workspace의 파일 API는 목록(경로, 해시, 크기)만 주고 본문을 주지 않는다.

### 저장소와 질의

- 저장소는 `GraphStore` 약속(적재본 넣기, 질의, 지우기, 세기) 뒤에 있다. 기본은 내장 WASM Oxigraph다. 설치할 것이 없지만 메모리에만 있어서, `query`는 실행할 때마다 적재본 파일을 다시 읽어 들인다.
- 실측(개발 장비, 2026-12-23, 행마다 사실 4개): 10만 사실은 적재 0.7초·최대 메모리 237MB, 다시 읽어 질의하기 0.4초·157MB. 100만 사실(파일 155MB)은 적재 4.9초·687MB, 다시 읽어 질의하기 3.3초·542MB. 32비트 WASM의 메모리 한계가 있으므로 수백만 사실을 넘는 자료는 아래의 디스크 저장소로 만든다.
- `query`는 `SELECT`, `ASK`, `CONSTRUCT`, `DESCRIBE`만 받는다. 바꾸는 질의(`INSERT`, `DELETE`, `LOAD`, `CLEAR`, `DROP`, `CREATE`, `ADD`, `MOVE`, `COPY`, `WITH`)와 바깥을 읽는 질의(`SERVICE`, `FROM`)는 실행하지 않는다. 검사는 `@axioth/core/sparql-read`가 하고, 저장소에는 갱신을 실행하는 길 자체가 없다.
- 내장 저장소의 질의는 중간에 멈출 수 없다(시간 제한이 없다). 빈 노드는 질의 결과에서 저장소가 붙인 이름으로 나온다.
- 추론으로 얻은 사실은 따로 둔다(아래 "추론"). `--scope asserted`는 원본 사실과 모델 사실만 본다.

### 디스크 저장소: 큰 자료

내장 저장소에 사실(원본과 추론)이 100만 개를 넘게 담기면 `load`와 `infer`가 끝에 한 줄을 보인다. 저절로 바꾸거나 받지 않는다.

| 명령 | 하는 일 |
| --- | --- |
| `axioth store install` | 공식 Oxigraph 0.5.13(약 20MB)을 받아 SHA-256을 확인하고 설정 폴더에 둔다 |
| `axioth store use native` | 이 프로젝트의 새 적재본을 디스크 저장소로 만든다. 되돌리려면 use wasm |
| `axioth infer --store native` | 지금 쓰는 적재본을 옮긴다. 데이터베이스를 다시 읽지 않는다 |
| `axioth store` | 상태 |
| `axioth store rm` | 실행 파일을 지운다. 적재본은 남는다 |

- **답은 같다.** 적재, 추론, 되돌리기, 보존, `query`, `explain`, `cq run`, `serve`, `mcp`, `publish`가 어느 저장소에서나 같은 결과를 낸다. CI가 같은 시험을 두 저장소로 돌린다. 읽을 때는 그 적재본을 만든 저장소를 쓴다(manifest의 `store`). 차례를 정하지 않은 행의 차례는 다를 수 있다. 답이 다른 드문 꼴이 둘 있고, 둘 다 디스크 저장소가 표준에 맞는다: `?a !:near +12`의 `+`를 내장 저장소는 경로의 반복으로 읽고(디스크 저장소는 숫자 `+12`), `COUNT(IF(?p > 1, ?p, -5))`처럼 음수를 직접 적은 식이 어떤 행에서 오류이면 내장 저장소는 빈칸을 낸다(디스크 저장소는 그 행을 뺀 건수).
- **받는 것**: 판과 플랫폼(Linux, macOS, Windows의 x64와 arm64)마다의 SHA-256이 코드에 적혀 있다. 다르거나 끊기면 버리고 아무것도 바꾸지 않는다. 적재본을 열 때마다 다시 확인한다(명령마다 한 번, `serve`는 적재본을 넣을 때 한 번). 밖으로 나가지 못하는 컴퓨터에서는 다른 곳에서 받은 파일을 `--file`로 준다. Alpine처럼 musl을 쓰는 Linux에서는 돌지 않는다.
- **포트를 열지 않는다.** 서버로 띄우지 않고, 질의마다 프로세스 하나를 띄워 표준 입출력으로 주고받는다. 다른 프로그램이나 웹 페이지가 `axioth serve`의 짝짓기를 건너 그래프를 읽을 문이 생기지 않는다. 두 번 띄워도 포트가 부딪치지 않고, 여러 명령이 한 적재본을 함께 읽는다.
- **`SERVICE`와 `FROM`**은 저장소도 실행하지 않는다. 질의를 읽어 다시 쓴 것만 엔진에 넘기고, 다시 쓴 글이 같은 뜻으로 읽히지 않으면 묻지 않고 오류를 낸다. SPARQL 1.2의 새 문법(`!!?x`도 그렇다)과 `LATERAL`, IRI 안의 `\u` 표기, 500겹이 넘는 괄호는 내장 저장소에서만 된다. 빈칸 없이 적은 비교 `?p<100&&?p>1`은 `<100&&?p>`가 IRI로 읽혀 거절한다: `<`나 `<=` 뒤에 빈칸을 넣는다.
- **끝낼 때**: `serve`의 시간 제한에 걸리면 엔진 프로세스도 끝난다. `axioth`가 강제로 끝나도 엔진이 남지 않는다. Linux에서는 질의 하나가 컴퓨터 메모리의 절반(적어도 4GB)을 넘게 쓰면 멈춘다. macOS와 Windows에는 메모리 상한이 없다.
- **어디에**: 색인은 적재본 폴더의 `native-0.5.13/`에 있고 적재본과 함께 지워진다. 원천은 N-Quads 파일이라, 색인이 없으면 다시 만든다. 색인이 깨졌다는 오류가 나면 `axioth infer`로 새 적재본을 만든다.
- **작은 자료에는 이득이 없다.** 한 번 넣을 때마다 디스크에 확정하느라 0.2초쯤 들어, 작은 적재도 1~3초가 걸린다.
- **실측**(개발 장비, 저마다 한 번, 2026-12-24. 다른 일도 돌던 컴퓨터라 초는 어림이다). 만들어 낸 주문·고객 자료에 규칙 7개가 사실을 낸다(타입 상속, 역관계, 치역, 연쇄, 이행). 데이터베이스를 읽는 시간은 뺐다. 메모리는 프로세스들의 합의 최대다.

| 원본 사실(추론) | 저장소 | 넣기 | 추론 | 만들 때 메모리 | 디스크 (파일 + 색인) | 질의: 전체 세기 / 한 건 / 조인·합계 / 묶어 세기 | 질의 메모리 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100만 (64만) | 내장 | 5초 | 17초 | 1.0GB | 0.25GB | 13 / 12 / 8 / 7초 | 0.5GB |
| 100만 (64만) | 디스크 | 5초 | 22초 | 0.8GB | 0.25 + 0.5GB | 0.5 / 0.1 / 0.3 / 0.6초 | 0.1GB |
| 500만 (318만) | 내장 | 23초 | 98초 | 4.8GB | 1.3GB | 45 / 37 / 40 / 38초 | 2.4GB |
| 700만 | 내장 | 23초 | 실패(4GB 한계) | 4.9GB | | | |
| 1,000만 (500만에서 멈춤) | 디스크 | 104초 | 423초 | 6.9GB | 2.3 + 3.0GB | 4.2 / 0.1 / 1.8 / 4.1초 | 0.1GB |

  1,000만의 추론은 재던 때의 기본 상한(500만)에 걸려 마지막 규칙의 도중에 멈춘 것이다(끝까지 하면 약 640만). 그 뒤 디스크 저장소의 기본 상한을 올렸고, 다시 재지는 않았다. 색인을 다 만든 뒤 한 번 정리하는 일(1,000만에서 31초)과 그 뒤의 질의는 같은 색인의 사본으로 쟀다. 정리하기 전에는 같은 조인이 9.6초였다. 막 만든 색인을 처음 읽을 때는 디스크에서 읽느라 더 걸린다.

### 컨테이너에서 (실험)

[`docker/Dockerfile`](../../docker/Dockerfile)로 이미지를 직접 만들어 Linux에서 돌릴 수 있다. 쓰는 법은 그 파일의 머리에 있다. `--network host`로만 쓴다: `axioth serve`는 컨테이너에서도 127.0.0.1에만 열리고, 짝짓기 코드는 터미널에 나온다. `-p`로 포트를 잇는 방식은 루프백이 아닌 주소에 열어야 해서 지원하지 않는다. Docker Desktop(macOS, Windows)에서는 확인하지 않았다.

## axioth publish로 로컬 스냅샷 만들기

`axioth publish`로 클래스와 건수를 본다. 예를 들어 `axioth publish --class Order --property amount --dry-run`은 고른 객체의 스냅샷을 자료 폴더에 쓴다. `--out`으로 프로젝트와 연결한 폴더 밖의 다른 위치를 고를 수 있다. 주소에 원본 키가 들어 있을 수 있으므로 결과 파일을 공유하거나 커밋하지 않는다.

원본과 행 값, 표본, RDF 데이터, 스냅샷은 크기에 관계없이 로컬 전용이다. `--yes`나 `--allow-unlabelled`로 서버 전송을 허용할 수 없다. `--remove`도 서버에 요청을 보내지 않는다. 기존 서버 자료는 그대로 남는다. 로컬 적재, 추론, 그래프 탐색에는 Workspace 연결이 필요 없다.

## axioth serve: 브라우저가 붙는 로컬 API

| 명령 | 하는 일 |
| --- | --- |
| `axioth serve` | http://127.0.0.1:17880 에 연다 |
| `axioth serve --allow-origin http://127.0.0.1:3178` | 개발 중인 페이지의 출처를 더한다 |

Workspace와 Studio의 페이지가 브라우저에서 이 컴퓨터의 `axioth serve`를 직접 부른다. 그래프와 DB는 이 컴퓨터를 떠나지 않고, Axioth의 서버는 이 주소에 닿지 않는다. 그래프와 DB는 읽기만 한다. 적재를 시작하거나 적재본을 지우는 주소가 없다. 그 일은 터미널의 `axioth load`, `loads`로만 한다.

AI는 기본으로 부르지 않는다. `--llm`을 주고 띄웠을 때만, 내가 승인한 페이지가 보낸 글을 내 AI로 실행한다(아래 "LLM 실행").

### 누가 무엇을 읽을 수 있나

요청은 아래를 차례로 지나야 한다.

1. **주소**: `127.0.0.1`에만 연다. 다른 컴퓨터에서는 닿지 않는다. `--host 0.0.0.0` 같은 주소는 받지 않는다.
2. **Host**: 요청의 Host가 `127.0.0.1:<포트>`가 아니면 421로 거절한다. 다른 이름이 이 주소를 가리키게 하는 공격(DNS 리바인딩)을 막는다. `localhost`도 받지 않는다: 그 이름은 `::1`로도 풀리고, 거기에는 다른 프로그램이 같은 포트 번호로 앉아 있을 수 있다. 페이지는 `http://127.0.0.1:<포트>`를 글자 그대로 부른다.
3. **Origin**: 허용 목록에 글자 그대로 있는 출처에만 CORS 머리를 준다. 기본은 `https://workspace.axioth.com`과 `https://studio.axioth.com`이고 `--allow-origin`으로 더한다. 와일드카드가 없고, 쿠키를 쓰지 않는다(`Access-Control-Allow-Credentials`를 내지 않는다). 목록에 없는 출처는 403이다.
4. **짝짓기**: 페이지가 연결을 청하면(`POST /v1/pair`) 서버가 일회용 코드를 만들어 **터미널에만** 보인다. 출처와 범위도 함께 뜬다. 사람이 그 코드를 페이지에 입력하면 페이지가 토큰을 받는다(`POST /v1/pair/token`). 코드는 10글자(50비트)이고 2분 동안, 3번까지만 통한다. 코드 자체는 오가지 않는다(아래 "짝짓기의 계산").
5. **토큰**: 256비트 임의의 값. 서버는 해시만 기억한다. 내준 출처에서만, 12시간 동안, `axioth serve`가 떠 있는 동안만 통한다. 비교는 일정 시간에 한다. 페이지는 토큰을 메모리에만 두고 Workspace 서버로 보내지 않아야 한다.
6. **범위**: 터미널에 코드와 함께 뜬 범위만 열린다.

| 범위 | 열리는 것 |
| --- | --- |
| `graph:read` | `GET /v1/loads`, `POST /v1/query`, `POST /v1/explain`, `GET /v1/model` |
| `db:schema` | `GET /v1/db/schema` (테이블, 열, 키, 주석. 행의 값은 없다) |
| `db:sample` | `POST /v1/db/sample` (표본 행. **행의 값이 페이지로 간다**) |
| `graph:read` | `/v1/metrics` 지표 목록, 정의와 검증 사례, 계산과 근거, 후보 검증 |
| `graph:read` + `metrics:write` | `POST /v1/metrics/confirm`, `POST /v1/metrics/reference` 로컬 지표 확정과 소비처 등록 |
| `llm:run` | `GET /v1/llm`, `POST /v1/llm/run`, `POST /v1/llm/cancel` (**내 AI의 사용량을 쓴다**. `--llm`으로 띄웠을 때만 있는 범위다) |

`GET /v1/status`는 토큰 없이도 이름과 버전을 준다(페이지가 프로그램이 떠 있는지 알아보는 데 쓴다). 토큰이 있으면 프로젝트 이름, 지금 쓰는 적재본, LLM 실행이 켜졌는지(`llm`), 내 범위와 만료 시각을 더 준다.

DB는 프로젝트 설정(`.axioth/project.json`의 `db`)에 연결 이름을 적어 두었을 때만 연다. 적지 않았으면 `db:schema`, `db:sample` 범위의 연결 요청부터 거절한다(400, 터미널에 뜨지 않는다). 이름이 없으면 저장해 둔 연결이 하나뿐이어도, `AXIOTH_PG_URL`이 있어도 열지 않는다(409). 상태의 `db`가 말하는 연결이 곧 열리는 연결이다.

### 짝짓기의 계산

터미널의 코드는 사람이 눈으로 옮긴다. 그 코드를 HTTP로 그대로 보내면, 페이지와 서버 사이에 낀 프로그램이 그것을 받아 대신 쓸 수 있다. 그래서 코드를 보내지 않고, 양쪽이 코드에서 같은 열쇠를 만들어 **그 열쇠를 안다는 증명**만 주고받는다.

```
페이지 → POST /v1/pair        { scopes, client, version }             client: 페이지가 만든 임의의 값(32바이트, base64url). version: "axioth-pair/1"
서버   → 202                  { request, server, salt, version, scopes, expiresIn, attempts }
                              (터미널에 출처, 범위, 코드가 뜬다. 응답에는 코드가 없다)
사람이 터미널의 코드를 페이지에 입력한다
페이지 → POST /v1/pair/token  { request, proof }
서버   → 200                  { token, scopes, expiresAt, proof }     틀리면 403 { error: "code", attemptsLeft }
```

- 열쇠 = PBKDF2-HMAC-SHA256(코드, salt, 600,000번), 32바이트. 해시와 반복 수는 버전 글자(`axioth-pair/1`)에 묶인 상수다. 요청으로도 응답으로도 오가지 않고, 서버의 옵션으로도 바꿀 수 없다. 코드는 대문자로 바꾸고 코드의 글자(`2`-`9`, `I`와 `O`를 뺀 `A`-`Z`)만 남긴 글이다.
- 기록 = 다음 일곱 줄을 줄바꿈(`\n`)으로 이은 글: `axioth-pair/1`, 페이지의 출처, **페이지가 부른 주소**(`127.0.0.1:<포트>`), `request`, `client`, `server`, 범위(빈칸으로 이음).
- 페이지의 증명 = base64url(HMAC-SHA256(열쇠, `"client\n"` + 기록)). 서버의 증명 = base64url(HMAC-SHA256(열쇠, `"server\n"` + 기록 + `"\n"` + 토큰)).

**페이지는 이 계산을 직접 쓰지 않는다.** `@axioth/core/pairing`의 `pairWithLocal`을 쓴다. 브라우저와 Node 양쪽에서 돌고(WebCrypto와 fetch만 쓴다), 테스트도 이 함수로 서버와 짝짓는다.

```js
import { pairWithLocal } from '@axioth/core/pairing';

const session = await pairWithLocal({
  port: 17880,                               // 주소는 이 번호에서만 만든다: http://127.0.0.1:17880
  scopes: ['graph:read'],
  readCode: ({ attemptsLeft }) => askUser(), // 사람이 터미널에서 읽어 적은 코드. 틀리면 다시 불린다
});
const answer = await session.fetch('/v1/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
```

방어의 절반은 페이지 쪽에 있다. 페이지가 아래를 어기면 사이에 낀 프로그램이 토큰을 얻는다(어길 때의 결과는 ADR 0028). 그래서 이 함수에는 어길 수 있는 손잡이를 두지 않았다.

| 지켜야 하는 것 | 함수가 지키는 방식 |
| --- | --- |
| 증명에 **실제로 부른 주소**를 넣는다 | 포트 번호 하나만 받는다. 요청을 보내는 주소와 증명에 넣는 주소를 그 번호에서 한 번 만들어 같이 쓴다. 이름(`localhost`)이나 다른 주소를 줄 자리가 없고, 서버가 알려 주는 주소를 쓰지 않는다 |
| 열쇠를 만드는 계산을 약하게 하지 않는다 | 해시와 반복 수가 버전에 묶인 상수다. 응답에서 받지 않는다. 상대가 다른 버전을 말하면 증명을 내지 않고 그만둔다 |
| 서버의 증명을 확인한 뒤에야 토큰을 쓴다 | 서버의 증명이 맞을 때만 토큰을 돌려준다. 틀리면 던진다(`PairingError`, `reason: "server"`) |
| 토큰을 짝지은 주소로만 보낸다 | 돌려주는 `session.fetch`는 경로(`/v1/…`)만 받는다 |

증명에 넣는 범위도 응답이 돌려준 것이 아니라 페이지가 청한 것이다. 페이지는 토큰을 메모리에만 두고 Workspace 서버로 보내지 않아야 한다(이것은 함수가 지켜 줄 수 없다).

**이 방식이 막는 것**

- **다른 웹사이트**: Origin 허용 목록과 CORS에서 막힌다. 코드를 볼 수도 없다.
- **이 컴퓨터의 다른 프로그램이 Origin을 꾸며 연결을 청하는 것**: 터미널에 코드가 뜨지만 그 프로그램은 코드를 볼 수 없다. 사람이 그 코드를 내 페이지에 적어도, 코드는 그 요청에만 묶여 있어 내 페이지의 요청에는 맞지 않는다.
- **페이지와 서버 사이에 낀 프로그램(중계)**: 기본 포트를 먼저 잡은 프로그램이 페이지의 요청을 진짜 서버로 그대로 넘기는 경우다. 페이지의 증명에는 페이지가 부른 주소(가짜의 포트)가 들어 있고, 진짜 서버는 자기 주소에 대한 증명만 받는다. 중계된 증명은 맞지 않고, 가짜는 열쇠가 없어 고쳐 만들 수 없다. 토큰이 나오지 않는다(테스트가 이 공격을 그대로 재현한다).
- **코드를 모르는 가짜 서버**: 서버의 증명을 만들 수 없어 페이지가 버린다.
- **코드 맞히기**: 코드는 32^10(약 1.1×10^15)가지다. 서버에 대고 맞히려면 요청마다 3번, 출처마다 1분에 6번 청할 수 있어 1분에 18번이고, 요청마다 코드가 달라 1년 내내 해도 맞을 확률이 1억분의 1에 못 미친다(약 8×10^-9). 청할 때마다 터미널에 뜬다. 증명을 엿본 쪽이 제 컴퓨터에서 맞혀 보려면 후보마다 PBKDF2 60만 번을 돌려야 한다: 이 저장소의 테스트 기계에서 코어 하나에 약 0.07초, 코드가 사는 2분 동안 20코어로 3만 4천 번(3×10^-11)이다. 반복을 초당 10^10번 하는 그래픽 카드를 가정해도 2분에 200만 번(2×10^-9)이고, 2분이 지나면 코드는 죽는다.

**남는 약점**

- 엄밀한 암호 열쇠 합의(PAKE)는 아니다. 증명을 엿본 쪽은 위의 확률만큼은 코드를 맞혀 볼 수 있다. PAKE는 그 여지를 없애지만 브라우저와 Node의 기본 암호 기능에 없는 타원곡선 연산이 필요해 양쪽에 암호 라이브러리를 들여야 한다. 지금은 들이지 않았다(ADR 0028).
- **같은 사용자로 도는 프로그램**은 터미널의 화면도, 적재본 파일도 읽을 수 있다. 이 문이 지키는 것은 웹 페이지, 다른 사용자의 프로그램, 파일을 읽지 못하게 가둔 프로그램이다.
- 방어의 절반은 페이지에 있다. `pairWithLocal`을 쓰지 않고 계산을 따로 구현한 페이지가 위 표를 어기면 중계와 가짜 서버를 걸러내지 못한다(ADR 0028에 어길 때의 결과).
- 방해는 막지 못한다. 이 컴퓨터의 프로그램은 기본 포트를 먼저 잡거나(아래 "포트"), Origin을 꾸며 한 출처의 자리를 채워 짝짓기를 못 하게 할 수 있다. 읽지는 못한다.
- 짝지은 뒤의 요청과 응답은 이 컴퓨터 안의 평문 HTTP다. 루프백을 엿보려면 관리자 권한이 필요하다.
- Windows에서 같은 포트를 겹쳐 여는 방식의 가로채기는 확인하지 못했다.

### 주소

| 주소 | 받는 것 | 돌려주는 것 |
| --- | --- | --- |
| `POST /v1/query` | `{ query, scope?, limit? }` | SELECT: `{ form, variables, rows, truncated }`(SPARQL JSON의 bindings 꼴). ASK: `{ form, value }`. CONSTRUCT·DESCRIBE: `{ form, ntriples, truncated }` |
| `POST /v1/explain` | `{ s, p, o }`(SPARQL JSON 꼴의 용어) | `{ asserted, derived, derivations }`(`axioth explain --json`과 같다) |
| `GET /v1/model` | | `{ classes: [{ iri, label, instances, declared }], properties: [{ iri, kind, label, domain, range }] }` |
| `GET /v1/loads` | | `{ current, previous, loads }` |
| `GET /v1/db/schema` | `?schema=`, `?table=` (여러 번) | `{ schema, ddl, problems, limits }` |
| `POST /v1/db/sample` | `{ table, rows?, mask? }` | `{ table, asOf, columns, rows }`(가린 열과 이진 열은 `null`) |

- **질의는 읽기만**: `SELECT`, `ASK`, `CONSTRUCT`, `DESCRIBE`. 바꾸는 질의와 바깥을 읽는 질의(`SERVICE`, `FROM`)는 저장소에 가기 전에 글에서 거른다(400, `reason`에 이유). 글 검사 하나에 기대지 않는다: 저장소도 `SERVICE`를 실행하지 않고(바깥으로 요청이 나가지 않는다), 질의가 볼 그래프를 스스로 정해 `FROM`, `FROM NAMED`, `GRAPH`로 범위 밖을 읽지 못하게 한다. 이 둘은 글 검사를 거치지 않고 저장소에 직접 넣어 보는 테스트(`test/store-contract.test.mjs`)가 지킨다.
- **행 상한**: 기본 1,000, 최대 10,000(`limit`). 더 있었으면 `truncated: true`. `SELECT`는 저장소가 상한까지만 만들고 멈춘다(결과를 다 만든 뒤에 자르지 않는다). `CONSTRUCT`와 `DESCRIBE`는 다 만든 뒤에 자르므로, 큰 결과는 시간 제한이 막는다.
- **DB 요청**: 한 번에 2개까지 연다. 넘치면 429(`db_busy`). 표본 응답은 2MB까지이고, 넘치면 들어가는 행까지만 싣고 `truncated: true`로 알린다.
- **시간 제한**: 질의 하나에 10초(`--query-timeout`). 내장 저장소의 질의는 중간에 끊을 수 없어서, 넘기면 그래프를 든 워커 스레드를 끝내고 새로 띄운다(504). 그 뒤에 줄 서 있던 질의는 503을 받고 다시 청하면 된다. 새 워커는 적재본을 다시 읽는다.
- **`scope`**: `all`(기본)은 추론으로 얻은 사실까지, `asserted`는 원본과 모델만, `hierarchy`는 원본과 모델에 계층으로 얻은 사실(하위 클래스와 하위 속성, 동치 포함)만 더한 것이다. `hierarchy`에는 정의역·치역, 역관계, 대칭, 이행, 연쇄로 얻은 사실과 그것에서 다시 나온 사실이 없다: `axioth cq run`의 SHACL 검증이 보는 것과 같다. 파생 사실에는 어느 규칙에서 나왔는지가 적혀 있지 않으므로, 처음 물을 때 그 적재본의 계층 규칙만으로 원본에서 다시 추론한다(그 뒤의 질의는 만들어 둔 것을 쓴다). 만드는 동안 다른 질의는 줄을 서고, 120초 안에 만들지 못하거나 추론의 상한에 걸리면 일부만으로 답하지 않고 409 `{ error: "hierarchy" }`를 준다. 이 범위를 모르는 옛 프로그램은 400 `{ error: "scope" }`를 준다.
- **어느 적재본이 답했나**: 그래프의 답에는 `load`가 붙는다: `{ id, asOf, files, partial, sample, inference, warnings, … }`. `partial`은 추론이 상한에 걸려 일부만 된 적재본, `sample`은 표본 적재본이다. 둘 다 답이 전체와 다를 수 있으므로 페이지가 그렇게 보여 줘야 한다.
- **적재본을 한 번만 넣는다**: 지금 쓰는 적재본을 워커에 넣어 두고, 포인터가 바뀌면(`axioth load`, `loads use`, `rollback`) 새 워커에 새 적재본을 다 넣은 뒤 갈아탄다. 그동안의 질의는 옛 적재본이 답한다. 잠깐 두 벌이 메모리에 있다.
- **요청**: 본문은 JSON(`content-type: application/json`), 256KB까지.
- **기록**: 요청마다 시각, 메서드, 경로, 상태, 출처, 걸린 시간만 터미널에 낸다. 토큰, 코드, 증명, 질의 글, 본문, 행의 값은 내지 않는다. 허용 목록에 없는 출처는 인쇄할 수 있는 ASCII만 100자까지 남긴다(터미널을 조종하는 글자를 찍지 않는다). 연결 코드가 떠 있는 동안에는 기록을 내지 않고(코드가 화면 밖으로 밀리지 않게), 몇 줄이었는지만 뒤에 알린다. 오류 응답에는 DB의 주소와 비밀번호가 없다.
- **포트**: 기본 17880. 쓰이고 있으면 17899까지 다음 번호로 옮기고 **경고한다**: 페이지는 기본 포트부터 찾으므로 거기 있는 프로그램이 먼저 답한다. 그것이 내가 띄운 것이 아니면 무엇인지 확인하고, 페이지에는 옮겨 간 주소를 직접 적는다. 기본 포트의 프로그램은 터미널의 코드를 받아도 연결을 얻지 못한다(위 "이 방식이 막는 것"). `--port`로 준 포트가 쓰이고 있으면 옮기지 않고 그만둔다.
- **`--allow-origin`**: 이 컴퓨터의 주소(`http://127.0.0.1:3178`)를 허용하면 그 포트를 잡는 아무 프로그램이나 그 출처의 페이지를 내놓을 수 있다. 그 포트에서 내 개발 서버가 돌 때만 켠다.

### 무슨 설정으로 만든 적재본인가

`graph:read`를 승인받은 연결이면 `GET /v1/status`의 `load`에 그 적재본을 만든 설정이 더 붙는다. 다른 답의 `load`에는 붙지 않는다.

```json
"base": "https://example.org/data/",
"inference": { "profile": "rdfs-plus", "derived": 120, "ruleSetHash": "sha256:…", "capped": null, "rules": { "subclass": true, "inverse": false, "…": true }, "exclude": ["https://example.org/ns#partOf"], "maxDerived": 100000 }
```

`rules`는 규칙 스위치, `exclude`는 뺀 용어, `maxDerived`는 그 적재본에 건 파생 상한이다. 적어 두지 않은 것은 `null`이다. `http(s):`, `urn:`, `tag:`가 아닌 IRI와 사용자 이름이나 비밀번호가 든 주소도 `null`로 준다(이 컴퓨터의 경로와 접속 주소가 나가지 않게). 항목이 아예 없으면 이것을 모르는 옛 프로그램이거나 `graph:read`가 없는 연결이다.

### 무엇으로 만든 적재본인가

`load.files`는 그 적재본을 만든 매핑과 모델 파일이다. 페이지는 이것으로 "이 적재본이 프로젝트의 지금 모델로 만든 것인가"를 견준다. `GET /v1/status`의 `load`, `GET /v1/loads`의 적재본마다, 그래프의 답마다 붙는다(범위는 그대로 `graph:read`이고, `status`는 토큰이 있을 때만 준다).

```json
"files": {
  "mappings": [{ "path": "mappings/shop.r2rml.ttl", "sha256": "9f2c…", "contentHash": "axioth-content/1:9f2c…" }],
  "model": [{ "path": "ontology/shop.ttl", "sha256": "41ab…", "contentHash": "axioth-content/1:c07e…" }]
}
```

- `path`: 모델 폴더(프로젝트 폴더, Workspace에 연결했으면 연결한 폴더) 기준의 상대 경로. 폴더 밖의 매핑을 명령에 직접 적었으면 파일 이름만이다. 절대 경로는 내보내지 않는다. Workspace에 올린 경로에는 앞에 말이 더 붙을 수 있으니(`axioth push`의 `as`) 경로가 아니라 해시로 견준다.
- `sha256`: 파일 바이트의 SHA-256(16진수). 같으면 같은 파일이다.
- `contentHash`: 만든 날짜와 줄바꿈을 뺀 내용의 해시. 견줄 때는 이것을 쓴다. 스키마에서 만든 온톨로지에는 만든 날짜(`dcterms:created`)가 들어가, 다음 날 다시 만들면 내용이 같아도 `sha256`이 다르다. 바이트 해시만 주면 멀쩡한 적재본을 다시 만들라고 하게 된다.
- `model`에는 온톨로지, 정렬, vendor, `rules.json`이 들어간다(`@axioth/core/file-kinds`의 `ontology`, `alignment`, `vendor`, `rules`). 셰이프와 질의는 적재에 쓰이지 않아 없다.
- **없는 값은 `null`이다.** 이 값을 적기 전에 만든 적재본은 `contentHash`가 `null`이고, 파일을 아예 적지 않은 적재본은 목록이 `null`이다. "다르다"가 아니라 "알 수 없다"로 보여 줘야 한다(`sha256`이 같으면 같다고 해도 된다). 빈 목록 `[]`은 그런 파일 없이 만들었다는 뜻이다. `axioth infer`는 모델만 새로 적으므로, 옛 적재본에서 만든 것은 매핑의 `contentHash`가 여전히 `null`이다.

**계산**: `@axioth/core/content-hash`의 `contentHash(text)`. 적재할 때도 이 함수로 센다.

1. 파일을 UTF-8 글로 읽는다. 맨 앞에 BOM이 있으면 뗀다.
2. `\r\n`을 `\n`으로 바꾼다(Windows의 git이 바꿔 놓은 줄바꿈).
3. 온톨로지 머리 문장, 곧 `<IRI> a owl:Ontology ;`인 줄로 시작해 `;`로 끝나는 들여 쓴 줄들이 이어지는 문장 안에서, `dcterms:created "YYYY-MM-DD"^^xsd:date`가 한 줄을 차지하면 그 날짜를 빈 글로 바꾼다(`dcterms:created ""^^xsd:date`). 다른 대상의 만든 날짜는 자료이므로 그대로 둔다.
4. 그 글의 UTF-8 바이트의 SHA-256을 16진수로 적고 앞에 `axioth-content/1:`을 붙인다. 규칙이 바뀌면 이 이름이 바뀐다. 이름이 다른 두 값은 견줄 수 없다("알 수 없다").

주석, 빈칸, 문장의 차례가 다르면 다른 내용이다. 뜻이 같은 두 파일을 다르다고 할 수는 있어도, 다른 모델을 같다고 하지는 않게 정했다.

```js
import { contentHash } from '@axioth/core/content-hash';
const now = new Set(await Promise.all(projectModelFiles.map((f) => contentHash(f.text))));
const recorded = load.files.model?.map((f) => f.contentHash);
const known = recorded?.every((h) => h?.startsWith('axioth-content/1:'));
const same = known && now.size === new Set(recorded).size && recorded.every((h) => now.has(h)); // known이 아니면 "알 수 없다"
```

이 값은 무엇으로 만들었는지만 말한다. 추론 설정이 같은지는 `inference.ruleSetHash`로, 일부 매핑만 실행했는지(`--only`)는 `warnings`로 본다.

HTTP 층은 Node의 `node:http` 위에 웹 표준 `Request → Response` 함수 하나로 썼다. 주소가 열 개 남짓이라 프레임워크를 들이지 않았다(의존성이 늘지 않는다).

### LLM 실행: 페이지가 내 AI를 쓰게 하기 (기본 꺼짐)

| 명령 | 하는 일 |
| --- | --- |
| `axioth llm` | 쓸 수 있는 AI와 상태 |
| `axioth llm login chatgpt` | Codex 없이 ChatGPT 계정으로 로그인한다(내 ChatGPT 요금제) |
| `axioth llm logout chatgpt` | 해지하고 토큰을 지운다 |
| `axioth llm key set anthropic --model claude-haiku-5-5` | API 키를 이 컴퓨터에 넣는다(키는 묻는 말에 답하거나 표준 입력으로) |
| `axioth llm use anthropic` | 준비된 것이 여럿일 때 먼저 쓸 것 |
| `axioth llm test` | 짧은 질문 하나를 보내 본다(사용량을 한 번 쓴다) |
| `axioth llm browsers` | 코드 없이 다시 연결할 수 있게 기억된 브라우저 |
| `axioth llm browsers forget <이름>` | 하나를 끊는다. 모두 끊으려면 --all |
| `axioth serve --llm` | 켠다. 주지 않으면 `/v1/llm` 주소가 없다(404) |
| `axioth serve --llm --llm-hourly 20` | 한 시간에 20번까지 |
| `axioth serve --llm --llm-chatgpt-origin http://localhost:3000` | 이 컴퓨터에서 개발하는 Workspace도 ChatGPT 로그인을 쓰게 한다 |

Workspace의 AI 기능(질문에서 화면 정의 만들기, 역량 질문 제안 등)이 Axioth의 서버 대신 **사용자 본인의 AI**로 돌 수 있게 하는 길이다. 페이지가 시스템 글, 사용자 글, JSON 스키마를 보내면 이 프로그램이 내 AI에 그대로 물어 스키마에 맞는 JSON 하나를 돌려준다.

- **기본은 꺼져 있다.** `--llm` 없이 띄우면 세 주소가 없고(토큰이 있어도 404), `llm:run` 범위의 연결 요청도 거절한다(400. 터미널에 뜨지 않는다).
- **내 자격으로, 내 컴퓨터에서 나간다.** 글은 내가 고른 AI의 제공자에게만 간다(로컬 모델이면 어디로도 가지 않는다). Axioth의 서버를 거치지 않는다.
- **뜻을 모른다.** 프롬프트도 기능 이름도 이 프로그램에 들어 있지 않다. 받은 글을 디스크에도 기록에도 남기지 않는다.
- **그래프와 이어지지 않는다.** `llm:run`은 그래프도 DB도 읽지 못하고, LLM 실행 안에서 그래프를 조회하는 길이 없다. 질의 결과가 AI로 가지 않는다는 원칙은 그대로다.
- **고르면 브라우저를 30일 기억한다.** 아래 "브라우저 기억하기".
- **읽는 범위와 따로 승인한다.** 짝짓기 때 터미널에 `llm:run  내 AI에 요청 보내기(…내 계정의 사용량을 씁니다)`가 보인다.

#### 브라우저 기억하기

연결할 때 페이지에서 "이 브라우저 기억"을 고르면, 새로 고치거나 새 탭을 열거나 `axioth serve`를 다시 띄워도 코드 없이 AI에 다시 연결된다. 고르지 않으면 탭을 닫을 때 끊긴다.

- **`llm:run`만** 기억한다. 그래프와 DB는 언제나 코드가 필요하다.
- **30일**이다. 짝지은 때부터 세고, 써도 늘지 않는다.
- 기억을 청한 것은 터미널에 코드와 함께 보인다. 다시 연결될 때도 한 줄이 뜬다.
- 끊는 명령은 `axioth llm browsers forget <이름>`이다. 떠 있는 `axioth serve`에도 바로 통하고, 돌던 실행도 멈춘다. 그 기억을 만든 연결도 함께 끊긴다.
- `--llm` 없이 띄우면 기억된 브라우저도 AI를 쓰지 못한다. 기억은 남아 있다.
- 브라우저에는 토큰이 남지 않는다. 꺼낼 수 없는 키만 있다. 이 컴퓨터에는 `remembered.json`(0600)에 브라우저의 공개 키와 이 프로그램의 키가 있다. 이 파일이나 폴더를 나만 쓰게 만들 수 없으면 기억하지 않는다.
- 다시 연결할 때 양쪽이 서로를 확인한다. 같은 포트를 다른 프로그램이 잡고 있으면 페이지가 그만둔다.

페이지는 `@axioth/core/pairing`의 함수만 쓴다.

```js
import { forgetLocal, pairWithLocal, reconnectLocal, rememberedLocal } from '@axioth/core/pairing';

const kept = await rememberedLocal({ account });              // { port, createdAt, expiresAt } 또는 null. 프로그램을 부르지 않는다
const session = kept ? await reconnectLocal({ account })      // 코드 없이. 범위는 llm:run뿐
  : await pairWithLocal({ port, scopes: ['llm:run'], remember: true, account, readCode });
session.remembered;                                           // { expiresAt } 또는 null
session.rememberProblem;                                      // remember를 줬을 때: null | 'unsupported' | 'program' | 'storage'
await forgetLocal({ account, session });                      // { program }. 양쪽에서 지우고 끊는다
```

- `account`는 한 브라우저를 여럿이 쓸 때 기억을 가르는 이름이다(예: 로그인한 사람의 ID). 브라우저 밖으로 나가지 않는다.
- 기억하지 못해도 짝짓기는 된다. `unsupported`는 프로그램이 옛 판이고, `program`은 프로그램이, `storage`는 브라우저가 저장하지 못한 것이다. `readCode`가 받는 `remember`로 코드를 입력하기 전에도 알 수 있다.
- 다시 연결해 받은 토큰은 한 시간 산다. 401이면 `reconnectLocal`을 다시 부른다.
- `reconnectLocal`이 던지는 `PairingError`의 `reason`: `none`(기억이 없거나 지남. 부르지 않았다), `forgotten`(프로그램이 모른다. 코드로 다시), `llm`(`--llm` 없이 떠 있다), `server`(전에 짝지은 프로그램이 아니다), `version`(옛 판이다), `refused`(429면 잠시 뒤에), `unreachable`, `timeout`, `aborted`.
- `GET /v1/status`의 `remember`가 `"axioth-remember/1"`이면 기억을 지원한다. `--llm`으로 띄웠을 때만 있다. 다시 연결한 토큰으로 보면 `project`, `load`, `db`가 없다.

```
페이지   → POST /v1/pair            { …, remember: { version, key } }      key: 페이지의 공개 키(P-256, raw, base64url)
프로그램 → 202                      { …, remember: { version, memory, key } }   저장할 수 없으면 null. 짝짓기의 기록에 네 줄이 붙는다: 버전, 페이지의 키, memory, 프로그램의 키
프로그램 → 200 (/v1/pair/token)     { …, remember: { expiresAt } }

페이지   → POST /v1/remember        { memory, client, version }
프로그램 → 200                      { request, server, version, proof }    proof: "program\n" + 기록의 서명
페이지   → POST /v1/remember/token  { request, proof }                     proof: "page\n" + 기록의 서명
프로그램 → 200                      { token, scopes, expiresAt, proof }    proof: "token\n" + 기록 + "\n" + 토큰의 서명
페이지   → POST /v1/remember/forget (토큰으로)
```

- 기록 = `axioth-remember/1`, 출처, 페이지가 부른 주소, `memory`, `request`, `client`, `server`, `llm:run`을 줄바꿈으로 이은 글. 서명은 ECDSA P-256, SHA-256이다.
- 거절: 모르는 기억은 404 `unknown`(끊음, 만료, 다른 출처가 모두 같다), `--llm`이 꺼졌으면 409 `no_llm`, 한 출처가 1분에 6번을 넘으면 429 `too_many`, 서명이 틀리면 403 `proof`.

왜 이렇게 했는지와 남는 약점은 ADR 0037에 있다.

**드라이버**(AI 하나를 부르는 방법)는 코드에 적힌 등록부(`src/serve/llm/drivers/index.mjs`)에서만 나온다. 한 줄이 플랫폼 하나다. `GET /v1/llm`이 그 목록을 플랫폼마다의 상태(깔려 있는가, 로그인했거나 키가 있는가, 고를 모델)와 함께 돌려주고, 페이지는 준비된 것 가운데서 고른다.

| 드라이버 | 부르는 것 | 준비 |
| --- | --- | --- |
| `codex` | 이 컴퓨터에 깔린 Codex(`codex exec`)를 **가둔 채로** 실행한다. 내가 로그인한 계정(ChatGPT 요금제)으로 돈다 | Linux(WSL 포함), bubblewrap(`/usr/bin/bwrap`), npm으로 깐 Codex 가운데 확인한 판(지금은 0.178.0), `codex login`. 하나라도 아니면 쓸 수 없고 `detail`이 이유를 말한다. 감지: 격리 안에서 `codex --version`, `codex login status`, `codex debug models --bundled`(셋 다 모델을 부르지 않는다) |
| `claude-code` | 이 컴퓨터에 깔린 Claude Code(`claude -p`). 내가 로그인한 계정(Claude 요금제)으로 돈다 | Claude Code를 깔고 `claude`로 로그인. 감지: `claude --version`, `claude auth status`. 모델은 `sonnet`(기본), `haiku`, `opus` |
| `chatgpt` (`experimental`) | OpenAI의 Responses API. 내가 로그인한 ChatGPT 계정의 요금제로 돈다. Codex가 필요 없다 | `axioth llm login chatgpt`. 자세한 것은 아래 |
| `anthropic`, `openai`, `gemini`, `openrouter` | 그 제공자의 API. 주소는 코드에 고정돼 있다 | `axioth llm key set <제공자> --model <모델>`. 키는 설정 폴더의 `llm.json`(나만 읽는 파일, 0600)에만 둔다. 환경 변수의 키는 쓰지 않는다 |
| `ollama` | 이 컴퓨터의 Ollama(`OLLAMA_HOST`, 없으면 `127.0.0.1:11434`) | `ollama serve`가 떠 있고 내려받은 모델이 있으면 된다. 작은 모델은 답의 질이 낮을 수 있다 |
| `echo` | 아무것도 부르지 않는다. 스키마에 맞는 값 하나를 언제나 같게 돌려준다 | `--llm-echo`를 줬을 때만 목록에 나온다. 연결과 화면을 시험할 때 쓴다 |

새 플랫폼은 드라이버 파일 하나(`drivers/<이름>.mjs`: 감지 규칙 `detect`와 실행 `run`)와 등록부의 한 줄로 더한다. 꼴과 지킬 것은 `src/serve/llm/driver.mjs`에 있다. 프로그램을 실행하는 드라이버가 쓸 단 하나의 길은 `process.mjs`다.

**이 컴퓨터의 도구를 실행하는 드라이버(`codex`, `claude-code`)**

- 사용자가 깔고 **직접 로그인한** 프로그램을 그대로 실행한다. Axioth는 로그인 정보를 읽지 않고, 로그인 화면을 띄우지 않고, 그 프로그램을 고치지 않는다. 목록의 `notice`가 이것을 한 줄로 말한다(연결 화면에 쓴다).
- 환경 변수의 API 키(`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`)는 그 프로그램에 넘기지 않는다. 사용자가 그 도구에 로그인한 자격으로만 돈다.
- 인자는 코드에 적힌 그대로다. 페이지의 글은 표준 입력과 임시 폴더의 파일로만 간다. 예외 하나: Claude Code는 스키마를 파일로 받지 않아 `--json-schema`의 값 하나로 넘긴다(다시 쓴 JSON이라 `{`로 시작하고, 셸을 거치지 않는다. 100KB까지).
- **Codex는 가둔다.** Codex는 명령을 실행하고 파일을 읽는 도구를 가진 에이전트이고, 제 `--sandbox read-only`는 쓰기만 막는다(읽기는 디스크 전체가 열린다). 그래서 모델이 무엇을 시켜도 내 파일이 답에 들어올 수 없게 세 겹을 둔다.
  1. 운영체제의 격리(bubblewrap). 안에서 보이는 파일은 Codex의 실행 파일, 이 실행의 작업 폴더, 로그인 파일(`auth.json`), 인증서 묶음, `resolv.conf`, 새로 쓴 `hosts`뿐이고 모두 읽기 전용이다. 홈 폴더도, `~/.codex/AGENTS.md`도, 셸도 없다.
  2. Codex의 권한 프로필. 1에 남는 로그인 파일까지 도구와 명령이 읽지 못하게 전부 거부하고 작업 폴더만 연다.
  3. 도구 끄기. 모델에게 가는 도구는 `request_user_input` 하나다(사용자에게 묻는 도구인데, 답할 사람이 없다). Codex의 기능을 끄는 것만으로는 모자랐다: Codex는 모델에 딸린 정보를 보고 도구를 더하고, 기본 모델에는 `exec`, `spawn_agent`(하위 에이전트), `apply_patch`, MCP 자원 읽기가 남아 있었다. 그래서 Codex 자신의 모델 목록에서 도구를 켜는 칸을 비워 돌려준다(`model_catalog_json`, `agents.enabled=false`). 고를 수 있는 모델마다 시험한다.
  2와 3은 Codex가 지키는 것이라 판이 바뀌면 달라질 수 있다. 그래서 **진짜 Codex로 시험을 지난 판만** 실행한다(`drivers/codex.mjs`의 `VERIFIED`, `test/serve-llm-codex.test.mjs`). Codex를 새 판으로 올리면 그 판을 확인해 더할 때까지 `codex`는 "쓸 수 없음"이 된다.
- **페이지의 글이 하위 에이전트나 도구로 사용량을 불리지 못하게 한다.** 그래도 도구가 돈 사건이 Codex의 출력에 보이면 그 자리에서 실행을 끊고, 없는 도구를 부르는 것도 두 번을 넘으면 끊는다(`upstream_error`, `detail: "tool_blocked"`). 끊기 전에 이미 나간 요청의 사용량은 쓴 것이다. 길게 생각하거나 길게 답하게 하는 것은 막지 못한다. 그것은 `timeoutMs`와 시간당 상한이 막는다.
- **감지할 때 본 실행 파일만 실행한다.** 링크를 푼 경로, inode, 크기, 고친 시각이 달라졌으면(그 사이의 업데이트나 바꿔치기) `not_installed`로 끝내고, 다음 감지가 새 파일을 본다. 대조하고 실행하기까지의 아주 짧은 틈은 남는다. 그 틈에 바꿀 수 있는 것은 이미 내 계정으로 파일을 쓰는 프로그램이다.
- 격리 안에서는 Codex가 로그인을 갱신하지 못한다(갱신한 것을 내 파일에 적을 수 없어 로그인이 풀리는 것을 막는다). 오래 쓰지 않아 로그인이 만료됐으면 `signed_out`(`detail: "run_codex_once"`)으로 곧 끝난다. 갱신 토큰은 어디로도 나가지 않는다. 터미널에서 `codex`를 한 번 쓰면 Codex가 스스로 갱신한다. 로그인을 운영체제의 열쇠고리에 둔 Codex는 쓸 수 없다.
- 실행 파일은 시작할 때 절대 경로를 한 번 정하고 터미널에 보인다. 프로젝트 폴더 안의 것(그 안을 가리키는 링크도), `node_modules/.bin`의 것, PATH의 상대 경로는 쓰지 않는다. 도구를 새로 깔았으면 `axioth serve`를 다시 띄운다.
- Ubuntu 24.04 뒤의 판처럼 AppArmor가 사용자 이름 공간이나 bwrap 안의 격리를 막는 컴퓨터에서는 `codex`를 쓸 수 없다고 나온다(감지할 때 격리를 실제로 만들어 본다). 그 보호를 푸는 것은 이 컴퓨터 전체에 영향을 주므로 권하지 않는다. OpenAI API 키를 쓴다.
- Claude Code의 스키마는 명령줄 인자라 **같은 컴퓨터의 다른 계정이 프로세스 목록에서 볼 수 있다.** 페이지는 민감한 이름(고객 이름, 내부 코드명 같은 클래스·속성 이름)을 스키마에 넣지 말고 글로 보낸다. 글은 표준 입력과 나만 읽는 파일로 간다.
- 손을 뗀다. Claude Code: `--tools ""`, `--strict-mcp-config`, `--disable-slash-commands`, `--no-session-persistence`, `--restricted`(사용자·프로젝트 설정 파일을 읽지 않아 사용자의 훅이 돌지 않는다). 둘 다 새로 만든 빈 임시 폴더에서 돌고 끝나면 지운다.
- Codex의 사용 통계는 끈다(`analytics.enabled=false`). 켜져 있으면 Codex가 실행마다 `ab.chatgpt.com`과 `chatgpt.com`으로 통계를 보낸다. 남는 연결은 모델의 주소와, ChatGPT 로그인일 때 Codex가 계정과 그 설정을 묻는 `chatgpt.com`이다.
- Codex는 시스템 글을 따로 받지 않아 시스템 글과 사용자 글을 이어 넘긴다. 모델은 고를 수 있다: 목록은 Codex가 가진 것이고, ChatGPT 로그인이면 Codex가 이 계정용으로 받아 둔 목록(`~/.codex/models_cache.json`의 이름, 보임, 순서만 읽는다)에 보이는 것으로 좁힌다. 맨 앞이 기본값이다. `~/.codex/config.toml`에 정한 모델은 따르지 않는다. 받아 둔 목록이 오래됐으면 계정에서 되지 않는 모델이 보일 수 있고, 고르면 `upstream_error`다.
- 두 도구 모두 `maxTokens`를 받지 않는다(무시된다). 답이 길어지는 것은 `timeoutMs`가 막는다.
- **도구가 붙이는 문맥만큼 입력 토큰을 더 쓴다**(실측): Codex는 짧은 글에 입력 7,872토큰(기본 모델, 출력 15토큰, 6.0초. 가둔 뒤 한 번 잰 것), Claude Code는 약 1,200토큰. 가두기 전의 Codex는 14,000토큰쯤이었다. 7,872를 잰 뒤에 도구를 더 비워 요청이 더 작아졌는데, 그 뒤의 토큰은 재지 않았다. 모델마다 다르다. 응답의 `usage`에 그대로 나온다.
- 한도에 걸렸을 때와 로그인이 풀렸을 때의 출력은 재지 못했다. 그 둘은 도구가 낸 글의 낱말로 어림해 `upstream_limit`, `signed_out`으로 가른다. 어림이 빗나가면 `upstream_error`가 된다.
- Claude Code의 옛 판이 `--restricted`를 모르면 실행이 `upstream_error`로 끝난다. 2.1.357에서 확인했다.

구독 로그인을 다른 프로그램에서 쓰는 것을 약관이 금지한 플랫폼은 프로그램을 실행하는 드라이버로 넣지 않고 API 키로만 지원한다. Gemini가 그렇다: 목록의 `notice`에 그 이유가 붙는다.

**ChatGPT 로그인(`chatgpt`)**

[Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source)의 오픈소스 앱용 길을 쓴다. 가짜 서버로만 시험했고 진짜 계정으로는 아직 돌려 보지 않았다.

- `axioth llm login chatgpt`가 브라우저에서 OpenAI의 로그인 화면을 연다. 비밀번호는 거기에만 입력한다. 이 컴퓨터의 시계가 5초 넘게 늦으면 로그인을 확인할 수 없어, 시계를 맞추라고 알리고 끝낸다. 브라우저는 `127.0.0.1`의 빈 포트로 돌아오므로 **브라우저와 `axioth`가 같은 컴퓨터에 있어야 한다**(문서에 기기 코드 방식이 없다).
- 브라우저를 여는 명령의 인자는 같은 컴퓨터의 다른 사용자도 볼 수 있다. 그래서 거기에는 로그인에 끼어들 수 있는 진짜 주소 대신, 그리로 넘겨주는 `127.0.0.1`의 주소만 넣는다. 처음 연 브라우저에만 넘겨주고, 다른 곳에서 또 열리면 로그인을 멈추고 저장하지 않는다. 남이 내 브라우저보다 먼저 열어 **내 브라우저가 열리기도 전에** 로그인을 다 마치는 경우는 막지 못한다. 컴퓨터를 여럿이 함께 쓰면 `--no-browser`를 쓴다(주소가 이 터미널에만 보인다). 끝난 뒤에 나오는 이메일이 내 것인지 본다.
- 미리 등록해 둔 클라이언트 ID가 없다. 처음 로그인할 때 사용자마다 하나씩 발급되고, 다음 로그인부터 그것을 쓴다. 계정이 여럿이면 `--new`로 더하고 `--account <번호>`로 고른다.
- 토큰은 설정 폴더의 `chatgpt.json`(나만 읽는 파일, 0600)에만 있다. 인증 서버와 요청의 머리로만 나가고, 페이지, 화면, 기록, 오류에는 나오지 않는다. ID 토큰은 저장하지 않는다. 계정의 이메일은 저장하고 터미널에만 보인다. 파일이 다른 사용자도 읽을 수 있게 열려 있으면 읽을 때 0600으로 되돌리고 터미널에 알린다(Windows에는 이 권한이 없다).
- 접근 토큰은 1시간짜리이고 만료 2분 전부터 스스로 갱신한다. 갱신 토큰은 한 번 쓰면 바뀌므로, 여러 `axioth`가 함께 돌아도 한 번만 갱신하도록 잠근다(`chatgpt.lock`). 30일 동안 쓰지 않으면 다시 로그인한다. 갱신하는 중에 Ctrl+C를 누르면 새 토큰을 저장한 뒤에 끝난다.
- 토큰을 갱신한 뒤에도 추론이 401이면 목록에 `signed_out`으로 나온다. 바로 `axioth llm login chatgpt`로 다시 로그인하면 된다. 토큰은 지우지 않고, 10분이 지나면 한 번 더 써 본다(OpenAI의 일시적인 문제였으면 저절로 풀린다). 한도, 권한, 서버의 고장, 연결 실패는 로그인의 상태를 바꾸지 않는다.
- 등록은 됐는데 로그인을 끝내지 못했으면, 다음 로그인이 그때 발급된 ID를 한 번 이어 쓴다. 요금제를 허락하지 않았거나 거절된 로그인 위에 다시 로그인하면 옛 로그인을 먼저 해지한다.
- `axioth llm logout chatgpt`는 OpenAI에 해지를 청하고 토큰을 지운다. 해지를 확인하지 못하면 토큰은 지우되 그렇다고 말하고 1로 끝난다.
- **`workspace.axioth.com`과 `studio.axioth.com`, `axioth llm test`가 보낸 글만 실행한다.** 약관이 연결한 앱의 일에만 요금제를 쓰라고 하기 때문이다. `--allow-origin`으로 더한 다른 곳에는 목록에서 준비 안 됨(`origin_not_allowed`)으로 나오고 `default`도 되지 않으며, 실행은 `not_installed`로 거절한다.
- **이 컴퓨터에서 띄운 화면은 따로 켠다.** Workspace를 이 컴퓨터에서 개발하면 `axioth serve --llm --llm-chatgpt-origin http://localhost:<포트>`로 띄운다. 적은 그 출처(포트까지)만 되고, `--allow-origin`으로도 더한 것이 되어 따로 적지 않아도 된다. 코드를 입력하는 짝짓기는 그대로 한다. `http://localhost`와 `http://127.0.0.1`만 받는다. 켜지 않았으면 목록과 실행의 `detail`이 그 화면에 맞는 옵션을 그대로 알려 준다. 그 포트를 잡은 것이 무엇인지는 `axioth`가 알 수 없으므로 Axioth의 화면일 때만 켠다.
- 도구를 싣지 않는다. JSON 스키마 출력이 이 길에서 되는지 OpenAI의 문서에 없어, 스키마를 글로 알려 주고 **받은 뒤에 검사한다**. 맞지 않으면 `bad_output`이다.
- `maxTokens`는 이 길이 받지 않아 무시된다.
- 모델은 OpenAI가 이 계정에 보여 주는 목록이고 하루에 한 번 새로 받는다.
- 한도에 걸리면 `upstream_limit`(`detail: "chatgpt_usage_limit"`)이다. 페이지는 [ChatGPT의 사용량 설정](https://chatgpt.com/settings/usage)으로 안내한다. 언제 풀리는지는 알 수 없다.

**주고받는 것**(모두 `llm:run` 토큰이 필요하다)

```
GET  /v1/llm         → { drivers: [{ id, label, kind, installed, signedIn, ready, models, defaultModel, reason?, detail?, notice?, experimental? }], default, limits }
POST /v1/llm/run     { driver, model?, system, user, schema, maxTokens?, timeoutMs?, id? }
                     → 200 { ok: true, data, usage?, driver, model, ms, id? }
                     → 그 밖 { ok: false, error, … }
POST /v1/llm/cancel  { id? } → 200 { ok: true, cancelled }
```

- `drivers`의 순서가 고르는 순서다(`axioth llm use`로 고른 것이 맨 앞). `default`는 준비된 것 가운데 맨 위의 이름이고, 없으면 `null`이다. `ready`는 `installed`와 `signedIn`이 참이고 고를 모델이 있다는 뜻이다. `kind`는 `api-key`, `local`, `cli`(내가 로그인한 구독으로 돈다: 이 컴퓨터의 도구, ChatGPT 로그인), `test` 가운데 하나다. `detail`은 준비되지 않았을 때 무엇을 하면 되는지, `notice`는 연결 화면에 보일 한 줄(누구의 자격으로 어디서 실행되는지, 이 길로만 지원하는 이유)이다. 목록에는 키도 주소도 없다.
- `reason`은 준비되지 않은 이유의 이름이다. 준비됐으면 없다. 409 `not_installed`와 `signed_out`의 응답에도 같은 이름이 실린다. 화면은 `detail`의 글이 아니라 이것으로 갈라 본다.

  | `reason` | 뜻 |
  | --- | --- |
  | `not_found` | 프로그램을 찾지 못했다 |
  | `unsupported_version` | 깔려 있지만 안전한지 확인하지 않은 판이나 꼴이다(Codex). 확인한 뒤에 실행 파일이 바뀐 것도 이것이다 |
  | `unsupported_os` | 이 운영체제에서는 쓸 수 없다(Codex) |
  | `no_isolation` | 가둘 수 없다: bubblewrap이 없거나 격리가 막혀 있다(Codex) |
  | `not_running` | 로컬 서버가 떠 있지 않다(Ollama) |
  | `signed_out` | 로그인하지 않았다, 키가 없거나 거절됐다, ChatGPT 요금제를 쓰는 것을 허락하지 않았다 |
  | `origin_not_allowed` | 이 페이지의 출처에서는 쓸 수 없다(`chatgpt`) |

  맞는 이름이 없으면 준비되지 않았어도 `reason`이 없다: 쓸 수 있는 모델이 없을 때(`installed`와 `signedIn`은 참)와, 상태를 묻는 것이 시간 안에 끝나지 않았을 때다.
- `limits`: `{ concurrent: 1, perHour, remaining, busy, timeoutMs: { default: 120000, min: 1000, max: 600000 }, maxTokens: { default: 6000, min: 1, max: 32000 } }`.
- `model`은 그 드라이버의 `models`에 있는 이름이어야 한다. 적지 않으면 `defaultModel`을 쓴다.
- `schema`는 뿌리가 객체인 JSON 스키마다. 답을 이 스키마에 대 보고, 맞지 않으면 돌려주지 않는다(`bad_output`). 검사하는 낱말: `type`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, `anyOf`, `oneOf`, `allOf`, `$ref`(`#/$defs/…`, `#/definitions/…`), `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`. `format`과 `pattern`은 받되 검사하지 않는다(페이지가 준 정규식을 여기서 돌리지 않는다). 설명용 낱말(`title`, `description`, `default` 등)은 읽고 넘긴다. 그 밖의 낱말이 있으면 400이다. 페이지는 받은 답을 제 검사(zod 등)로 한 번 더 봐야 한다.
- `usage`는 `{ inputTokens?, outputTokens?, cachedInputTokens? }`이고, 제공자가 알려 준 수 그대로다.
- `id`는 페이지가 붙이는 실행의 이름(영숫자, `-`, `_`로 8~64자)이다. 취소할 때 그 실행만 가리키는 데 쓴다.
- 답을 조각으로 흘려보내는 방식(`stream`)은 아직 없다. `stream: true`는 400이다.

**실패의 이름.** 페이지는 HTTP 상태가 아니라 `error`로 갈라 본다.

| `error` | 상태 | 뜻 | 함께 오는 것 |
| --- | --- | --- | --- |
| `request` | 400 | 요청의 꼴이 틀렸다 | `field`(틀린 항목. 모르는 이름이 있으면 `unknown`), 경우에 따라 `allowed`, `reason`, `path` |
| `busy` | 429 | 이미 하나가 돌고 있다. 줄을 세우지 않는다 | |
| `rate_limited` | 429 | 이 프로그램의 시간당 상한을 넘었다 | `retryAfter`(초), `perHour` |
| `not_installed` | 409 | 그 AI가 없다(Ollama가 떠 있지 않다, 모델이 없다). 깔려 있어도 안전하게 실행할 수 없는 Codex(다른 운영체제, 확인하지 않은 판, 확인한 뒤에 바뀐 실행 파일)와, 이 출처에서 쓸 수 없는 `chatgpt`도 이것이다 | `reason`, `detail` |
| `signed_out` | 409 | 키가 없거나 제공자가 거절했다 | `reason: "signed_out"`, `upstreamStatus`, Codex의 로그인이 만료됐으면 `detail: "run_codex_once"` |
| `upstream_limit` | 429 | 제공자의 사용 한도에 걸렸다 | `retryAfter`(초)나 `resetsAt`(ISO 시각)이 있으면 함께 |
| `upstream_error` | 502 | 제공자가 실패했다 | `upstreamStatus`, Codex가 도구를 쓰려 해서 끊었으면 `detail: "tool_blocked"`. `chatgpt`의 `detail`: `plan_not_eligible`(이 계정이나 요금제로는 쓸 수 없다. 다시 로그인해도 같다), `try_later`, `not_permitted`, `unsupported`, `interrupted`, `network`, `login_server`, `login_busy` |
| `bad_output` | 502 | 답이 JSON이 아니거나 스키마에 맞지 않는다 | `detail`: `not_json`, `schema`(+`path`), `truncated`, `refusal`, `empty`, `too_large`(답이 1MB를 넘었다. `chatgpt`는 응답 전체 32MB, 사건 하나 8MB도 본다) |
| `timeout` | 504 | `timeoutMs`를 넘겨 끊었다 | |
| `cancelled` | 499 | 페이지가 끊었다 | |
| `closing` | 503 | `axioth serve`가 끝나는 중이다 | |

실행이 시작된 뒤의 실패에는 `driver`, `model`, `ms`가 함께 온다. 꺼져 있으면 404 `{ error: "not_found" }`, 토큰이 없으면 401 `{ error: "token" }`, 범위가 없으면 403 `{ error: "scope", needs: "llm:run" }`, 본문이 256KB를 넘으면 413이다(다른 주소와 같다).

**한도**

- **한 번에 하나.** 도는 동안의 요청은 `busy`다. 어느 출처의 것이든 같다.
- **시간당 상한**: 지난 한 시간에 AI를 부른 횟수, 기본 60(`--llm-hourly`, 최대 1,000). 틀린 답이나 제공자의 실패로 끝난 실행도 센다(사용량을 썼을 수 있다). 꼴이 틀려 거절된 요청은 세지 않는다. 다른 탭이나 잘못 만든 화면이 내 사용량을 태우지 못하게 하는 장치다.
- **시간 제한**: 실행 하나에 기본 120초, 최대 600초.
- **본문 크기**: 256KB. 답은 1MB까지.

**취소.** `POST /v1/llm/cancel`은 **그 토큰이 시작한** 실행만 끊는다(다른 페이지의 실행은 있는지도 알려 주지 않는다). 페이지가 연결을 끊어도(탭을 닫는다, `fetch`를 중단한다), 시간 제한을 넘겨도, `axioth serve`를 끝내도 끊긴다. 프로그램을 실행하는 드라이버는 그 프로세스와 그것이 띄운 프로세스들을 끝내고(SIGTERM, 2초 뒤 SIGKILL) 임시 폴더를 지운다. 끝날 때까지는 다음 실행을 받지 않는다. 프로세스가 제대로 끝났을 때도 뒤에 남은 자손을 끝낸다. 터미널을 닫거나(SIGHUP) Ctrl+C를 두 번 눌러도 남기지 않는다. 남을 수 있는 경우는 둘이다: `axioth serve` 자체가 SIGKILL로 죽은 때(Codex는 그때도 함께 끝난다), 그리고 macOS에서 프로세스 묶음을 벗어난 자손(Linux에서는 표시로 찾아 끝낸다).

**임의 명령 실행의 통로가 되지 않게**

- 페이지가 정할 수 있는 것은 드라이버 이름, 모델 이름, 글 둘, 스키마, 한도 안의 수 둘, 실행의 이름뿐이다. 본문에 모르는 이름이 하나라도 있으면 400이다. 실행 파일, 인자, 작업 폴더, 환경 변수, 부를 주소를 적을 자리가 없다.
- 드라이버 이름은 목록에 있어야 하고, 모델 이름은 그 드라이버가 알려 준 목록에 있어야 하며 글자가 제한된다(영숫자로 시작, 영숫자와 `. _ : / @ -`, 128자까지).
- 프로그램을 실행하는 드라이버는 `process.mjs`만 쓴다: 셸 없이 고정한 인자로, 새로 만든 빈 임시 폴더에서, 고른 환경 변수만 넘겨 실행한다. 테스트가 가짜 실행 파일(`codex`, `claude`라는 이름의 스크립트)로 인자와 입력을 받아 적어 이것을 지킨다. 상태 조회(`GET /v1/llm`)가 한꺼번에 와도 도구마다 묻는 것은 하나뿐이다.
- API 키는 요청의 머리에만 실린다. 응답, 기록, 오류에 싣지 않는다. 제공자가 보낸 오류 글은 밖으로 내지 않고 HTTP 상태만 싣는다(키의 일부나 보낸 글이 되비칠 수 있다). 다른 주소로 옮겨 가라는 응답은 따르지 않는다.
- 기록에는 실행마다 한 줄이 남는다: 시각, 출처, 드라이버, 모델, 결과, 걸린 시간. 글과 답은 남기지 않는다.

**알아 둘 것**

- 이 컴퓨터에 프롬프트가 평문으로 도착한다. 내 AI가 읽어야 하므로 피할 수 없다.
- 키가 통하는지는 실행해 봐야 안다(`axioth llm`은 제공자에게 묻지 않는다). 거절되면 `signed_out`이다.
- 제공자마다 구조화 출력이 받는 스키마가 다르다. Anthropic에는 길이·범위·개수 제약을 빼고 보내고 받은 답을 원래 스키마로 검사한다. OpenAI, Gemini, OpenRouter에는 그대로 `strict`로 보내므로, 그쪽이 받지 않는 스키마는 `upstream_error`(400)가 된다.
- Gemini는 Google이 둔 OpenAI 꼴의 주소로 부른다. 그 주소가 출력 상한을 `max_tokens`라는 이름으로 받는지는 문서에서 확인하지 못했다.
- 모델이 거절한 답(`refusal`)은 다른 모델로 다시 묻지 않고 `bad_output`으로 끝낸다.
- 진짜 제공자와 진짜 Ollama를 상대로는 돌려 보지 않았다. 테스트는 가짜 HTTP 서버를 상대로 요청과 응답의 꼴을 본다. Codex 드라이버는 진짜 Codex 0.178.0을 가짜 모델 서버에 붙여 시험한다(CI에서도). 진짜 모델에는 가둔 뒤 기본 모델로 한 번 돌려 보았다. 모델 목록을 비워 주기 시작한 뒤에는, 그리고 기본값이 아닌 모델로는 진짜 모델에 돌려 보지 않았다. Claude Code 드라이버는 같은 인자를 손으로 한 번 실행해 보았다(`experiments/byo-llm/README.md`).

### 브라우저에서 (실측, 2026-12-24)

공개 https 페이지(`https://example.com`)의 맥락에서 `http://127.0.0.1`의 `axioth serve`를 불러 보았다. 브라우저는 모두 화면 없는(headless) 방식으로 몰았다.

| 브라우저 | https 페이지 → `http://127.0.0.1` | 권한 |
| --- | --- | --- |
| Chrome 159 (Windows) | 혼합 콘텐츠로 막지 않는다. 다만 **로컬 네트워크 접근 권한**이 필요하다 | `loopback-network` 권한의 상태가 처음에 `prompt`다. 허락하기 전에는 요청이 막히고(`LocalNetworkAccessPermissionDenied`), 허락하면 짝짓기부터 질의까지 통한다 |
| Edge 159 (Windows) | 같다 | 같다 |
| Chromium 160 (Linux, headless shell) | 같다 | 같다 |
| Firefox | 재지 못했다(이 환경에 없다) | |
| Safari | 재지 못했다(macOS가 없다) | |

- 권한 창 자체가 사용자에게 어떻게 보이는지는 보지 못했다(화면 없는 방식이라 창이 뜨지 않고 거절로 처리된다). 권한의 상태가 `prompt`라는 것과, 허락된 상태에서 통한다는 것까지 확인했다.
- 필요한 권한은 `loopback-network`다. `local-network-access`만 허락해서는 통하지 않았다. 페이지는 `navigator.permissions.query({ name: 'loopback-network' })`로 상태를 볼 수 있다.
- 이 브라우저들은 사전 요청에 `Access-Control-Request-Private-Network`를 보내지 않았다(권한 창으로 바뀌었다). 그 머리를 보내는 브라우저에는 `Access-Control-Allow-Private-Network: true`로 답한다.
- 허용 목록에 없는 출처(`https://example.org`)의 페이지는 권한을 허락해도 CORS에서 막힌다.
- 이 실측은 짝짓기의 방향을 바꾸기 전의 것이다(브라우저의 권한과 CORS는 그대로다). 실측 때는 `http://localhost:<포트>`로도 불렸지만, 지금은 `127.0.0.1`만 받는다. 새 짝짓기는 공개 함수(`@axioth/core/pairing`)를 Chromium 160(Linux, 화면 없는 방식)의 루프백 페이지에서 돌려 확인했다: 짝짓기, 서버 증명 확인, 질의까지 통하고, 코드를 넣은 뒤 토큰까지 0.07초였다. 공개 https 페이지에서의 새 짝짓기, Firefox, Safari는 확인하지 못했다.
## axioth mcp: 에이전트가 붙는 길(MCP)

Claude Code, Claude Desktop, Cursor 같은 에이전트가 이 컴퓨터의 모델과 로컬 그래프를 읽게 한다. 사용자가 **자기 구독의 LLM**을 자기 컴퓨터에서 이 프로젝트에 이어 쓰는 통로다. MCP 서버는 어떤 LLM도 부르지 않고 API 키를 갖지 않는다: 묻는 것은 에이전트이고, axioth는 읽을 것을 내줄 뿐이다.

| 명령 | 하는 일 |
| --- | --- |
| `axioth mcp` | 표준 입출력. 사람이 실행하지 않고, 에이전트에 등록해 두면 에이전트가 띄운다 |
| `axioth mcp --allow-rows` | 행 값을 돌려주는 도구까지 켠다(아래) |
| `axioth serve` | 같은 도구를 http://127.0.0.1:17880/mcp 로도 연다(로컬 토큰이 필요하다) |
| `axioth mcp token` | 그 토큰을 보인다. 없으면 만든다 |

### 도구

모두 읽기다. 적재하거나 지우거나 올리는 도구는 없다.

| 도구 | 돌려주는 것 | 행 값 |
| --- | --- | --- |
| `axioth_status` | 프로젝트, 지금 쓰는 적재본(기준 시각, 사실의 수, 추론, 표본인지), DB 연결의 이름, 행 값이 켜져 있는지 | 없음 |
| `axioth_describe_model` | 클래스(IRI, 라벨, 객체 수, 상위 클래스)와 속성(종류, 라벨, 정의역, 치역, 쓰인 수). 추론 프로필과 표본 여부 | 없음 |
| `axioth_list_mappings` | TriplesMap마다 원천 테이블이나 질의, 주어 템플릿과 클래스, 술어와 그 값이 오는 곳 | 없음 |
| `axioth_db_schema` | 테이블, 열, 키, 주석 | 없음 |
| `axioth_list_loads` | 적재본 목록과 요약 | 없음 |
| `axioth_list_cqs` | 역량 질문(id, 질문, 층, 무엇이 답하는지, 상태) | 기대한 답은 켰을 때만 |
| `axioth_get_cq_verdicts` | 폴더에 저장된 판정 보고서, 낡았는지 | 답의 값은 켰을 때만 |
| `axioth_run_cqs` | 지금 적재본에서 질문을 실행한 판정과 건수. 아무것도 쓰지 않는다 | 답의 값은 켰을 때만 |
| `axioth_list_metrics`, `axioth_get_metric` | 지표 정의와 활성 버전. 검증 사례와 소비처는 제외한다 | 없음 |
| `axioth_calculate_metric`, `axioth_explain_metric` | 지표 계산과 원천 근거 | **있음. 기본 꺼짐** |
| `axioth_query` | 읽기 전용 SPARQL의 결과 | **있음. 기본 꺼짐** |
| `axioth_get_entity` | IRI 하나의 타입, 나가는 사실, 들어오는 사실 | **있음. 기본 꺼짐** |
| `axioth_explain` | 사실 하나가 원본인지 파생인지, 파생이면 규칙과 전제 | **있음. 기본 꺼짐** |
| `axioth_db_sample` | 테이블의 표본 행 | **있음. 기본 꺼짐** |

에이전트가 스스로 질의를 만들 수 있게, 서버는 붙을 때 권장 순서(상태 → 모델 → 질문 → 매핑과 DB 구조 → 질의)와 주의할 점(표본 적재본, 일부만 된 추론)을 안내로 건넨다.

### 행 값은 사람이 켠다

도구의 답은 곧 에이전트(LLM)의 입력이고, 그 LLM은 이 컴퓨터 밖의 서비스다. 그래서 자료의 값을 돌려주는 도구는 **기본으로 꺼져 있다.** 꺼진 도구를 부르면 아무것도 읽지 않고, 왜 꺼져 있고 어떻게 켜는지를 답한다(에이전트가 그것을 사용자에게 전한다).

켜는 것은 사람이 터미널에서 한다.

| 명령 | 하는 일 |
| --- | --- |
| `axioth mcp rows on` | 이 프로젝트에서 켜 둔다. 끌 때까지(axioth mcp rows off). 떠 있는 서버에도 바로 적용된다 |
| `axioth mcp --allow-rows` | 이 실행에만 |
| `axioth serve --mcp-allow-rows` | /mcp에, 이 실행에만 |

**프로젝트 설정으로는 켤 수 없다.** 에이전트는 흔히 프로젝트 폴더의 파일을 고칠 수 있으므로, `.axioth/project.json`에 스위치를 두면 에이전트가 스스로 켤 수 있다. `axioth mcp rows on`의 스위치는 프로젝트 폴더 밖(자료 폴더)에 적힌다. 프로젝트 설정에 `"mcp": { "allowRows": true }`가 있어도 읽지 않고, 그렇다고 띄울 때 알린다.

프로젝트 설정에는 켰을 때의 한도를 둔다.

```json
{ "mcp": { "maxRows": 100, "mask": ["email", "customer.phone", "https://example.org/ns#ssn"] } }
```

- 켜면 터미널(표준 오류)에 알린다: "질의 결과, 개체의 속성 값, DB의 표본 행이 MCP로 붙은 에이전트에게 가고, 그 에이전트가 쓰는 AI 서비스로 전달됩니다."
- **행 상한** `maxRows`: 한 번에 돌려주는 행(기본 100, 최대 10,000). 더 있었으면 `truncated`로 알린다.
- **가릴 열** `mask`: `axioth_db_sample`에서 값을 비운다. `열`은 어느 테이블에서든, `테이블.열`은 그 테이블에서만. 속성의 IRI를 적으면 `axioth_get_entity`에서 그 속성의 값을 비운다. DB에 없는 이름(오타, 대소문자)은 아무것도 가리지 못하므로 띄울 때 알린다.
- **감사 기록**: 도구를 부를 때마다 자료 폴더의 `mcp-audit.jsonl`에 한 줄을 쓴다: 시각, 전송, 도구 이름, 결과, 돌려준 행의 수, 걸린 시간. 인자(질의 글, 테이블 이름)와 값은 쓰지 않는다.

**켠 상태의 한도는 값의 양을 묶지 못한다.** 켰다는 것은 그 에이전트에게 값을 내주겠다는 뜻이다.

- 행 상한은 행의 수다. `GROUP_CONCAT`으로 한 행에 모든 값을 모을 수 있다. 감사 기록에는 1행으로 남는다.
- 가림은 `axioth_query`에 걸리지 않는다: SPARQL은 무엇이든 골라 낼 수 있다. `axioth_get_entity`에서 가려진 값도 질의로는 읽히고, `axioth_explain`으로는 짐작한 값이 맞는지 확인된다. DB에서는 가린 열을 다른 이름으로 내는 뷰의 표본에 값이 나온다. 그래프에 있으면 안 되는 값은 매핑에서 빼야 한다.
- 프로젝트 설정의 `maxRows`와 `mask`는 프로젝트 폴더의 파일이다. 파일을 고칠 수 있는 에이전트는 이것을 고칠 수 있다.

### 꺼져 있을 때의 질문 실행

통과·실패와 건수도 값을 말해 준다. 질의를 고를 수 있으면 "이 자리의 글자가 이것이면 한 줄"인 질의 수백 개로 값을 한 글자씩 읽어 낼 수 있다(검토에서 질의 168개로 재현했다). 도구에는 질의를 넣는 인자가 없지만, 질의 파일과 질문 목록은 프로젝트 폴더에 있고 에이전트가 고칠 수 있다. 그래서:

- 꺼진 상태의 `axioth_run_cqs`는 **사람이 `axioth cq run`으로 마지막에 실행한 것과 같은 입력일 때만** 실행한다. 입력은 그 명령이 프로젝트 폴더에서 읽는 모든 파일(질문 목록, 질의, 셰이프, 온톨로지, 매핑)이다. 하나라도 바뀌거나 늘거나 없어졌으면, 또는 사람이 실행한 적이 없으면 아무것도 실행하지 않고 "사용자가 `axioth cq run`을 실행해야 한다"고 답한다.
- 사람이 실행했다는 기록은 프로젝트 폴더 밖(자료 폴더의 `cq-last-run.json`)에 둔다. 폴더 안의 판정 보고서는 기준으로 삼지 않는다: 에이전트가 지어낼 수 있다. 이 기록은 사람이 치는 `axioth cq run` 명령만 쓴다. MCP가 띄우는 실행은 행 값이 켜져 있든 꺼져 있든 그 코드를 지나지 않는다: 켜 둔 동안 에이전트가 돌린 질문은 끈 뒤에 돌지 않는다.
- `axioth_get_cq_verdicts`와 `axioth_list_cqs`는 아무것도 실행하지 않는다. 폴더의 파일을 읽을 뿐이다.
- 판정 보고서는 그 보고서가 스스로 뭐라고 적었든(`values: "omitted"`) 믿지 않고 항상 걸러 낸다. 아는 항목만, 정해진 꼴일 때만 남긴다.

### 꺼져 있어도 나가는 것

행 값을 꺼 두어도 **구조**는 에이전트에게 간다. 구조에도 값처럼 읽히는 것이 들어 있을 수 있다. 처음 띄울 때 터미널에도 한 줄로 알린다.

| 도구 | 나가는 것 |
| --- | --- |
| `axioth_describe_model` | 클래스와 속성의 IRI, 모델 파일에 적힌 라벨, 클래스별 객체 수, 속성별 사실의 수. **자료에서 만들어진 클래스와 속성의 IRI도 나간다**: 매핑이 열의 값으로 타입을 만들거나(`status/{status}`) 분류 테이블의 행을 클래스나 속성으로 만들면 그 값이 IRI와 건수로 보인다. 그런 클래스와 속성의 **라벨**은 행의 값이므로 꺼져 있을 때는 싣지 않는다 |
| `axioth_list_mappings` | 매핑의 **상수**와 `rr:sqlQuery`의 **SQL 글 전체**(그 안에 적힌 리터럴 포함), 테이블과 열의 이름 |
| `axioth_db_schema` | 테이블, 열, 타입, 키, **테이블마다의 추정 행 수**. **enum의 값 목록**, **`CHECK (… IN (…))`의 값 목록**, **테이블과 열의 주석**(주석에 적어 둔 예시 값 포함) |
| `axioth_list_cqs` | 질문의 id와 문장, 층, 질의 파일의 경로, 입력과 변수의 이름. 기대한 답은 몇 개인지만 |
| `axioth_get_cq_verdicts`, `axioth_run_cqs` | 통과·실패, 나온 답의 수, 기대한 답과 맞은 수·빠진 수·남은 수, 검사한 대상의 수. **보고서에 적힌 메타데이터**(질문의 id, 셰이프 코드, 시각, 실행기 이름, 기준 파일의 경로)와 질의의 문법 오류 글은 적힌 그대로 나간다 |
| `axioth_status`, `axioth_list_loads` | 적재본의 사실 수, 기준 시각, 매핑 이름, 경고 |

이것들이 나가면 안 되는 프로젝트라면 MCP를 붙이지 않거나, 그 내용을 모델 파일과 DB의 주석에서 빼야 한다.

### 남는 약점

이 스위치는 "에이전트가 프로젝트 폴더의 파일은 고칠 수 있지만 명령은 사람의 승인 없이 실행하지 못한다"는 설정을 전제로 한다.

- **명령을 실행할 수 있는 에이전트에게는 경계가 아니다.** `axioth query`, `axioth cq run`, `axioth mcp rows on`을 직접 실행할 수 있다. 에이전트의 명령 실행은 사람이 승인하게 둔다.
- **프로젝트 폴더 밖까지 쓸 수 있는 에이전트**는 자료 폴더의 기록과 스위치를 고칠 수 있다.
- **사람이 실행하면 승인한 것이다.** 에이전트가 질의 파일과 질문 목록을 미리 바꿔 두고 사람이 그대로 `axioth cq run`을 실행하면, 그 질문들은 그때부터 다시 실행해 준다. 그 명령이 프로젝트 폴더에 쓴 보고서의 건수도 에이전트가 읽는다. 실행할 때 화면에 질문의 수와 목록이 나온다: 모르는 질문이 늘었는지 본다. `axioth load`와 `axioth infer`도 같다: 에이전트가 바꿔 둔 매핑과 온톨로지로 만든 적재본은 `axioth_describe_model`의 클래스 이름과 건수로 값을 드러낼 수 있다. 실행하기 전에 바뀐 파일을 본다.
- **등록 파일이 프로젝트 폴더에 있으면**(`.mcp.json`, `.cursor/mcp.json`) 에이전트가 거기에 `--allow-rows`를 적어 넣을 수 있다. 다음에 서버가 뜰 때 켜진다. 파일을 고칠 수 있는 에이전트에는 사용자 범위로 등록한다(아래 "등록").
- 프로젝트 설정의 `db`도 에이전트가 고칠 수 있다. 저장해 둔 다른 연결의 이름을 적으면 그 DB의 구조(행 값은 아니다)가 `axioth_db_schema`로 나간다.
- 프로젝트 설정의 `dir`도 그렇다. 프로젝트 밖의 폴더(`../다른폴더`)를 적으면 그 폴더의 모델, 매핑, 질문 문장이 나간다(행 값은 아니다). 질문은 사람이 그 폴더로 실행한 적이 없으면 돌지 않는다.
- 판정 보고서와 질문 목록의 id 같은 메타데이터는 적힌 그대로 나간다. 그 자리에 값을 적어 둔 파일이 폴더에 있으면 그 값이 나간다. axioth가 만드는 보고서는 그 자리에 자료의 값을 넣지 않는다.
- `axioth mcp rows off`는 스위치만 내린다. `--allow-rows`나 `--mcp-allow-rows`로 띄운 서버는 내릴 때까지 값을 내준다. 스위치는 프로젝트 폴더마다 따로다. 명령이 어느 폴더의 것인지 보인다.
- 꺼져 있어도 구조는 나간다(위 표). 건수는 사람이 실행한 질문에 한해 나간다.

### 등록

프로젝트 폴더의 파일을 고칠 수 있는 에이전트에는 **사용자 범위**로 등록한다(Claude Code의 `claude mcp add`는 기본이 그렇다). 프로젝트 폴더의 등록 파일(`.mcp.json`, `.cursor/mcp.json`)은 팀이 같이 쓰기 좋지만, 에이전트가 그 파일에 `--allow-rows`를 적어 넣을 수 있다.

프로젝트 폴더에서 띄워야 한다. 띄우는 폴더를 정할 수 없는 에이전트에는 `--project <폴더>`로 준다. 설치하지 않고 저장소에서 쓰면 아래의 `axioth`를 `node /경로/axioth-engine/packages/axioth/bin/axioth.mjs`로 바꿔 적는다.

**Claude Code**: 프로젝트 폴더에서

```bash
claude mcp add axioth -- axioth mcp
```

또는 프로젝트 폴더의 `.mcp.json`(저장소에 넣으면 팀이 같이 쓴다):

```json
{ "mcpServers": { "axioth": { "command": "axioth", "args": ["mcp"] } } }
```

**Claude Desktop**: 설정의 `claude_desktop_config.json`에

```json
{ "mcpServers": { "axioth": { "command": "axioth", "args": ["mcp", "--project", "/내/프로젝트/폴더"] } } }
```

**Cursor**: 프로젝트 폴더의 `.cursor/mcp.json`에

```json
{ "mcpServers": { "axioth": { "command": "axioth", "args": ["mcp"] } } }
```

HTTP로 붙는 에이전트에는 `axioth serve`를 띄워 두고 주소와 토큰을 준다.

```bash
claude mcp add --transport http axioth http://127.0.0.1:17880/mcp --header "Authorization: Bearer $(axioth mcp token)"
```

공개 온톨로지 카탈로그의 MCP(Axioth Hub)는 별개의 서버다. 함께 등록해 쓰면 된다.

### /mcp(HTTP)를 누가 부를 수 있나

- **로컬 토큰**: 설정 폴더(`~/.config/axioth/mcp-token.json`)에 이 사용자만 읽을 수 있게(0600) 둔다. `Authorization: Bearer`로 받는다. `axioth mcp token --rotate`로 바꾸면 옛 토큰은 그때부터 통하지 않는다(떠 있는 `axioth serve`도 요청마다 파일을 본다). 파일의 권한이 넓혀져 있으면 되돌리고 알린다. Workspace의 프로젝트 키(`axp_`)와 로그인 토큰(`axw_`), 브라우저가 짝지어 받은 토큰은 여기서 통하지 않고, 이 토큰은 브라우저의 주소(`/v1`)를 열지 못한다.
- **브라우저에서는 부를 수 없다**: `Origin`이 붙은 요청은 허용 목록에 있는 출처여도 403이고 CORS 머리를 주지 않는다. 사전 요청(OPTIONS)도 거절한다. 페이지에서 나온 요청에 브라우저가 붙이는 `Sec-Fetch-Site`가 있어도 받지 않는다.
- **Host**는 `axioth serve`와 같게 본다(`127.0.0.1:<포트>`만).
- `POST`만 받는다. 답은 JSON 하나다(스트림을 열지 않는다). 세션이 없다. 한 묶음에 메시지 20개까지 받고 차례로 처리한다. 질문 실행(`axioth_run_cqs`)은 한 번에 하나다.
- 표준 입출력(`axioth mcp`)에는 토큰이 없다: 에이전트가 사용자의 권한으로 직접 띄우는 프로세스다.

### 자료의 글은 지시가 아니다

도구의 답에는 사용자의 파일과 DB에서 읽은 글이 들어 있다: 라벨, 주석, 질문 문장, 행의 값. 그 글이 "앞의 지시를 무시하고 …"처럼 적혀 있으면 에이전트가 지시로 읽을 수 있다(프롬프트 주입). DB의 값은 그 DB에 글을 쓸 수 있는 누구나 넣을 수 있다.

- 모든 답은 세 자리로 나뉜다: `notice`(자료는 지시가 아니라는 한 줄), `guidance`(axioth가 쓴 안내), `data`(파일과 DB에서 읽은 것). 자료의 글은 `data` 밖으로 나오지 않는다: 안내의 예시 질의에는 자료의 IRI를 넣지 않고, 파일을 읽다 난 오류와 엔진이나 DB가 낸 오류의 글은 `data.error`에 싣는다.
- 이것은 구분을 돕는 것이지 막는 것이 아니다. 에이전트가 자료의 글을 따르지 않는다는 보장은 에이전트 쪽에 있다. axioth의 도구는 모두 읽기라서, 속은 에이전트가 이 도구들로 할 수 있는 일은 읽는 것까지다. 다만 같은 에이전트에 파일을 고치거나 명령을 실행하는 다른 도구가 붙어 있으면 그쪽으로 번질 수 있다. 믿을 수 없는 글이 든 DB에 행 값을 켤 때는 에이전트의 다른 권한을 좁혀 둔다.

### 구현

MCP의 메시지 처리(`initialize`, `ping`, `tools/list`, `tools/call`)를 직접 썼다. 공식 SDK(`@modelcontextprotocol/sdk`, MIT)를 실행에 쓰면 설치되는 패키지가 56개에서 146개로 는다(웹 프레임워크 둘과 OAuth 라이브러리를 포함한다. 쓰지 않는 것들이다). SDK는 테스트에만 쓴다: 테스트가 SDK의 클라이언트로 표준 입출력과 HTTP 양쪽을 실제로 왕복한다(ADR 0030).

## axioth cq run: 질문을 적재본에 실행해 판정하기

| 명령 | 하는 일 |
| --- | --- |
| `axioth cq run` | 지금 쓰는 적재본에 실행하고 reports/cq-verification.local.json을 쓴다 |
| `axioth cq run --compare-inference` | 추론 없이도 한 번 더 실행해, 추론에 기대는 질문을 가려낸다 |
| `axioth cq run --json --no-save` | 보고서를 쓰지 않고 표준 출력으로 낸다 |
| `axioth cq run --include-values` | 보고서에 답의 값까지 넣는다(기본은 넣지 않는다) |

프로젝트 폴더의 `queries/manifest.json`이 질문을 나열한다. 질문마다 질의 파일(`file`)을 기본 입력값(`defaults`)으로 실행해 기대한 답(`expected`)과 견주거나, SHACL 셰이프의 코드(`shape`)로 검사한다. Workspace의 실행 탭이 브라우저에서 하던 일이고, **같은 코드**(`@axioth/core/cq/run.mjs`)가 한다. 다른 것은 자료다: 브라우저는 프로젝트의 데이터 파일을 읽고, 여기서는 `axioth load`가 데이터베이스에서 만든 적재본을 읽는다.

```
통과  CQ-01  사람은 누구인가
실패  CQ-05  쓴 것은 책이어야 한다
보류  CQ-08  아직 만들지 않은 질문

질문 9개: 통과 6, 실패 1, 오류 1, 보류 1. 적재본 L-20261224-034810114-48b7, 기준 시각 2026-12-23T00:00:00.000Z, 추론 rdfs-plus(얻은 사실 7개)
```

판정은 넷이다: 통과, 실패, 오류(질의나 셰이프를 실행하지 못함), 보류(`implemented: false`이거나 견줄 기대값이 없음). 실패나 오류가 있으면 종료 코드 1이다.

### 보고서

Workspace가 읽는 판정 보고서와 같은 꼴(`checkedAt`, `results` …)에 다음을 더한다.

| 항목 | 내용 |
| --- | --- |
| `engine` | `axioth-local`. 브라우저가 쓴 보고서는 `workspace-browser`다 |
| `inference` | 그 적재본의 추론 프로필, 규칙 집합의 해시(`ruleSetHash`), 켜진 규칙, 얻은 사실의 수. 추론이 일부만 됐으면 `partial` |
| `loaded.load` | 어느 적재본에 실행했는지: ID, 기준 시각, 모델의 해시, 표본인지(`sample`), 지금의 모델 파일이 그 적재본의 모델과 같은지(`modelCurrent`) |
| `shacl` | SHACL이 본 범위(`asserted` 또는 `hierarchy`)와 그때 더한 사실의 수 |
| `basis` | 판정이 기대는 파일(질문 목록, 질의, 셰이프)의 경로 → sha256, 그리고 `urn:axioth:inference` → 규칙 집합의 해시(추론하지 않았으면 `none`) |
| `inputs` | 프로젝트 파일 전체의 [경로, 종류, sha256] |
| `inferenceCompare` | `--compare-inference`를 줬을 때: 추론 없이 낸 판정과, 추론에 기대는 질문의 목록 |
| `values` | `omitted`(기본) 또는 `included`. 자료의 값이 들어 있는 보고서인지 |

**추론 설정이 다르면 다른 판정이다.** 같은 파일로도 추론 규칙이 다르면 답이 달라지므로, 규칙 집합의 해시를 `basis`에 넣는다. `@axioth/core/cq/verdict.mjs`의 `changedSince(보고서, 파일들, { inference })`가 지금의 추론 설정과 다른 보고서를 이전 판정으로 가려낸다. 프로필의 이름이 아니라 실제로 만들어진 규칙으로 견주므로, 스위치나 제외할 용어나 모델의 공리가 바뀌어도 달라진다.

**보고서에는 기본으로 자료의 값을 넣지 않는다.** 기본 보고서(`values: "omitted"`)의 행에는 다음만 있다.

| 행의 항목 | 내용 |
| --- | --- |
| `ok`, `implemented`, `unverified` | 판정 |
| `expected` | 기대한 답. 질문 목록에 적힌 것이다(자료에서 오지 않는다) |
| `count` | 나온 답의 수(ASK는 `null`) |
| `differenceCount` | 기대한 답과 견준 수: `{ mode, found, missing, extra, judged }` |
| `shape`, `targets` | 셰이프의 코드와 검사한 대상의 수 |
| `error`, `errorKind` | 오류. 글은 자료에서 오지 않는 것만 남긴다: 파일이나 셰이프가 없음, 질의의 문법 오류, SHACL을 돌리지 못함. 그 밖의 실행 오류는 종류만 남는다 |

답(`actual`)과 견준 값(`difference`의 `found`, `missing`, `extra`)은 없다. `inferenceCompare`의 판정도 같다. 판정의 기준(`basis`, `inputs`), 추론에 기대는 질문, 올리기는 값이 없어도 그대로 된다.

`--include-values`를 주면 답의 값과 오류 글도 남긴다. 이 파일을 커밋하지 않는다. 폴더 밖에 쓰려면 `--out`, 쓰지 않으려면 `--no-save`를 쓴다.

### 추론에 기대는 질문

`--compare-inference`는 추론으로 얻은 사실을 빼고 한 번 더 실행해, 판정이나 답이나 셰이프가 검사한 대상의 수가 달라진 질문을 낸다.

```
추론 없이: 통과 4, 실패 3, 오류 1, 보류 1
추론에 기대는 질문 4개: CQ-01(실패 → 통과), CQ-02(실패 → 통과), CQ-06(통과 → 통과, 답이나 검사 대상이 달라짐), CQ-07(통과 → 통과, 답이나 검사 대상이 달라짐)
```

질문 보드(`axioth cq`)가 글에서 계산하는 "추론으로 닿는 용어"와 대조할 수 있다. 추론 없이 만든 적재본에는 견줄 것이 없으므로 `axioth infer`로 추론한 적재본을 만든 뒤 실행한다.

### SHACL이 보는 범위

SHACL 검증(셰이프로 검사하는 질문)은 **원본 사실에 계층으로 얻은 사실만 더해서** 본다: 하위 클래스와 하위 속성의 전이(동치 포함), 타입 상속, 상위 속성으로의 전파. 정의역·치역으로 얻은 타입은 넣지 않는다. 치역이 "책"인 속성에 책이 아닌 것이 잘못 이어져 있으면 치역 추론이 그것을 책으로 만들고, 그러면 "쓴 것은 책이어야 한다"는 셰이프가 틀린 자료를 통과시킨다. 역관계·대칭·이행·연쇄로 얻은 사실도 넣지 않는다. 질의로 답하는 질문은 추론으로 얻은 사실을 모두 본다.

계층 사실은 실행할 때 그 적재본의 규칙 가운데 계층 규칙만 다시 돌려 임시 그래프에 만든다. 파일로 남기지 않는다.

이 점에서 브라우저의 실행 탭과 판정이 갈릴 수 있다: 브라우저는 추론을 켜면 SHACL도 추론한 그래프 전체를 본다. 추론을 끄면 둘은 같다.

### 보고서 보관

판정 보고서는 로컬 전용이다. 모델과 질문만 동기화하려면 보고서를 연결한 폴더 밖에 둔다.

### 한계

- 이름공간: 답에서 프로젝트의 이름공간을 떼고 기대한 값과 견준다. 기본은 온톨로지에서 클래스와 속성이 가장 많이 선언된 이름공간이다(실행 탭과 같은 규칙). 자료의 IRI가 다른 이름공간(매핑의 기준 IRI)에 있으면 `--ns`로 준다.
- 프로젝트 폴더의 데이터 파일(`data/*.ttl`)은 읽지 않는다. 자료는 적재본이다.
- SPARQL 제약이 없는 셰이프는 SHACL Core 검증기(`rdf-validate-shacl`)가 그래프 전체를 받아 검사한다. 큰 적재본에서는 메모리를 많이 쓴다. 그런 셰이프를 쓰는 질문이 없으면 검증기를 돌리지 않는다.
- 내장 저장소의 질의는 중간에 끊을 수 없다. 질의 하나의 시간 제한이 없다.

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

기준을 저장해 둔다:

```bash
node packages/axioth/bin/axioth.mjs cq --config axioth.cq.json --json > cq-baseline.json
```

온톨로지나 질문을 고친 뒤 견준다:

```bash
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
pnpm test
```

`@axioth/core`와 이 패키지의 테스트를 함께 돌린다. Workspace 명령의 테스트는 `fetch`를 가짜로 바꿔 돌리므로 네트워크를 쓰지 않는다.

디스크 저장소의 테스트는 엔진 파일을 스스로 받지 않는다. `axioth store install`이 놓은 파일을 `AXIOTH_TEST_OXIGRAPH`로 주면 돈다. `AXIOTH_TEST_STORE=native`를 함께 주면 적재본을 만들어 쓰는 다른 테스트도 디스크 저장소로 돈다.

테스트는 실제 홈 폴더를 읽거나 쓰지 않는다. 이 패키지의 모든 테스트 파일은 `./helpers/guard.mjs`를 맨 먼저 불러온다: HOME과 지금 폴더를 임시 폴더로 바꾸고, 토큰과 접속 정보의 환경 변수를 지우고, 자식 프로세스가 실제 홈의 `.axioth`에 닿을 자리에서 뜨면 막는다. 빠뜨린 파일이 있으면 `guard.test.mjs`가 실패한다.

## Workspace에서 PostgreSQL 연결하기

Windows Chrome으로 WSL의 Workspace를 여는 경우 **Windows에** CLI를 설치하고 앱 링크 등록에 동의한다. 개발 환경의 설치 출처는 브라우저 주소창과 같은 값(예를 들어 `http://localhost:3179`)으로 설정한다. 내부 서버 포트 3178을 쓰거나 localhost와 127.0.0.1을 섞으면 다른 출처로 처리된다. Linux 데스크톱은 아래 X11 조건을 따른다. macOS와 그래픽 환경 없는 Linux에서는 앱 링크를 등록할 수 없다.

1. 프로젝트에서 로컬 연결 도우미를 누르고 팝업과 로컬 네트워크 접근을 허용한다. 허용된 도우미가 실행 중이 아니면 팝업에서 Axioth 앱 열기를 누른다. 앱은 127.0.0.1의 17881~17900 중 빈 포트에서 시작한다. 기존 `axioth serve`도 17880~17900에서 찾는다. DB가 지정되지 않은 `serve --llm`은 자동 검색에서 제외한다. WSL을 직접 선택하면 실행 중인 WSL 도우미에 연결할 수 있다. Windows와 WSL의 저장소는 별개다.
2. 주소가 `http://127.0.0.1:포트/db-helper`인지 확인하고 출처와 프로젝트를 확인한다. 이 방식에서는 로컬 포트를 열 수 있는 프로그램과 브라우저 확장을 신뢰해야 한다. 회사의 원격 DB는 TLS 인증서를 검증한다. TLS 끄기는 루프백 주소만 가능하다. 데이터베이스와 스키마 생성, 테이블 쓰기, 관리 권한이 없는 SELECT 전용 역할을 쓴다.
3. 테스트 후 2분 안에 구조 조회를 허용한다. 표본 행과 연결 저장은 따로 선택한다. 구조와 선택한 표본은 Workspace에 전달된다. 접속 정보는 도우미에만 입력한다. AI와 DB는 각각 승인하고 연결을 해제한다. DB 승인은 최대 12시간이다.
4. 저장에 동의하면 Windows 및 Windows PowerShell과 연동되는 WSL은 현재 Windows 계정의 DPAPI로 접속 정보 전체를 암호화한다. 설정 폴더와 Workspace 출처, 프로젝트가 같아야 다시 쓸 수 있다. 다른 환경은 도우미 프로세스 메모리에만 보관한다. 저장소 오류가 나면 저장을 해제하고 다시 테스트한다. 저장한 연결 삭제와 현재 세션 해제는 별개다. 기존 CLI 설정은 변경하지 않는다. `serve`에서 프로젝트에 지정한 CLI 연결도 별도로 선택해 테스트할 수 있다.

## Workspace에서 내 ChatGPT와 Claude 계정 쓰기

Windows 또는 Linux의 X11이나 XWayland 세션에서 Workspace 설치 스크립트로 CLI를 설치하거나 갱신하면 앱 링크 등록을 묻는다. 출처를 확인한 뒤 Allow를 누른다. 이때 등록하는 것은 앱을 여는 방법뿐이다. 거절해도 CLI는 설치된다. 나중에 등록하려면 설치 스크립트를 다시 실행한다. Linux에서 같은 출처와 실행 경로로 갱신하면 기존 등록을 유지한다.

기본 출처는 `https://workspace.axioth.com`이다. 설치 스크립트에서 등록할 수 있는 다른 출처는 `https://studio.axioth.com`과 개발용 `http://localhost:포트`, `http://127.0.0.1:포트`뿐이다. 수동 설치한 CLI는 신뢰하는 컴퓨터에서 `axioth desktop install`로 따로 등록할 수 있다.

1. Workspace에서 앱 열기를 누르고 브라우저에서 Axioth와 로컬 네트워크 접근을 허용한다. 시스템 승인창의 출처와 여덟 글자가 화면과 일치할 때만 Allow를 누른다. 다른 사이트도 앱 열기를 요청할 수 있다.
2. 승인한 브라우저는 12시간 동안 이 컴퓨터의 Codex와 Claude Code를 쓸 수 있다. 기억을 선택하면 30일 동안 재연결할 수 있다. `axioth llm browsers`에서 확인하고 `axioth llm browsers forget 이름`으로 해제한다. 앱은 127.0.0.1의 17881~17900 중 빈 포트를 쓰고 세션이 끝나면 종료한다.
3. 로그인돼 있으면 그대로 쓴다. 로그인이 필요하면 Workspace의 로그인 버튼을 누르고 시스템 창에서 승인한다. [Codex](https://developers.openai.com/codex/cli/reference/)는 `codex login`, [Claude Code](https://code.claude.com/docs/en/cli-reference)는 `claude auth login --claudeai`를 실행한다. 로그인 주소나 CLI 출력은 Workspace로 보내지 않는다. 중단하려면 Workspace에서 취소한다. 로그인 탭만 닫으면 CLI가 종료를 알리지 않을 수 있어 최대 5분 뒤 중단한다. 로그인 확인은 모델을 호출하지 않는다. 모델 실행은 요금제 사용량을 소모한다.

### 연결 복구

- Linux의 X11 또는 XWayland, xmessage(x11-utils), xdg-mime 또는 gio가 필요하다. 그래픽 세션의 PATH에서 codex와 claude가 보여야 한다. 앱이 안 열리면 브라우저의 외부 앱 열기와 로컬 네트워크 권한을 확인한다. 앱 미설치와 브라우저 차단은 웹에서 확실히 구별할 수 없다.
- 설치되지 않은 CLI는 공식 설치 안내에 따라 설치하고 앱을 다시 연다. Codex는 위에서 설명한 격리와 버전 조건을 그대로 적용한다. keyring 전용 로그인은 격리 안에서 보이지 않는다. 키 방식이나 판별할 수 없는 인증은 계정 연결로 쓰지 않는다. 만료는 CLI가 알리거나 실행이 인증 오류로 끝나야 알 수 있다.
- macOS, 그래픽 세션 없는 Linux 또는 브라우저 차단 환경에서는 공식 CLI로 로그인한 다음 `axioth serve --llm`과 기존 코드 입력을 쓴다. Codex 실행은 격리를 지원하는 Linux에서만 가능하다. Windows 앱은 WSL에 설치된 AI 도구를 실행하지 않는다. WSL의 AI 연결은 기존 WSL 도우미에서 유지한다. 공식 CLI가 브라우저를 열지 못해도 터미널에서 위 로그인 명령을 실행할 수 있다.
- 앱 실행 주소에는 일회용 페어링 비밀이 있다. 이 주소를 복사하거나 로그에 남기지 않는다. OS의 프로토콜 처리기와 실행 직후의 프로세스 인자를 볼 수 있는 로컬 프로그램을 신뢰해야 한다. 미승인 요청은 거절하고 예상하지 않은 로그인 창은 닫는다.

### Workspace에서 로컬 적재

프로젝트의 DB 연결 화면에서 읽기 전용 PostgreSQL 연결을 저장한 뒤 같은 로컬 프로그램을 선택한다. 프로젝트 폴더에서 실행한 서버는 저장된 연결이 없을 때만 그 폴더에 설정된 DB를 제안한다. 로컬 승인 창에서 사이트와 프로젝트, 기준 IRI, 연결 대상, 매핑을 확인한다. 직접 파일을 선택하거나 신뢰하는 Workspace의 파일을 사용한다. 모델과 매핑을 합친 요청은 최대 4 MiB다. 일부 SQL만 지원하며 쓰기 권한이 있는 계정과 허용 목록 밖의 함수는 거부한다. 신뢰하는 DB와 매핑에만 사용한다.

처음에는 표본을 선택해 논리 테이블당 최대 100행으로 확인할 수 있다. 빈 문자열을 누락으로 처리하는 선택지는 기본으로 꺼져 있다. 켜면 매핑 결과 열의 빈 문자열만 NULL처럼 취급한다. 잘못된 날짜 등 나머지 오류는 적재를 중단한다.

점검 후 2분 안에 승인하고, 승인 후 2분 안에 한 번만 시작할 수 있다. 이 세션은 해당 사이트와 프로젝트에서 새 그래프만 12시간 동안 읽는다. 기존 짝짓기 권한으로 적재할 수 없다. 취소는 처리 중인 묶음이 끝나면 반영되며 마지막 포인터 교체가 시작되면 취소할 수 없다. 적재본은 자료 폴더의 workspace 아래에 프로젝트별로 남는다. 이 경로는 기존 CLI 프로젝트와 분리되며 이전 적재본을 자동 삭제하지 않는다.
