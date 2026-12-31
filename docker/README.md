# Workspace DB 연결과 그래프 적재

Windows Docker Desktop(Linux 컨테이너)과 Linux Docker Engine에서 같은 Docker Compose 패키지를 사용합니다. Docker를 최신 보안 패치로 유지하고 신뢰하는 단일 사용자 컴퓨터에서 실행하세요. 호스트에 Node를 설치할 필요가 없습니다.

1. 설치한 Workspace에서 ZIP을 받아 새 폴더에 풉니다. 배포 담당자는 같은 커밋의 `pnpm run build:cli` 결과인 `dist/cli/axioth-cli.tar.gz`, 이 폴더의 Dockerfile, compose.yaml, .dockerignore를 ZIP 최상위에 놓습니다. Workspace가 생성하는 .env에는 설치한 사이트의 정확한 출처 한 개를 지정합니다. 예를 들어 `AXIOTH_WORKSPACE_ORIGIN=https://workspace.example.org`입니다. 경로, 와일드카드, 계정 정보는 넣지 마세요. HTTP는 루프백 개발 환경에서만 허용됩니다.
2. 폴더에서 `docker compose up -d --build`를 실행합니다. 이미지를 빌드할 때 Node 기반 이미지와 GitHub의 공식 Oxigraph 실행 파일을 내려받습니다. CLI가 실행 파일의 크기와 SHA-256을 확인합니다. 완성된 이미지는 이 컴퓨터에서만 사용하며 올리거나 공유하지 않습니다. `docker compose ps`에서 주소가 `127.0.0.1:17894`인지 확인합니다. 충돌하면 .env에 `AXIOTH_DB_PORT=17895`처럼 17880~17900 중 빈 포트를 지정하고 같은 명령을 다시 실행합니다. 기존 프로그램을 종료하거나 그 설정을 바꿀 필요가 없습니다.
3. Workspace에서 로컬 네트워크 접근을 허용하고 자동 감지된 Docker에 연결합니다. PostgreSQL, MySQL 또는 Microsoft SQL Server에서 SELECT만 가능한 전용 계정을 사용하세요. 호스트 DB 주소는 `host.docker.internal`입니다. Linux에서는 호스트 게이트웨이로 연결하므로 호스트 루프백에서만 수신하는 DB에 닿지 않습니다. 이 경우 관리자가 Docker 브리지에서만 접근 가능한 DB 주소와 방화벽, pg_hba.conf 허용 범위를 확인해야 합니다. 공용망에 열지 마세요. 외부 DB는 서버 인증서 검증을 사용합니다. TLS 끄기는 지정된 로컬 호스트에서만 가능합니다. 신뢰하는 같은 컴퓨터의 격리된 DB 컨테이너가 이미 연결된 경우에만 .env의 `AXIOTH_LOCAL_DB_HOST`로 해당 이름 하나를 지정할 수 있습니다.
4. 로컬 입력 화면에서 출처와 프로젝트를 확인하고 연결을 테스트합니다. 적재에 재사용하려면 암호화 저장을 선택하고 구조 조회를 승인합니다. 표본 행은 별도로 승인합니다. 매핑과 SQL을 검토하고 한 번 적재를 승인합니다. 재시작 후에는 같은 출처와 프로젝트에서 저장 연결을 다시 테스트하거나, 별도 팝업에서 마지막 그래프 조회만 재승인할 수 있습니다. 조회 승인은 최대 12시간입니다. 저장 연결 삭제는 다음 연결에 적용됩니다. 기존 세션을 끝내려면 `docker compose restart`를 실행합니다.

## DB 선택과 읽기 범위

같은 이미지에 세 드라이버가 들어 있습니다. Compose는 DB 서버를 설치하거나 약관에 동의하지 않습니다. 연결은 출처와 프로젝트마다 하나씩 저장합니다. 다른 연결을 저장하면 기존 연결이 교체됩니다.

| DB | 기본 포트 | 확인한 버전과 범위 |
| --- | --- | --- |
| PostgreSQL | 5432 | 16, 기존 pg 및 읽기 전용 트랜잭션 |
| MySQL | 3306 | 8.4 LTS, 선택한 데이터베이스의 InnoDB 기본 테이블, 읽기 전용 일관 스냅샷 |
| Microsoft SQL Server | 1433 | 2022, SQL 인증과 고정 TCP 포트, 선택한 DB의 사용자 테이블 |

