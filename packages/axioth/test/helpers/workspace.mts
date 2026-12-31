import { kindOf } from '@axioth/core/file-kinds';
// 시험용 Workspace: axioth publish와 push가 쓰는 파일 API만 흉내 낸다. 메모리에만 있고 이 컴퓨터에서만 닿는다.
// 클라이언트에게 가장 나쁜 경우를 만든다: 요청이 어디에서든 멈출 수 있고(fail), 두 요청이 파일마다 엇갈릴 수 있고(interleave), 지우기를 먼저 할 수도 있다(removeFirst).
// 진짜 서버가 이렇게 한다는 뜻이 아니다. CLI는 서버가 어떻게 바꾸든 목록을 확인해서 맞춰야 한다.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

export const TOKEN = 'axw_' + 'a'.repeat(64);
export const PROJECT = '00000000-0000-4000-8000-0000000000aa';
type WorkspaceBody = import('../../src/workspace/sdk.mjs').FileChanges & { note?: string };
export type WorkspaceRequest = { path: string, length: number, bytes: number } & (
  | { method: 'PUT', body: WorkspaceBody & { files: NonNullable<WorkspaceBody['files']> } }
  | { method: 'GET' | 'POST' | 'DELETE', body?: WorkspaceBody }
);
type Failure = 'drop' | 'refuse' | { status?: number, error?: string, after?: number, drop?: boolean };
interface WorkspaceOptions { snapshotKind?: boolean, connection?: string | null, name?: string, texts?: boolean }
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * @param {import('node:test').TestContext | null} t
 * @param {{ snapshotKind?: boolean, connection?: string | null, name?: string, texts?: boolean }} [options] snapshotKind: 파일 종류 snapshot을 아는 서버인가. texts: 적재할 파일의 본문을 주는 서버인가(?for=load)
 */
export async function fakeWorkspace(t: import('node:test').TestContext | null, { snapshotKind = true, connection = null, name = '도서관', texts = true }: WorkspaceOptions = {}) {
  const files = new Map<string, { text: string, kind: string, origin: string }>(); // 경로 → { text, kind, origin }
  const state: {
    files: typeof files, requests: WorkspaceRequest[], versions: { note?: string, files: ReturnType<typeof list> }[],
    connection: string | null, snapshotKind: boolean, texts: boolean, interleave: boolean, removeFirst: boolean,
    answer: ((res: import('node:http').ServerResponse) => void) | null,
    fail: ((entry: WorkspaceRequest) => Failure | null | undefined) | null
  } = { files, requests: [], versions: [], connection, snapshotKind, texts, answer: null, fail: null, interleave: false, removeFirst: false };
  const put = (path: string, text: string, kind?: string, origin = 'source') => files.set(path, { text, kind: kind === 'snapshot' && !state.snapshotKind ? 'json' : kind ?? 'other', origin });
  const list = () => [...files].map(([path, f]) => ({ path, kind: f.kind, sha256: sha256(f.text), size: Buffer.byteLength(f.text), updated_at: 1, origin: f.origin })).sort((a, b) => (a.path < b.path ? -1 : 1));
  const server = createServer(async (req, res) => {
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) text += chunk;
    if (!req.url || !req.method) throw new Error("Missing request line");
    const path = new URL(req.url, 'http://x').pathname.replace('/api/v1', '');
    const info = { path, length: text.length, bytes: Buffer.byteLength(text) };
    const method = req.method;
    if (method !== 'GET' && method !== 'PUT' && method !== 'POST' && method !== 'DELETE') throw new Error('Unexpected method');
    const entry: WorkspaceRequest = method === 'PUT'
      ? { method, ...info, body: JSON.parse(text) }
      : { method, ...info, body: text ? JSON.parse(text) : undefined };
    const { body } = entry;
    state.requests.push(entry);
    const answer = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.headers.authorization !== 'Bearer ' + TOKEN) return answer(401, { error: 'unauthorized' });
    if (path === '/projects') return answer(200, { projects: [{ id: PROJECT, name }] });
    const of = path.match(/^\/projects\/([^/]+)\/(\w+)$/);
    if (of?.[1] !== PROJECT) return answer(404, { error: 'missing' });
    // fail(entry): 'refuse'(받지 않음), 'drop'(끊김), { after }(그만큼 바꾸고 500), { after, drop }(그만큼 바꾸고 끊김)
    const failure = state.fail?.(entry);
    const how = failure === 'refuse' ? undefined : failure;
    if (how === 'drop') return req.socket.destroy();
    if (how?.status) return answer(how.status, { error: how.error });
    if (of[2] === 'syncs' && req.method === 'GET') return answer(200, { connection: state.connection ? { kind: state.connection } : null, syncs: [] });
    if (of[2] === 'syncs') return answer(201, { at: 1 });
    if (of[2] === 'versions') { state.versions.push({ note: body?.note, files: list() }); return answer(201, { number: state.versions.length }); }
    // answer(res): 이 서버가 줄 답을 시험이 직접 쓴다(다른 주소로 넘기기, 이상한 목록).
    if (req.method === 'GET' && state.answer) return state.answer(res);
    if (req.method === 'GET' && state.texts && new URL(req.url, 'http://x').searchParams.get('for') === 'load') {
      const taken = list().filter((f) => ['ontology', 'alignment', 'vendor', 'rules', 'mapping'].includes(f.kind));
      return answer(200, { for: 'load', files: taken.map(({ path, kind, sha256, size }) => ({ path, kind, sha256, size, text: files.get(path)?.text })) });
    }
    if (req.method === 'GET') return answer(200, { localOnly: true, files: list() });
    if (state.connection === 'repo') return answer(409, { error: 'repoConnected' });
    if (text.length > 4 * 1024 * 1024) return answer(413, { error: 'tooLarge' });
    if (!body) throw new Error("Missing body");
    let left = how?.after ?? Infinity;
    const puts = (body.files ?? []).map((f) => () => put(f.path, f.text, f.kind ?? kindOf(f.path, f.text))), removes = (body.remove ?? []).filter((p) => files.get(p)?.origin === 'source').map((p) => () => files.delete(p));
    const steps = state.removeFirst ? [...removes, ...puts] : [...puts, ...removes];
    for (const step of steps) { if (state.interleave) await new Promise((done) => setTimeout(done, Math.random() * 3)); if (left-- <= 0) return how?.drop ? req.socket.destroy() : answer(500, { error: 'error' }); step(); }
    answer(200, { files: list() });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const close = () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  t?.after(close);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return Object.assign(state, { url: `http://127.0.0.1:${address.port}`, put, list, close, writes: () => state.requests.filter((r) => r.method !== 'GET') });
}
