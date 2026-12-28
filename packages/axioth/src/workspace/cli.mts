// The Workspace commands of the axioth CLI: connect, login, link, push, status, open, review, files, version.
// `axioth push` signs in through the browser and links the folder the first time.
// Moved here from the Workspace app's sdk/axioth-workspace.mjs. Tokens are saved on this computer only
// ($AXIOTH_CONFIG_DIR, else $XDG_CONFIG_HOME/axioth, else ~/.config/axioth) and sent to the Workspace alone.
import { SKIP, isModelFile } from '@axioth/core/file-kinds';
import { join } from 'node:path';
import { openBrowser } from '../browser.mjs';
import { configDir, readJson, writeSecret } from '../config.mjs';
import { INSTALL, version } from '../build-info.mjs';
import { readSettings } from '../project.mjs';
import { ask, tty } from '../prompt.mjs';
import { safe, screen as console } from '../screen.mjs';
import { type PushResult, type SyncClient, DEFAULT_URL, Workspace, WorkspaceError, gitCommit, parseDsn } from './sdk.mjs';

export type Credentials = Record<string, { token: string; savedAt?: string }>;
export interface WorkspaceLink {
  url: string; project: string; name?: string; dir?: string | null; as?: string;
  connected?: boolean; root: string; file?: string;
}
type SavedLink = WorkspaceLink & { file: string };
export interface WorkspaceContext {
  url: string; token: string; source: string; trusted: boolean; link: WorkspaceLink | null;
  profile?: string; withheld?: string;
}
export interface WorkspaceFlags {
  env?: string; url?: string; connect?: boolean; token?: string; dir?: string | null; as?: string;
  here?: boolean; noBrowser?: boolean; prune?: boolean; dryRun?: boolean; noVersion?: boolean; help?: boolean;
}
interface CommandContext { connect?: boolean; url?: string; source?: string; env?: string }

const TOKEN = /^ax[wp]_[0-9a-f]{64}$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// `axioth connect` comes right before `axioth load` and speaks Korean as load does; the other Workspace commands
// speak English. What they share says both: `ko` is what connect shows (see main).
const said = (en: string, ko: string) => Object.assign(new Error(en), { ko });

/** Saved tokens, one per Workspace address: { "<url>": { token, savedAt } }. */
export async function loadCredentials() {
  return (await readJson<Credentials>(join(configDir(), 'credentials.json'))) ?? {};
}
export function saveCredentials(all: Credentials) {
  return writeSecret('credentials.json', all);
}

const targets: Record<string, string> = { dev: 'http://127.0.0.1:3178', prod: DEFAULT_URL };
const linkName = (profile?: string) => profile ? `project.${profile}.json` : 'project.json';
const norm = (u: string) => u.replace(/\/+$/, '');

function validateProfile(profile?: string) {
  if (profile !== undefined && !Object.hasOwn(targets, profile))
    throw said('Use --env dev or --env prod.', '--env는 dev나 prod입니다.');
}

// Stop at the closest linked folder, even when only its other environment exists.
async function folderLinks(from: string, profile?: string) {
  validateProfile(profile);
  const { dirname, join } = await import('node:path');
  const { readdir } = await import('node:fs/promises');
  for (let dir = from; ; dir = dirname(dir)) {
    const base = join(dir, '.axioth');
    const names = await readdir(base).catch((e: unknown): string[] => {
      if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return [];
      throw e;
    });
    const scoped = Object.keys(targets).some(key => names.includes(linkName(key)));
    if (scoped || names.includes(linkName())) {
      const file = join(base, linkName(profile));
      const link = await readJson<Omit<WorkspaceLink, "root" | "file">>(file);
      if (profile && link && norm(link.url || '') !== targets[profile])
        throw said(`Unexpected Workspace URL in ${file}. Check the link before continuing.`, `${file}에 적힌 Workspace 주소가 예상과 다릅니다. 파일을 확인한 뒤 다시 실행하세요.`);
      // A project.json that holds only local settings (base, db …) is not a link.
      return { scoped, link: link?.project ? { ...link, root: dir, file } : null };
    }
    if (dirname(dir) === dir) return { scoped: false, link: null };
  }
}

export async function findLink(from = process.cwd(), profile?: string) {
  return (await folderLinks(from, profile)).link;
}

// A connection code is a readable, credential-free Workspace or project URL.
export function connectionTarget(value: string) {
  let u;
  try { u = new URL(value); } catch {}
  const match = u?.pathname.match(/^\/(?:projects\/([a-zA-Z0-9_-]+)\/?)?$/);
  if (!u || !match || u.username || u.password || u.search || u.hash ||
      !(u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))))
    throw new Error('Workspace 주소나 프로젝트 주소(…/projects/<id>)를 주세요. 로그인 정보나 ? 뒤의 값이 붙은 주소는 받지 않습니다. 예: axioth connect https://workspace.axioth.com');
  const url = u.origin === 'http://localhost:3178' ? targets.dev : u.origin;
  return { url, project: match[1], env: Object.keys(targets).find(k => targets[k] === url) };
}

