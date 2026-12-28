type SigningKey = import('node:crypto').webcrypto.JsonWebKey & { kid?: string };
export interface ChatgptSession {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  scopes: string[];
  expiresAt: number;
  models: string[];
  modelsAt: number;
  rejectedAt?: number;
}
export interface ChatgptAccount { clientId: string, subject: string, email: string | null }
export interface ChatgptState {
  hostId: string | null;
  accounts: ChatgptAccount[];
  session: ChatgptSession | null;
  pendingClient: string | null;
}
export interface ChatgptOptions {
  endpoints?: Partial<typeof CHATGPT_ENDPOINTS>;
  limits?: Partial<typeof AUTH_LIMITS>;
  fetch?: typeof fetch;
  now?: () => number;
  onLoose?: (message: string) => void;
}
interface TokenBody {
  error?: string | { code?: string };
  code?: string;
  access_token?: unknown;
  refresh_token?: unknown;
  id_token?: unknown;
  token_type?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}

// ChatGPT 로그인(Sign in with ChatGPT의 오픈소스 앱용 길). 로그인, 토큰의 보관과 갱신, 로그아웃(해지)을 맡는다. 모델을 부르는 일은 drivers/chatgpt.mjs가 한다.
// 근거: https://developers.openai.com/siwc/token-sharing-open-source (2026-12-24에 읽음)
//
//   미리 받아 둘 클라이언트 ID가 없다. 처음 로그인할 때 client_id=dynamic_agent_client로 시작하면, 그 사용자의 앱 등록이 만들어지고 발급된 ID가 콜백으로 온다.
//   다음 로그인부터는 발급된 ID를 다시 쓴다. 클라이언트 비밀값은 없다(PKCE).
//
// 토큰은 설정 폴더의 chatgpt.json(0600)에만 있다. 갱신할 때는 인증 서버로, 모델을 부를 때는 요청의 머리로만 나간다. 응답, 기록, 오류, 화면, 주소에는 싣지 않는다.
// 갱신 토큰은 한 번 쓰면 새것으로 바뀐다. 두 프로세스가 같은 것을 함께 쓰면 로그인이 풀리므로, 갱신과 파일을 고치는 일은 잠금 파일(chatgpt.lock)을 잡고 한다.
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { configDir, readJson, replaceSecret, tightenSecret, withLock } from '../../config.mjs';
import { LlmError, MODEL_NAME, readLimited } from './driver.mjs';

const FILE = 'chatgpt.json', LOCK = 'chatgpt.lock';
export const chatgptFile = () => join(configDir(), FILE);

/** 부르는 주소. 코드에 고정한다(auth.openai.com/.well-known/openid-configuration의 값과 같다). */
export const CHATGPT_ENDPOINTS = {
  authorize: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  revoke: 'https://auth.openai.com/api/accounts/oauth/revoke',
  jwks: 'https://auth.openai.com/.well-known/jwks.json',
  models: 'https://api.openai.com/v1/models',
  responses: 'https://api.openai.com/v1/responses',
};
export const ISSUER = 'https://auth.openai.com';
export const RESOURCE = 'https://api.openai.com/v1';
/** 처음 등록할 때만 쓰는, 문서에 적힌 값. 발급된 ID가 아니므로 저장하지 않는다. */
export const FIRST_CLIENT = 'dynamic_agent_client';
export const APP_NAME = 'Axioth';
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
/** 콜백의 경로. 등록할 때 정해지고, 뒤의 로그인에서는 포트만 바꿀 수 있다: 이 글자를 바꾸면 이미 등록한 사용자가 로그인하지 못한다. */
export const CALLBACK_PATH = '/auth/callback';
export const USAGE_URL = 'https://chatgpt.com/settings/usage';

