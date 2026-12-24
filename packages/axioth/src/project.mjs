// 프로젝트 폴더와 그 설정. 폴더는 .axioth/가 있는 가장 가까운 윗폴더이고, 없으면 지금 폴더다.
// 설정은 .axioth/project.json에 둔다. 같은 파일에 Workspace 연결(url, project, name, dir …)도 들어 있다:
// 서로의 항목을 지우지 않도록 읽어서 고친 뒤 다시 쓴다. 비밀값은 여기에 두지 않는다(DB는 연결의 이름만 적는다).
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { MAX_FILE, SKIP, TEXT, kindOf } from '@axioth/core/file-kinds';
import { readJson } from './config.mjs';

/** 로컬 프로그램의 설정 항목: 기준 IRI, DB 연결의 이름, 지난 적재본을 몇 개 남길지, 추론(프로필, 규칙 스위치, 제외할 용어, 파생 상한), MCP(행 값을 내줄지, 행 상한, 가릴 열). */
export const SETTINGS = ['base', 'db', 'keep', 'inference', 'mcp'];

export async function findRoot(from = process.cwd()) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (await stat(join(dir, '.axioth')).then((s) => s.isDirectory(), () => false)) return dir;
    if (dirname(dir) === dir) return resolve(from);
  }
}

const settingsFile = (root) => join(root, '.axioth', 'project.json');

/**
 * @returns {Promise<{ base?: string, db?: string, keep?: number, inference?: object, dir?: string, link?: { as?: string } }>}
 *   dir: Workspace에 연결한 폴더(있으면). link: Workspace에 연결되어 있으면 그 연결(as: 올릴 때 경로 앞에 붙이는 말)
 */
export async function readSettings(root) {
  const all = (await readJson(settingsFile(root))) ?? {};
  const out = Object.fromEntries(SETTINGS.filter((k) => all[k] !== undefined).map((k) => [k, all[k]]));
  // 모델 파일이 있는 폴더: 어느 Workspace 연결에든 적혀 있으면 그것.
  let dir = typeof all.dir === 'string' ? all.dir : undefined;
  let link = typeof all.project === 'string' ? all : null;
  for (const name of ['project.prod.json', 'project.dev.json']) {
    const other = await readJson(join(root, '.axioth', name));
    if (!dir) dir = other?.dir ?? undefined;
    if (!link && typeof other?.project === 'string') link = other;
  }
  return { ...out, ...(dir ? { dir } : {}), ...(link ? { link: { ...(typeof link.as === 'string' ? { as: link.as } : {}) } } : {}) };
}

/**
 * Workspace에 올릴 때 파일 경로 앞에 붙는 말. axioth push와 같은 규칙이다: 따로 정하지 않았으면 폴더 이름, 연결이 없으면 붙이지 않는다.
 * @param {{ as?: string } | undefined} link @param {string} folder 모델 파일이 있는 폴더
 */
export function uploadPrefix(link, folder) {
  if (!link) return '';
  return link.as === undefined ? basename(folder) + '/' : link.as.replace(/^\.?\/?$/, '').replace(/([^/])$/, '$1/');
}

/** 설정 항목만 고쳐 쓴다. 파일의 다른 항목(Workspace 연결)은 그대로 둔다. */
export async function writeSettings(root, changes) {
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
 * @param {{ create?: boolean, from?: string }} [options] create: 프로젝트 폴더가 아니면 지금 폴더를 프로젝트 폴더로 만든다
 * @returns {Promise<{ state: 'written' | 'same' | 'kept' | 'no-project', file: string, db?: unknown }>} db: 이미 적혀 있던 것(kept)
 */
export async function defaultDb(name, { create = false, from } = {}) {
  const root = await findRoot(from);
  const file = settingsFile(root);
  if (!create && !(await stat(dirname(file)).then((s) => s.isDirectory(), () => false))) return { state: 'no-project', file };
  const all = (await readJson(file)) ?? {};
  if (typeof all !== 'object' || Array.isArray(all)) throw new Error(`${file}의 내용이 설정({ … })이 아닙니다.`);
  if (all.db === name) return { state: 'same', file };
  if (all.db !== undefined && all.db !== null && all.db !== '') return { state: 'kept', file, db: all.db };
  await writeSettings(root, { db: name });
  return { state: 'written', file };
}

/**
 * 폴더에서 프로젝트 파일을 찾는다. 판단은 Workspace의 올리기와 같다(@axioth/core/file-kinds).
 * @param {string} dir @param {string[]} kinds 남길 종류
 * @returns {Promise<{ path: string, kind: string, text: string }[]>} path는 폴더 기준, 경로순
 */
export async function projectFiles(dir, kinds) {
  const found = [];
  const walk = async (d) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      const path = relative(dir, full).split(sep).join('/');
      if (SKIP.test(path) || e.name.startsWith('.')) continue;
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && TEXT.test(path) && (await stat(full)).size <= MAX_FILE) {
        const text = await readFile(full, 'utf8');
        // rr:TriplesMap이라고 적지 않은 매핑도 매핑이다(권고안은 rr:logicalTable이 있으면 TriplesMap으로 본다).
        const kind = kindOf(path, text) === 'ontology' && /<http:\/\/www\.w3\.org\/ns\/r2rml#>/.test(text) && /\blogicalTable\b/.test(text) ? 'mapping' : kindOf(path, text);
        if (kinds.includes(kind)) found.push({ path, kind, text });
      }
    }
  };
  await walk(dir);
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 폴더에서 매핑과 모델 파일을 찾는다. */
export const modelFiles = (dir) => projectFiles(dir, ['mapping', 'ontology', 'alignment', 'vendor', 'rules', 'shapes']);
