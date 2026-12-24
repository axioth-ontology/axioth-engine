// axioth 명령의 진입점. 첫 낱말로 명령을 고르고, 그 명령의 코드만 불러온다(짧게 자주 실행되므로 시작이 가벼워야 한다).
//   내 컴퓨터에서 끝나는 명령: 아래 LOCAL 표에 더한다. cq(질문 보드), db(내 PostgreSQL 읽기), r2rml(매핑 실행), load·loads·infer(적재본과 추론), query·explain(로컬 그래프 질의와 사실의 근거), serve(브라우저가 붙는 로컬 API), llm(serve가 실행할 내 AI의 설정)이 있다.
//   그 밖의 명령(connect, login, link, push, status, open, review, files, version …): Workspace 명령(workspace/cli.mjs).
import { readFile } from 'node:fs/promises';
import { screen } from './screen.mjs';

/** 이 표의 명령은 publish만 빼고 내 컴퓨터에서 끝난다(publish는 확인을 받고 Workspace로 보낸다). 값은 `export default async (argv) => 종료 코드`를 내는 모듈이다. */
const LOCAL = {
  cq: () => import('./commands/cq.mjs'),
  db: () => import('./commands/db.mjs'),
  r2rml: () => import('./commands/r2rml.mjs'),
  load: () => import('./commands/load.mjs'),
  loads: () => import('./commands/loads.mjs'),
  query: () => import('./commands/query.mjs'),
  infer: () => import('./commands/infer.mjs'),
  explain: () => import('./commands/explain.mjs'),
  publish: () => import('./commands/publish.mjs'),
  serve: () => import('./commands/serve.mjs'),
  mcp: () => import('./commands/mcp.mjs'),
  llm: () => import('./commands/llm.mjs'),
};

export async function version() {
  return JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
}

/** @param {string[]} argv 명령 이름부터의 인자 @returns {Promise<number>} 종료 코드 */
export async function run(argv) {
  const [first, ...rest] = argv;
  if (first === '--version' || first === '-V') {
    console.log('axioth ' + (await version()));
    return 0;
  }
  if (Object.hasOwn(LOCAL, first)) {
    try {
      return await (await LOCAL[first]()).default(rest);
    } catch (e) {
      screen.error(`axioth: ${e.message}`);
      return 1;
    }
  }
  // Workspace 명령은 옵션이 명령 앞에 올 수 있어(axioth --env dev login) 인자를 통째로 넘긴다. 실패는 종료 코드 2다.
  try {
    return await (await import('./workspace/cli.mjs')).main(argv);
  } catch (e) {
    screen.error(e.message);
    return 2;
  }
}