export const AUTH_LIMITS = { loginMs: 600_000, requestMs: 20_000, catalogMs: 3000, /** 만료가 이만큼 남으면 갱신한다. */ earlyMs: 120_000, lockWaitMs: 45_000, /** 이보다 오래된 잠금은 버려진 것이다. */ lockStaleMs: 120_000, revokeTries: 3, retryMs: 500, body: 1024 * 1024 };
/** 갱신 토큰을 더 쓸 수 없다는 뜻의 오류 이름(문서의 Refresh errors). */
const DEAD = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
const b64url = (n: number) => randomBytes(n).toString('base64url');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a: unknown, b: unknown) => { const x = createHash('sha256').update(String(a)).digest(), y = createHash('sha256').update(String(b)).digest(); return timingSafeEqual(x, y); };
const scopesOf = (value: unknown) => (typeof value === 'string' ? value.split(' ').filter(Boolean) : null);
export const planAllowed = (session?: Pick<ChatgptSession, 'scopes'> | null) => Boolean(session?.scopes.includes(PLAN_SCOPE));
/** 다시 로그인해도 되는 세션인가: 요금제를 허락하지 않았거나, 갱신한 뒤에도 거절된 적이 있다. */
export const needsLogin = (session: ChatgptSession | null) => !planAllowed(session) || Boolean(session?.rejectedAt);

/** 되돌리지 못한 파일은 읽을 때마다가 아니라 한 번만 알린다. */
const told = new Set<string>();
/** 권한이 넓혀져 있던 것을 사람에게 알릴 한 줄. */
const looseText = (file: string, stuck: boolean) => `주의: ChatGPT 로그인 파일 ${file}이 다른 사용자도 읽을 수 있게 열려 있${stuck ? '는데 권한을 되돌리지 못했습니다. 직접 나만 읽게 바꾸세요(0600).' : '어 권한을 되돌렸습니다(0600).'} 그동안 읽혔을 수 있으면 axioth llm logout chatgpt로 해지하고 다시 로그인하세요.`;

/**
 * 저장된 것을 꼴이 맞는 만큼만 읽는다. 깨진 파일의 오류 글에는 내용이 섞일 수 있어 우리 글로 바꾼다.
 * 권한이 넓혀져 있으면 되돌리고 알린다(mcp/token.mjs와 같다. 깨진 파일에도 토큰이 남아 있을 수 있어 읽기 전에 한다).
 * @param {{ onLoose?: (line: string) => void }} [options]
 */
export async function readChatgpt({ onLoose = () => {} }: Pick<ChatgptOptions, 'onLoose'> = {}): Promise<ChatgptState> {
  const file = chatgptFile(), mode = await tightenSecret(file);
  if (mode === 'tightened' || (mode === 'stuck' && !told.has(file))) onLoose(looseText(file, mode === 'stuck'));
  if (mode === 'stuck') told.add(file);
  let raw;
  try { raw = (await readJson<Partial<ChatgptState>>(chatgptFile())) ?? {}; } catch { throw new Error(`${chatgptFile()}을 읽을 수 없습니다. 지우고 axioth llm login chatgpt로 다시 로그인하세요.`); }
  const accounts = (Array.isArray(raw.accounts) ? raw.accounts : []).filter((a) => text(a?.clientId) && text(a?.subject)).map((a) => ({ clientId: a.clientId, subject: a.subject, email: text(a.email) }));
  const s = raw.session;
  const session = s && text(s.clientId) && text(s.accessToken) && text(s.refreshToken) && accounts.some((a) => a.clientId === s.clientId)
    ? { clientId: s.clientId, accessToken: s.accessToken, refreshToken: s.refreshToken, scopes: (Array.isArray(s.scopes) ? s.scopes : []).filter(text), expiresAt: Number(s.expiresAt) || 0,
      models: (Array.isArray(s.models) ? s.models : []).filter((m) => typeof m === 'string' && MODEL_NAME.test(m)), modelsAt: Number(s.modelsAt) || 0, ...(Number(s.rejectedAt) > 0 ? { rejectedAt: Number(s.rejectedAt) } : {}) } : null;
  return { hostId: text(raw.hostId), accounts, session, pendingClient: text(raw.pendingClient) };
}

/** 갱신 토큰을 바꾸는 중인 일들. 서버가 옛것을 무효로 만든 뒤 새것을 저장하기 전에 프로그램이 끝나면 로그인을 잃는다. @type {Set<Promise<unknown>>} */
const renewing = new Set<Promise<ChatgptSession>>();
/** 바꾸는 중인 일이 있는가. */
export const isRenewing = () => renewing.size > 0;
/** 프로그램을 끝내기 전에 기다린다. 요청의 시간 제한(requestMs)이 있어 오래 걸리지 않는다. */
export const renewed = () => Promise.allSettled(renewing);

