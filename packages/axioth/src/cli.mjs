// axioth 명령의 진입점. 첫 낱말로 명령을 고르고, 그 명령의 코드만 불러온다(짧게 자주 실행되므로 시작이 가벼워야 한다).
//   내 컴퓨터에서 끝나는 명령: 아래 LOCAL 표에 더한다. cq(질문 보드), db(내 PostgreSQL 읽기), r2rml(매핑 실행), load·loads(적재본), query(로컬 그래프 질의)가 있다.
//   그 밖의 명령(connect, login, link, push, status, open, review, files, version …): Workspace 명령(workspace/cli.mjs).
import { readFile } from 'node:fs/promises';

/** 내 컴퓨터에서 끝나는 명령. 값은 `export default async (argv) => 종료 코드`를 내는 모듈이다. */
const LOCAL = {
  cq: () => import('./commands/cq.mjs'),
  db: () => import('./commands/db.mjs'),
  r2rml: () => import('./commands/r2rml.mjs'),
  load: () => import('./commands/load.mjs'),
  loads: () => import('./commands/loads.mjs'),
  query: () => import('./commands/query.mjs'),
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
      console.error(`axioth: ${e.message}`);
      return 1;
    }
  }
  // Workspace 명령은 옵션이 명령 앞에 올 수 있어(axioth --env dev login) 인자를 통째로 넘긴다. 실패는 종료 코드 2다.
  try {
    return await (await import('./workspace/cli.mjs')).main(argv);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
}
