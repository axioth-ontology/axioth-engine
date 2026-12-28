// 연결한 프로젝트의 매핑과 모델을 받아 온다(axioth load, infer). 폴더에 매핑이 없을 때만 쓰고, 폴더의 파일은 만들지도 고치지도 않는다.
// 받은 것을 확인하고 두는 일은 ../received.mjs가 한다.
import { contentHash } from '@axioth/core/content-hash';
import type { ProjectFile } from '../project.mjs';
import { KINDS, ReceiveError, checked, keep, lastReceived, linksOf } from '../received.mjs';
import { safe, screen } from '../screen.mjs';
import { resolveContext } from './cli.mjs';
import { Workspace, WorkspaceError } from './sdk.mjs';

const some = (list: string[]) => list.slice(0, 3).map((x) => safe(x, 60)).join(', ') + (list.length > 3 ? ` 외 ${list.length - 3}개` : '');

/** 어디서 받는가: 연결, 주소, 로그인. 연결이 없으면 null. */
async function sourceOf(root: string, env?: string) {
  const ctx = await resolveContext(env === undefined ? {} : { env });
  // 다른 폴더의 연결로 이 폴더의 적재본을 만들지 않는다.
  if (!ctx.link?.project || (ctx.link.file && ctx.link.root !== root)) return null;
  const more = env === undefined ? '' : ` --env ${env}`;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(ctx.link.project)) throw new ReceiveError(`연결한 프로젝트의 id가 올바르지 않습니다: ${safe(ctx.link.project, 60)}.`, `\`axioth link${more}\`로 다시 연결하세요.`);
  const at = new URL(ctx.url);
  // 받은 매핑의 SQL은 내 데이터베이스에서 실행된다. 도중에 바뀔 수 있는 길로는 받지 않는다.
  if (at.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(at.hostname)) throw new ReceiveError(`암호화하지 않는 주소에서는 매핑을 받지 않습니다: ${safe(ctx.url)}.`, 'https 주소로 다시 연결하세요.');
  if (!ctx.token && ctx.withheld) throw new ReceiveError(`AXIOTH_TOKEN을 ${safe(ctx.url)}로 보내지 않았습니다(.axioth/project.json에만 적힌 주소입니다).`, '맞는 주소면 AXIOTH_URL로도 적고 다시 실행하세요.');
  if (!ctx.token) throw new ReceiveError(`${safe(ctx.url)}에 로그인하지 않았습니다.`, `\`axioth login${more}\`으로 로그인한 뒤 다시 실행하세요.`);
  return { url: ctx.url, project: ctx.link.project, name: String(ctx.link.name ?? ctx.link.project), token: ctx.token, tokenFrom: ctx.source, more };
}

type Source = NonNullable<Awaited<ReturnType<typeof sourceOf>>>;

function explain(e: unknown, from: Source) {
  const own = from.tokenFrom !== 'saved login';
  if (e instanceof WorkspaceError) {
    if (e.status === 401) return (own ? new ReceiveError(`${from.tokenFrom}의 토큰이 통하지 않습니다.`, '새 토큰이나 키로 바꾼 뒤 다시 실행하세요.') : new ReceiveError('로그인이 끝났습니다.', `\`axioth login${from.more}\`으로 다시 로그인한 뒤 실행하세요.`));
    if (e.status === 404 || e.status === 403) return new ReceiveError(`이 계정으로 연결한 프로젝트를 열 수 없습니다.`, `\`axioth link${from.more}\`로 다시 고르세요.`);
    if (e.status === 413) return new ReceiveError('프로젝트의 매핑과 모델이 한 번에 받을 수 있는 크기를 넘습니다.', '필요한 파일을 이 폴더에 두고 다시 실행하세요.');
    return new ReceiveError(`Workspace가 파일을 주지 못했습니다(${safe(e.message, 60)}).`, '잠시 뒤 다시 실행하세요.', e.status >= 500);
  }
  if (/redirect/i.test(String(e instanceof Error && e.cause instanceof Error ? e.cause.message : ''))) return new ReceiveError(`${safe(from.url)}이 다른 주소로 넘겨서 멈췄습니다(로그인 정보는 따라가지 않았습니다).`, '연결한 주소를 확인하세요.');
  if (e instanceof RangeError) return new ReceiveError('Workspace의 답이 너무 커서 받다가 멈췄습니다.', '필요한 파일을 이 폴더에 두고 다시 실행하세요.');
  return new ReceiveError(`${safe(from.url)}에 닿지 못했습니다.`, '네트워크를 확인하고 다시 실행하거나, 매핑과 온톨로지를 이 폴더에 두세요.', true);
}

