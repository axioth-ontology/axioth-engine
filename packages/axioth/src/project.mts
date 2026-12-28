import type { InferenceConfig } from '@axioth/core/inference';
export interface ProjectSettings {
  base?: string;
  db?: string;
  keep?: number;
  inference?: InferenceConfig;
  mcp?: { maxRows?: number; mask?: string[]; allowRows?: boolean };
  dir?: string;
  link?: { as?: string };
}
interface ProjectConfig extends ProjectSettings { project?: string; as?: string }
export interface ProjectFile { path: string; kind: string; text: string }

// 프로젝트 폴더와 그 설정. 폴더는 .axioth/가 있는 가장 가까운 윗폴더이고, 없으면 지금 폴더다.
// 설정은 .axioth/project.json에 둔다. 같은 파일에 Workspace 연결(url, project, name, dir …)도 들어 있다:
// 서로의 항목을 지우지 않도록 읽어서 고친 뒤 다시 쓴다. 비밀값은 여기에 두지 않는다(DB는 연결의 이름만 적는다).
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { MAX_FILE, SKIP, TEXT, kindOf } from '@axioth/core/file-kinds';
import { isSnapshotPath } from '@axioth/core/snapshot';
import { readJson } from './config.mjs';
import { safe, screen } from './screen.mjs';

/** 로컬 프로그램의 설정 항목: 기준 IRI, DB 연결의 이름, 지난 적재본을 몇 개 남길지, 추론(프로필, 규칙 스위치, 제외할 용어, 파생 상한), MCP(행 값을 내줄지, 행 상한, 가릴 열). */
export const SETTINGS = ['base', 'db', 'keep', 'inference', 'mcp'] as const;

export async function findRoot(from = process.cwd()) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (await stat(join(dir, '.axioth')).then((s) => s.isDirectory(), () => false)) return dir;
    if (dirname(dir) === dir) return resolve(from);
  }
}

const isFolder = (path: string) => stat(path).then((s) => s.isDirectory(), () => false);
/** 홈 폴더인가. 옛 CLI로 홈에서 link를 했으면 홈에도 .axioth가 있고, 그러면 홈 아래 모든 폴더의 윗폴더가 프로젝트가 된다. */
export const isHome = async (dir: string) => (await realpath(dir).catch(() => dir)) === (await realpath(homedir()).catch(() => homedir()));

/**
 * 명령이 쓸 프로젝트 폴더. findRoot와 같은 폴더를 고르되, 지금 폴더가 아니라 윗폴더의 것이면 어느 폴더인지 표준 오류로 말한다
 * (적재, 질의, 서버가 뜻하지 않은 폴더의 설정과 자료를 쓰는 일을 알아채게 한다).
 */
export async function projectRoot(from = process.cwd()) {
  const root = await findRoot(from);
  if (root !== resolve(from)) screen.error(`프로젝트 폴더: ${safe(root)} (지금 폴더가 아니라 윗폴더${await isHome(root) ? '인 홈 폴더' : ''}의 .axioth를 씁니다. 지금 폴더를 따로 쓰려면 axioth db add <이름> --project)`);
  return root;
}

const settingsFile = (root: string) => join(root, '.axioth', 'project.json');

/**
 * @returns {Promise<{ base?: string, db?: string, keep?: number, inference?: object, dir?: string, link?: { as?: string } }>}
 *   dir: Workspace에 연결한 폴더(있으면). link: Workspace에 연결되어 있으면 그 연결(as: 올릴 때 경로 앞에 붙이는 말)
 */
export async function readSettings(root: string): Promise<ProjectSettings> {
  const all = (await readJson<ProjectConfig>(settingsFile(root))) ?? {};
  const out = Object.fromEntries(SETTINGS.filter((k) => all[k] !== undefined).map((k) => [k, all[k]]));
  // 모델 파일이 있는 폴더: 어느 Workspace 연결에든 적혀 있으면 그것.
  let dir = typeof all.dir === 'string' ? all.dir : undefined;
  let link = typeof all.project === 'string' ? all : null;
  for (const name of ['project.prod.json', 'project.dev.json']) {
    const other = await readJson<ProjectConfig>(join(root, '.axioth', name));
    if (!dir) dir = other?.dir ?? undefined;
    if (!link && typeof other?.project === 'string') link = other;
  }
  return { ...out, ...(dir ? { dir } : {}), ...(link ? { link: { ...(typeof link.as === 'string' ? { as: link.as } : {}) } } : {}) };
}

/**
 * Workspace에 올릴 때 파일 경로 앞에 붙는 말. axioth push와 같은 규칙이다: 따로 정하지 않았으면 폴더 이름, 연결이 없으면 붙이지 않는다.
 * @param {{ as?: string } | undefined} link @param {string} folder 모델 파일이 있는 폴더
 */
