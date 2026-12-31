import type { Term } from '@axioth/core/inference';
import type { Desktop, Gate, Session } from './security.mjs';
import type { GraphHost } from './graph-host.mjs';
import type { ReadOnlySession } from '../db/session.mjs';
import type { createLlm } from './llm/runner.mjs';

export interface AppOptions {
  desktop?: Desktop;
  port: number;
  version?: string;
  gate: Gate;
  graph?: GraphHost;
  dir: string;
  root?: string;
  project?: string;
  db?: string;
  llm?: ReturnType<typeof createLlm> | null;
  mcp?: { token(): Promise<string | null>; handle(message: unknown): unknown } | null;
  log?: (line: string) => void;
}
type Handler<T> = (input: Record<string, unknown>, url: URL, context: {
  session: Session; origin: string; signal: AbortSignal;
}) => T | Promise<T>;
type Route = { scope: string } & (
  | { raw: true; run: Handler<{ status: number; body: unknown }> }
  | { raw?: false; run: Handler<unknown> }
);

// axioth serve의 HTTP 처리기. 웹 표준 Request를 받아 Response를 돌려주는 함수 하나다(소켓 없이도 부를 수 있다).
// 승인된 출처에서 지표 확정과 참조 등록만 별도 권한으로 쓴다. 적재를 시작하거나 지우는 주소는 없다.
// LLM 실행(/v1/llm)은 serve를 --llm으로 띄웠을 때만 있다. 꺼져 있으면 그 주소들은 없는 주소다(404).
//
//   POST /v1/pair            짝짓기를 청한다 { scopes, client, version? } → 202 { request, server, salt, version, … }. 코드는 터미널에만 뜬다
//   POST /v1/pair/token      사람이 입력한 코드로 만든 증명을 낸다 { request, proof } → 200 { token, scopes, expiresAt, proof } | 403 코드가 틀림
//   POST /v1/pair/revoke     토큰을 버린다
//   POST /v1/remember        기억된 브라우저가 다시 연결을 청한다 { memory, client, version } → 200 { request, server, version, proof }
//   POST /v1/remember/token  페이지의 서명을 낸다 { request, proof } → 200 { token, scopes, expiresAt, proof }
//   POST /v1/remember/forget 이 토큰이 기댄 기억을 지운다
//   GET  /v1/status          무엇이 떠 있는가. 토큰이 없으면 이름과 버전만
//   GET  /v1/loads           적재본 목록                                  graph:read
//   POST /v1/query           읽기 전용 SPARQL { query, scope?, limit? }   graph:read
//   POST /v1/explain         사실 하나의 근거 { s, p, o }                 graph:read
//   GET  /v1/model           클래스와 속성의 요약, 클래스별 객체 수        graph:read
//   GET  /v1/db/schema       테이블, 열, 키, 주석                          db:schema
//   POST /v1/db/sample       표본 행 { table, rows?, mask? }              db:sample
//   POST /mcp                MCP(에이전트용). 브라우저의 길이 아니다: 출처가 붙은 요청은 받지 않고, 설정 폴더의 로컬 토큰을 Bearer로 받는다
//   GET  /v1/llm             쓸 수 있는 드라이버와 상태, 한도             llm:run
//   POST /v1/llm/run         글 하나를 내 AI에 보내 JSON 하나를 받는다 { driver, model?, system, user, schema, maxTokens?, timeoutMs?, id? }   llm:run
//   POST /v1/llm/cancel      이 토큰이 시작한 실행을 끊는다 { id? }       llm:run
import { LIMITS as DDL_LIMITS, SAMPLE, schemaDdl, schemaProblems } from '@axioth/core/db-schema';
import { safeIri } from '@axioth/core/inference';
import { checkQuery } from '@axioth/core/sparql-read';
import { resolveConnection, scrub } from '../db/connections.mjs';
import { readSample, readSchema } from '../db/schema.mjs';
import { openReadOnly } from '../db/session.mjs';
import { listLoads, readCurrent } from '../loads.mjs';
import { NoHierarchy, NoLoad, Timeout, describe } from './graph-host.mjs';
import { metricService } from '../metrics/service.mjs';
import { bearerMatches } from '../mcp/token.mjs';
import { withoutPaths } from '../outward.mjs';
import { REMEMBER_VERSION } from '@axioth/core/pairing';
import { loadHelper } from './load-helper.mjs';
import { databaseVault } from './db-vault.mjs';
import { databaseReads } from './db-read.mjs';
import { dbHelper, dbPlatform } from './db-helper.mjs';
import { hostAllowed } from './security.mjs';