async function chooseLink(flags: WorkspaceFlags) {
  const choices = [];
  for (const profile of [undefined, ...Object.keys(targets)]) {
    const link = await findLink(process.cwd(), profile);
    if (link) choices.push({ profile, link });
  }
  const options = choices.filter(({link}) => !flags.url || norm(flags.url) === norm(link.url));
  if (options.length === 1) return options[0];
  if (!options.length) throw new Error('No link for this Workspace. Run axioth connect with the project URL.');
  const list = options.map(({link},i) => `  ${i+1}) ${safe(link.name)}  ${safe(link.url)}/projects/${safe(link.project)}`).join('\n');
  if (!tty()) throw new Error('Multiple links. Specify --env dev or --env prod, or --url for a single match.\n' + list);
  const n = Number(await ask('Choose a project:\n' + list + '\nNumber: '));
  if (!options[n-1]) throw new Error('No such number.');
  return options[n-1];
}

/**
 * An address read from a file in the folder. Anyone who can edit the project can write it, so it may not
 * carry sign-in parts, control characters or anything else that shows one address and calls another.
 */
function linkedUrl(link: WorkspaceLink | null) {
  if (!link?.url) return null;
  let u;
  try { u = new URL(link.url); } catch {}
  if (typeof link.url !== 'string' || !u || !/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash || !/^[\x21-\x7e]+$/.test(link.url) || link.url.includes('\\'))
    throw said(`The Workspace address in ${link.file} is not a plain https address. Check the file before continuing.`, `${link.file}에 적힌 Workspace 주소가 올바른 https 주소가 아닙니다. 파일을 확인한 뒤 다시 실행하세요.`);
  return norm(link.url);
}

/**
 * Which Workspace, which token, which project. A token given by hand or by the environment goes only to the
 * default address or to one a person named (--url, AXIOTH_URL, AXIOTH_DSN); `trusted` says so. An address
 * that comes from .axioth/project.json gets only the sign-in saved for that very address (`withheld`: the
 * address AXIOTH_TOKEN was not sent to).
 */
export async function resolveContext(flags: WorkspaceFlags = {}, env: NodeJS.ProcessEnv = process.env): Promise<WorkspaceContext> {
  const { scoped, link: savedLink } = await folderLinks(process.cwd(), flags.env);
  if (scoped && !flags.env && !flags.connect) {
    const {profile, link} = await chooseLink(flags);
    if (profile) return { ...await resolveContext({ ...flags, env: profile }, env), profile };
    const url = linkedUrl(link);
    if (url === null) throw new TypeError('Invalid URL');
    return {url, link, token:(await loadCredentials())[url]?.token || '', source:'saved login', trusted: flags.url !== undefined || url === DEFAULT_URL};
  }
  if (!flags.env && (flags.connect || savedLink?.connected)) {
    const url = flags.url || linkedUrl(savedLink);
    if (url === null) throw new TypeError('Invalid URL');
    if (savedLink && linkedUrl(savedLink) !== url)
      throw said('A different custom Workspace is linked here. Use a separate folder.', '이 폴더는 다른 Workspace에 연결되어 있습니다. 다른 폴더에서 실행하세요.');
    return {url, link:savedLink, token:(await loadCredentials())[url]?.token || '', source:'saved login', trusted: flags.url !== undefined || url === DEFAULT_URL};
  }
  if (flags.env) {
    const url = targets[flags.env];
    if (flags.url !== undefined && norm(flags.url) !== url)
      throw new Error(`--env ${flags.env} requires ${url}. Remove --url.`);
    // Generic CI variables may belong to a completely different Workspace.
    const key = 'AXIOTH_' + flags.env.toUpperCase() + '_TOKEN';
    const token = env[key] || (await loadCredentials())[url]?.token || '';
    return { url, token, source: env[key] ? key : 'saved login', link: savedLink, trusted: true };
  }
  const dsn = parseDsn(env.AXIOTH_DSN);
  // AXIOTH_DSN (Settings → Connect) names the Workspace, the key and the project at once: CI needs nothing else.
  const link = savedLink ?? (dsn ? { url: dsn.url, project: dsn.project, name: dsn.project, dir: null, root: process.cwd() } : null);
  const named = flags.url || env.AXIOTH_URL || dsn?.url;
  const url = norm(named || linkedUrl(link) || DEFAULT_URL);
  const trusted = Boolean(named) || url === DEFAULT_URL;
  let token = (trusted && env.AXIOTH_TOKEN) || dsn?.token || '';
  let source = trusted && env.AXIOTH_TOKEN ? 'AXIOTH_TOKEN' : dsn ? 'AXIOTH_DSN' : '';
  if (!token) {
    const saved = (await loadCredentials())[url];
    if (saved?.token) [token, source] = [saved.token, 'saved login'];
  }
  return { url, token, source, link, trusted, ...(env.AXIOTH_TOKEN && !trusted ? { withheld: url } : {}) };
}

