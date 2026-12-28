// 기억된 브라우저의 시험이 함께 쓰는 것: 브라우저 노릇(출처를 붙이는 fetch, 저장소)과 서버, 사이에 낀 프로그램.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, type ServerOptions, type ServerEvent } from '../../src/commands/serve.mjs';
import type { PairRecord, PairSession } from '@axioth/core/pairing';
import { sandbox } from './loads.mjs';

/** 이 시험 동안 쓸 설정 폴더. */
export function configFolder(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-remember-')), before = process.env.AXIOTH_CONFIG_DIR;
  process.env.AXIOTH_CONFIG_DIR = dir;
  t.after(() => { if (before === undefined) delete process.env.AXIOTH_CONFIG_DIR; else process.env.AXIOTH_CONFIG_DIR = before; rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

export const NO_CLI = { codex: '/nonexistent/axioth-test/codex', 'claude-code': '/nonexistent/axioth-test/claude' };

/** axioth serve 하나. 짝짓기의 알림은 events에, 기록은 logs에 모인다. */
export async function serve(t: import('node:test').TestContext, { llm = { echo: true }, origins, port = 0, ...options }: Omit<ServerOptions, 'desktop' | 'root'> = {}) {
  const { project } = sandbox(t), events: ServerEvent[] = [], logs: string[] = [];
  const s = await startServer({ root: project, port, origins, notify: (e) => events.push(e), log: (line) => logs.push(line), llm: llm && { commands: NO_CLI, ...llm }, ...options });
  let open = true;
  const close = async () => { if (open) { open = false; await s.close(); } };
  t.after(close);
  return { ...s, close, events, logs, code: () => {
    const event = events.findLast((e) => e.type === 'code');
    if (event?.type !== 'code') throw new Error('Missing pairing code');
    return event.code;
  } };
}

/** 머리를 마음대로 줄 수 있는 요청 하나. */
export interface Reply { status: number, json: Record<string, unknown> | null, text: string }
export const send = (port: number, method: string, path: string, { headers = {}, body }: { headers?: import('node:http').OutgoingHttpHeaders, body?: string } = {}) => new Promise<Reply>((resolve, reject) => {
  const req = httpRequest({ agent: false, host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => { if (res.statusCode === undefined) return reject(new Error('Missing status'));
      let json: Reply['json'] = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json, text }); });
  });
  req.on('error', reject);
  req.end(body);
});

/** 브라우저 하나: 제 출처를 붙여 보내고, 저장소가 하나 있다(구조 복제로 넣고 뺀다. IndexedDB와 같다). */
export function browser(origin: string, userAgent = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/160.0.0.0 Safari/537.36') {
  const kept = new Map<string, PairRecord>();
  const sent: (Omit<Reply, 'text'> & { port: number, path: string, body: Record<string, unknown> | null })[] = [];
  const store = {
    get: async (name: string) => structuredClone(kept.get(name)),
    put: async (name: string, record: PairRecord) => { kept.set(name, structuredClone(record)); },
    remove: async (name: string) => { kept.delete(name); },
  };
  const fetch: typeof globalThis.fetch = async (url, init = {}) => {
    if (init.body != null && typeof init.body !== 'string') throw new TypeError('Expected text');
    const u = new URL(typeof url === 'string' || url instanceof URL ? url : url.url), headers = Object.fromEntries(new Headers(init.headers ?? {}));
    delete headers['content-type'];
    const r = await send(Number(u.port), init.method ?? 'GET', u.pathname, { headers: { ...headers, origin, 'user-agent': userAgent }, body: init.body ?? undefined });
    sent.push({ port: Number(u.port), path: u.pathname, body: init.body ? JSON.parse(init.body) : null, status: r.status, json: r.json });
    return Object.assign(new Response(null, { status: r.status }), { json: async () => r.json });
  };
  return { origin, kept, sent, options: { origin, fetch, store } };
}

/** 프로그램인 척하는 서버. answer가 답을 정한다: (경로, 본문) → { status, json }. */
export async function impostor(t: import('node:test').TestContext,
  answer: (path: string, body: unknown, req: import('node:http').IncomingMessage) => { status: number, json: unknown } | Promise<{ status: number, json: unknown }>, port = 0) {
  const got: { path: string, body: unknown, authorization?: string }[] = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    if (!req.url) throw new Error("Missing request URL");
    const path = req.url, body: unknown = text ? JSON.parse(text) : null;
    const cors = { 'access-control-allow-origin': req.headers.origin ?? '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-private-network': 'true' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return; }
    got.push({ path, body, authorization: req.headers.authorization });
    const { status, json } = await answer(path, body, req);
    res.writeHead(status, { 'content-type': 'application/json', ...cors }).end(JSON.stringify(json));
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const close = () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
  t.after(close);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return { port: address.port, got, close };
}

export const SCHEMA = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false };
/** AI 한 번(가짜 echo). */
export const ask = (session: Pick<PairSession, 'fetch'>, extra: Record<string, unknown> = {}) => session.fetch('/v1/llm/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ driver: 'echo', system: 's', user: 'PROMPT-TEXT', schema: SCHEMA, ...extra }) });