/** 질의 결과의 행 수: 기본값과 상한. 요청 본문의 크기 상한(바이트). */
export const ROWS = { default: 1000, max: 10_000 };
export const MAX_BODY = 256 * 1024;
const FORMS = ['SELECT', 'ASK', 'CONSTRUCT', 'DESCRIBE'];
/** 표본 응답의 크기 상한(바이트)과, 한 번에 열어 둘 수 있는 DB 세션의 수. */
export const MAX_SAMPLE_BYTES = 2 * 1024 * 1024;
export const DB_SESSIONS = 2;
/** 기록에 남길 출처: 허용 목록에 없는 것은 바깥에서 온 글이므로, 인쇄할 수 있는 ASCII만 길이를 잘라 남긴다(터미널 제어 문자를 찍지 않는다). */
export const printable = (text: unknown) => String(text).replace(/[^\x20-\x7e]/g, '?').slice(0, 100);
// 용어는 질의 글에 들어간다: 자료형은 IRI여야 하고, 언어 표시는 정해진 꼴이어야 한다.
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';
const TERM = (t: unknown): t is Term => record(t) && (t.type === 'uri' || t.type === 'literal') && typeof t.value === 'string' && t.value.length <= 10_000
  && (t.type !== 'uri' || safeIri(t.value)) && (t.datatype === undefined || (typeof t.datatype === 'string' && safeIri(t.datatype) && t.datatype.length <= 2_000)) && (t['xml:lang'] === undefined || /^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/.test(String(t['xml:lang'])));

/**
 * @param {{ port: number, version: string, gate: ReturnType<typeof import('./security.mjs').gatekeeper>, graph: ReturnType<typeof import('./graph-host.mjs').graphHost>,
 *   dir: string, root: string, project: string, db: string | undefined, llm?: ReturnType<typeof import('./llm/runner.mjs').createLlm>, log?: (line: string) => void }} context
 *   dir: 적재본 보관 폴더. root: 프로젝트 폴더(오류 글에서 뗄 경로). project: 프로젝트 폴더의 이름. db: 프로젝트 설정의 연결 이름. 없으면 DB를 열지 않는다. llm: LLM 실행. 없으면 그 주소들이 없다.
 *   mcp: { token, handle } 지금 통하는 로컬 토큰을 알려 주는 함수와 MCP 메시지 처리기. 없으면 /mcp를 열지 않는다.
 * @returns {(request: Request) => Promise<Response>}
 */