/** The folder that holds the model files: '.' when they sit at the top, else the one folder holding most of them. */
export async function guessModelDir(root: string) {
  const { readdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const counts = new Map<string, number>();
  async function walk(dir: string, top: string | null, depth: number) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = top ?? (e.isDirectory() ? e.name : '.');
      if (e.isDirectory()) {
        if (depth < 4 && !SKIP.test(e.name) && !e.name.startsWith('.')) await walk(join(dir, e.name), rel, depth + 1);
      } else if (isModelFile(e.name, '')) counts.set(rel, (counts.get(rel) ?? 0) + 1);
    }
  }
  await walk(root, null, 0);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  if (!total) return { dir: '.', files: 0 };
  // Folders named like the model's own parts mean the model sits at the top.
  const parts = /^(ontology|ontologies|queries|shapes|mappings?|reports|vendor|rules)$/;
  const atTop = [...counts].filter(([k]) => k === '.' || parts.test(k)).reduce((a, [, n]) => a + n, 0);
  if (atTop >= total / 2) return { dir: '.', files: total };
  const [best, n] = [...counts].filter(([k]) => k !== '.').sort((a, b) => b[1] - a[1])[0];
  return { dir: n >= total * 0.6 ? best : '.', files: total };
}

/** The projects of this sign-in. A page that is not a Workspace may answer 200 with something else. */
async function projectsOf(ws: Workspace, url: string) {
  const list = await ws.projects();
  if (!Array.isArray(list)) throw said(`${url} did not answer like an Axioth Workspace. Check the address.`, notWorkspace(url));
  return list;
}
const notWorkspace = (url?: string) => `Axioth Workspace의 주소가 아닌 것 같습니다: ${url}. 프로젝트 화면의 주소를 다시 복사하세요.`;

/**
 * Sign in through the browser: make a token here, send only its digest to the approval page, and wait
 * until the signed-in user allows it. With --token or a piped token, save that one instead.
 */
async function login(ctx: WorkspaceContext, flags: WorkspaceFlags, out = console.log) {
  let token = flags.token?.trim();
  if (!token && !flags.connect && !process.stdin.isTTY) token = await ask('');
  if (token) {
    // The browser sign-in makes a new token for that address; a token brought from elsewhere must not follow the project file.
    if (ctx.trusted === false) throw new Error(`${ctx.url} comes from .axioth/project.json. To send this token there, name the address yourself: axioth login --url ${ctx.url}`);
    if (!TOKEN.test(token)) throw new Error('That is not a Workspace API token or project key (axw_ or axp_ followed by 64 hex characters).');
    await new Workspace({ token, url: ctx.url }).projects();
  } else {
    const { randomBytes, createHash } = await import('node:crypto');
    const { hostname } = await import('node:os');
    token = 'axw_' + randomBytes(32).toString('hex');
    const digest = createHash('sha256').update(token).digest('hex');
    const code = (digest.slice(0, 4) + '-' + digest.slice(4, 8)).toUpperCase();
    const params = new URLSearchParams({ d: digest, n: hostname().slice(0, 40) });
    if (ctx.link?.project && norm(ctx.link.url || '') === ctx.url) params.set('p', ctx.link.project);
    const page = `${ctx.url}/cli/login?` + params;
    const opened = !flags.noBrowser && (await openBrowser(page));
    if (flags.connect) out(`${opened ? '브라우저를 열었습니다' : '이 주소를 브라우저에서 여세요'}. ${ctx.url}에 로그인합니다.\n\n  ${page}\n\n화면의 코드가 ${code}인지 확인하고 허용을 누르세요. 기다리는 중…`);
    else out(`${opened ? 'Opened your browser' : 'Open this page'} to sign in to ${ctx.url}:\n\n  ${page}\n\nCheck that the page shows the code ${code}, then press Allow. Waiting…`);
    const ws = new Workspace({ token, url: ctx.url });
    for (const until = Date.now() + 10 * 60 * 1000; ; ) {
      await sleep(2000);
      try {
        await projectsOf(ws, ctx.url);
        break;
      } catch (e) {
        if (!(e instanceof WorkspaceError) || e.status !== 401) throw e;
        if (Date.now() > until) throw said('Gave up after 10 minutes. Run `axioth login` again.', '10분 동안 허용을 기다리다 멈췄습니다. 같은 명령을 다시 실행하세요.');
      }
    }
  }
  const all = await loadCredentials();
  all[ctx.url] = { token, savedAt: new Date().toISOString() };
  await saveCredentials(all);
  [ctx.token, ctx.source] = [token, 'saved login'];
  out(flags.connect ? '로그인했습니다.' : `Signed in to ${ctx.url}.`);
  return token;
}

