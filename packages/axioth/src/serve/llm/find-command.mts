// 이 컴퓨터의 도구를 어디서 찾는가. PATH의 이름을 그대로 실행하지 않고, 시작할 때 절대 경로를 한 번 정한다.
// 프로젝트가 가져온 파일이 내 도구인 척하지 못하게, 다음은 건너뛴다:
//   - 프로젝트 폴더 안(그 안을 가리키는 링크도)
//   - 어디에 있든 node_modules/.bin(npx와 pnpm exec이 PATH 맨 앞에 넣는 자리다)
//   - 절대 경로가 아닌 PATH의 항목(실행하는 폴더에 따라 뜻이 바뀐다)
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const inside = (dir: string, p: string) => { const r = relative(dir, p); return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
const LOCAL_BIN = /[\\/]node_modules[\\/]\.bin([\\/]|$)/;

/**
 * @param {string | undefined} root 프로젝트 폴더. 홈 폴더이거나 그 위이면 쓰지 않는다(내 도구가 모두 그 안에 있다).
 * @returns {(path: string) => boolean} 이 자리의 것을 실행해도 되는가
 */
function trusted(root?: string) {
  const roots = root && !inside(real(root), real(homedir())) ? [root, real(root)] : [];
  return (p: string) => isAbsolute(p) && [p, real(p)].every((x) => !roots.some((r) => inside(r, x))) && !LOCAL_BIN.test(p);
}

/** 도구에 넘길 PATH: 위의 자리를 뺀 것. 도구가 스크립트이면 그것을 돌리는 프로그램(node)도 여기서 찾는다. */
export const safePath = (root?: string, path = process.env.PATH ?? '') => path.split(delimiter).filter(trusted(root)).join(delimiter);

/**
 * @param {string} name 실행 파일의 이름 @param {{ root?: string, path?: string }} [options]
 * @returns {string | null} 절대 경로. 없으면 null
 */
export function findCommand(name: string, { root, path }: { root?: string, path?: string } = {}) {
  const ok = trusted(root);
  const names = process.platform === 'win32' ? [`${name}.exe`] : [name];
  for (const dir of safePath(root, path).split(delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const file = join(dir, n);
      try { accessSync(file, constants.X_OK); if (statSync(file).isFile() && ok(file)) return file; } catch { /* 여기에는 없다 */ }
    }
  }
  return null;
}