/** 이 컴퓨터의 모든 axioth 가운데 하나만 work를 돌린다. */
const locked = <T,>(work: () => Promise<T>, limits: typeof AUTH_LIMITS) => withLock(LOCK, work, { waitMs: limits.lockWaitMs, staleMs: limits.lockStaleMs, busy: () => new LlmError('upstream_error', { detail: 'login_busy' }) });

/**
 * ID 토큰을 확인한다: 서명(RS256, OpenAI가 공개한 열쇠), 발급자, 받는 쪽, 만료, nonce.
 * @returns {{ subject: string, email: string | null }}
 */
export function checkIdToken(token: unknown, { keys, clientId, nonce, now = Date.now() }: { keys: SigningKey[], clientId: string, nonce: string, now?: number }) {
  const bad = (why: string) => new Error(`ChatGPT가 보낸 로그인 정보를 확인하지 못했습니다(${why}).`);
  let header: { alg: string, kid: string }, claims: { iss: string, aud: string | string[], azp?: string, exp: number, iat: number, nonce: string, sub: string, email?: string };
  const parts = String(token).split('.');
  try { [header, claims] = parts.slice(0, 2).map((p) => JSON.parse(Buffer.from(p, 'base64url').toString('utf8'))); } catch { throw bad('format'); }
  if (parts.length !== 3 || header?.alg !== 'RS256' || !text(header.kid) || !claims || typeof claims !== 'object') throw bad('format');
  const found = (Array.isArray(keys) ? keys : []).filter((k) => k?.kid === header.kid && k.kty === 'RSA' && (k.alg ?? 'RS256') === 'RS256' && (k.use ?? 'sig') === 'sig');
  if (found.length !== 1) throw bad('key');
  let signed = false;
  try { signed = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: found[0], format: 'jwk' }), Buffer.from(parts[2], 'base64url')); } catch { /* 열쇠의 꼴이 틀렸다 */ }
  if (!signed) throw bad('signature');
  const seconds = now / 1000, aud = [claims.aud].flat();
  if (claims.iss !== ISSUER) throw bad('issuer');
  if (!aud.includes(clientId) || ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== clientId)) throw bad('audience');
  if (!Number.isFinite(claims.exp) || !Number.isFinite(claims.iat)) throw bad('time');
  // 방금 받은 토큰이므로, 시각이 맞지 않으면 거의 언제나 이 컴퓨터의 시계가 틀린 것이다. 허용하는 차이(5초)는 공식 예제와 같다.
  const clock = (state: string) => new Error(`${bad('time').message} 이 컴퓨터의 시계가 실제보다 ${state} 것 같습니다. 운영체제의 설정에서 시각을 자동으로 맞춘 뒤 다시 로그인하세요.`);
  if (claims.iat - 5 > seconds) throw clock(`${Math.round(claims.iat - seconds)}초쯤 늦은`);
  if (claims.exp + 5 < seconds) throw clock('빠른');
  if (!text(claims.nonce) || !same(claims.nonce, nonce)) throw bad('nonce');
  if (!text(claims.sub)) throw bad('subject');
  return { subject: claims.sub, email: text(claims.email) };
}

const PAGE = (message: string) => `<!doctype html><html lang="ko"><meta charset="utf-8"><title>Axioth</title><body style="font:16px/1.6 sans-serif;margin:15vh auto;max-width:32rem;padding:0 1rem"><p>${message}</p></body></html>`;

/**
 * 브라우저가 돌아올 자리를 127.0.0.1의 빈 포트에 연다. state가 맞는 첫 콜백 하나만 받는다.
 * 로그인할 주소로 넘겨주는 자리(startUrl)도 여기 있다. 브라우저를 여는 명령의 인자는 같은 컴퓨터의 다른 사용자도 볼 수 있어(프로세스 목록), 거기에는 state와 nonce가 든 진짜 주소 대신 이것을 넣는다.
 *   처음 연 브라우저에만 넘겨준다(쿠키로 알아본다. 새로 고쳐도 된다). 다른 곳에서 또 열면 둘 가운데 하나는 내 브라우저가 아니므로, 넘겨주지 않고 이 로그인을 버린다.
 */
