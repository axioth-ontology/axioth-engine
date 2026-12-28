# axioth CLI의 배포물과 설치 계약

Workspace 사이트의 설치 스크립트(`install.sh`, `install.ps1`)가 이 문서대로 `axioth`를 내려 준다. 배포할 커밋은 이 저장소(`axioth-ontology/axioth-engine`)의 것이고, Workspace 저장소가 커밋과 해시를 고정한다. 스크립트는 이 저장소에 없고, 여기에는 배포물과 지킬 약속만 있다. 배경과 고르지 않은 안은 [ADR 0033](adr/0033-cli-distribution.md)에 있다.

## 1. 만들기

```bash
git switch --detach <배포할 커밋>
pnpm install --frozen-lockfile
pnpm run build:cli
node scripts/validate/cli-dist.mjs dist/cli/axioth-cli.tar.gz
```

작업 폴더가 깨끗해야 한다. 고친 것이 있으면 판에 `-dirty`가 붙고, 그런 것은 배포하지 않는다. `build:cli`는 `dist/cli/`에 아래 세 파일을 만들고, 마지막 줄은 그것을 저장소 밖의 빈 폴더와 빈 HOME에서 돌려 본다.

| 파일 | 내용 |
| --- | --- |
| `axioth-cli.tar.gz` | 맨 위 폴더는 `axioth/` 하나. 묶은 JS, WASM, `LICENSE`, `THIRD-PARTY-NOTICES.txt`. 운영체제와 CPU에 상관없이 같은 파일이다 |
| `axioth-cli.tar.gz.sha256` | `<sha256>  axioth-cli.tar.gz` 한 줄 (`sha256sum -c`가 읽는 꼴) |
| `axioth-cli.json` | `{ "version", "commit", "file", "sha256", "bytes", "node" }` |

같은 커밋이면 같은 바이트가 나온다. 받은 파일이 그 커밋의 것인지는 다시 만들어 sha256을 견주면 된다. CI의 `cli-dist` 작업이 커밋마다 만들어 `axioth-cli`라는 이름의 산출물로 둔다.

판은 `0.1.0+0123456789ab`처럼 `packages/axioth/package.json`의 판과 커밋 앞 12자리를 이은 것이다. `axioth --version`, `/v1/status`, MCP, 적재본의 manifest가 모두 이 값을 말한다. 배포할 때 판을 올리는 것은 사람이 정한다.

## 2. 사이트가 내려 주는 주소

세 파일을 같은 배포에서 이름 그대로 내려 준다.

```
<사이트>/sdk/axioth-cli.json
<사이트>/sdk/axioth-cli.tar.gz
<사이트>/sdk/axioth-cli.tar.gz.sha256
```

- `<사이트>`는 지금처럼 `AXIOTH_URL`, 없으면 `https://workspace.axioth.com`이다.
- `cache-control`은 `no-cache`로 한다. json과 tar.gz가 서로 다른 배포의 것이면 sha256이 맞지 않아 설치가 멈춘다(다시 실행하면 된다).
- 옛 `<사이트>/sdk/axioth-workspace.mjs`는 계속 내려 준다. SDK로 import하는 사용자가 있고, Node 20과 21에서는 이것이 마지막 판이다.

## 3. 놓을 자리

| | Linux, macOS | Windows |
| --- | --- | --- |
| 프로그램 `<lib>` | `~/.local/lib/axioth` | `%LOCALAPPDATA%\axioth` |
| 한 판 | `<lib>/versions/<version>/` (안에 `bin/`, `lib/` …) | 같음 |
| 실행 파일 | `${AXIOTH_INSTALL_DIR:-~/.local/bin}/axioth` | `%LOCALAPPDATA%\axioth\axioth.cmd` |
| 바로 앞의 판 이름 | `<lib>/previous` (한 줄: 판 이름 또는 `legacy`) | 같음 |
| 옛 단일 파일 | `<lib>/legacy/axioth-workspace.mjs` | 같음 |