/** Tie this folder to a project: by id or name, or by picking from a numbered list. */
async function link(ctx: WorkspaceContext, flags: WorkspaceFlags, want?: string, out = console.log): Promise<SavedLink> {
  const ws = new Workspace({ token: ctx.token, url: ctx.url });
  const projects = await projectsOf(ws, ctx.url);
  if (!projects.length) throw said(`You have no projects yet. Make one at ${ctx.url}, then retry this command.`, `아직 프로젝트가 없습니다. ${ctx.url}에서 만든 뒤 다시 실행하세요.`);
  const choices = () => projects.map((p) => `  ${safe(p.name)}  axioth connect ${ctx.url}/projects/${safe(p.id)}`).join('\n');
  let project;
  if (want) {
    const named = flags.connect ? [] : projects.filter((p) => p.name === want);
    project = projects.find((p) => p.id === want) ?? (named.length === 1 ? named[0] : null);
    if (!project)
      throw said(
        (named.length > 1 ? `${named.length} projects are named "${want}"; use the id.` : `No project "${want}".`) +
          '\n' + projects.map((p) => `  ${safe(p.id)}  ${safe(p.name)}`).join('\n'),
        `이 계정으로 열 수 있는 프로젝트 가운데 "${safe(want)}"가 없습니다. 주소와 로그인한 계정을 확인하세요. 열 수 있는 프로젝트:\n${choices()}`,
      );
  } else if (projects.length === 1) project = projects[0];
  else {
    if (flags.connect && !tty()) throw new Error('프로젝트를 골라 그 명령을 실행하세요:\n' + choices());
    if (!tty()) throw new Error('Name the project: `axioth link <id or name>`.\n' + projects.map((p) => `  ${safe(p.id)}  ${safe(p.name)}`).join('\n'));
    out(flags.connect ? '이 폴더를 어느 프로젝트에 연결할까요?' : 'Which project should this folder go to?');
    projects.forEach((p, i) => out(`  ${String(i + 1).padStart(2)}) ${safe(p.name)}`));
    const n = Number(await ask(`${flags.connect ? '번호' : 'Number'} (1-${projects.length}): `));
    project = projects[n - 1];
    if (!project) throw said('No such number.', '그런 번호가 없습니다.');
  }
  const { stat } = await import('node:fs/promises');
  const { join, relative, resolve } = await import('node:path');
  const root = ctx.link?.root && !flags.here ? ctx.link.root : process.cwd();
  let dir = flags.dir ? relative(root, resolve(flags.dir)) || '.' : null;
  if (dir && !(await stat(resolve(root, dir)).catch(() => null))?.isDirectory()) throw said(`${dir} is not a folder.`, `폴더가 아닙니다: ${safe(dir)}`);
  let found = null;
  if (!dir) {
    found = await guessModelDir(root);
    dir = found.dir;
  }
  const saved: Omit<WorkspaceLink, 'root' | 'file'> = { url: ctx.url, project: project.id, name: project.name, dir, ...(flags.as ? { as: flags.as } : {}) };
  if (flags.connect && !flags.env) saved.connected = true;
  const linked = { ...saved, root, file: join(root, '.axioth', linkName(flags.env)) };
  ctx.link = linked;
  if (flags.connect) return linked; // main saves it once the preview worked, and says so
  await saveLink(linked);
  out(`Linked to "${safe(project.name)}". Folder: ${safe(dir)}${found ? ` (${found.files} model files found; change with --dir)` : ''}.`);
  return linked;
}

// What a link file says about the Workspace link; every other key (base, db, keep: the local program's
// settings, see project.mjs) belongs to someone else and is kept when the link is rewritten or removed.
const LINK_KEYS = ['url', 'project', 'name', 'dir', 'as', 'connected'];
const otherKeys = async (file: string) => Object.fromEntries(Object.entries((await readJson(file)) ?? {}).filter(([k]) => !LINK_KEYS.includes(k)));

async function saveLink({ root, file, ...saved }: SavedLink) {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const kept = await otherKeys(file);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...saved, ...kept }, null, 2) + '\n');
}