export function createApp({ desktop, port, version, gate, graph, dir, root, project, db, llm, mcp = null, log = () => {} }: AppOptions) {
  // An AI-only WSL process must not intercept a Windows app launch. Its
  // configuration and encrypted connections belong to a different home.
  const vault = desktop?.vault ?? databaseVault();
  const helper = (!desktop || desktop.database) && dbHelper({ gate, port, db, vault });
  const loader = helper && loadHelper({ gate, port, db, vault });
  const autoDiscover = Boolean(desktop || !llm || db);
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers } });

  async function body(request: Request): Promise<Record<string, unknown>>;
  async function body(request: Request, allowAll: true): Promise<unknown>;
  async function body(request: Request, allowAll = false): Promise<unknown> {
    if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) throw { status: 415, error: 'json' };
    const text = await request.text();
    if (Buffer.byteLength(text) > MAX_BODY) throw { status: 413, error: 'too_large' };
    try { const v: unknown = JSON.parse(text); if (!allowAll && (!v || typeof v !== 'object' || Array.isArray(v))) throw 0; return v; } catch { throw { status: 400, error: 'json' }; }
  }

  // 전체 읽기는 마지막 청크 또는 취소까지 같은 세션을 점유한다. 오류에는 주소도 비밀번호도 싣지 않는다.
  // 도우미가 승인한 연결은 토큰에 고정한다. 기존 코드로 짝지은 세션은 프로젝트 설정(.axioth/project.json의 db)만 쓴다.
  // 어느 쪽도 연결을 찾지 못하면 환경 변수나 다른 저장 연결을 대신 쓰지 않는다.
  let dbSessions = 0;
  const reads = databaseReads(MAX_SAMPLE_BYTES, () => {
    if (dbSessions >= DB_SESSIONS) throw { status: 429, error: 'db_busy' };
    dbSessions++;
    return () => { dbSessions--; };
  });
  async function withDb<T>(approval: Session["database"], work: (session: ReadOnlySession) => Promise<T>) {
    if (!db && !approval) throw { status: 409, error: 'no_db', detail: '프로젝트 폴더에서 axioth db add <이름>을 실행하고 axioth serve를 다시 띄우세요. 연결이 이미 있으면 프로젝트 설정(.axioth/project.json)의 db에 그 이름을 적으세요.' };
    // 페이지가 사용자의 DB 연결 자리를 다 쓰지 못하게, 한 번에 여는 세션의 수를 묶는다.
    if (dbSessions >= DB_SESSIONS) throw { status: 429, error: 'db_busy', detail: `DB 요청은 한 번에 ${DB_SESSIONS}개까지 받습니다. 앞의 요청이 끝난 뒤 다시 청하세요.` };
    dbSessions++;
    try {
      let conn;
      try { conn = approval?.conn ?? await resolveConnection(db); } catch { throw { status: 409, error: 'no_db', detail: `프로젝트 설정의 db가 가리키는 연결을 찾지 못했습니다. axioth db list로 확인하세요.` }; }
      let session;
      try { session = await openReadOnly(conn); } catch { throw { status: 502, error: 'db_unreachable' }; }
      try { return await work(session); } catch (e) {
        if (record(e) && e.status) throw e;
        const code = record(e) ? e.code : undefined;
        throw { status: code === '57014' ? 504 : 400, error: code === '57014' ? 'timeout' : 'db', detail: approval ? 'DB 요청을 확인하세요.' : scrub(String(record(e) ? e.message : undefined).split('\n')[0], conn.password) };
      } finally { await session.close(); }
    } finally { dbSessions--; }
  }

  const metrics = metricService(dir, graph!);
  const routes: Record<string, Route> = {
    ...Object.fromEntries(['start', 'status', 'cancel'].map((action): [string, Route] => [
      (action === 'status' ? 'GET' : 'POST') + ' /v1/load/' + action, {
        scope: 'load:run', run: (input, _url, { session }) => session.localLoad!.run!(action, input),
      },
    ])),
    'GET /v1/metrics': { scope: 'graph:read', run: () => metrics('list') },
    ...Object.fromEntries(['definition', 'preview', 'calculate', 'explain', 'check', 'confirm', 'reference'].map((action): [string, Route] => [
      'POST /v1/metrics/' + action, {
        scope: 'graph:read',
        run(input, _url, { session }) {
          if (['confirm', 'reference'].includes(action) && !session.scopes.includes('metrics:write')) {
            throw { status: 403, error: 'scope', needs: 'metrics:write' };
          }
          return metrics(action, input);
        },
      },
    ])),
    'GET /v1/loads': { scope: 'graph:read', async run(_input, _url, { session }) {
      if (session.localLoad) {
        const load = await session.localLoad.graph!.current();
        return { current: load.id, previous: null, loads: [load] };
      }
      const pointer = await readCurrent(dir);
      return { current: pointer?.id ?? null, previous: pointer?.previous ?? null, loads: (await listLoads(dir)).reverse().map(describe) };
    } },
    'POST /v1/query': { scope: 'graph:read', async run(input, _url, { session }) {
      const scope = input.scope ?? 'all';
      if (typeof scope !== 'string' || !['all', 'asserted', 'hierarchy'].includes(scope)) throw { status: 400, error: 'scope' };
      const limit = input.limit ?? ROWS.default;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > ROWS.max) throw { status: 400, error: 'limit', max: ROWS.max };
      if (typeof input.query !== 'string') throw { status: 400, error: 'query', reason: 'empty' };
      // 읽는 질의만: 바꾸는 질의와 바깥을 읽는 질의(SERVICE, FROM)는 저장소에 가기 전에 거른다. 저장소도 따로 막는다(GraphStore의 약속).
      const refused = checkQuery(input.query, { forms: FORMS, maxLength: 100_000 });
      if (refused) throw { status: 400, error: 'query', reason: refused };
      const { result, load } = await (session.localLoad?.graph ?? graph!).ask('query', { sparql: input.query, scope, limit });
      return { ...result, scope, load };
    } },
    'POST /v1/explain': { scope: 'graph:read', async run(input, _url, { session }) {
      if (!TERM(input.s) || !TERM(input.p) || !TERM(input.o) || input.s.type !== 'uri' || input.p.type !== 'uri') throw { status: 400, error: 'triple', detail: '주어와 술어는 IRI, 목적어는 IRI나 리터럴입니다(빈 노드는 물을 수 없습니다).' };
      const { result, load } = await (session.localLoad?.graph ?? graph!).ask('explain', { triple: { s: input.s, p: input.p, o: input.o } });
      return { ...result, load };
    } },
    'GET /v1/model': { scope: 'graph:read', async run(_input, _url, { session }) {
      const { result, load } = await (session.localLoad?.graph ?? graph!).ask('model');
      return { ...result, load };
    } },
    'GET /v1/db/schema': { scope: 'db:schema', run: (_input, url, { session: auth }) => withDb(auth.database, async (session) => {
      const schema = await readSchema(session, { schemas: url.searchParams.getAll('schema'), tables: url.searchParams.getAll('table') });
      if (auth.database) schema.database = session.adapter?.label ?? 'PostgreSQL';
      const ddl = schemaDdl(schema);
      // 표 구조 화면이 받는 한도를 넘는지도 함께 알려 준다. 넘으면 페이지가 스키마나 테이블을 고르게 한다.
      return { schema, ddl, problems: schemaProblems(schema, ddl), limits: DDL_LIMITS };
    }) },
    'POST /v1/db/read': { scope: 'db:read', run: (input, _url, { session, signal }) => reads(session, input, signal) },
    'POST /v1/db/sample': { scope: 'db:sample', run: (input, _url, { session: auth }) => withDb(auth.database, async (session) => {
      const rows = input.rows ?? SAMPLE.rows;
      if (typeof input.table !== 'string' || !input.table || input.table.length > 200) throw { status: 400, error: 'table' };
      if (typeof rows !== 'number' || !Number.isInteger(rows) || rows < 1 || rows > SAMPLE.max) throw { status: 400, error: 'rows', max: SAMPLE.max };
      const mask = input.mask ?? [];
      if (!Array.isArray(mask) || mask.some((m) => typeof m !== 'string')) throw { status: 400, error: 'mask' };
      const columns = input.columns;
      if (columns !== undefined && (!Array.isArray(columns) || !columns.length || new Set(columns).size !== columns.length ||
          columns.some(c => typeof c !== 'string' || !c))) throw { status: 400, error: 'columns' };
      const s = await readSample(session, input.table, { rows, mask, select: columns, probe: !!columns });
      let i: number;
      const all = s.rows.map((r) => (i = 0, s.columns.map((c) => (c.hidden ? null : r[i++]))));
      // 응답의 크기를 묶는다: 넘치면 들어가는 행까지만 싣고 잘렸다고 알린다.
      const kept = [];
      let bytes = 0;
      for (const row of all.slice(0, rows)) { bytes += Buffer.byteLength(JSON.stringify(row)) + 1; if (bytes > MAX_SAMPLE_BYTES) break; kept.push(row); }
      return { table: `${s.schema}.${s.name}`, asOf: s.asOf, columns: s.columns.map(({ name, type, hidden }) => ({ name, type, ...(hidden ? { hidden } : {}) })),
        rows: kept, ...((columns || kept.length < all.length) && { truncated: kept.length < all.length }),
        ...(bytes > MAX_SAMPLE_BYTES && { maxBytes: MAX_SAMPLE_BYTES }) };
    }) },
    // LLM 실행. 켜지 않았으면 표에 넣지 않는다: 토큰이 있든 없든 없는 주소(404)다.
    // 그래프와 이어지지 않는다: 이 세 주소는 graph도 withDb도 부르지 않고, 답은 { status, body }로 runner가 정한다(raw).
    ...(llm ? {
      'GET /v1/llm': { scope: 'llm:run', run: (_input, _url, { origin }) => llm.describe({ origin }) },
      ...Object.fromEntries(['', '/status', '/cancel'].map((action): [string, Route] => ['POST /v1/llm/login' + action, {
        scope: 'llm:run', raw: true, run: (input, _url, { session }) => llm.login(session, action, input),
      }])),
      'POST /v1/llm/run': { scope: 'llm:run', raw: true, run: (input, _url, { session, signal, origin }) => llm.run(session, input, { signal, origin }) },
      'POST /v1/llm/cancel': { scope: 'llm:run', raw: true, run: (input, _url, { session }) => llm.cancel(session, input) },
    } : {}),
  };

  return async function handle(request: Request) {
    const started = Date.now();
    const url = new URL(request.url);
    const origin = request.headers.get('origin');
    let status = 500;
    const done = (response: Response) => { status = response.status; return response; };
    // 기록에는 주소의 경로까지만 남긴다. 질의 글, 토큰, 본문, 행 값은 남기지 않는다.
    const finish = () => log(`${new Date().toISOString()} ${request.method} ${printable(url.pathname)} ${status} ${origin === null ? '-' : gate.originAllowed(origin) ? origin : printable(origin)} ${Date.now() - started}ms`);
    try {
      // 1. Host: 우리가 연 주소로 온 요청만.
      if (!hostAllowed(request.headers.get('host') ?? '', port)) return done(json(421, { error: 'host' }));
      // /mcp는 에이전트의 길이다. 브라우저에서는 부를 수 없게 한다: 출처가 붙은 요청은 허용 목록에 있어도 받지 않고(CORS 머리도, 사전 요청의 허락도 없다),
      // 페이지에서 나온 요청에 브라우저가 붙이는 Sec-Fetch-Site(cross-site, same-site, same-origin)가 있어도 받지 않는다.
      // (Sec-Fetch-Mode는 보지 않는다: Node의 fetch도 붙이므로 에이전트의 요청과 가려낼 수 없다.)
      // 그 다음에 로컬 토큰을 본다. 짝짓기로 받은 브라우저 토큰은 여기서 통하지 않는다.
      if (loader && url.pathname === '/load-helper') return done(await loader(request));
      if (helper && url.pathname === '/db-helper') return done(await helper(request));
      if (desktop?.vault && (!origin || !gate.originAllowed(origin))) return done(json(403, { error: 'origin' }));
      if (desktop?.vault && !/^\/v1\/(status|loads|model|query|explain|db\/(schema|sample|read)|load\/(start|status|cancel)|pair\/revoke)$/.test(url.pathname)) {
        return done(json(404, { error: 'not_found' }));
      }
      if (url.pathname === '/mcp') {
        const site = request.headers.get('sec-fetch-site');
        if (origin !== null || request.method === 'OPTIONS' || (site !== null && site !== 'none')) return done(json(403, { error: 'origin' }));
        if (!mcp) return done(json(404, { error: 'not_found' }));
        if (!bearerMatches(request.headers.get('authorization'), await mcp.token())) return done(json(401, { error: 'token' }, { 'www-authenticate': 'Bearer' }));
        if (request.method !== 'POST') return done(json(405, { error: 'method' }, { allow: 'POST' }));
        let message;
        try { message = await body(request, true); } catch (e) { return done(json(record(e) && typeof e.status === 'number' ? e.status : 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })); }
        const answer = await mcp.handle(message);
        // 알림에는 답이 없다.
        return done(answer === null ? new Response(null, { status: 202 }) : json(200, answer));
      }
      // 2. Origin: 허용 목록에 글자 그대로 있는 출처만. 출처가 없는 요청(브라우저가 아닌 것)은 CORS 머리 없이 받되, 토큰이 출처에 묶여 있어 읽을 수 있는 것이 없다.
      const known = origin !== null && gate.originAllowed(origin);
      if (origin !== null && !known) return done(json(403, { error: 'origin' }));
      const cors: Record<string, string> = known ? { 'access-control-allow-origin': origin, vary: 'Origin' } : { vary: 'Origin' };
      if (request.method === 'OPTIONS') {
        if (!known) return done(json(403, { error: 'origin' }));
        return done(new Response(null, { status: 204, headers: {
          ...cors, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': request.headers.get('access-control-request-headers')?.toLowerCase().split(/, */).includes('x-axioth-project') ? 'authorization, content-type, x-axioth-project' : 'authorization, content-type', 'access-control-max-age': '600',
          // 공개 사이트의 페이지가 이 컴퓨터의 주소를 부를 때 브라우저가 먼저 묻는다(Private Network Access).
          ...(request.headers.get('access-control-request-private-network') === 'true' ? { 'access-control-allow-private-network': 'true' } : {}),
        } }));
      }
      const reply = (s: number, b: unknown) => done(json(s, b, cors));
      try {
        const key = `${request.method} ${url.pathname}`;
        const session = origin === null ? null : await gate.live(origin, request.headers.get('authorization'));
        const job = session?.localLoad;
        const approval = job ?? session?.database;
        if (approval && request.headers.get('x-axioth-project') !== approval.projectId) return reply(403, { error: 'project' });
        if (key === 'GET /v1/status') {
          // remember: 이 프로그램이 llm:run 연결을 기억할 수 있다(--llm으로 띄웠을 때만).
          const base = { name: 'axioth', version, api: 1, ...(llm ? { remember: REMEMBER_VERSION } : {}) };
          if (!session && known && helper && (autoDiscover || url.searchParams.get('localLoad') === '1' || url.searchParams.get('dbPlatform') === dbPlatform)) {
            Object.assign(base, { localLoad: true, dbHelper: true, dbRead: true, drivers: ['postgres', 'mysql', 'sqlserver'], dbInline: true, loadInline: Boolean(desktop?.vault), dbBackground: Boolean(desktop?.background), dbDesktop: Boolean(desktop && !desktop.vault), dbPlatform: desktop?.vault ? 'docker' : dbPlatform });
          }
          if (known && desktop?.secret && desktop.until! >= Date.now()) Object.assign(base, { launch: desktop.client, cancelled: desktop.cancelled });
          if (!session) return reply(200, base);
          if (job) return reply(200, { ...base, project: job.projectId, scopes: session.scopes,
            expiresAt: new Date(session.expires).toISOString(), load: await job.graph?.current({ settings: true }) ?? null });
          // 코드 없이 다시 연결한 것에는 프로젝트와 적재본과 DB의 이름을 주지 않는다: 사람이 다시 승인한 것은 AI뿐이고, 전과 다른 프로젝트일 수 있다.
          if (desktop || session.reconnected || session.database) return reply(200, { ...base, llm: Boolean(llm), scopes: session.scopes, expiresAt: new Date(session.expires).toISOString() });
          // 기준 IRI와 추론 설정은 그래프를 읽도록 승인받은 연결에만 준다.
          const load = await graph!.current({ settings: session.scopes.includes('graph:read') }).catch((e) => (e instanceof NoLoad ? null : Promise.reject(e)));
          return reply(200, { ...base, project, load, db: db ?? null, llm: Boolean(llm), scopes: session.scopes, expiresAt: new Date(session.expires).toISOString() });
        }
        if (desktop?.cancelled) return reply(403, { error: 'cancelled' });
        if (key === 'POST /v1/pair' || key === 'POST /v1/pair/token') {
          if (!known) return reply(403, { error: 'origin' });
          const input = await body(request);
          const r = key === 'POST /v1/pair' ? await gate.request(origin, input, { userAgent: request.headers.get('user-agent') }) : await gate.redeem(origin, input);
          return reply(r.status, r.body);
        }
        if (key === 'POST /v1/pair/revoke') return reply(gate.revoke(origin, request.headers.get('authorization')) ? 200 : 401, {});
        if (key === 'POST /v1/remember' || key === 'POST /v1/remember/token') {
          if (!known) return reply(403, { error: 'origin' });
          const input = await body(request);
          const r = key === 'POST /v1/remember' ? await gate.startReconnect(origin, input) : await gate.finishReconnect(origin, input);
          return reply(r.status, r.body);
        }
        if (key === 'POST /v1/remember/forget') { const r = await gate.forget(origin, request.headers.get('authorization')); return reply(r.status, r.body); }
        const route = routes[key];
        if (!route) return reply(Object.keys(routes).some((k) => k.endsWith(' ' + url.pathname)) || ['/v1/status', '/v1/pair', '/v1/pair/token', '/v1/pair/revoke', '/v1/remember', '/v1/remember/token', '/v1/remember/forget'].includes(url.pathname) ? 405 : 404, { error: 'not_found' });
        // 3. 토큰: 이 출처에 내준, 아직 살아 있는 토큰. 4. 범위: 승인받은 것만.
        if (!session) return reply(401, { error: 'token' });
        if (job && route.scope === 'graph:read') {
          if (url.pathname.startsWith('/v1/metrics')) return reply(403, { error: 'scope' });
          if (!job.graph) return reply(409, { error: 'no_load' });
        }
        if (!session.scopes.includes(route.scope)) return reply(403, { error: 'scope', needs: route.scope });
        const input = request.method === 'POST' ? await body(request) : {};
        const context = { session, signal: request.signal, origin: origin! };
        if (route.raw) {
          const result = await route.run(input, url, context);
          return reply(result.status, result.body);
        }
        return reply(200, await route.run(input, url, context));
      } catch (e) {
        // 페이지로 나가는 오류는 모두 여기를 지난다: 글에서 이 컴퓨터의 경로를 뗀다.
        const outward = (text: string) => withoutPaths(text, root ? [root, dir] : [dir]);
        if (e instanceof Timeout) return reply(504, { error: 'timeout', detail: e.message });
        if (e instanceof NoHierarchy) return reply(409, { error: 'hierarchy', detail: outward(e.message) });
        if (e instanceof NoLoad) return reply(409, { error: 'no_load', detail: outward(e.message) });
        if (record(e) && typeof e.status === 'number' && e.status) { const { status: s, ...rest } = e; return reply(s, typeof rest.detail === 'string' ? { ...rest, detail: outward(rest.detail) } : rest); }
        // 질의가 틀렸거나 일꾼이 다시 뜨는 중이다. 오류 글은 첫 줄만, 값은 싣지 않는다.
        const text = outward(String(record(e) ? e.message ?? e : e).split('\n')[0]).slice(0, 300);
        return reply(/일꾼/.test(text) ? 503 : 400, { error: /일꾼/.test(text) ? 'restarting' : 'failed', detail: text });
      }
    } finally {
      finish();
    }
  };
}