설정(`~/.config/axioth`)과 적재본(`~/.local/share/axioth`)은 다른 폴더다. 설치, 업데이트, 되돌리기는 이 둘과 프로젝트의 `.axioth/`를 건드리지 않는다. 그래서 저장된 로그인과 연결이 그대로 이어진다.

## 4. 설치와 업데이트 (같은 일이다)

앞 단계가 실패하면 멈추고, 6까지는 지금 쓰는 `axioth`를 바꾸지 않는다.

1. **Node**: `node`가 있고 `process.versions.node`의 큰 번호가 22 이상인지 본다. 아니면 아무것도 바꾸지 않고 5절의 글을 내고 1로 끝낸다.
2. **json**을 받는다. `version`은 `^[0-9A-Za-z][0-9A-Za-z.+-]*$`, `sha256`은 16진 64자, `file`은 `axioth-cli.tar.gz`여야 한다. `version`은 폴더 이름과 실행 파일에 들어가므로 이 꼴이 아니면 멈춘다. 읽기는 `node`로 한다(jq를 요구하지 않는다).
3. **tar.gz**를 임시 폴더에 받아 sha256을 json의 값과 견준다. 다르면 지우고 멈춘다. macOS에는 `sha256sum`이 없으므로 `node`의 `crypto`로 셈한다. PowerShell은 `Get-FileHash`.
4. `<lib>/versions/` 안의 임시 이름 폴더에 **푼다**: `tar -xzf <파일> -C <임시> --strip-components 1`. Windows에서는 `$env:SystemRoot\System32\tar.exe`를 경로째 부른다(PATH의 tar가 Git Bash의 것이면 `C:`를 원격 주소로 읽는다). 또 받은 파일을 그 임시 폴더 안에 두고, 그 폴더로 옮겨 가 상대 이름으로 푼 뒤 지운다: `Push-Location -LiteralPath <임시>; & $env:SystemRoot\System32\tar.exe -xzf axioth-cli.tar.gz --strip-components 1; Pop-Location`. `tar.exe`는 시스템 코드 페이지에 없는 글자가 든 경로(영문 Windows의 한글 사용자 이름 등)를 인자로 받으면 `could not chdir`로 실패한다.
5. **돌려 본다**: `node <임시>/bin/axioth.mjs --version`이 `axioth <version>`을 내야 한다. 아니면 지우고 멈춘다.
6. 임시 폴더의 이름을 `<version>`으로 바꾼다. 같은 판이 이미 있으면 새로 푼 것을 버리고 있는 것을 쓴다(떠 있는 `axioth serve`가 그 폴더의 파일을 읽는다).
7. **지금 있는 실행 파일**을 본다. 이 계약의 실행 파일이면(둘째 줄이 `# axioth launcher <판>`, Windows는 6절의 꼴) 그 판 이름을 `previous`에 적는다. 새 판과 같으면 적지 않는다. 옛 단일 파일이면 지우지 말고 `<lib>/legacy/axioth-workspace.mjs`로 옮기고 `previous`에 `legacy`를 적는다. Windows에서는 옛 `axioth.mjs`가 그 파일이다.
8. **실행 파일**을 옆에 쓴 뒤 이름을 바꿔 놓는다. 이 순간에 새 판으로 바뀐다.
9. PATH에 넣는 일은 지금 스크립트와 같다.
10. `versions/`에서 지금 판과 `previous`의 판이 아닌 것을 지운다. `versions/` 밖은 지우지 않는다.

## 5. Node 22가 아닐 때

Node 20과 21에서는 새 CLI가 돌지 않는다. 옛 `axioth`가 있으면 그대로 두고 이렇게 말한다.

```
axioth needs Node.js 22 or later (found v20.11.0). Install it from https://nodejs.org and run this again.
Nothing was changed; the axioth you have now still works.
```