- 기본값은 TLS 인증서 검증입니다. 인증서와 일치하는 DNS 이름을 사용하세요. MySQL 검증 모드는 IP 주소를 받지 않습니다. 로컬 전용 TLS 끄기는 서버의 신원을 확인하지 않습니다. MySQL은 이때만 서버가 보낸 인증용 공개 키를 신뢰하므로 통신 경로 전체를 신뢰할 수 있는 격리 환경에서만 사용하세요. [mysql2 TLS](https://sidorares.github.io/node-mysql2/docs/documentation/ssl)와 [Tedious 연결 옵션](https://tediousjs.github.io/tedious/api-connection.html)을 참고하세요.
- MySQL은 직접 부여한 SELECT 권한을 사용하세요. 역할과 추가 권한은 거부합니다. SQL Server에는 읽기 전용 트랜잭션이 없어 매번 유효 권한을 확인하고 SERIALIZABLE로 읽습니다. 조회 중 쓰기 작업이 대기할 수 있습니다. 양쪽 모두 전용 계정에 필요한 표의 SELECT만 부여하세요. 외래 키 양쪽 테이블이 모두 보여야 관계를 가져올 수 있습니다.
- 새 두 드라이버는 R2RML의 `rr:tableName`과 열 참조, 키 조인을 지원합니다. `rr:sqlQuery`는 거부합니다. 이름은 매핑에서 큰따옴표로 감싸고, 스키마가 겹치면 스키마와 표 이름을 각각 지정하세요. MySQL에서는 DB 이름이 스키마입니다. 갱신에 실패하면 마지막 성공 그래프를 다시 열 수 있습니다.
- `discoverDatabase`의 `drivers`에 있는 `postgres`, `mysql`, `sqlserver`를 `embedDatabase`의 `driver`로 지정합니다. 선택 조회는 `POST /v1/db/sample`에 `{"table":"dbo.orders","columns":["amount","id"],"rows":100}`을 보냅니다. 요청한 순서로 반환하며 기본 5행, 최대 2,000행, 행 데이터 2 MiB입니다. 추가 행이 있거나 크기를 초과하면 `truncated: true`입니다. 누락된 열은 `columns` 오류로 거부합니다. 표본 조회는 그래프를 저장하지 않습니다. 구버전 도우미에 선택 열을 보내지 마세요.

### 전체 읽기와 원천별 그래프

`discoverDatabase`의 `dbRead`가 true인 도우미에서만 전체 읽기를 요청합니다. `embedDatabase`에 `scopes: ['db:schema', 'db:read']`를 넘기고 사용자가 전체 읽기를 체크했는지 반환된 세션의 scopes에서 확인합니다. 표본 권한으로는 전체 조회가 불가능합니다. 전체 읽기는 허용된 Workspace 출처의 이 프로젝트에만 행을 전달합니다. 팀 공유나 외부 전송 권한은 포함하지 않습니다.

1. `POST /v1/db/read`에 `{"table":"dbo.orders","columns":["amount","id"]}`를 보냅니다. 선택한 열을 지정한 순서로 읽습니다. 없어진 열과 이진 열은 거부합니다.
2. 응답의 `table`, `asOf`, `columns`, `rows`, `cursor`를 확인하고 행을 로컬 임시 저장소에 추가합니다. 같은 세션과 경로에 `{"cursor":"직전 응답의 값"}`을 한 번씩 순서대로 보냅니다. 한 번 시작한 조회의 결과를 나누므로 별도 페이지 정렬이나 행 번호 비교가 필요 없습니다. 전체 행 수 제한은 없고 JSON 응답당 2 MiB입니다. 한 행과 메타데이터가 한 응답에 들어가지 않으면 `row_too_large`로 실패합니다.
3. `cursor: null`까지 성공해야 로컬 저장본을 교체합니다. 실패나 취소 시 임시 결과만 폐기하고 다시 시작합니다. 취소는 `{"cursor":"직전 응답의 값","cancel":true}`로 요청합니다. 한 승인당 한 건만 열 수 있으며 60초 동안 다음 요청이 없거나 토큰을 폐기하면 조회를 닫습니다.
4. Docker에서 로컬 그래프를 따로 유지하려면 `approval`에 원천별 `graphSlot`을 지정합니다. 영문자와 숫자, 밑줄, 하이픈으로 1~80자입니다. 기존 프로젝트 연결을 사용하며 기본 그래프와 별개로 저장합니다. 같은 출처, 프로젝트, graphSlot으로 `restore: true`를 재승인해 복원합니다. 이 경로는 `rr:tableName` 전체 적재만 허용합니다. 키 없는 단일 매핑에서 `rowNumber: true`와 템플릿의 `{__axioth_row_number}`를 사용하면 동일한 행도 구분합니다. 이 이름은 해당 모드에서 예약되며 행 번호는 갱신마다 달라질 수 있습니다. 그래프 적재는 전체 읽기와 독립된 새 트랜잭션입니다. 두 실행 사이에 원본이 바뀌면 결과가 다를 수 있습니다.

### 합성 DB 회귀 시험

비어 있는 격리 시험 DB `fixture`에서만 관리자가 `docker/fixture.sql`을 실행하고 `reader`에 두 표의 SELECT만 부여합니다. SQL Server는 사용 조건에 동의한 개발 환경에서만 직접 준비하세요. 시험 사용자 암호를 `AXIOTH_FIXTURE_PASSWORD` 환경 변수로 제공하고, 각 시험 DB의 루프백 포트를 `AXIOTH_FIXTURE_POSTGRES`, `AXIOTH_FIXTURE_MYSQL`, `AXIOTH_FIXTURE_SQLSERVER`에 설정합니다. `pnpm build` 후 `node --test packages/axioth/test/drivers.test.mjs`로 키와 선택 열, 매핑을 확인합니다. 포트가 없는 DB는 건너뜁니다.

## 저장과 접근 범위

- 기본 Compose 프로젝트는 axioth-db입니다. `docker compose down`은 keys, vault, work 볼륨을 보존합니다. 업데이트할 때 같은 프로젝트 이름을 유지하고 `-v`를 사용하지 마세요. 호스트의 기존 CLI 설정과 DB, AI 연결은 마운트하거나 이전하지 않습니다.
- 비루트 서비스가 연결과 마지막 성공 그래프를 AES-256-GCM으로 암호화해 vault에 저장하고 무작위 키를 keys에 저장합니다. 키를 잃으면 복구할 수 없습니다. Docker 관리자와 호스트 관리자는 둘 다 읽을 수 있습니다. 네이티브 색인까지 암호화한 뒤 마지막 적재본을 교체합니다.
- **work에는 평문이 기록됩니다.** 호스트 디스크와 Docker 가상 디스크, 스왑을 암호화하고 work는 백업에서 제외하세요. 실패·취소 처리 완료, 승인 만료, 정상 종료 때 작업 파일을 삭제합니다. 강제 종료 후에는 다음 시작 때 삭제하며 안전한 물리 삭제를 보장하지 않습니다. 하나의 Compose 프로젝트에 db 인스턴스를 하나만 실행하세요.
- Docker에 N-Quads 원본, 행 검사용 임시 색인, 네이티브 색인과 암호화 사본을 함께 둘 공간이 필요합니다. 색인을 만들기 직전에는 N-Quads 크기의 세 배 이상이 더 비어 있어야 합니다. 기존 적재본과 열린 세션마다 필요한 공간은 별도입니다. 용량 부족 시 공간을 확보하고 다시 시도하세요.
- Docker에서는 rr:class가 있는 기본 매핑 단계마다 행별로 서로 다른 주어가 필요합니다. 사실을 만들지 못한 행, 중복 주어, 지원하지 않는 값의 생략이 발견되면 게시하지 않습니다. 기본 키가 없는 테이블의 `row_number() OVER ()`는 NULL과 완전 중복 행도 구분하지만 다음 적재에서 같은 번호를 보장하지 않습니다.
- 일반 페어링, MCP, AI는 이 서비스에서 제공하지 않습니다. 로컬 승인 화면은 브라우저의 Host와 Origin 검증에 의존합니다. 로컬 프로그램이나 같은 Docker 네트워크의 다른 컨테이너는 이 헤더를 임의로 보낼 수 있습니다. 신뢰하지 않는 프로그램이나 컨테이너와 공유하지 말고 호스트 네트워크, 외부 인터페이스 게시, 프록시 공개를 사용하지 마세요.
