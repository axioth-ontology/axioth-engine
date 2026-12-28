# 15분 따라 하기: 샘플 데이터베이스에서 첫 답까지

작은 회사의 사람, 팀, 장비가 든 PostgreSQL을 띄우고, 거기에 질문해서 답과 그 근거를 본다. SQL을 알면 된다. 계정은 없어도 된다.

Git, [pnpm](https://pnpm.io/installation), Node.js 22 이상, Docker(Compose 포함)가 필요하다. 아래 출력에서 시각, 적재본 번호, 폴더는 저마다 다르게 나온다.

## 1. 설치

```sh
git clone https://github.com/axioth-ontology/axioth-engine.git
cd axioth-engine
pnpm install --frozen-lockfile
pnpm run pack:cli
npm install -g --offline --ignore-scripts ./dist/cli/axioth-engine-0.1.0.tgz
cd ..
```

```sh
axioth --version
```

```text
axioth 0.1.0+b8980f14e3a5
```

`npm install -g`가 권한 오류(EACCES)로 멈추면 마지막 명령을 `npm install -g --prefix ~/.npm-global ./dist/cli/axioth-engine-0.1.0.tgz`로 바꾸고 `~/.npm-global/bin`을 PATH에 더한다.

다음: 샘플을 내 폴더로 복사한다.

## 2. 샘플 데이터베이스 띄우기

```sh
cp -r examples/company ~/axioth-company
cd ~/axioth-company
docker compose up -d --wait
```

```sh
docker compose ps --format '{{.Name}} {{.Status}}'
```

```text
axioth-tutorial-db-1 Up 3 seconds (healthy)
```

`healthy`면 됐다. 앞으로의 명령은 모두 이 폴더(`~/axioth-company`)에서 실행한다. 포트 54331이 이미 쓰이고 있다는 오류가 나면 `compose.yaml`과 3단계 주소의 54331을 다른 번호로 바꾼다.

다음: axioth에 이 데이터베이스를 알려 준다.

## 3. 연결하기

```sh
echo sample-only | axioth db add sample --project --url postgres://reader@127.0.0.1:54331/company --password-stdin
```

```text
접속      reader@127.0.0.1:54331/company (PostgreSQL 16.16)
읽기 전용 예. 기준 시각 2026-12-24T20:52:00.391Z
시간 제한 문장 30초, 잠금 대기 5초
권한      이 역할은 읽기만 할 수 있습니다.

연결 "sample"을 저장했습니다: /home/me/.config/axioth/connections.json
비밀번호는 그 파일에만 있습니다(나만 읽는 파일). 프로젝트와 Workspace에는 들어가지 않습니다.
이 프로젝트의 기본 DB를 "sample"으로 적었습니다: /home/me/axioth-company/.axioth/project.json
```

`--project`는 이 폴더를 프로젝트로 만들어, 다음 명령부터 이 연결을 쓰게 한다. `sample-only`는 이 샘플의 비밀번호다.

```sh
axioth db test
```

```text
연결      sample (비밀번호: connections.json)
접속      reader@127.0.0.1:54331/company (PostgreSQL 16.16)
읽기 전용 예. 기준 시각 2026-12-24T20:52:00.539Z
시간 제한 문장 30초, 잠금 대기 5초
권한      이 역할은 읽기만 할 수 있습니다.
```

```sh
axioth db schema
```

```text
테이블 3개, 열 10개, 외래 키 3개 (public). 기준 시각 2026-12-24T20:52:00.654Z
-- company: 테이블 3개 (public). axioth db schema가 2026-12-24T20:52:00.654Z에 읽었다.

CREATE TABLE device (
  id integer NOT NULL,
  label text NOT NULL,
  kind text NOT NULL,
  user_id integer,
  PRIMARY KEY (id),
  CHECK (kind IN ('laptop', 'tablet', 'printer'))
);
COMMENT ON COLUMN device.user_id IS '쓰는 사람. 없으면 비어 있음';

CREATE TABLE person (
  id integer NOT NULL,
  name text NOT NULL,
  team_id integer NOT NULL,
  PRIMARY KEY (id)
);
COMMENT ON COLUMN person.team_id IS '바로 속한 팀';

CREATE TABLE team (
  id integer NOT NULL,
  name text NOT NULL,
  parent_id integer,
  PRIMARY KEY (id),
  FOREIGN KEY (parent_id) REFERENCES team (id)
);
COMMENT ON COLUMN team.parent_id IS '윗팀. 없으면 맨 위';

ALTER TABLE device ADD FOREIGN KEY (user_id) REFERENCES person (id);
ALTER TABLE person ADD FOREIGN KEY (team_id) REFERENCES team (id);
```

사람은 **바로 속한 팀**만, 팀은 **바로 윗팀**만 적혀 있다. 이것이 5단계에서 문제가 된다.

다음: 표를 그래프로 만든다.

## 4. 적재하기

```sh
axioth load --base https://example.com/company/ --save
```

```text
설정을 적었습니다: /home/me/axioth-company/.axioth/project.json
Team: 5행 → 쿼드 13개
Person: 5행 → 쿼드 15개
Device: 5행 → 쿼드 9개
Laptop: 3행 → 쿼드 3개
Tablet: 1행 → 쿼드 1개
Printer: 1행 → 쿼드 1개
적재본 L-20261224-205200810-ac99: 사실 42개(낸 쿼드 42개), 모델 32개, 추론 16개(rdfs-plus). 기준 시각 2026-12-24T20:52:00.854Z
지금 쓰는 적재본을 바꿨습니다.
```

데이터베이스는 읽기만 했고, 결과는 이 컴퓨터에 있다. 폴더의 두 파일이 이 일을 정한다.

- `mappings/company.r2rml.ttl`: 표의 행을 사실로 바꾸는 규칙. 사실은 "나래는 앱팀에서 일한다"처럼 주어, 술어, 목적어 셋이다. 출력의 쿼드가 이것을 세는 말이다.
- `ontology/company.ttl`: 표에 없는 뜻. "윗팀의 윗팀도 윗팀이다", "어느 팀에서 일하면 그 윗팀에서도 일하는 것이다", "노트북은 들고 다니는 장비다". `추론 16개`가 여기서 나온 사실이다.

다음: 물어본다.

## 5. 질문하기

"제품본부에서 일하는 사람은 모두 누구인가?" 먼저 표에 적힌 사실만으로 묻는다.

```sh
axioth query queries/division-people.rq --scope asserted
```

```text
?name	?person	?team
가람	<https://example.com/company/person/1>	<https://example.com/company/team/1>
적재본 L-20261224-205200810-ac99, 기준 시각 2026-12-24T20:52:00.854Z. 1행. 추론으로 얻은 사실은 빼고 봤습니다
```

한 명뿐이다. 앱팀, 서버팀, 디자인파트가 제품본부 아래라는 뜻이 빠져서 **틀린 답**이다. 같은 질의를 온톨로지까지 써서 묻는다.

```sh
axioth query queries/division-people.rq
```

```text
?name	?person	?team
가람	<https://example.com/company/person/1>	<https://example.com/company/team/1>
나래	<https://example.com/company/person/2>	<https://example.com/company/team/1>
다온	<https://example.com/company/person/3>	<https://example.com/company/team/1>
라온	<https://example.com/company/person/4>	<https://example.com/company/team/1>
적재본 L-20261224-205200810-ac99, 기준 시각 2026-12-24T20:52:00.854Z. 4행. 추론으로 얻은 사실 16개를 함께 봤습니다
```

네 명이 맞다. SQL이라면 팀을 거슬러 올라가는 재귀 질의를 질문마다 적어야 하지만, 여기서는 뜻을 온톨로지에 한 번만 적었다.

다음: 답이 맞는지 한꺼번에 확인한다.

## 6. 질문 모두 확인하기

`queries/manifest.json`에 질문 셋과 기대하는 답이 있다.

```sh
axioth cq run --compare-inference
```

```text
통과  (추론 없이 통과)  CQ-01  쓰는 사람이 없는 노트북은?
통과  (추론 없이 실패)  CQ-02  제품본부에서 일하는 사람은 모두 누구인가?
통과  (추론 없이 실패)  CQ-03  들고 다니는 장비는 무엇인가?

질문 3개: 통과 3, 실패 0, 오류 0, 보류 0. 적재본 L-20261224-205200810-ac99, 기준 시각 2026-12-24T20:52:00.854Z, 추론 rdfs-plus(얻은 사실 16개)
추론 없이: 통과 1, 실패 2, 오류 0, 보류 0
추론에 기대는 질문 2개: CQ-02(실패 → 통과), CQ-03(실패 → 통과)
→ /home/me/axioth-company/reports/cq-verification.local.json
  자료의 값은 넣지 않았습니다(판정과 건수만). 답의 값까지 넣으려면 --include-values.
```

CQ-02와 CQ-03은 온톨로지가 없으면 틀리고 있으면 맞는다. 매핑이나 온톨로지를 고치면 이 명령으로 다시 확인한다.

다음: 왜 그런 답이 나왔는지 본다.

## 7. 답의 근거 보기

나래(`person/2`)는 앱팀 사람인데 왜 제품본부(`team/1`)의 답에 나왔나? 사람과 팀의 주소는 5단계 출력에, `worksIn`은 질의 파일에 있다. 주소는 줄이지 않고 적는다.

```sh
axioth explain '<https://example.com/company/person/2>' '<https://example.com/company#worksIn>' '<https://example.com/company/team/1>'
```

```text
추론으로 얻은 사실입니다: <https://example.com/company/person/2> <https://example.com/company#worksIn> <https://example.com/company/team/1>

  속성 연쇄 (prp-spo2): worksIn ∘ partOf ⊑ worksIn  [ontology/company.ttl:23]
    원본  <https://example.com/company/person/2> <https://example.com/company#worksIn> <https://example.com/company/team/2>
    원본  <https://example.com/company/team/2> <https://example.com/company#partOf> <https://example.com/company/team/1>
적재본 L-20261224-205200810-ac99, 이 적재본을 만든 규칙 기준(81500d0c3895)
```

표에 있던 사실 둘("나래는 앱팀에서 일한다", "앱팀의 윗팀은 제품본부다")과, 둘을 이은 온톨로지의 줄 번호가 나온다. 온톨로지를 쓰면 답마다 이렇게 되짚을 수 있다.

여기까지가 첫 답이다. 다음: 화면에서 보려면 8단계, 바로 내 데이터베이스로 가려면 9단계.

## 8. 화면과 잇기

<!-- check: keep-running -->
```sh
axioth serve
```

```text
axioth serve: http://127.0.0.1:17880 (이 컴퓨터에서만 닿습니다)
프로젝트   /home/me/axioth-company
허용 출처  https://workspace.axioth.com, https://studio.axioth.com
DB         연결 "sample" (프로젝트 설정)
MCP        http://127.0.0.1:17880/mcp (에이전트용. 토큰 파일 /home/me/.config/axioth/mcp-token.json, 보려면 axioth mcp token)
           행 값을 꺼 두어도 구조로서 에이전트에게 가는 것이 있습니다: 모델의 라벨과 질문 문장, 매핑의 상수와 SQL 글, 지표 정의와 버전, DB의 enum·CHECK 값 목록과 테이블·열 주석, 자료에서 만들어진 클래스·속성 IRI와 클래스별 건수.
LLM 실행   꺼짐 (--llm으로 켭니다)
끝내려면 Ctrl+C. 페이지가 연결을 청하면 여기에 코드가 뜹니다.
```

띄워 둔 채로 다른 터미널에서 확인한다.

```sh
curl -s http://127.0.0.1:17880/v1/status
```

```text
{"name":"axioth","version":"0.1.0+b8980f14e3a5","api":1}
```

[Workspace](https://workspace.axioth.com)의 페이지(계정이 필요하다)가 이 컴퓨터에 연결을 청하면, `axioth serve`를 띄운 터미널에 코드가 뜬다. 그 코드를 페이지에 적으면 연결된다.

<!-- check: page -->
```text
연결 요청: https://workspace.axioth.com
  범위   graph:read  그래프 읽기(질의, 모델, 적재본 목록, 지표와 검증값)
  범위   db:schema  DB의 구조(테이블과 열)
  코드   STBK5-Q27V9
  내가 연 페이지가 청한 것이면 이 코드를 페이지에 입력하세요. 12시간 동안 이 출처의 페이지가 위 범위를 읽습니다.
  120초 동안, 3번까지만 통합니다. 청한 적이 없으면 아무것도 하지 마세요.

연결됨: https://workspace.axioth.com (graph:read, db:schema). 2026-12-25T08:52:03.021Z까지.
(연결 코드가 떠 있는 동안의 요청 기록 1줄은 내지 않았습니다)
2026-12-24T20:52:03.022Z POST /v1/pair/token 200 https://workspace.axioth.com 2ms
```

자료는 이 컴퓨터의 브라우저로만 간다. Axioth의 서버는 이 주소에 닿지 않는다. 다 봤으면 Ctrl+C로 끝낸다.

다음: 내 데이터베이스로 바꾼다.

## 9. 내 데이터베이스로 바꾸기

빈 폴더에서 시작한다. `db add`가 호스트, 포트, DB 이름, 사용자, 비밀번호를 묻는다. 읽기만 할 수 있는 역할로 연결하는 것이 안전하다. 그런 역할이 아니면 그것을 만드는 SQL을 보여 준다. `schema.sql`에는 표의 구조만 있고 행의 값은 없다.

<!-- check: skip 내 데이터베이스가 있어야 한다. 같은 명령을 3단계와 4단계에서 확인한다 -->
```sh
mkdir ~/my-data && cd ~/my-data
axioth db add main --project
axioth db schema --out schema.sql
cp -r ~/axioth-company/mappings ~/axioth-company/ontology ~/axioth-company/queries .
```

복사한 파일을 내 표에 맞게 고친다.

1. `queries/`: 답을 알고 싶은 질문 하나부터. `manifest.json`에 질문과 기대하는 답을 적는다.
2. `mappings/`: `schema.sql`을 보며, 그 질문에 필요한 표와 열만 옮긴다.
3. `ontology/`: 표에 없지만 답에 필요한 뜻만 적는다.

<!-- check: skip 내 데이터베이스가 있어야 한다. 같은 명령을 4단계와 6단계에서 확인한다 -->
```sh
axioth load --base https://example.com/my-data/ --save
axioth cq run
```

주소 `https://example.com/my-data/`는 내가 정하는 이름이다. 인터넷에 없어도 되지만, 내 도메인으로 정하고 바꾸지 않는 것이 좋다. 각 명령의 옵션은 [프로그램 안내](../packages/axioth/README.md)에 있다.

## Workspace 계정이 있으면

매핑과 온톨로지를 Workspace 프로젝트에서 만들었으면 파일을 옮길 필요가 없다. 매핑이 없는 폴더를 프로젝트와 연결하면 `axioth load`가 프로젝트의 매핑과 온톨로지를 받아 온다. 폴더에 매핑이 있으면 폴더의 것을 쓴다. `connect`에서 로그인하고 프로젝트를 고른다.

<!-- check: skip Workspace 계정과 프로젝트가 있어야 한다 -->
```sh
mkdir ~/my-project && cd ~/my-project
axioth db add main --project
axioth connect https://workspace.axioth.com
axioth load --base https://example.com/my-data/ --save
```

받은 매핑의 SQL은 내 데이터베이스에서 실행된다. 고칠 수 있는 사람을 믿는 프로젝트에만 연결한다.

## 치우기

```sh
cd ~/axioth-company
docker compose down -v
axioth db remove sample
```

폴더 `~/axioth-company`는 지워도 된다. 적재본은 `~/.local/share/axioth/projects/`에 폴더마다 하나씩 있다.
