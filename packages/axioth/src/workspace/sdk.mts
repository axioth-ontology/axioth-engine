// Axioth Workspace client: the calls behind `axioth login`, `link`, `push` and `review`, and `sync()` for
// services. Node 20+ or any runtime with fetch.
// Moved here from the Workspace app's sdk/axioth-workspace.mjs, where it was one downloadable file.
//
//   import { Workspace } from 'axioth';
//   const ws = new Workspace({ token: process.env.AXIOTH_TOKEN });
//   const { review } = await ws.project(id);
import { MAX_FILE, SKIP, TEXT, isModelFile } from '@axioth/core/file-kinds';
import { definitionFile, definitionModel, definitionPath, localOnly } from './definitions.mjs';

export { isModelFile };
export const DEFAULT_URL = 'https://workspace.axioth.com';
// One upload request stays under this many characters (the server takes 4 MB).
const BATCH = 3 * 1024 * 1024;
// The answer of loadFiles: 8 MB of text at most, and JSON may write a character as several.
const LOAD_BYTES = 32 * 1024 * 1024;

/** The body as text, given up with a RangeError once it passes `max` bytes. */
async function textUpTo(res: Response, max: number) {
  const over = () => new RangeError('The answer is larger than ' + max + ' bytes.');
  if (Number(res.headers.get('content-length')) > max) { await res.body?.cancel(); throw over(); }
  const parts = [];
  let size = 0;
  for await (const part of res.body ?? []) {
    size += part.length;
    if (size > max) throw over(); // leaving the loop cancels the rest
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

export class WorkspaceError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(`${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

/** A connection string (Settings → Connect): https://axp_…@host/<project id> → {url, token, project}, or null. */
export function parseDsn(value: unknown) {
  let url;
  try {
    url = new URL(String(value ?? '').trim());
  } catch {
    return null;
  }
  const project = url.pathname.replace(/^\/+|\/+$/g, '');
  if (!/^https?:$/.test(url.protocol) || !/^axp_[0-9a-f]{64}$/.test(url.username) || url.password) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(project)) return null;
  return { url: `${url.protocol}//${url.host}`, token: url.username, project };
}

export interface WorkspaceOptions { token?: string; url?: string; fetch?: typeof globalThis.fetch }
export interface RequestOptions { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; max?: number }
export interface ProjectSummary { id: string; name: string }
export interface Project extends ProjectSummary {
  model: Record<string, unknown>;
  revision: number;
  files: Record<string, string>;
  review: unknown;
  ddl: unknown;
}
export interface RemoteFile { path: string; kind: string; sha256: string; size: number; origin?: string; updated_at?: string }
export interface UploadFile { path: string; text: string; kind?: string }
export interface FileChanges { files?: UploadFile[]; remove?: string[]; adopt?: string[] }
export interface Version { number: number; note?: string; commit?: Commit }
export type Commit = NonNullable<Awaited<ReturnType<typeof gitCommit>>>;
type Log = (message: string) => void;
export interface SyncClient { kind: 'sdk' | 'cli'; client: string; version?: boolean }
export interface SyncReport extends SyncClient {
  commit?: Commit; error?: string; added?: number; changed?: number; removed?: number; unchanged?: number; took?: number;
}
export interface PushOptions {
  as?: string; prune?: boolean; dryRun?: boolean; log?: Log; commit?: Commit | null; report?: SyncClient;
}
export type PushResult = Awaited<ReturnType<Workspace['push']>>;

const remoteDefinition = (file: RemoteFile) => definitionPath(file.path) &&
  ['ontology', 'alignment', 'vendor', 'shapes', 'rules', 'manifest', 'query', 'mapping'].includes(file.kind);

function validWrite(method: string, route: string, body: Record<string, unknown>) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const only = (...keys: string[]) => Object.keys(body).every(k => keys.includes(k));
  const array = <T,>(v: unknown, test: (x: T) => boolean) => v === undefined || (Array.isArray(v) && v.every(test));
  if (route === 'files') return method === 'PUT' && only('files', 'remove', 'adopt') &&
    array(body.files, definitionFile) && array(body.remove, definitionPath) && array(body.adopt, definitionPath);
  if (route === 'model') return method === 'PUT' && definitionModel(body);
  if (method !== 'POST') return false;
  const commit = body.commit as Commit | undefined;
  if (commit !== undefined && (!commit || typeof commit.sha !== 'string' || !/^[a-f\d]{7,64}$/i.test(commit.sha) ||
    Object.keys(commit).some(k => k !== 'sha'))) return false;
  if (route === 'versions') return only('note', 'commit') && typeof body.note === 'string';
  const counts = ['added', 'changed', 'removed', 'unchanged', 'took'];
  return only('kind', 'client', 'version', 'commit', ...counts) &&
    (body.kind === 'cli' || body.kind === 'sdk') && typeof body.client === 'string' &&
    (body.version === undefined || typeof body.version === 'boolean') &&
    counts.every(k => body[k] === undefined || Number.isSafeInteger(body[k]));
}

export class Workspace {
  base: string;
  token: string;
  fetch: typeof globalThis.fetch;
  constructor({ token, url = DEFAULT_URL, fetch: f = globalThis.fetch }: WorkspaceOptions = {}) {
    // A personal token (axw_) acts as its account; a project key (axp_) reaches one project.
    if (!token || !/^ax[wp]_[0-9a-f]{64}$/.test(token)) throw new Error('A Workspace API token (axw_…) or project key (axp_…) is required.');
    this.base = url.replace(/\/$/, '') + '/api/v1';
    this.token = token;
    this.fetch = f;
  }
  request<T = unknown>(path: string, options?: RequestOptions): Promise<T>;
  async request(path: string, { method = 'GET', body, headers = {}, signal, max }: RequestOptions = {}): Promise<unknown> {
    // Check a serialized representation, including toJSON output, before even
    // looking up server capabilities. Never retry a rejected write as a report.
    let payload: string | undefined;
    const readOnly = method === 'GET' && body === undefined;
    const revoke = method === 'DELETE' && path === '/token' && body === undefined;
    if (!readOnly && !revoke) {
      const target = /^\/projects\/([\w-]+)\/(files|model|versions|syncs)$/.exec(path);
      if (!target || body === undefined) localOnly();
      let write;
      try {
        payload = JSON.stringify(body);
        write = JSON.parse(payload);
        if (!validWrite(method, target[2], write)) localOnly();
      } catch { localOnly(); }
      const existing = await this.#writableFiles(target[1]);
      if (target[2] === 'files') {
        const changes: FileChanges = write;
        const paths = new Set([...(changes.files ?? []).map(f => f.path), ...changes.remove ?? [], ...changes.adopt ?? []]);
        if (existing.some(f => paths.has(f.path) && !remoteDefinition(f))) localOnly();
      }
    }
    const res = await this.fetch(this.base + path, {
      method,
      headers: {
        authorization: 'Bearer ' + this.token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: payload,
      redirect: 'error',
      signal,
    });
    if (res.status === 204) return { etag: res.headers.get('etag') };
    let data: unknown;
    if (max === undefined) data = await res.json().catch(() => ({}));
    else { const text = await textUpTo(res, max); try { data = JSON.parse(text); } catch { data = {}; } }
    if (!res.ok) throw new WorkspaceError(res.status, 'error');
    return data;
  }
  async #writableFiles(encodedId: string) {
    const result = await this.request<{ localOnly?: boolean; files: RemoteFile[] }>('/projects/' + encodedId + '/files');
    if (result.localOnly !== true || !Array.isArray(result.files)) throw new Error('Workspace does not confirm local-only protection. No write was sent.');
    return result.files;
  }
  /** Projects of the token's owner. */
  projects() {
    return this.request<{ projects: ProjectSummary[] }>('/projects').then((d) => d.projects);
  }
  /** Model, generated files (model.ttl, shapes.ttl, schema.ttl, mapping.r2rml.ttl), DDL and review. */
  project(id: string) {
    return this.request<Project>('/projects/' + encodeURIComponent(id));
  }
  /**
   * The project's files (`files`: problems such as undefined terms and failing questions, counts of notes,
   * question states) and the older CQ model's lint; `ok` is false while either has a problem, and `empty`
   * is true when there was nothing to check.
   */
  review(id: string) {
    return this.request<{ ok: boolean; empty: boolean; files: unknown; lint: unknown }>('/projects/' + encodeURIComponent(id) + '/review');
  }
  /** Replace the CQ model. Pass the revision from project(); a stale revision throws 412. */
  saveModel(id: string, model: Project['model'], revision: number) {
    return this.request<{ etag: string | null }>('/projects/' + encodeURIComponent(id) + '/model', {
      method: 'PUT',
      body: model,
      headers: { 'if-match': `"${revision}"` },
    });
  }
  /** Change the model with a function, retrying once if someone saved in between. */
  async updateModel(id: string, change: (model: Project['model']) => Project['model'] | Promise<Project['model']>) {
    for (let attempt = 0; ; attempt++) {
      const p = await this.project(id);
      if (!definitionModel(p.model)) localOnly();
      try {
        return await this.saveModel(id, await change(structuredClone(p.model)), p.revision);
      } catch (e) {
        if (!(e instanceof WorkspaceError && e.status === 412) || attempt) throw e;
      }
    }
  }
  versions(id: string) {
    return this.request<{ versions: Version[] }>('/projects/' + encodeURIComponent(id) + '/versions').then((d) => d.versions);
  }
  version(id: string, number: number) {
    return this.request<Version>('/projects/' + encodeURIComponent(id) + '/versions/' + Number(number));
  }
  /**
   * Tell the project what a sync did: {kind: 'sdk'|'cli', client, commit?, added, changed, removed,
   * unchanged, version?}. It becomes the project's connection and shows under Settings → Connect;
   * a sync that changed files keeps a version unless `version` is false. Returns {version?, at}.
   */
  reportSync(id: string, report: SyncReport) {
    return this.request<{ version?: number; at: string }>('/projects/' + encodeURIComponent(id) + '/syncs', { method: 'POST', body: { ...report, ...(report.commit ? { commit: { sha: report.commit.sha } } : {}) } });
  }
  /** What fills the project: {connection: {kind: 'sdk'|'cli'|'repo', …} | null, syncs}. */
  connection(id: string) {
    return this.request<{ connection?: { kind: 'sdk' | 'cli' | 'repo' } | null }>('/projects/' + encodeURIComponent(id) + '/syncs').then((d) => d.connection ?? null);
  }
  /** Keep the current state as a version. `commit` (see gitCommit) records where the files came from. */
  createVersion(id: string, note = '', { commit }: { commit?: Commit } = {}) {
    return this.request<Version>('/projects/' + encodeURIComponent(id) + '/versions', {
      method: 'POST',
      body: commit ? { note, commit: { sha: commit.sha } } : { note },
    });
  }
  /**
   * The files a load is built from, with their text: [{path, kind, sha256, size, text, draft?}], the ontology side,
   * rules and mappings only. `draft` stands in for a side the project has no file of. null from a Workspace that
   * does not know the request yet. The answer is not checked here (received.mjs does).
   */
  async loadFiles(id: string, { signal }: { signal?: AbortSignal } = {}) {
    const d = await this.request<{ for: string; files: unknown }>('/projects/' + encodeURIComponent(id) + '/files?for=load', { signal, max: LOAD_BYTES });
    return d.for === 'load' ? d.files : null;
  }
  /** Project files: [{path, kind, sha256, size, updated_at}] (no contents). */
  /** Revoke this client's own token (`axioth logout`). */
  revoke() {
    return this.request('/token', { method: 'DELETE' });
  }
  listFiles(id: string) {
    return this.request<{ files: RemoteFile[] }>('/projects/' + encodeURIComponent(id) + '/files').then((d) => d.files);
  }
  /** Write files ({path, text}) and remove paths in one request. Keep a request under 4 MB. */
  /**
   * Write and remove files as the project's source. `remove` only removes files a sync brought; `adopt`
   * marks unchanged files as coming from the source. The answer lists `took`: files made on a screen whose
   * path was taken over.
   */
  putFiles(id: string, { files = [], remove = [], adopt = [] }: FileChanges = {}) {
    return this.request<{ files: RemoteFile[]; took?: string[] }>('/projects/' + encodeURIComponent(id) + '/files', {
      method: 'PUT',
      body: { files, remove, ...(adopt.length ? { adopt } : {}) },
    });
  }
  /**
   * Sync a local folder into the project, like dropping it on the Files tab: only model files
   * (schema Turtle, SPARQL, manifest.json, rules.json), only the new or changed ones.
   * Paths start with the folder's name unless `as` says otherwise ('' for none).
   * `prune` removes project files under that prefix that the folder no longer has. The data snapshot
   * (data/snapshot/ and data/snapshot.manifest.json) is local only.
   */
  /**
   * Upload new and changed model files. With `commit` ({sha, branch, author, message, remote, dirty}, from
   * gitCommit), a push that changed something also keeps a version for that commit and returns its number.
   * With `report` ({kind, client, version?}) the push is reported as a sync (reportSync), which is what
   * keeps the version then.
   */
  async push(id: string, dir: string, { as, prune = false, dryRun = false, log = () => {}, commit, report }: PushOptions = {}) {
    const { readdir, readFile, stat } = await import('node:fs/promises');
    const { basename, join, relative, resolve, sep } = await import('node:path');
    const { createHash } = await import('node:crypto');
    const root = resolve(dir);
    const prefix = as === undefined ? basename(root) + '/' : as.replace(/^\.?\/?$/, '').replace(/([^/])$/, '$1/');
    const local: UploadFile[] = [];
    let skipped = 0;
    const walk = async (d: string) => {
      for (const e of await readdir(d, { withFileTypes: true })) {
        const full = join(d, e.name);
        const path = prefix + relative(root, full).split(sep).join('/');
        if (SKIP.test(path)) continue;
        if (e.isDirectory()) await walk(full);
        else if (e.isFile()) {
          if (/\.(csv|tsv|jsonl|ndjson|nt|nq|rdf|trig|jsonld|n3|owl)$/i.test(path) || /(^|\/)data\//i.test(path)) localOnly();
          if (!TEXT.test(path)) {
            skipped++;
            continue;
          }
          if ((await stat(full)).size > MAX_FILE) localOnly();
          const text = await readFile(full, 'utf8');
          if (isModelFile(path, text)) {
            if (!definitionFile({ path, text })) localOnly();
            local.push({ path, text });
          } else skipped++;
        }
      }
    };
    await walk(root);
    if (report && !validWrite('POST', 'syncs', { ...report })) localOnly();
    const remote = new Map((dryRun ? await this.listFiles(id) : await this.#writableFiles(encodeURIComponent(id))).map((f) => [f.path, f]));
    for (const file of local) {
      const previous = remote.get(file.path);
      if (previous && !remoteDefinition(previous)) localOnly();
    }
    const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
    const added = local.filter((f) => !remote.has(f.path));
    const changed = local.filter((f) => remote.has(f.path) && remote.get(f.path)?.sha256 !== sha(f.text));
    const here = new Set(local.map((f) => f.path));
    // Only what a sync brought ('source') is removed: files made on a Workspace screen are not this folder's to delete.
    const gone = prune
      ? [...remote.values()]
          .filter((f) => f.path.startsWith(prefix) && remoteDefinition(f) && !here.has(f.path) && f.origin === 'source')
          .map((f) => f.path)
      : [];
    // Unchanged files found here that the project does not yet count as coming from the source.
    const adopt = local.filter((f) => remote.has(f.path) && remote.get(f.path)?.origin !== 'source' && remote.get(f.path)?.sha256 === sha(f.text)).map((f) => f.path);
    for (const f of added) log('+ ' + f.path);
    for (const f of changed) log('~ ' + f.path);
    for (const p of gone) log('- ' + p);
    let took = 0;
    if (!dryRun) {
      let batch = [];
      let bytes = 0;
      for (const f of [...added, ...changed]) {
        if (bytes + f.text.length > BATCH && batch.length) {
          took += (await this.putFiles(id, { files: batch })).took?.length ?? 0;
          batch = [];
          bytes = 0;
        }
        batch.push(f);
        bytes += f.text.length;
      }
      if (batch.length || gone.length || adopt.length) took += (await this.putFiles(id, { files: batch, remove: gone, adopt })).took?.length ?? 0;
    }
    let version;
    const counts = { added: added.length, changed: changed.length, removed: gone.length, unchanged: local.length - added.length - changed.length };
    if (!dryRun && report)
      version = (await this.reportSync(id, { ...report, ...(commit?.sha ? { commit } : {}), ...counts, ...(took ? { took } : {}) })).version;
    else if (!dryRun && commit?.sha && added.length + changed.length + gone.length)
      version = (await this.createVersion(id, '', { commit })).number;
    return {
      ...(version ? { version } : {}),
      added: added.length,
      changed: changed.length,
      unchanged: local.length - added.length - changed.length,
      removed: gone.length,
      skipped,
      dryRun,
    };
  }
}

/**
 * The commit checked out in `dir`: {sha, branch, author, message, remote, dirty}, or null outside a Git
 * repository. `dirty` says the folder has changes that are not committed. Credentials in the remote address
 * are dropped before anything is sent.
 */
export async function gitCommit(dir: string, env = process.env) {
  const { execFile } = await import('node:child_process');
  const git = (...args: string[]) =>
    new Promise<string | null>((done) =>
      execFile('git', args, { cwd: dir, timeout: 5000, windowsHide: true }, (error, out) => done(error ? null : String(out).trim())),
    );
  const sha = await git('rev-parse', 'HEAD');
  if (!sha || !/^[0-9a-f]{7,64}$/.test(sha)) return null;
  const [head, author, message, origin, status] = await Promise.all([
    git('rev-parse', '--abbrev-ref', 'HEAD'),
    git('log', '-1', '--format=%an'),
    git('log', '-1', '--format=%s'),
    git('config', '--get', 'remote.origin.url'),
    git('status', '--porcelain', '--', '.'),
  ]);
  // CI checks out a detached commit; the runner names the branch.
  const branch = head && head !== 'HEAD' ? head : env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || env.CI_COMMIT_REF_NAME;
  const remote = origin
    ?.replace(/^[\w.-]+@([\w.-]+):(?!\/)/, 'https://$1/')
    .replace(/^ssh:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\//i, 'https://$1/')
    .replace(/^(https?:\/\/)[^/@]*@/i, '$1')
    .replace(/\.git\/?$/, '');
  return {
    sha,
    ...(branch ? { branch } : {}),
    ...(author ? { author } : {}),
    ...(message ? { message } : {}),
    ...(remote && /^https?:\/\//i.test(remote) ? { remote } : {}),
    ...(status ? { dirty: true } : {}),
  };
}

/**
 * Keep a project in step with a folder of model files, from inside a service: call it once at start-up.
 *
 *   import { sync } from 'axioth';
 *   sync('./ontology');            // AXIOTH_DSN holds the connection string from Settings → Connect
 *
 * It uploads new and changed files, removes the ones that are gone, keeps a version when something changed
 * and reports the sync. It never throws and never blocks start-up: without AXIOTH_DSN it does nothing, and a
 * failure is logged and returned as {error}. Returns a promise of the push result.
 */
export async function sync(dir = '.', { dsn = globalThis.process?.env?.AXIOTH_DSN, as, log = () => {}, warn = (m) => console.warn(m) }: { dsn?: string; as?: string; log?: Log; warn?: Log } = {}) {
  if (!dsn) return { skipped: 'AXIOTH_DSN is not set' };
  const at = parseDsn(dsn);
  if (!at) {
    warn('axioth: AXIOTH_DSN is not a connection string; nothing was synced.');
    return { error: 'bad_dsn' };
  }
  const ws = new Workspace({ token: at.token, url: at.url });
  const report: SyncClient = { kind: 'sdk', client: 'node ' + (globalThis.process?.versions?.node ?? '') };
  try {
    const commit = await gitCommit(dir).catch(() => null);
    return await ws.push(at.project, dir, { as, prune: true, commit, report, log });
  } catch {
    warn('axioth: sync failed. The service is not affected.');
    return { error: 'sync_failed' };
  }
}
