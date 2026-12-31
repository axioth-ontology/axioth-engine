# axioth

[English](README.md) | 한국어

`axioth`는 온톨로지를 만들면서 그것이 제 몫을 하는지 알고 싶은 사람을 위한 명령줄 프로그램이다. 역량 질문, 질의, 온톨로지 파일을 읽어 어떤 질문에 답할 수 있고 어떤 개념이 아직 없는지 보여 준다. 내 PostgreSQL을 읽기 전용으로 읽어 W3C R2RML 매핑을 실행하고, 그 결과를 내 컴퓨터의 그래프로 두고, 추론한 사실까지 SPARQL로 물을 수도 있다. 원본과 행 값, 표본, RDF 데이터, 스냅샷은 크기와 관계없이 내 컴퓨터에만 둔다. Workspace에는 지원하는 모델과 역량 질문 정의만 보낸다. 자료와 보고서는 동기화할 폴더 밖에 둔다.

**처음이면 [15분 따라 하기](docs/tutorial.md)부터 본다.** 샘플 PostgreSQL을 띄우고, 질문하고, 답의 근거까지 본다. 계정은 없어도 된다.

## 설치

Node.js 22 이상이 필요하다. Linux와 macOS에서는 이렇게 설치한다.

```sh
curl -fsSL https://workspace.axioth.com/install.sh | sh
```

Windows에서는 PowerShell에서 실행한다.

```powershell
irm https://workspace.axioth.com/install.ps1 | iex
```

새 터미널을 열어 `axioth --version`으로 확인한다. 새 판은 같은 명령을 다시 실행해 받는다.

### npm으로 설치하기

Node.js 22 이상과 npm이 필요하다. 레지스트리에는 아직 공개하지 않았다. 받은 패키지 파일이 있는 폴더에서 실행한다. 설치 중 Docker나 서비스를 실행하지 않는다.

```sh
npm install -g --offline --ignore-scripts ./axioth-engine-0.1.0.tgz
axioth --version
```

또는 공개 GitHub 소스에서 빌드한다. Git과 pnpm 10.33.0도 필요하다.

```sh
git clone https://github.com/axioth-ontology/axioth-engine.git
cd axioth-engine
pnpm install --frozen-lockfile
pnpm run pack:cli
npm install -g --offline --ignore-scripts ./dist/cli/axioth-engine-0.1.0.tgz
```

업데이트는 새 파일로 설치 명령을 반복한다. 소스에서는 먼저 `git pull --ff-only` 후 의존성 설치부터 반복한다. `npm uninstall -g axioth-engine`은 CLI만 제거한다. 다른 설치본과 명령이 겹치면 `axioth --version`과 실행 경로를 확인한다.

Workspace DB를 처음 연결할 때만 Docker Desktop(Linux 컨테이너) 또는 Docker Engine과 Compose 플러그인이 필요하다. 예시 출처를 실제 Workspace 출처로 바꾼다.

```sh
axioth init
axioth init --origin https://workspace.example.org --start
```

첫 명령은 점검만 한다. 두 번째는 새 `axioth-db` 폴더에 Workspace와 같은 [Compose 구성](docker/README.md)을 만들고 시작한다. 설정만 하려면 `--start`를 뺀다. 포트 충돌 시 `--port 17895` 등을 지정한다. 기존 설치는 원래 폴더와 프로젝트를 유지한다. npm 업데이트·제거는 Docker에 영향을 주지 않는다. 원래 폴더에서 `docker compose down`으로 중지하고 볼륨을 보존한다. `-v`를 붙이지 않는다.

## 해 보기

저장소에 작은 도서관 예제가 있다. 질문 여덟, 질의 여섯, 온톨로지 하나, 자료 몇 줄이다. 저장소를 복제하고(`git clone https://github.com/axioth-ontology/axioth-engine.git`) `axioth-engine` 폴더에서 실행한다.

```sh
cd packages/axioth/test/fixtures/library
axioth cq --questions questions.json --queries queries --ontology library.ttl --shapes shapes.ttl --data sample-data.ttl --out /tmp/board.html
```

이렇게 나온다(일부만 옮겼다).

```
질문 8개: 답할 수 있음 4 · 준비 중 3 · 범위 밖 1

만들 개념
  Reservation, reservedBy  질문 3개  Q4 Q5 Q6
                           → 여기까지 만들면 답할 수 있는 질문: Q4 Q5
```

네 질문은 이미 답할 수 있고, `Reservation`과 `reservedBy`를 만들면 둘을 더 답할 수 있다. `/tmp/board.html`을 브라우저로 열면 같은 결과를 보드로 본다. 데이터베이스도 네트워크도 쓰지 않는다.

PostgreSQL에서 답까지 가는 길은 [따라 하기](docs/tutorial.md)에 있다. 마지막 단계에서 샘플을 내 데이터베이스로 바꾼다.

## 큰 자료