설치한 뒤에 Node를 낮춘 경우에는 `axioth` 스스로 같은 말을 하고 1로 끝난다.

## 6. 실행 파일

Linux, macOS (권한 0755). 경로는 작은따옴표로 싸고, 경로 안의 `'`는 `'\''`로 적는다.

```sh
#!/bin/sh
# axioth launcher 0.1.0+0123456789ab
exec node '/home/me/.local/lib/axioth/versions/0.1.0+0123456789ab/bin/axioth.mjs' "$@"
```

Windows의 `axioth.cmd` (ASCII, 한 줄, CRLF). 사용자 이름이 ASCII가 아니어도 되도록 `%~dp0`에서 시작한다.

```bat
@node "%~dp0versions\0.1.0+0123456789ab\bin\axioth.mjs" %*
```

심볼릭 링크를 쓰지 않는다. Windows에서는 권한이 필요하고, 실행 파일 하나를 바꾸는 것으로 충분하다.

## 7. 되돌리기

`previous`를 읽어 8단계를 다시 한다. 내려받지 않는다.

- 판 이름이면 그 판을 가리키는 실행 파일을 쓴다.
- `legacy`이면 `<lib>/legacy/axioth-workspace.mjs`를 원래 자리(`axioth`, Windows는 `axioth.mjs`와 그것을 부르는 `axioth.cmd`)에 복사한다. 옛 CLI는 새 CLI가 저장한 로그인과 연결을 읽는다.
- 되돌리기 전의 판을 `previous`에 적는다(다시 부르면 돌아온다).

부르는 법: `curl -fsSL <사이트>/install.sh | sh -s -- --rollback`, Windows는 `$env:AXIOTH_ROLLBACK='1'; irm <사이트>/install.ps1 | iex`.

## 8. 확인할 것

- 설치 뒤 `axioth --version`이 json의 `version`을 말하고, `axioth --help`에 `axioth connect`가 있다(화면이 복사해 주는 확인 명령이 이것을 찾는다).
- 새 CLI는 모르는 명령이나 옵션을 만나면 `curl -fsSL https://workspace.axioth.com/install.sh | sh`(Windows는 `irm https://workspace.axioth.com/install.ps1 | iex`)를 안내한다. 두 주소를 유지한다.
- `package.json`이 들어 있어 `npm install -g <받은 tar.gz>`로도 놓인다(Linux에서 설치와 `--version`만 확인했다). 안내하는 길은 아니다.

## 9. 옛 CLI에서 바뀌는 것

옛 단일 파일의 명령은 모두 새 CLI에 있다. 두 CLI를 같은 가짜 Workspace에 대고 돌려 종료 코드, 출력, 보낸 요청, 남긴 파일을 견주었다(2026-12-24, 명령 71번, git 저장소 안과 밖 각각).

| 옛 명령 | 옵션 | 새 CLI |
| --- | --- | --- |
| `connect <URL>` | `--dir`, `--as` | 같다 |
| `login` | `--token`, 표준 입력 | 같다. 브라우저로 승인하는 길은 이 비교에 없다 |
| `logout`, `projects`, `review`, `files`, `version` | 프로젝트 인자, `--env`, `--url` | 같다 |
| `link` | `--dir`, `--as` | 같다. 기본이 아닌 주소에 이으면 CI에 `AXIOTH_URL`도 넣으라고 말한다 |
| `push` | `--dry-run`, `--prune`, `--no-version`, `<id> <dir>` | 같다. 데이터 스냅샷의 경로만 건드리지 않는다(ADR 0032) |
| `status`, `push` + `AXIOTH_TOKEN` | | **다르다.** `.axioth/project.json`에만 적힌, 기본이 아닌 주소로는 이 토큰을 보내지 않는다. `AXIOTH_URL`이나 `--url`을 함께 주면 같다(ADR 0032). `AXIOTH_DSN`을 쓰는 CI는 그대로다 |
| `unlink` | | 연결만 지운다. 옛것은 `project.json`을 통째로 지우는데, 새것은 `db` 같은 로컬 설정이 있으면 남긴다(코드를 읽어 확인) |
| `open` | | 같다. 브라우저가 열리는 성공 경로는 돌리지 않았다 |
| `help`, `--help`, 명령 없음 | | 새 명령까지 보여 준다 |
| 모르는 명령, 옵션 | | 종료 코드는 같고(2), 새 판을 받는 방법 한 줄이 붙는다 |
| `--version` | | 옛것은 오류(2), 새것은 판을 말한다(0) |