async function callbackServer(state: string) {
  const ticket = b64url(32), START = '/start', COOKIE = 'axioth_login';
  let settle: (result: URLSearchParams | null) => void, target = '', owner: string | null = null, watched = false;
  const arrived = new Promise<URLSearchParams | null>((resolve) => { settle = resolve; });
  const server = createServer((req, res) => {
    const answer = (status: number, message: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-content-type-options': 'nosniff', connection: 'close', ...headers });
      res.end(PAGE(message));
    };
    const addr = server.address();
    const host = `127.0.0.1:${typeof addr === 'string' ? undefined : addr?.port}`;
    if (req.headers.host !== host) return answer(421, '이 주소로는 받지 않습니다.');
    let url;
    try { url = new URL(req.url ?? '/', `http://${host}`); } catch { return answer(400, '읽을 수 없는 주소입니다.'); }
    if (req.method === 'GET' && url.pathname === START && target && same(url.searchParams.get('t') ?? '', ticket)) {
      const cookie = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';
      if (owner !== null && !same(cookie, owner)) {
        watched = true;
        answer(409, '이 로그인 주소를 다른 곳에서 먼저 열어 로그인을 멈췄습니다. 이 창을 닫고 터미널을 보세요.');
        return settle(null);
      }
      owner ??= b64url(32);
      return answer(302, '로그인 화면으로 갑니다.', { location: target, 'set-cookie': `${COOKIE}=${owner}; Path=${START}; HttpOnly; SameSite=Lax; Max-Age=600` });
    }
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) return answer(404, '없는 주소입니다.');
    // state가 다른 콜백은 이 로그인의 것이 아니다. 진행 중인 로그인을 끝내지도 않는다(다른 페이지가 끊지 못하게).
    const q = url.searchParams;
    if (!same(q.get('state') ?? '', state)) return answer(400, '이 로그인의 응답이 아닙니다. 터미널에 나온 주소로 다시 여세요.');
    answer(200, q.get('error') ? '로그인하지 않았습니다. 이 창을 닫고 터미널을 보세요.' : 'ChatGPT의 응답을 받았습니다. 이 창을 닫고 터미널에서 결과를 확인하세요.');
    settle(q);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing callback address');
  const base = `http://127.0.0.1:${address.port}`;
  return { redirect: `${base}${CALLBACK_PATH}`, arrived, /** 이 주소로 넘겨주는 자리를 연다. */ startUrl: (to: string) => { target = to; return `${base}${START}?t=${ticket}`; },
    watched: () => watched,
    /** 다른 곳에서도 열렸으면 던진다. 콜백을 받은 뒤에도, 저장하기 직전까지 본다. */
    check() { if (watched) throw new Error('로그인 주소가 두 곳에서 열려 로그인을 멈췄습니다. 저장한 것은 없습니다. 이 컴퓨터를 다른 사람과 함께 쓰면 axioth llm login chatgpt --no-browser로 다시 하세요.'); }, close: () => { server.close(); server.closeAllConnections(); } };
}

/**
 * @param {{ endpoints?: Partial<typeof CHATGPT_ENDPOINTS>, limits?: Partial<typeof AUTH_LIMITS>, fetch?: typeof fetch, now?: () => number, onLoose?: (line: string) => void }} [options]
 *   onLoose: 로그인 파일의 권한이 넓혀져 있던 것을 알린다. 나머지는 시험용
 */
export function chatgptAuth({ endpoints, limits: some, fetch: fetchFn = fetch, now = Date.now, onLoose }: ChatgptOptions = {}) {
  const read = () => readChatgpt({ onLoose });
  const at = { ...CHATGPT_ENDPOINTS, ...endpoints }, limits = { ...AUTH_LIMITS, ...some };

  /** 인증 서버에 폼을 보낸다. 서버가 보낸 오류 글은 버리고 오류의 이름만 가져온다. */
  async function post(url: string, form: Record<string, string>): Promise<{ status: number, body: TokenBody, code: string | null }> {
    let r, raw;
    try {
      r = await fetchFn(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(limits.requestMs), headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString() });
      raw = await readLimited(r, limits.body);
    } catch { return { status: 0, body: {}, code: null }; }
    let body: TokenBody | null = null;
    try { body = JSON.parse(raw); } catch { /* 해지의 성공은 빈 본문이다 */ }
    body = body && typeof body === 'object' ? body : {};
    return { status: r.status, body, code: text(body.error) ?? text(typeof body.error === 'object' ? body.error?.code : undefined) ?? text(body.code) };
  }

  const revoke = async (clientId: string, refreshToken: string) => {
    for (let i = 0; i < limits.revokeTries; i++) {
      if (i) await sleep(limits.retryMs * 2 ** (i - 1));
      const { status } = await post(at.revoke, { token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId });
      if (status === 200) return true;
      if (status && status < 500) return false;
    }
    return false;
  };

  /** 이 계정이 쓸 수 있는 모델(서버가 준 순서, 보이는 것만). 받지 못하면 null. */
  async function catalog(accessToken: string, signal?: AbortSignal): Promise<string[] | null> {
    try {
      const limit = AbortSignal.timeout(limits.catalogMs);
      const r = await fetchFn(at.models, { redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit, headers: { authorization: `Bearer ${accessToken}` } });
      if (!r.ok) { await r.body?.cancel(); return null; }
      const { models }: { models?: { visibility: string, slug: string }[] } = JSON.parse(await readLimited(r, 4 * limits.body));
      return Array.isArray(models) ? models.filter((m) => m?.visibility === 'list').map((m) => m.slug).filter((m) => typeof m === 'string' && MODEL_NAME.test(m)).slice(0, 200) : null;
    } catch { return null; }
  }

  /** 토큰 응답을 저장할 꼴로. 갱신의 응답에 없는 것은 옛것(before)을 잇는다. 꼴이 틀리면 null. */
  const sessionOf = (body: TokenBody, clientId: string, before: ChatgptSession | null): ChatgptSession | null => {
    const accessToken = text(body.access_token), refreshToken = text(body.refresh_token) ?? before?.refreshToken;
    if (!accessToken || !refreshToken || (body.token_type !== undefined && String(body.token_type).toLowerCase() !== 'bearer')) return null;
    return { clientId, accessToken, refreshToken, scopes: scopesOf(body.scope) ?? before?.scopes ?? [], expiresAt: now() + (Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600) * 1000, models: before?.models ?? [], modelsAt: before?.modelsAt ?? 0 };
  };

  const signedOut = () => new LlmError('signed_out', { detail: 'axioth llm login chatgpt로 ChatGPT에 로그인하세요.' });
  const usable = (s: ChatgptSession, stale?: string) => s.expiresAt - now() > limits.earlyMs && s.accessToken !== stale;
  /** @type {Promise<object> | null} */
  let refreshing: Promise<ChatgptSession> | null = null;

  // 갱신은 부른 쪽이 취소해도 끊지 않는다: 서버가 이미 새 토큰을 내줬는데 받지 않으면 로그인이 풀린다. 제 시간 제한(requestMs)은 있다.
  // 프로그램을 끝내는 쪽도 renewed()로 이것을 기다린다.
  const refresh = (stale?: string) => locked(async () => {
    const state = await read(), s = state.session;
    if (!s) throw signedOut();
    if (usable(s, stale)) return s; // 기다리는 동안 다른 프로세스가 갱신했다
    const work = renew(state, s);
    renewing.add(work);
    try { return await work; } finally { renewing.delete(work); }
  }, limits);
  async function renew(state: ChatgptState, s: ChatgptSession) {
    const { status, body, code } = await post(at.token, { grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refreshToken, resource: RESOURCE });
    if (status !== 200) {
      if (status >= 400 && status < 500 && code && DEAD.has(code)) {
        await replaceSecret(FILE, { ...state, session: null });
        throw signedOut();
      }
      throw new LlmError('upstream_error', status ? { upstreamStatus: status, detail: 'login_server' } : { detail: 'network' });
    }
    const session = sessionOf(body, s.clientId, s);
    if (!session) throw new LlmError('upstream_error', { detail: 'login_server' });
    await replaceSecret(FILE, { ...state, session });
    return session;
  }

  return {
    /**
     * 쓸 수 있는 접근 토큰이 든 세션. 만료가 가까우면 갱신한다.
     * @param {{ stale?: string }} [options] stale: 서버가 거절한 접근 토큰. 이것이 아직 저장된 것이면 만료 전이라도 갱신한다
     */
    async session({ stale }: { stale?: string } = {}) {
      const { session } = await read();
      if (!session) throw signedOut();
      if (usable(session, stale)) return session;
      return (refreshing ??= refresh(stale).finally(() => { refreshing = null; }));
    },

    /** 모델 목록을 새로 받아 저장한다. 받지 못하면 저장된 것을 그대로 둔다. */
    async updateModels(session: ChatgptSession, signal?: AbortSignal) {
      const models = await catalog(session.accessToken, signal);
      if (!models?.length) return session.models;
      await locked(async () => {
        const state = await read();
        if (state.session?.clientId === session.clientId) await replaceSecret(FILE, { ...state, session: { ...state.session, models, modelsAt: now() } });
      }, limits);
      return models;
    },

    /**
     * 추론이 이 접근 토큰을 갱신한 뒤에도 거절했다(true), 또는 다시 받아 줬다(false). 토큰은 지우지 않는다: 서버의 일시적인 문제였을 수 있고, 해지할 때도 필요하다.
     * 그 사이 다른 프로세스가 토큰을 바꿨으면 옛 토큰의 거절은 아무 뜻이 없으므로 적지 않는다.
     */
    async rejected(accessToken: string, yes: boolean) {
      await locked(async () => {
        const state = await read();
        if (state.session?.accessToken !== accessToken || (!yes && !state.session.rejectedAt)) return;
        const { rejectedAt: _, ...session } = state.session;
        await replaceSecret(FILE, { ...state, session: { ...session, ...(yes ? { rejectedAt: now() } : {}) } });
      }, limits);
    },

    /**
     * 브라우저로 로그인한다.
     * @param {{ open: (url: string, startUrl: string) => Promise<unknown>, account?: { clientId: string, subject: string } | null, consent?: boolean }} options
     *   이미 있던, 요금제를 허락하지 않았거나 거절된 세션은 새 허락을 받기 전에 해지한다(oldRevoked: 그 해지를 확인했는가).
     *   open: 로그인할 주소(url)를 사용자에게 보인다. 프로그램의 인자로 넘길 때는 startUrl을 쓴다(다른 사용자가 봐도 로그인에 끼어들 값이 없다). account: 다시 로그인할 계정. 없으면 새로 등록한다. consent: 허락을 다시 묻는다(전에 요금제 사용을 허락하지 않았을 때)
     */
    async login({ open, account = null, consent = false }: { open: (url: string, startUrl: string) => unknown, account?: ChatgptAccount | null, consent?: boolean }) {
      // 이 컴퓨터의 이름표는 첫 로그인 전에 정해 저장하고 계속 쓴다. 아무 뜻이 없는 난수다.
      const { hostId, known, oldRevoked } = await locked(async () => {
        const state = await read(), hostId = state.hostId ?? `urn:uuid:${randomUUID()}`;
        // 지난번에 등록까지 하고 끝내지 못했으면 그때 발급된 ID를 이어 쓴다. 한 번만 써 본다: 통하지 않는 ID에 묶이지 않게, 여기서 지우고 콜백이 오면 다시 적는다.
        const known = account?.clientId ?? state.pendingClient, pendingClient = account ? state.pendingClient : null;
        if (hostId !== state.hostId || pendingClient !== state.pendingClient) await replaceSecret(FILE, { ...state, hostId, pendingClient });
        // 새 세션을 받은 뒤에 해지하면 같은 등록의 새 세션까지 끊길 수 있어, 먼저 한다. 저장된 것은 새 로그인이 끝날 때 바뀐다.
        const old = state.session && needsLogin(state.session) ? state.session : null;
        return { hostId, known, oldRevoked: !old || await revoke(old.clientId, old.refreshToken) };
      }, limits);
      const state = b64url(32), nonce = b64url(32), verifier = b64url(48);
      const back = await callbackServer(state);
      let timer;
      try {
        const url = new URL(at.authorize);
        for (const [k, v] of Object.entries({
          client_id: known ?? FIRST_CLIENT, ...(known ? {} : { agent_name_hint: APP_NAME }), ext_agent_host_id: hostId, response_type: 'code', redirect_uri: back.redirect, scope: SCOPE, resource: RESOURCE,
          state, nonce, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), ...(consent ? { prompt: 'consent' } : {}),
        })) url.searchParams.set(k, v);
        await open(url.href, back.startUrl(url.href));
        const q = await Promise.race([back.arrived, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('시간 안에 로그인이 끝나지 않았습니다. 다시 실행하세요.')), limits.loginMs); })]);
        back.check();
        if (!q) throw new Error('Missing login response');
        if (q.get('iss') !== null && q.get('iss') !== ISSUER) throw new Error('OpenAI가 보낸 응답이 아닙니다.');
        if (q.get('error')) throw new Error(q.get('error') === 'access_denied' ? 'ChatGPT에서 허락하지 않아 로그인하지 않았습니다.' : 'ChatGPT가 로그인을 끝내지 못했습니다. 다시 실행하세요.');
        const code = text(q.get('code')), issued = text(q.get('client_id'));
        if (known && issued && issued !== known) throw new Error('고른 계정의 응답이 아닙니다. 저장된 로그인은 바꾸지 않았습니다.');
        const clientId = known ?? issued;
        if (!code || !clientId || clientId === FIRST_CLIENT || !/^[\x21-\x7e]{1,256}$/.test(clientId)) throw new Error('ChatGPT의 응답에 필요한 값이 없습니다. 다시 실행하세요.');

        if (!account) await locked(async () => replaceSecret(FILE, { ...(await read()), pendingClient: clientId }), limits);

        const { status, body } = await post(at.token, { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: back.redirect, resource: RESOURCE });
        if (status !== 200) throw new Error(`토큰을 받지 못했습니다(${status ? `HTTP ${status}` : '연결 실패'}). 다시 실행하세요.`);
        try {
          const session = sessionOf(body, clientId, null);
          if (!session) throw new Error('토큰 응답의 꼴이 다릅니다. 다시 실행하세요.');
          let keys: SigningKey[];
          try {
            const r = await fetchFn(at.jwks, { redirect: 'error', signal: AbortSignal.timeout(limits.requestMs) });
            keys = JSON.parse(await readLimited(r, limits.body)).keys;
          } catch { throw new Error('OpenAI의 서명 열쇠를 받지 못했습니다. 다시 실행하세요.'); }
          const who = checkIdToken(body.id_token, { keys, clientId, nonce, now: now() });
          if (account && who.subject !== account.subject) throw new Error('고른 계정과 다른 ChatGPT 계정으로 로그인했습니다. 저장된 로그인은 바꾸지 않았습니다. 다른 계정을 쓰려면 --new를 붙이세요.');
          if (planAllowed(session)) {
            const models = await catalog(session.accessToken);
            if (models?.length) Object.assign(session, { models, modelsAt: now() });
          }
          await locked(async () => {
            const saved = await read();
            back.check();
            // 지금 계정이 맨 앞에 온다. ID 토큰은 남기지 않는다(다음 로그인에서 계정을 한 번 고르면 된다).
            await replaceSecret(FILE, { ...saved, hostId, pendingClient: account ? saved.pendingClient : null, accounts: [{ clientId, ...who }, ...saved.accounts.filter((a) => a.clientId !== clientId)], session });
          }, limits);
          return { email: who.email, plan: planAllowed(session), models: session.models, oldRevoked };
        } catch (e) {
          // 받았지만 쓰지 않을 토큰은 살려 두지 않는다.
          const refreshToken = text(body.refresh_token);
          if (refreshToken) await revoke(clientId, refreshToken);
          throw e;
        }
      } catch (e) {
        // 내 브라우저가 아닌 곳에서 등록한 ID일 수 있으면 다음 로그인이 이어 쓰지 않게 버린다.
        if (back.watched() && !account) await locked(async () => replaceSecret(FILE, { ...(await read()), pendingClient: null }), limits).catch(() => {});
        throw e;
      } finally { clearTimeout(timer); back.close(); }
    },

    /** 해지하고 토큰을 지운다. 해지를 확인하지 못해도 이 컴퓨터의 것은 지운다. @returns {Promise<'none' | 'revoked' | 'unconfirmed'>} */
    async logout() {
      return locked(async () => {
        const state = await read();
        if (!state.session) return 'none';
        const done = await revoke(state.session.clientId, state.session.refreshToken);
        await replaceSecret(FILE, { ...state, session: null });
        return done ? 'revoked' : 'unconfirmed';
      }, limits);
    },
  };
}
