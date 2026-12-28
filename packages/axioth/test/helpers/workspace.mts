// 시험용 Workspace: axioth publish와 push가 쓰는 파일 API만 흉내 낸다. 메모리에만 있고 이 컴퓨터에서만 닿는다.
// 클라이언트에게 가장 나쁜 경우를 만든다: 요청이 어디에서든 멈출 수 있고(fail), 두 요청이 파일마다 엇갈릴 수 있고(interleave), 지우기를 먼저 할 수도 있다(removeFirst).
// 진짜 서버가 이렇게 한다는 뜻이 아니다. CLI는 서버가 어떻게 바꾸든 목록을 확인해서 맞춰야 한다.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

export const TOKEN = 'axw_' + 'a'.repeat(64);
export const PROJECT = '00000000-0000-4000-8000-0000000000aa';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * @param {import('node:test').TestContext | null} t
 * @param {{ snapshotKind?: boolean, connection?: string | null, name?: string, texts?: boolean }} [options] snapshotKind: 파일 종류 snapshot을 아는 서버인가. texts: 적재할 파일의 본문을 주는 서버인가(?for=load)
 */
export async function fakeWorkspace(t, { snapshotKind = true, connection = null, name = '도서관', texts = true } = {}) {
  const files = new Map(); // 경로 → { text, kind, origin }
  const state = { files, requests: [], versions: [], connection, snapshotKind, texts, answer: null, fail: null, interleave: false, removeFirst: false };
  const put = (path, text, kind, origin = 'source') => files.set(path, { text, kind: kind === 'snapshot' && !state.snapshotKind ? 'json' : kind ?? 'other', origin });
  const list = () => [...files].map(([path, f]) => ({ path, kind: f.kind, sha256: sha256(f.text), size: Buffer.byteLength(f.text), updated_at: 1, origin: f.origin })).sort((a, b) => (a.path < b.path ? -1 : 1));
  const server = createServer(async (req, res) => {
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const path = new URL(req.url, 'http://x').pathname.replace('/api/v1', '');
    const entry = { method: req.method, path, body, length: text.length, bytes: Buffer.byteLength(text) };
    state.requests.push(entry);
    const answer = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.headers.authorization !== 'Bearer ' + TOKEN) return answer(401, { error: 'unauthorized' });
    if (path === '/projects') return answer(200, { projects: [{ id: PROJECT, name }] });
    const of = path.match(/^\/projects\/([^/]+)\/(\w+)$/);
    if (of?.[1] !== PROJECT) return answer(404, { error: 'missing' });
    // fail(entry): 'refuse'(받지 않음), 'drop'(끊김), { after }(그만큼 바꾸고 500), { after, drop }(그만큼 바꾸고 끊김)
    const how = state.fail?.(entry);
    if (how === 'drop') return req.socket.destroy();
    if (how?.status) return answer(how.status, { error: how.error });
    if (of[2] === 'syncs' && req.method === 'GET') return answer(200, { connection: state.connection ? { kind: state.connection } : null, syncs: [] });
    if (of[2] === 'syncs') return answer(201, { at: 1 });
    if (of[2] === 'versions') { state.versions.push({ note: body.note, files: list() }); return answer(201, { number: state.versions.length }); }
    // answer(res): 이 서버가 줄 답을 시험이 직접 쓴다(다른 주소로 넘기기, 이상한 목록).
    if (req.method === 'GET' && state.answer) return state.answer(res);
    if (req.method === 'GET' && state.texts && new URL(req.url, 'http://x').searchParams.get('for') === 'load') {
      const taken = list().filter((f) => ['ontology', 'alignment', 'vendor', 'rules', 'mapping'].includes(f.kind));
      return answer(200, { for: 'load', files: taken.map(({ path, kind, sha256, size }) => ({ path, kind, sha256, size, text: files.get(path).text })) });
    }
    if (req.method === 'GET') return answer(200, { files: list() });
    if (state.connection === 'repo') return answer(409, { error: 'repoConnected' });
    if (text.length > 4 * 1024 * 1024) return answer(413, { error: 'tooLarge' });
    let left = how?.after ?? Infinity;
    const puts = (body.files ?? []).map((f) => () => put(f.path, f.text, f.kind)), removes = (body.remove ?? []).filter((p) => files.get(p)?.origin === 'source').map((p) => () => files.delete(p));
    const steps = state.removeFirst ? [...removes, ...puts] : [...puts, ...removes];
    for (const step of steps) { if (state.interleave) await new Promise((done) => setTimeout(done, Math.random() * 3)); if (left-- <= 0) return how.drop ? req.socket.destroy() : answer(500, { error: 'error' }); step(); }
    answer(200, { files: list() });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const close = () => new Promise((done) => { server.close(done); server.closeAllConnections(); });
  t?.after(close);
  return Object.assign(state, { url: `http://127.0.0.1:${server.address().port}`, put, list, close, writes: () => state.requests.filter((r) => r.method !== 'GET') });
}
