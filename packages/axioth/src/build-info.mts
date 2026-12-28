// 이 프로그램의 판과 커밋. 배포물(scripts/build/cli-dist.mjs)에서는 묶을 때 넣은 값이고, 저장소에서 바로 실행하면 git에 묻는다.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

declare const __AXIOTH_VERSION__: string;
declare const __AXIOTH_COMMIT__: string;
/** 묶을 때 넣은 { version, commit }. 저장소에서 바로 실행하면 null. @type {{ version: string, commit: string } | null} */
/* global __AXIOTH_VERSION__, __AXIOTH_COMMIT__ */
export const BUILD = typeof __AXIOTH_VERSION__ === 'undefined' ? null : { version: __AXIOTH_VERSION__, commit: __AXIOTH_COMMIT__ };

/** 저장소의 커밋(고친 것이 있으면 -dirty가 붙는다). 저장소가 아니거나 git이 없으면 ''. 빌드도 이 값을 쓴다. */
export function repoCommit(): Promise<string> {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  // 다른 저장소의 node_modules에 놓였을 때 그 저장소의 커밋을 우리 것으로 말하지 않는다.
  if (!existsSync(root + '.git')) return Promise.resolve('');
  return new Promise((done) => execFile('git', ['describe', '--always', '--dirty', '--abbrev=12', '--exclude=*'], { cwd: root, timeout: 5000, windowsHide: true }, (e, out) => done(e ? '' : String(out).trim())));
}

let known: Promise<string> | undefined;
/** 판과 커밋을 한 낱말로: 0.1.0+0123456789ab (유의적 버전의 빌드 정보). --version, /v1/status, MCP, 적재본의 manifest가 모두 이 값을 쓴다. */
export function version() {
  known ??= (async () => {
    const v: string = BUILD?.version ?? JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
    const commit = BUILD ? BUILD.commit : await repoCommit();
    return v + (commit ? '+' + commit : '');
  })();
  return known;
}

/** 새 판을 받는 명령. 설치 스크립트는 Workspace가 내려 준다(docs/cli-distribution.md). */
export const INSTALL = process.platform === 'win32' ? 'irm https://workspace.axioth.com/install.ps1 | iex' : 'curl -fsSL https://workspace.axioth.com/install.sh | sh';