저장한 로그인과 연결은 두 CLI가 서로의 것을 읽는다. 옛 `link`를 홈 폴더에서 했다면 `~/.axioth`가 남아 있고, 그 아래 폴더는 모두 그 프로젝트로 읽힌다. 새 CLI는 그럴 때마다 어느 폴더를 쓰는지 말하고, `axioth db add <이름> --project`가 지금 폴더를 따로 떼어 낸다.

## Linux 데스크톱 앱 등록

Workspace의 `install.sh`는 설치나 갱신이 성공한 뒤 Linux에서 DISPLAY가 있으면 `"$BIN" desktop setup --origin "$URL" </dev/null`을 호출한다. 거절하거나 등록이 실패해도 CLI 설치는 유지한다. 되돌리기에서는 호출하지 않는다.

이 명령은 공식 Workspace와 Studio HTTPS 출처 또는 개발용 HTTP 루프백 출처만 받는다. 기본 연결 프로그램을 바꾸기 전에 출처를 보여 주고 사용자의 명시적인 승인을 받는다. 등록과 브라우저 페어링 및 CLI 로그인 승인은 서로 별개다. 사이트가 보낸 앱 링크는 등록 정보를 변경할 수 없다.

등록에는 6절의 Linux 실행 파일을 검증해 사용한다. 갱신 뒤에도 같은 경로로 새 버전이 열린다. 등록 내용과 기본 처리기가 그대로이면 다시 묻지 않는다. 앱 링크를 지원하지 않는 버전으로 되돌렸으면 다시 갱신하거나 기존 수동 페어링을 이용한다.

### Windows PostgreSQL 도우미

Windows 설치 관리자가 `axioth desktop setup --origin <Workspace 출처>`를 호출하면 앱 링크 등록과 별개로 로그인 시 자동 시작 여부를 묻는다. 예를 선택하면 현재 사용자의 시작프로그램 폴더에 `Axioth Database.lnk`를 만든다. 아니요를 선택하면 기존 자동 시작을 해제하고 이번 로그인 동안만 실행한다. 두 경우 모두 즉시 시작한다. 등록한 바로가기는 실행할 때마다 설치 관리자의 `axioth.cmd`에서 현재 버전을 확인한다.

- `axioth desktop startup on --origin https://workspace.axioth.com`으로 다시 등록할 수 있다.
- `axioth desktop startup off`는 자동 시작을 해제하고 백그라운드 도우미를 종료한다. 다음 로그인부터만 해제하려면 Win+R에서 `shell:startup`을 열어 `Axioth Database` 바로가기를 삭제한다. 저장한 연결은 도우미에서 별도로 삭제한다.

이 프로세스는 127.0.0.1의 17881~17900 중 빈 포트를 사용하며 AI, MCP, 그래프, 프로젝트 설정을 열지 않는다. Workspace는 허용한 출처에서 상태의 `dbInline`과 `dbBackground`를 확인한다. 폼은 로컬 출처에서만 실행되고 지정한 출처와 프로젝트가 일치해야 한다. Windows 계정으로 암호화한 연결도 다시 테스트하고 승인해야 한다. 표본은 별도 선택이다. 이전 팝업은 계속 프레임 삽입을 거부한다.