export function uploadPrefix(link: ProjectSettings['link'], folder: string) {
  if (!link) return '';
  return link.as === undefined ? basename(folder) + '/' : link.as.replace(/^\.?\/?$/, '').replace(/([^/])$/, '$1/');
}

/** 설정 항목만 고쳐 쓴다. 파일의 다른 항목(Workspace 연결)은 그대로 둔다. */
export async function writeSettings(root: string, changes: ProjectSettings) {
  const file = settingsFile(root);
  const all = (await readJson(file)) ?? {};
  for (const k of SETTINGS) if (changes[k] !== undefined) all[k] = changes[k];
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(all, null, 2) + '\n');
  return file;
}

/**
 * 기본 DB가 비어 있으면 연결의 이름을 적는다. 이미 있으면 그대로 둔다.
 * @param {string} name 저장한 연결의 이름(접속 정보는 여기에 쓰지 않는다)
 * @param {{ create?: boolean, from?: string }} [options] create: 지금 폴더를 프로젝트 폴더로 만든다. 윗폴더가 프로젝트여도(홈 폴더일 수 있다) 지금 폴더에 적는다
 * @returns {Promise<{ state: 'written' | 'same' | 'kept' | 'no-project', file: string, root: string, parent: boolean, home: boolean, db?: unknown, hides?: { root: string, home: boolean, links: { name: string, page: string }[], settings: string[] } }>}
 *   db: 이미 적혀 있던 것(kept). parent: 지금 폴더가 아니라 윗폴더에 적었다. home: 적은 곳이 홈 폴더다.
 *   hides: 새로 만들어서 여기서는 더 쓰이지 않게 된 윗폴더의 프로젝트(그 폴더의 파일은 그대로다)
 */
export async function defaultDb(name: string, { create = false, from = process.cwd() } = {}): Promise<{ state: 'written' | 'same' | 'kept' | 'no-project', file: string, root: string, parent: boolean, home: boolean, db?: unknown, hides?: Awaited<ReturnType<typeof projectAt>> }> {
  const here = resolve(from), above = await findRoot(here);
  const root = create ? here : above;
  const file = settingsFile(root);
  const at = { file, root, parent: root !== here, home: await isHome(root) };
  if (!create && !(await isFolder(dirname(file)))) return { state: 'no-project', ...at };
  const all = (await readJson(file)) ?? {};
  if (typeof all !== 'object' || Array.isArray(all)) throw new Error(`${file}의 내용이 설정({ … })이 아닙니다.`);
  const hides = above === root ? {} : { hides: await projectAt(above) };
  if (all.db === name) return { state: 'same', ...at };
  if (all.db !== undefined && all.db !== null && all.db !== '') return { state: 'kept', ...at, db: all.db };
  await writeSettings(root, { db: name });
  return { state: 'written', ...at, ...hides };
}

/** 한 폴더의 프로젝트가 가진 것: Workspace 연결들과 로컬 설정의 이름. 읽을 수 없는 파일은 없는 것으로 본다(알리는 데만 쓴다). */
async function projectAt(root: string) {
  const links = [];
  let settings: string[] = [];
  for (const file of ['project.json', 'project.prod.json', 'project.dev.json']) {
    const all = await readJson(join(root, '.axioth', file)).catch(() => null);
    if (typeof all?.project === 'string' && typeof all.url === 'string') links.push({ name: String(all.name ?? all.project), page: `${all.url.replace(/\/+$/, '')}/projects/${all.project}` });
    if (file === 'project.json') settings = SETTINGS.filter((k) => all?.[k] !== undefined);
  }
  return { root, home: await isHome(root), links, settings };
}

/**
 * 폴더에서 프로젝트 파일을 찾는다. 판단은 Workspace의 올리기와 같다(@axioth/core/file-kinds).
 * 발행한 데이터 스냅샷은 프로젝트의 파일이 아니라 결과물이라 뺀다(axioth push도 보내지 않는다).
 * @param {string} dir @param {string[]} kinds 남길 종류
 * @returns {Promise<{ path: string, kind: string, text: string }[]>} path는 폴더 기준, 경로순
 */
export async function projectFiles(dir: string, kinds: readonly string[]) {
  const found: ProjectFile[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      const path = relative(dir, full).split(sep).join('/');
      if (SKIP.test(path) || e.name.startsWith('.') || isSnapshotPath(path)) continue;
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && TEXT.test(path) && (await stat(full)).size <= MAX_FILE) {
        const text = await readFile(full, 'utf8');
        const kind = kindOf(path, text);
        if (kinds.includes(kind)) found.push({ path, kind, text });
      }
    }
  };
  await walk(dir);
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 폴더에서 매핑과 모델 파일을 찾는다. */
export const modelFiles = (dir: string) => projectFiles(dir, ['mapping', 'ontology', 'alignment', 'vendor', 'rules', 'shapes']);