/** Remove the link from its file; the file stays when it holds other settings. */
async function removeLink(file: string) {
  const { rm, writeFile } = await import('node:fs/promises');
  const kept = await otherKeys(file);
  if (Object.keys(kept).length) await writeFile(file, JSON.stringify(kept, null, 2) + '\n');
  else await rm(file);
}

export const USAGE = `axioth: check an ontology against its questions, and connect a repository to an Axioth Workspace project.

  axioth cq [options]          question board: which competency questions the ontology can answer
                               (reads local files only; axioth cq --help lists the options)
  axioth db <command>          read your PostgreSQL read-only: add, test, schema, sample
                               (the connection stays on this computer; axioth db --help)
  axioth r2rml <mapping.ttl>   run an R2RML mapping on that database and write N-Quads
                               (read-only; axioth r2rml --help)
  axioth load                  run the mappings into a new local load and make it current
                               (a linked folder without a mapping takes the project's)
  axioth loads                 list loads, switch (use <id>), rollback, rm <id>
  axioth query <file.rq>       read-only SPARQL on the current load
  axioth infer                 re-run inference on a load's facts with the model as it is now
  axioth explain <s> <p> <o>   is this fact asserted or inferred, and from what
  axioth publish --class <C>   send chosen classes of the current load to the linked project as a data snapshot
                               (shows what leaves and asks first; --dry-run writes the files only)
  axioth desktop install       register the Workspace app link for this Linux desktop
  axioth desktop startup on|off   enable or disable the Windows database helper at sign-in
  axioth init                  check Docker and prepare Workspace DB (npm bundle)
  axioth serve                 open a read-only API on 127.0.0.1 for the Workspace pages in your browser
  axioth store                 install the optional on-disk graph store for large data (official Oxigraph build, checksum verified)
  axioth llm                   set up your own AI for axioth serve --llm (keys stay on this computer; off by default)

  axioth connect <URL>         sign in, link a project and preview the file list (no upload)
                               use the project URL or Workspace address to pick a project
  axioth push                  upload new and changed model files
                               (the first time it signs you in and links this folder)
  axioth status                sign-in, linked project and what push would send
  axioth open                  open the linked project in the browser

  axioth login                 sign in through the browser (--token axw_… for a pasted token)
  axioth link [project]        link this folder (--dir <folder>, --as <prefix>)
  axioth logout | unlink       sign out (revokes the token) | remove the link

  push options: --dry-run (list only), --prune (also delete files removed here),
                --no-version (in a Git repository a push that changes files keeps a version
                for the commit: hash, branch, author and subject; this turns that off)
  more: projects, review [id], files [id] <dir>, version [id] [note], push <id> <dir>
  every command: --env dev (http://127.0.0.1:3178) or --env prod (https://workspace.axioth.com)
                 e.g. axioth link <id> --env dev && axioth push --env dev --dry-run
                 uses saved login or AXIOTH_DEV_TOKEN / AXIOTH_PROD_TOKEN
  legacy mode:   --url <workspace>. In CI set AXIOTH_DSN, the connection string from
                 Settings → Connect: it names the Workspace, a project key and the project.
                 AXIOTH_TOKEN overrides the saved sign-in; it goes only to the default address or one
                 named by --url or AXIOTH_URL, never to one that only .axioth/project.json names.

  axioth --version             print the version

Docs: https://www.axioth.com/ko/docs/workspace-cli`;

function summary(r: PushResult) {
  return (
    `${r.dryRun ? 'Would push' : 'Pushed'}: ${r.added} new, ${r.changed} changed, ${r.unchanged} unchanged` +
    (r.removed ? `, ${r.removed} removed` : '') +
    (r.skipped ? ` (${r.skipped} other files skipped)` : '')
  );
}

const COMMANDS = ['connect', 'login', 'link', 'logout', 'unlink', 'status', 'open', 'projects', 'push', 'review', 'files', 'version'];
const newer = async () => `A newer axioth may have it (this is ${await version()}). To update: ${INSTALL}`;

/** Why connect stopped, in Korean, with what to do next. An error it does not know stays as it is. */
function connectError(e: Error, { url, source, env }: CommandContext = {}) {
  if ('ko' in e && typeof e.ko === 'string' && e.ko) return e.ko;
  if (e.message === 'Cancelled.') return '취소했습니다.';
  if (e instanceof WorkspaceError) {
    if (e.status === 401) return source && source !== 'saved login' ? `${source}의 토큰이 통하지 않습니다. 새 토큰으로 바꾼 뒤 다시 실행하세요.`
      : `저장된 로그인이 통하지 않습니다. \`axioth login ${env ? '--env ' + env : '--url ' + url}\`으로 다시 로그인한 뒤 실행하세요.`;
    if (e.status === 404) return notWorkspace(url);
    return `Workspace가 요청을 처리하지 못했습니다(${safe(e.message, 60)}). 잠시 뒤 다시 실행하세요.`;
  }
  if (/redirect/i.test(String(e.cause instanceof Error ? e.cause.message : ''))) return `Workspace가 다른 주소로 넘겨서 멈췄습니다(로그인 정보는 따라가지 않았습니다). 주소를 확인하세요: ${url}`;
  if (e instanceof TypeError && e.message === 'fetch failed') return `${url}에 닿지 못했습니다. 주소와 네트워크를 확인하고 다시 실행하세요.`;
  return e.message;
}

