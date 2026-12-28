// 이 컴퓨터 밖(짝지은 페이지, MCP로 붙은 에이전트)으로 나가는 오류 글에서 절대 경로를 뗀다. 경로에는 사용자 이름과 폴더 구조가 든다.
// 오류가 나는 자리마다 고치지 않고 나가는 문에서 한 번 뗀다: 페이지의 오류는 serve/app.mjs의 처리기 끝을, 에이전트의 것은 mcp/tools.mjs의 problem을 지난다.
// 터미널에 내는 오류는 이것을 지나지 않는다: 사람은 어느 파일인지 알아야 고친다.
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { configDir } from './config.mjs';
import { dataDir } from './loads.mjs';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const bare = (path: string) => path.replace(/[\\/]+$/, '');
/** 경로의 마지막 이름. 집 폴더의 이름은 사용자의 이름이므로 ~로 쓴다. */
const last = (path: string) => (bare(path) === bare(homedir()) ? '~' : path.split(/[\\/]/).filter(Boolean).at(-1) ?? '');
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param {string} text 오류 글 @param {string[]} [places] 이 프로젝트의 폴더들(프로젝트 폴더, 적재본 보관 폴더)
 * @returns {string} 경로가 있던 자리에 파일이나 폴더의 이름만 남은 글
 */
export function withoutPaths(text: string, places: string[] = []) {
  // 1. Node가 파일을 다루다 낸 오류: "ENOENT: no such file or directory, open '/…/data.nq'". 어느 폴더의 것이든 이 꼴에서 알아본다.
  let out = text.replace(/(\b[A-Z][A-Z0-9]+: [^\n']*?, [a-z]+ )'([^\n]*)'/g, (_, head: string, paths: string) => head + paths.split("' -> '").map((p) => `'${last(p)}'`).join(' -> '));
  // 2. 우리가 아는 폴더로 시작하는 것. 질의의 글(IRI, 속성 경로 /)은 건드리지 않도록 모르는 경로를 어림하지 않는다.
  for (const place of [...places, dataDir(), configDir(), PACKAGE, homedir()].filter((p) => /[^\\/][\\/]?$/.test(p)).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(`(?:file://)?${literal(place.replace(/[\\/]$/, ''))}(?![\\w.-])[^\\s'",;()]*`, 'g'), (path) => last(path.replace(/^file:\/\//, '')));
  }
  return out;
}