그래프는 기본으로 메모리에 있고 `axioth query`마다 다시 읽는다. 사실 100만 개쯤까지는 이것으로 충분하다. 그보다 크면 `axioth load`가 무엇을 실행하면 되는지 한 줄로 알려 준다.

```sh
axioth store install
axioth store use native
```

첫 줄은 이 컴퓨터용 공식 Oxigraph 프로그램을 받아 SHA-256을 확인한다. 둘째 줄은 이 프로젝트의 새 적재본을 디스크 저장소로 만들게 한다.

어느 쪽이든 답은 같다. 이 명령을 실행하지 않으면 아무것도 받거나 바꾸지 않고, 디스크 저장소는 네트워크 포트를 열지 않는다. 1,000만 사실까지 잰 값은 [프로그램 안내](packages/axioth/README.md#디스크-저장소-큰-자료)에 있다. Linux에서 쓰는 실험용 [Dockerfile](docker/Dockerfile)도 있다.

## 명령

| 명령 | 하는 일 |
| --- | --- |
| `axioth cq` | 질문 보드: 답할 수 있는 역량 질문과 아직 없는 개념 |
| `axioth cq run` | 질문을 지금 쓰는 로컬 그래프에 실행해 답을 판정한다 |
| `axioth db` | 내 PostgreSQL의 테이블, 열, 키, 주석, 표본 행을 읽기 전용으로 읽는다 |
| `axioth r2rml` | 그 데이터베이스에 R2RML 매핑을 실행해 N-Quads로 낸다 |
| `axioth load`, `loads` | 매핑을 실행해 새 로컬 그래프를 만들고, 목록을 보고, 바꾸고, 되돌린다 |
| `axioth refresh` | [예약용 로컬 그래프 갱신](docs/scheduled-refresh.md) |
| `axioth query` | 로컬 그래프에 읽기 전용 SPARQL로 묻는다 |
| `axioth store` | 큰 자료용 디스크 저장소를 설치한다(공식 Oxigraph, 해시 확인). 안 써도 된다 |
| `axioth infer`, `explain` | 추론을 다시 돌리고, 사실이 적힌 것인지 추론된 것인지와 근거를 보여 준다 |
| `axioth serve` | 짝지은 브라우저에 로컬 API를 연다. [지표](docs/metrics.md) 변경은 별도 허가가 필요하다 |
| `axioth llm`, `serve --llm` | 짝지은 페이지가 보낸 글을 내 AI로 실행한다. 기본은 꺼져 있다. 고르면 브라우저를 30일 기억하고, `axioth llm browsers`로 보고 끊는다 |
| `axioth mcp` | 내 에이전트를 위한 MCP 서버. 행의 값은 켜기 전에는 내주지 않는다 |
| `axioth publish --dry-run --class Book` | 네트워크를 쓰지 않고 로컬 스냅샷을 만든다 |
| `axioth connect`, `login`, `link`, `push`, `status`, `open`, `review`, `files`, `version` | 저장소의 모델 파일을 Workspace 프로젝트에 맞춰 둔다 |

전체 명령은 `axioth --help`, 옵션은 `axioth <명령> --help`에 있다.

## 들어 있는 것

| 경로 | 내용 |
| --- | --- |
| [`packages/axioth`](packages/axioth/README.md) | 프로그램 |
| [`packages/core`](packages/core/README.md) | `@axioth/core`: 브라우저와 Node에서 도는 계산 코드 |
| [`docs/cli-distribution.md`](docs/cli-distribution.md) | 설치할 파일을 만드는 법과, 설치하는 쪽이 지킬 약속 |
| [`docs/adr`](docs/adr/README.md) | 설계 결정과 그 이유 |

[Axioth Hub](https://www.axioth.com)([소스](https://github.com/KIMROTTI/axioth-ontology-hub))는 공개 온톨로지 카탈로그이고 화면에서 `@axioth/core`를 쓴다. [Axioth Workspace](https://workspace.axioth.com)는 여럿이 모델을 다듬는 웹 앱이고 이 프로그램을 내려 준다.

## 개발

`.mts`와 `.ts` 파일을 수정합니다. 설치와 테스트 때 strict TypeScript로 빌드합니다. 수정 뒤 Node로 직접 실행하려면 먼저 `pnpm run build`를 실행하세요. Workspace가 Git 커밋에서 가져가는 `packages/core/src`의 생성 파일 6개(`.mjs`)는 원본과 함께 커밋합니다.

```sh
pnpm install
pnpm test
pnpm run typecheck && pnpm run lint && pnpm run licenses && pnpm run test:scripts
pnpm run build:cli && pnpm run check:cli
node packages/axioth/bin/axioth.mjs --help
```

`pnpm test`에서 PostgreSQL 시험까지 돌리려면 `AXIOTH_TEST_PG_URL`을 준다.

## 라이선스

[MIT](LICENSE). 설치할 파일에 묶인 패키지들의 라이선스는 그 안의 `THIRD-PARTY-NOTICES.txt`에 있다.