/**
 * What connect did, and the one command that comes next. A folder with model files is pushed; one without takes
 * the project's files with `axioth load`. The first load needs a base IRI that only the project page knows, so
 * the bare command is shown only when this folder's settings already have one.
 */
async function connected(link: WorkspaceLink, page: string, r: PushResult, lines: string[], env?: string) {
  const { linksOf } = await import('../received.mjs');
  // With links to both environments the next command has to name one.
  const pick = env && (await linksOf(link.root)).length > 1 ? ` --env ${env}` : '';
  console.log(`이 폴더를 프로젝트 "${safe(link.name)}"에 연결했습니다: ${page}`);
  for (const l of lines) console.log(safe(l));
  const files = r.added + r.changed + r.unchanged;
  if (files) {
    console.log(`모델 파일 ${files}개를 찾았습니다(폴더: ${link.dir === '.' ? '지금 폴더' : safe(link.dir)}, 바꾸려면 --dir <폴더>). 새 파일 ${r.added}개, 바뀐 파일 ${r.changed}개, 그대로인 파일 ${r.unchanged}개${r.skipped ? `, 올리지 않는 파일 ${r.skipped}개` : ''}.`);
    console.log(r.added + r.changed ? `아직 올리지 않았습니다. 목록을 확인한 뒤 \`axioth push${pick}\`로 올리세요.` : '프로젝트와 같아 올릴 것이 없습니다.');
  } else {
    console.log('이 폴더에는 모델 파일이 없습니다.');
    console.log((await readSettings(link.root)).base ? `다음 명령: axioth load${pick}` : '다음은 `axioth load`입니다. 처음에는 기준 IRI가 필요하니, 프로젝트 화면에 있는 적재 명령을 복사해 실행하세요.');
  }
}

export async function main(argv: string[]): Promise<number> {
  const at: CommandContext = {};
  try {
    return await dispatch(argv, at);
  } catch (e) {
    if (at.connect && e instanceof Error) e.message = connectError(e, at);
    throw e;
  }
}

