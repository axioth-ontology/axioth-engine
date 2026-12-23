# 0023. 공개 패키지를 `@axioth/core`와 `axioth` 둘로 두고, CLI를 하나로 합친다

- 상태: 채택됨
- 날짜: 2026-12-23

## 맥락

`axioth`라는 이름의 명령줄 도구가 둘 있었다.

- 이 저장소의 `packages/axioth`: 질문 보드 `axioth cq` 하나. npm에 올리지 않았다.
- Axioth Workspace가 `workspace.axioth.com/sdk/axioth-workspace.mjs`로 내려 주는 파일: `connect`, `login`, `link`, `push`, `status`, `open`, `review`, `files`, `version`과 서비스용 `sync()`. 누구나 내려받는 파일이지만 원본은 공개 저장소 밖에 있었고 라이선스 표기가 없었다.

같은 이름으로 설치되는 두 프로그램은 서로의 명령을 모른다. 앞으로 내 컴퓨터에서 도는 기능(DB 읽기, R2RML 실행, 로컬 그래프, MCP)을 이 CLI에 더할 계획이므로 먼저 하나로 합쳐야 한다.

질문 보드의 계산은 0012에 따라 `packages/axioth/src/cq/`에 있었고, DDL 파서와 초안 생성기는 사이트의 `src/lib/`에 있었다. 둘 다 브라우저와 Node에서 도는 순수 함수인데, CLI와 사이트와 Workspace가 각자 경로로 가져다 쓰거나 복사해 썼다.

## 결정

- 공개 코드는 이 저장소의 `packages/` 아래에 둔다. 라이선스는 MIT를 유지한다.
- **`@axioth/core`** (`packages/core`): 브라우저와 Node 양쪽에서 도는 순수 로직. DDL 파서, 초안 생성, 질문 보드 계산과 보드 화면, 파일 종류 판별. 파일 시스템과 프로세스를 쓰지 않는다.
- **`axioth`** (`packages/axioth`): Node CLI. 파일을 읽고 명령을 받는 일, Workspace와의 통신을 맡는다. 계산은 `@axioth/core`를 부른다.
- 0012의 "계산은 한 곳"은 그대로이고, 그 한 곳이 `packages/axioth/src/cq/`에서 `packages/core/src/cq/`로 옮겨졌다.
- Workspace CLI를 `axioth`로 옮긴다. 명령, 옵션, 종료 코드, 저장 파일(`credentials.json`, `.axioth/project*.json`)을 바꾸지 않는다. CLI가 따로 들고 있던 파일 필터의 복사본은 `@axioth/core/file-kinds` 하나로 대신한다.
- 명령은 첫 낱말로 고른다. 내 컴퓨터에서 끝나는 명령(`cq`, 앞으로 `db`, `load` 등)은 `src/cli.mjs`의 표에 더하고 그 명령의 코드만 불러온다. 그 밖은 Workspace 명령이다.
- 저장소를 pnpm 워크스페이스로 만든다. 사이트와 CLI는 `@axioth/core`를 패키지 이름으로 가져온다.
- 의존성 라이선스를 CI에서 점검한다(`scripts/validate/licenses.mjs`). 공개 패키지는 고지 조건뿐인 라이선스만 받는다.

하지 않는 것

- 이번에 npm에 올리지 않는다. 두 패키지 모두 `"private": true`로 둔다. `@axioth/core`의 TypeScript 파일을 JavaScript로 내보내는 빌드는 올릴 때 더한다.
- 서버 프레임워크를 들이지 않는다. 코어는 프레임워크와 무관한 함수로 둔다.

## 결과

- CLI, 사이트, Workspace가 같은 판단을 한 벌의 코드로 한다.
- 사이트 빌드가 워크스페이스 패키지에 기댄다. `pnpm install`이 `packages/*`를 잇는다.
- 종료 코드가 명령마다 다르다: `axioth cq`는 1, Workspace 명령은 2. 옮기기 전의 값을 지킨 결과다. 명령 없이 실행하면 Workspace CLI처럼 사용법을 보이고 2로 끝난다(전에 `packages/axioth`는 0이었다).
- `workspace.axioth.com/sdk/…`로 설치한 사용자는 Workspace가 그 파일을 계속 내려 주는 동안 영향이 없다. 그 파일을 이 패키지에서 만든 것으로 바꾸는 일은 Workspace 쪽 후속 작업이다.

## 검토한 대안

- **CLI 전용 공개 저장소를 새로 만든다**: 이미 공개된 코드와 사이트가 같은 계산을 쓰므로 저장소를 나누면 복사본이 다시 생긴다.
- **Workspace CLI를 의존성 없는 파일 하나로 둔 채 가져온다**: 내려받기는 쉽지만 파일 필터의 복사본이 남고, `cq`처럼 의존성이 있는 명령과 한 프로그램이 될 수 없다. 파일 하나짜리 배포가 필요하면 이 패키지를 묶어서 만든다.