async function ask(from: Source, seconds: number) {
  let files;
  try { files = await new Workspace({ token: from.token, url: from.url }).loadFiles(from.project, { signal: AbortSignal.timeout(seconds * 1000) }); } catch (e) { throw explain(e, from); }
  if (!files) throw new ReceiveError('이 Workspace는 아직 파일의 본문을 주지 않습니다.', '프로젝트 화면에서 매핑과 온톨로지를 내려받아 이 폴더에 두고 다시 실행하세요.');
  return checked(files);
}

/**
 * 연결한 프로젝트의 매핑과 모델을 받아 사본을 바꾼다. 무엇을 받았는지, 지난번과 무엇이 다른지 말한다.
 * 서버에 닿지 못했으면 지난번에 받은 것을 쓰고 그렇게 말한다. 연결이 없으면 null.
 * @param {string} root @param {{ env?: string }} [options]
 */
export async function receive(root: string, { env }: { env?: string } = {}) {
  const from = await sourceOf(root, env);
  if (!from) return null;
  const last = await lastReceived(root).then((l) => (l?.project === from.project && l.url === from.url ? l : null));
  let files;
  try { files = await ask(from, 60); } catch (e) {
    if (!(e instanceof ReceiveError) || !e.away || !last) throw e;
    screen.error(`${safe(from.url)}에 닿지 못해, ${safe(last.receivedAt)}에 받아 둔 프로젝트의 파일을 씁니다. 그 뒤에 바뀐 것은 들어 있지 않습니다.`);
    return last;
  }
  const made = { url: from.url, project: from.project, name: from.name, receivedAt: new Date().toISOString(), files };
  await keep(root, made);
  const maps = files.filter((f) => f.kind === 'mapping').length, draft = files.some((f) => f.draft);
  if (files.length) screen.error(`프로젝트 "${safe(from.name, 60)}"에서 매핑 ${maps}개, 모델 ${files.length - maps}개를 받았습니다${draft ? '(파일이 아직 없는 것은 저장된 초안)' : ''}: ${some(files.map((f) => f.path))}`);
  if (last) {
    const before = new Map(last.files.map((f) => [f.path, f.sha256])), now = new Map(files.map((f) => [f.path, f.sha256]));
    const moved = [...new Set([...before.keys(), ...now.keys()])].filter((path) => before.get(path) !== now.get(path)).sort();
    if (moved.length) screen.error(`지난번에 받은 것과 다른 파일 ${moved.length}개: ${some(moved)}`);
  }
  return made;
}

/**
 * 폴더의 매핑으로 적재할 때, 프로젝트의 것과 다르면 한 줄로 말한다. 적재를 막지 않는다: 견주지 못해도 그렇다고만 말한다.
 * 내용으로 견준다(@axioth/core/content-hash): 폴더와 프로젝트에서 경로가 다를 수 있다.
 * @param {string} root @param {{ path: string, kind: string, text: string }[]} inFolder @param {{ env?: string }} [options]
 */
export async function compareWithProject(root: string, inFolder: ProjectFile[], { env }: { env?: string } = {}) {
  const links = await linksOf(root);
  if (!links.length) return;
  try {
    // 여기서는 묻지 않는다. 연결이 여럿이면 어느 것인지 적어 준 때만 견준다.
    if (links.length > 1 && env === undefined) throw new ReceiveError('연결이 여럿입니다(--env dev나 --env prod로 고릅니다).', '');
    const from = await sourceOf(root, env);
    if (!from) return;
    const theirs = await ask(from, 5);
    if (!theirs.length) return;
    const hashed = (files: ProjectFile[]) => Promise.all(files.filter((f) => KINDS.includes(f.kind)).map(async (f) => ({ path: f.path, hash: await contentHash(f.text) })));
    const [here, there] = await Promise.all([hashed(inFolder), hashed(theirs)]);
    const only = (a: typeof here, b: typeof there) => a.filter((f) => !b.some((x) => x.hash === f.hash)).map((f) => f.path);
    const mine = only(here, there), other = only(there, here);
    if (mine.length || other.length) screen.error(`이 폴더의 파일이 프로젝트 "${safe(from.name, 60)}"의 것과 다릅니다(${[mine.length && `폴더: ${some(mine)}`, other.length && `프로젝트: ${some(other)}`].filter(Boolean).join(' / ')}). 폴더의 것으로 적재합니다.`);
  } catch (e) { screen.error(`프로젝트의 파일과 견주지 못했습니다. ${safe(e instanceof ReceiveError ? e.why : e instanceof Error ? e.message : e)}`); }
}