async function dispatch(argv: string[], at: CommandContext) {
  const flags: WorkspaceFlags = {};
  const rest = [];
  at.connect = argv.includes('connect'); // for a mistake in the options; settled below
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--env' || a.startsWith('--env=')) {
      if (flags.env !== undefined) throw said('Specify --env only once.', '--env는 한 번만 적습니다.');
      flags.env = a === '--env' ? argv[++i] ?? '' : a.slice(6);
      validateProfile(flags.env);
    } else if (a === '--prune') flags.prune = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--no-version') flags.noVersion = true;
    else if (a === '--no-browser') flags.noBrowser = true;
    else if (a === '-h' || a === '--help') flags.help = true;
    else if (['--as', '--url', '--token', '--dir'].includes(a)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw said('Missing value for ' + a, `${a}에 값이 없습니다.`);
      Object.assign(flags, { [a.slice(2)]: value });
    } else if (a.startsWith('--')) throw said('Unknown option: ' + a + '\n' + (await newer()), `모르는 옵션입니다: ${a}\n새 판에 있는 것일 수 있습니다(지금 ${await version()}). 새 판 받기: ${INSTALL}`);
    else rest.push(a);
  }
  const [command, ...args] = rest;
  at.connect = command === 'connect';
  if (!command || flags.help || command === 'help') {
    console.log(USAGE);
    return command || flags.help ? 0 : 2;
  }
  if (!COMMANDS.includes(command)) {
    console.error(`${USAGE}\n\nUnknown command: ${command}\n${await newer()}`);
    return 2;
  }
  let destination;
  if (command === 'connect') {
    if ((!args.length && !flags.url && !flags.env) || args.length > 1 || flags.token !== undefined || flags.prune || flags.noVersion)
      throw new Error('쓰는 법: axioth connect <Workspace 주소나 프로젝트 주소> [--dir <폴더>] [--as <경로 앞에 붙일 말>]');
    destination = connectionTarget(args[0] ?? flags.url ?? targets[flags.env ?? '']);
    if ((flags.env && flags.env !== destination.env) || (flags.url && norm(flags.url) !== destination.url))
      throw new Error('서로 다른 Workspace 주소를 주었습니다. 하나만 적으세요.');
    Object.assign(flags, { connect: true, env: destination.env, url: destination.url, dryRun: true });
    Object.assign(at, { url: destination.url, env: destination.env });
  }
  const ctx = await resolveContext(flags);
  at.source = ctx.source;
  if (ctx.profile) flags.env = ctx.profile;
  const suffix = flags.env ? ' --env ' + flags.env : '';
  if (flags.env && !destination) console.error(`[${flags.env}] ${ctx.url}`);
  if (ctx.withheld)
    console.error(`AXIOTH_TOKEN was not used: ${ctx.withheld} comes from .axioth/project.json, not from you. If that address is right, pass --url ${ctx.withheld} or set AXIOTH_URL.`);
  // Commands that need a sign-in or a link start the missing step themselves in a terminal.
  const signedIn = async () => {
    if (!ctx.token) {
      if (!tty()) throw new Error(`Not signed in to ${ctx.url}. Run \`axioth login${suffix}\`.`);
      await login(ctx, flags);
    }
    return new Workspace({ token: ctx.token, url: ctx.url });
  };
  // A link found in a folder above this one (an earlier `axioth link` in the home folder, for example) is used, and said.
  const above = () => {
    if (ctx.link?.file && ctx.link.root !== process.cwd()) console.error(`Using the link of a parent folder: ${ctx.link.file}`);
  };
  const linked = async () => {
    above();
    if (!ctx.link?.project) {
      if (flags.env) throw new Error(`Not linked. Run axioth link <project>${suffix}.`);
      if (!tty()) throw new Error('This folder is not linked to a project. Run `axioth link <project>`.');
      await signedIn();
      return link(ctx, flags);
    }
    return ctx.link;
  };

  let preview: SavedLink | undefined;
  if (destination) {
    if (!ctx.token) ctx.token = await login({ ...ctx, link: null }, flags);
    const same = ctx.link?.project === destination.project && ctx.link?.root === process.cwd();
    preview = await link(ctx, { ...flags, here: true,
      dir: flags.dir ?? (same ? ctx.link?.dir : undefined),
      as: flags.as ?? (same ? ctx.link?.as : undefined),
    }, destination.project);
  }
  if (command === 'login') {
    await login(ctx, flags);
    if (flags.env && process.env['AXIOTH_' + flags.env.toUpperCase() + '_TOKEN'])
      console.log('The environment-specific token takes precedence over this sign-in.');
    if (!flags.env && process.env.AXIOTH_TOKEN && !ctx.withheld) console.log('Note: AXIOTH_TOKEN is set and takes precedence over this sign-in.');
    return 0;
  }
  if (command === 'logout') {
    const all = await loadCredentials();
    const saved = all[ctx.url];
    if (!saved) return console.log(`Not signed in to ${ctx.url}.`), 0;
    await new Workspace({ token: saved.token, url: ctx.url }).revoke().catch(() => {});
    delete all[ctx.url];
    await saveCredentials(all);
    // A personal token revokes itself; a project key is the project's and is revoked on its Keys page.
    console.log(
      saved.token.startsWith('axp_')
        ? `Signed out of ${ctx.url}; the project key was removed from this computer and stays valid until revoked under the project's Settings.`
        : `Signed out of ${ctx.url}; the token is revoked.`,
    );
    return 0;
  }
  if (command === 'link') {
    await signedIn();
    const saved = await link(ctx, { ...flags, here: true }, args[0]);
    if (flags.env) console.log('Saved ' + saved.file);
    else console.log('.axioth/project.json holds no secret. Commit it if CI should push here (with AXIOTH_TOKEN' + (ctx.url === DEFAULT_URL ? '' : ' and AXIOTH_URL=' + ctx.url) + ').');
    return 0;
  }
  if (command === 'unlink') {
    above();
    if (!ctx.link?.file) return console.log('This folder is not linked.'), 0;
    await removeLink(ctx.link.file);
    console.log(`Removed ${ctx.link.file}.`);
    return 0;
  }
  if (command === 'status') {
    above();
    console.log(`Workspace  ${ctx.url}`);
    let ok = false;
    if (!ctx.token) console.log('Sign-in    no (run axioth login' + suffix + ')');
    else {
      let state = 'ok';
      try {
        await new Workspace({ token: ctx.token, url: ctx.url }).projects();
        ok = true;
      } catch (e) {
        state = e instanceof WorkspaceError && e.status === 401 ? 'rejected: run axioth login' + suffix + ' again' : e instanceof Error ? e.message : String(e);
      }
      console.log(`Sign-in    ${ctx.source} (${ctx.token.slice(0, 4)}…${ctx.token.slice(-4)}), ${state}`);
    }
    if (!ctx.link) console.log('Project    not linked (run axioth link' + suffix + ')');
    else {
      console.log(`Project    ${safe(ctx.link.name)}  ${ctx.url}/projects/${safe(ctx.link.project)}`);
      console.log(`Folder     ${safe(ctx.link.dir ?? '(found at push)')}${ctx.link.as ? ' as ' + safe(ctx.link.as) : ''}`);
      if (ok) {
        const { resolve } = await import('node:path');
        const r = await new Workspace({ token: ctx.token, url: ctx.url }).push(ctx.link.project, resolve(ctx.link.root, ctx.link.dir ?? (await guessModelDir(ctx.link.root)).dir), { as: ctx.link.as, dryRun: true });
        console.log(`To push    ${r.added} new, ${r.changed} changed (${r.unchanged} unchanged)`);
      }
    }
    return 0;
  }
  if (command === 'open') {
    const l = await linked();
    const page = `${ctx.url}/projects/${l.project}`;
    if (!(await openBrowser(page))) console.log(page);
    return 0;
  }
  if (command === 'projects') {
    for (const p of await (await signedIn()).projects()) console.log(`${safe(p.id)}  ${safe(p.name)}`);
    return 0;
  }
  if (command === 'push' || destination) {
    const { resolve } = await import('node:path');
    let id, dir, as = flags.as;
    if (args.length >= 2) [id, dir] = args;
    else {
      const l = await linked();
      id = l.project;
      // With only AXIOTH_DSN there is no link file: find the folder holding the model files.
      dir = (destination ? undefined : args[0]) ?? resolve(l.root, l.dir ?? (await guessModelDir(l.root)).dir);
      as ??= l.as;
    }
    if (flags.env && !destination) console.error(`Project ${safe(id)} · ${safe(resolve(dir))}`);
    const ws = await signedIn();
    const commit = flags.dryRun ? null : await gitCommit(dir);
    // The push is reported as a sync; it keeps a version for the commit unless --no-version.
    const report: SyncClient = { kind: 'cli', client: 'axioth cli', version: Boolean(commit) && !flags.noVersion };
    // A first push can list hundreds of files: show a few, count the rest (--dry-run lists them all).
    const lines: string[] = [];
    const r = await ws.push(id, dir, { as, prune: flags.prune, dryRun: flags.dryRun, commit, report, log: (l) => lines.push(l) }).catch((e: unknown) => {
      if (e instanceof WorkspaceError && e.status === 404)
        throw said(`This account cannot open project ${id}: it was archived or belongs to someone else.\nRun \`axioth link\` to pick one of your projects.`, `이 계정으로 프로젝트를 열 수 없습니다: ${ctx.url}/projects/${id}. 보관했거나 다른 사람의 것입니다.`);
      throw e;
    });
    if (preview) {
      await saveLink(preview);
      await connected(preview, `${ctx.url}/projects/${id}`, r, lines, flags.env);
      return 0;
    }
    const shown = flags.dryRun ? lines : lines.slice(0, 8);
    for (const l of shown) console.log(safe(l));
    if (lines.length > shown.length) console.log(`  … and ${lines.length - shown.length} more`);
    if (r.version && commit)
      console.log(`Version v${r.version}: ${commit.sha.slice(0, 7)}${commit.branch ? ' on ' + commit.branch : ''}${commit.dirty ? ' (with uncommitted changes)' : ''}`);
    console.log(summary(r) + (r.dryRun || !(r.added + r.changed + r.removed) ? '' : `\n${ctx.url}/projects/${id}`));
    return 0;
  }
  if (command === 'review') {
    const id = args[0] ?? (await linked()).project;
    const r = await (await signedIn()).review(id);
    globalThis.console.log(JSON.stringify(r, null, 2)); // for programs: the bytes stay as they are
    if (r.empty) console.error('Nothing to review: this project has no files and no model yet. Run `axioth push` first.');
    return r.ok && !r.empty ? 0 : 1;
  }
  if (command === 'files') {
    const [id, out] = args.length >= 2 ? args : [(await linked()).project, args[0]];
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const dir = out || '.';
    await mkdir(dir, { recursive: true });
    for (const [name, text] of Object.entries((await (await signedIn()).project(id)).files)) {
      await writeFile(join(dir, name), text);
      console.log(join(dir, name));
    }
    return 0;
  }
  if (command === 'version') {
    // `version <id> [note]` when the first word is a project id, else the linked project and the note.
    const [id, ...note] = args[0] && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(args[0]) ? args : [(await linked()).project, ...args];
    const v = await (await signedIn()).createVersion(id, note.join(' '));
    console.log(`v${v.number}`);
    return 0;
  }
  return 2;
}
