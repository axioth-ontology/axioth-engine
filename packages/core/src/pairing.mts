// 페이지가 이 컴퓨터의 `axioth serve`와 짝짓는 길. 브라우저와 Node 양쪽에서 돈다(WebCrypto와 fetch만 쓴다).
//
// 짝짓기의 방어 절반은 페이지 쪽에 있다. 페이지가 아래 셋을 지키지 않으면 사이에 낀 프로그램이 토큰을 얻는다.
// 이 파일의 pairWithLocal만 쓰면 셋이 저절로 지켜지게 만들었다: 어길 수 있는 손잡이가 없다.
//
//   1. 증명에는 페이지가 실제로 부른 주소가 들어가야 한다.
//      → 함수는 포트 번호 하나만 받는다. 요청을 보내는 주소와 증명에 넣는 주소를 그 번호에서 한 번 만들어 같이 쓴다.
//        이름(localhost)이나 다른 주소를 줄 자리가 없고, 서버가 알려 주는 주소를 쓰지도 않는다.
//   2. 열쇠를 만드는 계산을 약하게 할 수 없어야 한다.
//      → 해시와 반복 수는 버전 글자(axioth-pair/1)에 묶인 상수다. 응답에서 받지 않는다. 상대가 다른 버전을 말하면 그만둔다.
//   3. 서버의 증명을 확인한 뒤에야 토큰을 쓴다.
//      → 함수는 서버의 증명이 맞을 때만 토큰을 돌려준다. 틀리면 던진다.
//
// 덧붙여, 돌려주는 fetch는 토큰을 짝지은 그 주소로만 보낸다.
//
// 기억(axioth-remember/1, docs/adr/0037): 짝지을 때 사용자가 고르면 llm:run만 30일 동안 코드 없이 다시 연결한다.
//   짝지을 때 양쪽이 새 키 쌍의 공개 키를 나눈다. 코드로 만든 증명이 두 공개 키를 덮는다.
//   다시 연결할 때는 프로그램이 먼저 서명한다. 그 서명이 맞아야 페이지가 서명하고, 토큰에도 프로그램의 서명이 있어야 받는다(reconnectLocal).
//   페이지의 비밀 키는 꺼낼 수 없는 CryptoKey로 IndexedDB에 둔다. 토큰은 어디에도 저장하지 않는다.
// 서버(packages/axioth/src/serve/security.mjs)는 여기의 상수와 기록의 꼴을 가져다 쓰고, 계산은 Node의 crypto로 따로 한다.

/** 주고받는 꼴의 버전. 아래 계산(PAIR_KDF)과 기록의 꼴이 이 글자에 묶여 있다. */
export const PAIR_VERSION = 'axioth-pair/1';
/** 이 버전에서 코드로 열쇠를 만드는 계산. 바꾸려면 버전을 바꾼다. */
export const PAIR_KDF = Object.freeze({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, bytes: 32 });
/** 코드 하나에 틀릴 수 있는 횟수. */
export const PAIR_ATTEMPTS = 3;
/** 청할 수 있는 범위. 기록에는 이 차례로 적는다. */
export const PAIR_SCOPES = Object.freeze(['graph:read', 'db:schema', 'db:sample', 'llm:run', 'metrics:write']);
export const DEFAULT_PORT = 17880;
/** 기억의 버전. 아래 서명(ECDSA P-256, SHA-256)과 기록의 꼴이 이 글자에 묶여 있다. */
export const REMEMBER_VERSION = 'axioth-remember/1';
/** 기억되는 범위. 다른 범위를 함께 청해도 다시 연결할 때는 이것만 열린다. */
export const REMEMBER_SCOPES = Object.freeze(['llm:run']);
/** 기억이 사는 날. 짝지은 때부터 세고, 써도 늘어나지 않는다. */
export const REMEMBER_DAYS = 30;
/** 요청 하나를 기다리는 시간(밀리초)과, 답 하나에서 읽는 크기의 끝(바이트). 답하지 않거나 끝없이 보내는 상대가 페이지를 붙잡아 두지 못하게 한다. */
export const PAIR_LIMITS = Object.freeze({ timeoutMs: 15_000, maxBytes: 64 * 1024 });

/** 사람이 적은 코드를 정해진 꼴로: 대문자로 바꾸고 코드의 글자(2-9, I와 O를 뺀 A-Z)가 아닌 것(줄표, 빈칸)을 뺀다. */
export const normalizeCode = (text: unknown) => String(text).toUpperCase().replace(/[^2-9A-HJ-NP-Z]/g, '');

/**
 * 증명이 덮는 글: 일곱 줄을 줄바꿈으로 잇는다. 무엇에 대한 증명인지를 못박는다.
 * 기억하기로 했으면 네 줄이 더 붙는다: 기억의 버전, 페이지의 공개 키, 기억의 이름, 프로그램의 공개 키.
 * @param {{ origin: string, authority: string, request: string, client: string, server: string, scopes: string[], remember?: { pageKey: string, memory: string, programKey: string } }} t authority: 페이지가 부른 주소 "127.0.0.1:<포트>"
 */
export const pairingTranscript = ({ origin, authority, request, client, server, scopes, remember }: Transcript & { scopes: readonly string[], remember?: { pageKey: string, memory: string, programKey: string } }) =>
  [PAIR_VERSION, origin, authority, request, client, server, scopes.join(' '), ...(remember ? [REMEMBER_VERSION, remember.pageKey, remember.memory, remember.programKey] : [])].join('\n');

/**
 * 다시 연결할 때 양쪽이 서명하는 글: 여덟 줄. 앞에 역할("program", "page", "token")과 줄바꿈을 붙여 서명하고, token에는 뒤에 토큰도 붙인다.
 * @param {{ origin: string, authority: string, memory: string, request: string, client: string, server: string }} t
 */
export const reconnectTranscript = ({ origin, authority, memory, request, client, server }: Transcript & { memory: string }) => [REMEMBER_VERSION, origin, authority, memory, request, client, server, REMEMBER_SCOPES.join(' ')].join('\n');

/** 이 컴퓨터의 axioth serve 주소. 글자 그대로 127.0.0.1이다(localhost는 ::1로도 풀리고, 거기에는 다른 프로그램이 앉아 있을 수 있다). */
function validatePort(port: unknown): asserts port is number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) throw new PairingError('port', '포트는 1024에서 65535 사이의 정수입니다.');
}
export function serveAuthority(port: unknown) {
  validatePort(port);
  return `127.0.0.1:${port}`;
}

/**
 * 짝짓기가 끝나지 않은 까닭.
 *   port, scopes, origin  잘못 부름
 *   unreachable           그 포트에 답하는 프로그램이 없다
 *   refused               서버가 청을 받지 않았다(status와 error에 이유: 출처가 허용 목록에 없음, 너무 자주 청함 …)
 *   version               상대가 이 버전을 말하지 않는다(다른 프로그램이거나, 약한 계산으로 끌어내리려는 것)
 *   code                  코드가 틀렸고 남은 횟수가 없다
 *   expired               요청이 사라졌다(2분이 지났거나 횟수를 다 썼다)
 *   server                답한 쪽이 코드를 알지 못한다(다시 연결할 때는 전에 짝지은 그 프로그램이 아니다). 토큰은 버렸다
 *   timeout               상대가 정한 시간 안에 답하지 않았다
 *   aborted               부른 쪽이 그만두었다(signal)
 * 다시 연결할 때만
 *   none                  이 브라우저에 기억이 없거나 30일이 지났다. 아무것도 부르지 않았다
 *   forgotten             프로그램이 이 기억을 모른다(터미널에서 끊었거나 만료됐다). 코드로 다시 짝짓는다
 *   llm                   프로그램이 --llm 없이 떠 있다
 *   storage               이 브라우저의 저장소를 쓸 수 없다(forgetLocal)
 */
export class PairingError extends Error {
  declare reason: string;
  declare status?: number;
  declare error?: unknown;

  constructor(reason: string, message?: string, extra: object = {}) {
    super(message ?? reason);
    this.name = 'PairingError';
    this.reason = reason;
    Object.assign(this, extra);
  }
}

const b64url = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const utf8 = (text: string) => new TextEncoder().encode(text);
const TOKEN68 = /^[A-Za-z0-9_-]{16,200}$/;

/** 답의 본문을 정한 크기까지만 읽어 JSON으로. 넘치거나 JSON이 아니면 null. */
async function readJson(response: Response): Promise<JsonObject | null> {
  const value = await readValue(response);
  return isObject(value) ? value : null;
}

async function readValue(response: Response): Promise<unknown> {
  try {
    const reader = response.body?.getReader?.();
    if (!reader) return await response.json();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PAIR_LIMITS.maxBytes) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { all.set(c, at); at += c.byteLength; }
    return JSON.parse(new TextDecoder().decode(all));
  } catch (e) {
    if (isObject(e) && (e.name === 'AbortError' || e.name === 'TimeoutError')) throw e;
    return null;
  }
}

async function keyOf(code: string, salt: string) {
  const { subtle } = globalThis.crypto;
  const material = await subtle.importKey('raw', utf8(normalizeCode(code)), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: PAIR_KDF.name, hash: PAIR_KDF.hash, salt: fromB64url(salt), iterations: PAIR_KDF.iterations }, material, PAIR_KDF.bytes * 8);
  return subtle.importKey('raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
const proofOf = async (key: CryptoKey, text: string) => b64url(await globalThis.crypto.subtle.sign('HMAC', key, utf8(text)));
/** 길이와 글자를 모두 본 뒤에 같은지 말한다. */
const same = (a: string, b: string) => { let diff = a.length ^ b.length; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1)); return diff === 0; };

/** 요청 하나를 보내고 답의 상태와 JSON을 돌려주는 함수를 만든다. 실패는 모두 PairingError다. */
function poster({ address, send, signal, timeoutMs }: Transport & { address: string, timeoutMs: number }) {
  return async (path: string, body: unknown): Promise<Reply> => {
    if (signal?.aborted) throw new PairingError('aborted', '그만두었습니다.');
    // 요청마다 시간을 잰다. 답의 머리만이 아니라 본문을 다 읽을 때까지다.
    const control = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; control.abort(); }, timeoutMs);
    const stop = () => control.abort();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      let response;
      const gone = new Promise<never>((_, reject) => { control.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }); });
      try { response = await Promise.race([send(address + path, { method: 'POST', redirect: 'error', credentials: 'omit', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: control.signal }), gone]); } catch {
        if (timedOut) throw new PairingError('timeout', `${address}가 ${Math.round(timeoutMs / 1000)}초 안에 답하지 않았습니다.`);
        if (signal?.aborted) throw new PairingError('aborted', '그만두었습니다.');
        throw new PairingError('unreachable', `${address}에 답하는 프로그램이 없습니다.`);
      }
      // 답하지 않는 상대를 fetch가 스스로 끊지 못할 때(끊는 신호를 모르는 fetch)에도 정한 시간에 끝낸다.
      const late = new Promise<never>((_, reject) => { control.signal.addEventListener('abort', () => reject(new PairingError(timedOut ? 'timeout' : 'aborted', timedOut ? `${address}가 ${Math.round(timeoutMs / 1000)}초 안에 답하지 않았습니다.` : '그만두었습니다.')), { once: true }); });
      const json = await Promise.race([readJson(response).catch(() => null), late]);
      return { status: response.status, json };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  };
}

/** 토큰을 짝지은 주소로만 보내는 세션. */
const sessionFor = ({ token, scopes, expiresAt, address, send, remembered = null, ...rest }: SessionInput) => ({
  token, scopes, expiresAt: String(expiresAt ?? ''), address, port: Number(new URL(address).port), remembered, ...rest,
  fetch(path: string, init: RequestInit = {}) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) throw new TypeError('경로는 /로 시작합니다.');
    // 부른 쪽의 머리는 그대로 두고(객체든 Headers든 쌍의 목록이든) 토큰만 더한다.
    const headers = new Headers(init.headers ?? {});
    headers.set('authorization', `Bearer ${token}`);
    return send(address + path, { ...init, headers, redirect: 'error', credentials: 'omit' });
  },
});

const ECDSA = Object.freeze({ name: 'ECDSA', namedCurve: 'P-256' }), SIGN = Object.freeze({ name: 'ECDSA', hash: 'SHA-256' });
const RAW_KEY = /^[A-Za-z0-9_-]{87}$/, SIGNATURE = /^[A-Za-z0-9_-]{86}$/, MEMORY_ID = /^[0-9a-f]{32}$/;
/** 꺼낼 수 없는(extractable: false) 키 쌍. 비밀 키는 이 페이지의 코드도 글로 볼 수 없고, 서명만 시킬 수 있다. */
const newKeys = () => globalThis.crypto.subtle.generateKey(ECDSA, false, ['sign', 'verify']);
const programKeyOf = (raw: string) => globalThis.crypto.subtle.importKey('raw', fromB64url(raw), ECDSA, true, ['verify']);
const signedBy = async (key: CryptoKey, signature: unknown, text: string) => typeof signature === 'string' && SIGNATURE.test(signature) && globalThis.crypto.subtle.verify(SIGN, key, fromB64url(signature), utf8(text));

/**
 * 기억을 두는 곳: 이 출처의 IndexedDB. account(페이지가 정한 이름) 하나에 기억 하나다.
 * 적는 것: 키 쌍(비밀 키는 꺼낼 수 없다), 프로그램의 공개 키, 기억의 이름, 포트, 시각. 토큰은 적지 않는다.
 */
const browserStore = {
  /** @param {IDBTransactionMode} mode @param {(store: IDBObjectStore) => IDBRequest} work */
  run: <T,>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const opening = globalThis.indexedDB.open('axioth-remember', 1);
    opening.onupgradeneeded = () => { opening.result.createObjectStore('memories'); };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const end = <V,>(settle: (value: V) => void, value: V) => { db.close(); settle(value); };
      try {
        const tx = db.transaction('memories', mode, { durability: 'strict' }), asked = work(tx.objectStore('memories'));
        tx.oncomplete = () => end(resolve, asked.result);
        tx.onabort = () => end(reject, tx.error);
      } catch (e) { end(reject, e); }
    };
  }),
  get: (account: string): Promise<PairRecord | undefined> => browserStore.run<PairRecord | undefined>('readonly', (s) => s.get(account)),
  put: (account: string, record: PairRecord) => browserStore.run('readwrite', (s) => s.put(record, account)),
  remove: (account: string) => browserStore.run('readwrite', (s) => s.delete(account)),
};
const accountName = (account: string) => { if (typeof account !== 'string' || account.length > 200) throw new TypeError('account는 200자까지의 글입니다.'); return account; };
const live = (record: PairRecord | null | undefined): record is Memory => !!record && typeof record.memory === 'string' && Date.now() < record.expiresAt;

// 앱 호출은 사용자 클릭의 동기 구간에서 한다. HTTP에는 일회용 비밀을 보내지 않는다.
async function launchDesktop({ client, origin, remember, onLaunch, send, signal }: Transport & { client: string, origin: string, remember: boolean, onLaunch: Launch }) {
  if (signal?.aborted) throw new PairingError('aborted', '그만두었습니다.');
  const secret = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), n => '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'[n & 31]).join('');
  const query = new URLSearchParams({ origin, client, secret, remember: remember ? '1' : '0' });
  onLaunch('axioth://connect?' + query, client);
  const until = Date.now() + 90_000;
  const ports = Array.from({ length: 20 }, (_, i) => 17881 + ((18 + i) % 20));
  async function probe(port: number) {
    try {
      const timeout = AbortSignal.timeout(900);
      const res = await send('http://' + serveAuthority(port) + '/v1/status', {
        redirect: 'error', credentials: 'omit', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const info = res.ok ? await readJson(res) : null;
      if (info?.launch === client) return { port, cancelled: info.cancelled === true };
    } catch { /* 앱 기동 중 */ }
    return null;
  }
  while (Date.now() < until) {
    if (signal?.aborted) throw new PairingError('aborted', '그만두었습니다.');
    const match = await probe(ports[0]) ?? (await Promise.all(ports.slice(1).map(probe))).find(Boolean);
    if (match?.cancelled) throw new PairingError('cancelled', '연결 승인을 취소했습니다.');
    if (match) return { port: match.port, secret };
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  throw new PairingError('launch', '앱이 응답하지 않습니다. 설치, 앱 열기 및 로컬 네트워크 권한을 확인하세요.');
}

/**
 * 이 컴퓨터의 axioth serve와 짝짓고 토큰을 받는다.
 * @param {{ port?: number, scopes: string[], launch?: boolean, onLaunch?: (url: string, client: string) => void, readCode?: (state: { attemptsLeft: number, expiresIn: number, remember?: boolean }) => string | Promise<string>, remember?: boolean, account?: string, origin?: string, fetch?: typeof fetch, store?: typeof browserStore, signal?: AbortSignal, timeoutMs?: number }} options
 *   port: axioth serve의 포트. 주소는 이 번호에서만 만든다.
 *   scopes: 청할 범위. readCode: 사람이 터미널에서 읽어 적은 코드를 돌려준다. 코드가 틀리면 남은 횟수와 함께 다시 불린다.
 *   remember: 이 브라우저를 기억한다(llm:run만, 30일). scopes에 llm:run이 있어야 한다. 기억하지 못해도 짝짓기는 한다.
 *     그때 readCode의 remember는 프로그램이 받아들였는가이고, 결과의 rememberProblem에 까닭이 있다.
 *   account: 기억의 이름. 한 브라우저를 여럿이 쓰면 사람마다 다르게 준다. 이 브라우저 밖으로 나가지 않는다.
 *   origin: 이 페이지의 출처. 브라우저에서는 주지 않는다(location.origin). fetch, store: 브라우저 밖에서 돌릴 때 넣는다.
 *   signal: 그만두게 할 때. timeoutMs: 요청 하나를 기다리는 시간(기본 15초). 사람이 코드를 적는 동안은 재지 않는다.
 * @returns {Promise<{ token: string, scopes: string[], expiresAt: string, address: string, port: number, remembered: { expiresAt: string } | null, rememberProblem?: 'unsupported' | 'program' | 'storage' | null, fetch: (path: string, init?: RequestInit) => Promise<Response> }>}
 *   remembered: 기억했으면 그 기한. rememberProblem(기억을 청했을 때만): null 기억했다, unsupported 프로그램이 옛 판이다, program 프로그램이 저장하지 못했다, storage 이 브라우저가 저장하지 못했다.
 *   서버의 증명을 확인한 뒤의 토큰. fetch는 그 토큰을 짝지은 주소로만 보낸다(path는 "/v1/…").
 * @throws {PairingError}
 */
export async function pairWithLocal({ port = DEFAULT_PORT, scopes, launch = false, onLaunch = url => globalThis.location.assign(url), readCode = () => { throw new TypeError('readCode is not a function'); }, remember = false, account = '', origin = globalThis.location?.origin, fetch: send = globalThis.fetch, store = browserStore, signal, timeoutMs = PAIR_LIMITS.timeoutMs }: PairOptions = {}) {
  if (typeof origin !== 'string' || !origin || origin === 'null') throw new PairingError('origin', '이 페이지의 출처를 알 수 없습니다.');
  if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !PAIR_SCOPES.includes(s))) throw new PairingError('scopes', `범위는 ${PAIR_SCOPES.join(', ')} 가운데서 고릅니다.`);
  const wanted = PAIR_SCOPES.filter((s) => scopes.includes(s));
  if (remember && !REMEMBER_SCOPES.every((s) => wanted.includes(s))) throw new PairingError('scopes', `기억하려면 ${REMEMBER_SCOPES.join(', ')} 범위를 함께 청합니다.`);
  accountName(account);
  const client = b64url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  if (launch && (wanted.length !== 1 || wanted[0] !== 'llm:run')) throw new PairingError('scopes', '앱은 llm:run만 허용합니다.');
  const desktop = launch ? await launchDesktop({ client, origin, remember, onLaunch, send, signal }) : null;
  if (desktop) port = desktop.port;
  validatePort(port);
  const authority = `127.0.0.1:${port}`;
  const address = `http://${authority}`;
  const post = poster({ address, send, signal, timeoutMs });
  // 기억: 키를 먼저 저장해 본다. 저장할 수 없는 브라우저면 프로그램에 청하지 않는다. 전의 키가 있으면 이어 쓴다(프로그램이 옛 기억을 바꿔 넣는다).
  let keys = null, pageKey = null, rememberProblem: RememberProblem = null;
  if (remember) {
    try {
      const old = await store.get(account), again = !!old?.keys && (!old.memory || live(old));
      keys = again ? old.keys : await newKeys();
      pageKey = b64url(await globalThis.crypto.subtle.exportKey('raw', keys.publicKey));
      if (!again) await store.put(account, { keys });
    } catch { rememberProblem = 'storage'; pageKey = null; }
  }
  const asked = await post('/v1/pair', { scopes: wanted, client, ...(launch ? { launch: true } : {}), version: PAIR_VERSION, ...(pageKey ? { remember: { version: REMEMBER_VERSION, key: pageKey } } : {}) });
  if (asked.status !== 202) throw new PairingError('refused', `연결 요청을 받지 않았습니다(${asked.status}).`, { status: asked.status, error: asked.json?.error ?? null });
  const { request, server, salt, version } = asked.json ?? {};
  // 계산은 버전에 묶여 있다. 다른 버전을 말하는 상대와는 하지 않는다(응답이 계산을 정하게 두지 않는다).
  if (version !== PAIR_VERSION) throw new PairingError('version', `상대가 ${PAIR_VERSION}을 말하지 않습니다.`);
  if (!tokenString(request) || !tokenString(server) || !tokenString(salt)) throw new PairingError('version', '상대의 답이 정해진 꼴이 아닙니다.');
  // 기록에는 내가 청한 범위와 내가 부른 주소를 넣는다. 상대가 돌려준 값으로 바꾸지 않는다.
  // 상대가 기억을 받아들였으면 양쪽의 공개 키도 넣는다. 청하지 않았는데 온 것은 보지 않는다.
  const offer = pageKey ? asked.json?.remember : null;
  let kept: { memory: string, key: string, pageKey: string, keys: CryptoKeyPair } | undefined;
  if (pageKey && !offer) rememberProblem = offer === null ? 'program' : 'unsupported';
  if (offer) {
    if (!pageKey || !keys || !isObject(offer) || offer.version !== REMEMBER_VERSION || typeof offer.memory !== 'string' || !MEMORY_ID.test(offer.memory) || typeof offer.key !== 'string' || !RAW_KEY.test(offer.key)) throw new PairingError('version', '상대의 답이 정해진 꼴이 아닙니다.');
    kept = { memory: offer.memory, key: offer.key, pageKey, keys };
    await programKeyOf(kept.key).catch(() => { throw new PairingError('version', '상대의 답이 정해진 꼴이 아닙니다.'); });
  }
  const transcript = pairingTranscript({ origin, authority, request, client, server, scopes: wanted, ...(kept ? { remember: { pageKey: kept.pageKey, memory: kept.memory, programKey: kept.key } } : {}) });

  let attemptsLeft = PAIR_ATTEMPTS;
  while (attemptsLeft > 0) {
    const code = desktop?.secret ?? await readCode({ attemptsLeft, expiresIn: Number(asked.json?.expiresIn) || 0, ...(remember ? { remember: Boolean(kept) } : {}) });
    let key;
    // salt가 정해진 글자여도 풀리지 않는 꼴일 수 있다. 그것도 상대가 이 버전을 제대로 말하지 않는 것이다.
    try { key = await keyOf(code, salt); } catch { throw new PairingError('version', '상대의 답이 정해진 꼴이 아닙니다.'); }
    const answer = await post('/v1/pair/token', { request, proof: await proofOf(key, 'client\n' + transcript) });
    if (answer.status === 200) {
      const { token, proof, expiresAt } = answer.json ?? {};
      // 답한 쪽이 코드를 아는지 확인한다. 아니면 토큰이라고 온 것을 돌려주지 않는다.
      if (typeof token !== 'string' || !TOKEN68.test(token) || typeof proof !== 'string' || !same(proof, await proofOf(key, 'server\n' + transcript + '\n' + token)))
        throw new PairingError('server', '답한 프로그램이 코드를 알지 못합니다. axioth serve가 아닙니다.');
      let remembered = null;
      if (kept && !answer.json?.remember) rememberProblem = 'program';
      else if (kept) {
        // 기한은 이쪽에서도 센다. 상대가 더 길게 말해도 30일을 넘기지 않는다.
        const now = Date.now(), most = now + REMEMBER_DAYS * 24 * 3600_000, said = Date.parse(String(isObject(answer.json?.remember) ? answer.json.remember.expiresAt : undefined));
        const until = said <= most ? said : most;
        try {
          await store.put(account, { keys: kept.keys, programKey: kept.key, memory: kept.memory, port, createdAt: now, expiresAt: until });
          remembered = { expiresAt: new Date(until).toISOString() };
        } catch { rememberProblem = 'storage'; }
      }
      return sessionFor({ token, scopes: wanted, expiresAt, address, send, remembered, ...(remember ? { rememberProblem } : {}) });
    }
    if (answer.status === 403 && answer.json?.error === 'code') { attemptsLeft--; continue; }
    if (answer.status === 404) throw new PairingError('expired', '연결 요청이 사라졌습니다. 다시 청하세요.');
    throw new PairingError('refused', `연결 요청을 받지 않았습니다(${answer.status}).`, { status: answer.status, error: answer.json?.error ?? null });
  }
  throw new PairingError('code', '코드가 틀렸습니다. 다시 청해 새 코드를 받으세요.');
}

/**
 * 이 브라우저에 남은 기억. 프로그램을 부르지 않는다(프로그램이 이미 끊었는지는 모른다). 없거나 30일이 지났으면 null.
 * @param {{ account?: string, store?: typeof browserStore }} [options]
 * @returns {Promise<{ port: number, createdAt: string, expiresAt: string } | null>}
 */
export async function rememberedLocal({ account = '', store = browserStore }: LocalOptions = {}) {
  const record = await store.get(accountName(account)).catch(() => null);
  return live(record) ? { port: record.port, createdAt: new Date(record.createdAt).toISOString(), expiresAt: new Date(record.expiresAt).toISOString() } : null;
}

/** 기억 하나로 다시 연결한다. */
async function resume(record: Memory, { port = record.port, origin = globalThis.location?.origin, fetch: send = globalThis.fetch, signal, timeoutMs = PAIR_LIMITS.timeoutMs }: LocalOptions) {
  const authority = serveAuthority(port), address = `http://${authority}`, { memory } = record;
  if (typeof origin !== 'string' || !origin || origin === 'null') throw new PairingError('origin', '이 페이지의 출처를 알 수 없습니다.');
  const post = poster({ address, send, signal, timeoutMs });
  const refused = ({ status, json }: Reply) => {
    const error = json?.error ?? null;
    if (status === 404 && error === 'unknown') return new PairingError('forgotten', '프로그램이 이 브라우저를 기억하지 않습니다. 코드로 다시 연결하세요.');
    if (status === 404 || status === 405 || error === 'version') return new PairingError('version', `상대가 ${REMEMBER_VERSION}을 말하지 않습니다.`);
    if (status === 409 && error === 'no_llm') return new PairingError('llm', 'axioth serve가 --llm 없이 떠 있습니다.');
    return new PairingError('refused', `연결 요청을 받지 않았습니다(${status}).`, { status, error });
  };
  const stranger = () => new PairingError('server', '답한 프로그램이 전에 짝지은 그 프로그램이 아닙니다.');
  const client = b64url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const hello = await post('/v1/remember', { memory, client, version: REMEMBER_VERSION });
  if (hello.status !== 200) throw refused(hello);
  const { request, server, version, proof } = hello.json ?? {};
  if (version !== REMEMBER_VERSION || !tokenString(request) || !tokenString(server)) throw new PairingError('version', '상대의 답이 정해진 꼴이 아닙니다.');
  // 상대를 먼저 확인한다. 내가 부른 주소와 내가 만든 임의의 값에 대한, 짝지을 때 받은 공개 키의 서명이어야 한다.
  const transcript = reconnectTranscript({ origin, authority, memory, request, client, server });
  const programKey = await programKeyOf(record.programKey);
  if (!(await signedBy(programKey, proof, 'program\n' + transcript))) throw stranger();
  const mine = b64url(await globalThis.crypto.subtle.sign(SIGN, record.keys.privateKey, utf8('page\n' + transcript)));
  const answer = await post('/v1/remember/token', { request, proof: mine });
  if (answer.status !== 200) throw refused(answer);
  const { token, expiresAt } = answer.json ?? {};
  if (typeof token !== 'string' || !TOKEN68.test(token) || !(await signedBy(programKey, answer.json?.proof, 'token\n' + transcript + '\n' + token))) throw stranger();
  return sessionFor({ token, scopes: [...REMEMBER_SCOPES], expiresAt, address, send, remembered: { expiresAt: new Date(record.expiresAt).toISOString() } });
}

/**
 * 기억된 브라우저가 코드 없이 다시 연결한다. 상대가 전에 짝지은 그 프로그램임을 확인한 뒤에야 세션을 돌려준다. 범위는 llm:run뿐이다.
 * 토큰은 한 시간 산다. 401을 받으면 이 함수를 다시 부른다.
 * @param {{ account?: string, port?: number, origin?: string, fetch?: typeof fetch, store?: typeof browserStore, signal?: AbortSignal, timeoutMs?: number }} [options]
 *   account: 짝지을 때 준 이름. port: 주지 않으면 짝지은 포트. 나머지는 pairWithLocal과 같다.
 * @returns {ReturnType<typeof pairWithLocal>}
 * @throws {PairingError} none, forgotten, llm, server, version, unreachable, timeout, refused, aborted …
 */
export async function reconnectLocal({ account = '', store = browserStore, ...options }: LocalOptions = {}) {
  const record = await store.get(accountName(account)).catch(() => null);
  if (!live(record)) throw new PairingError('none', '이 브라우저에 남은 기억이 없습니다.');
  return resume(record, options);
}

/**
 * 이 브라우저를 잊는다. 브라우저의 것을 먼저 지우고, 프로그램에도 지우라고 한다. 그 기억으로 연결된 세션은 모두 끝난다(이 탭의 것도, 짝지어 받은 것도).
 * @param {{ account?: string, session?: { fetch: Function } | null, port?: number, origin?: string, fetch?: typeof fetch, store?: typeof browserStore, signal?: AbortSignal, timeoutMs?: number }} [options]
 *   session: 지금 연결된 세션이 있으면 준다. 없으면 한 번 다시 연결해 지운다.
 * @returns {Promise<{ program: boolean }>} program: 프로그램 쪽도 지워졌는가. false면 터미널에서 axioth llm browsers forget으로 지울 수 있다(브라우저의 키가 없어 남은 것은 쓰이지 못한다)
 * @throws {PairingError} storage: 브라우저의 것을 지우지 못했다
 */
export async function forgetLocal({ account = '', session = null, store = browserStore, ...options }: LocalOptions & { session?: { fetch: SessionFetch } | null } = {}) {
  accountName(account);
  let record;
  try { record = await store.get(account); await store.remove(account); } catch { throw new PairingError('storage', '이 브라우저의 저장소를 쓸 수 없습니다.'); }
  const tell = async (s: { fetch: SessionFetch }) => (await s.fetch('/v1/remember/forget', { method: 'POST', signal: AbortSignal.timeout(options.timeoutMs ?? PAIR_LIMITS.timeoutMs) })).status === 200;
  if (session && await tell(session).catch(() => false)) return { program: true };
  if (!live(record)) return { program: false };
  try { return { program: await tell(await resume(record, options)) }; } catch (e) { return { program: isObject(e) && e.reason === 'forgotten' }; }
}

async function probeDatabase(port: number, preferredPlatform?: string, signal?: AbortSignal) {
  try {
    const address = 'http://' + serveAuthority(port);
    const timeout = AbortSignal.timeout(1200);
    const suffix = preferredPlatform ? '?dbPlatform=' + preferredPlatform : '';
    const response = await fetch(address + '/v1/status' + suffix, {
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const info = response.ok ? await readJson(response) : null;
    if (info?.name === 'axioth' && info.dbHelper === true && (!preferredPlatform || info.dbPlatform === preferredPlatform)) {
      return { address, dbRead: info.dbRead === true, drivers: strings(info.drivers) ? info.drivers : undefined, desktop: info.dbDesktop, dbPlatform: info.dbPlatform, inline: info.dbInline === true, loadInline: info.loadInline === true, background: info.dbBackground === true };
    }
  } catch { /* closed port */ }
}

export type DatabaseHelper = NonNullable<Awaited<ReturnType<typeof probeDatabase>>>;
type DiscoveryOptions = { preferredPlatform?: string, signal?: AbortSignal };
type Recovery = { dispose?: () => void, paused?: () => void };
type DatabaseOptions = DiscoveryOptions & {
  projectId?: string;
  scopes?: string[];
  showRecovery?: (options: { container: HTMLDivElement, launchUrl: string, retry: (platform?: string) => void }) => Recovery | void;
};
type HelperFrame = {
  src?: string;
  contentWindow: {postMessage(data: unknown, target: string): void; closed?: boolean; close?(): void} | null;
};
type EmbedOptions = {
  driver?: 'postgres' | 'mysql' | 'sqlserver';
  iframe: HelperFrame;
  helper: Pick<DatabaseHelper, 'address'> & Partial<DatabaseHelper>;
  projectId: string;
  scopes?: string[];
  signal?: AbortSignal;
  onReady?: () => void;
};
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === 'string');

function databaseSession(data: unknown, projectId: string, scopes: string[], helper: EmbedOptions['helper']) {
  const { address } = helper;
  if (!isObject(data) || data.type !== 'axioth.db.connected' || data.projectId !== projectId ||
      typeof data.token !== 'string' || !/^[\w-]{43}$/.test(data.token) || !strings(data.scopes) ||
      !data.scopes.includes('db:schema') || data.scopes.some(s => !['db:schema', 'db:sample', 'db:read'].includes(s) || !scopes.includes(s))) return null;
  return sessionFor({
    address, dbPlatform: helper.dbPlatform, db: data.driver === 'mysql' ? 'MySQL' : data.driver === 'sqlserver' ? 'SQL Server' : 'PostgreSQL', token: data.token, scopes: data.scopes, expiresAt: data.expiresAt,
    send(url, init) {
      init.headers.set('X-Axioth-Project', projectId);
      return fetch(url, init);
    },
  });
}

export async function discoverDatabase({ preferredPlatform, signal }: DiscoveryOptions = {}) {
  if (preferredPlatform && !['windows', 'wsl', 'linux', 'mac', 'docker'].includes(preferredPlatform)) throw new PairingError('platform', '연결 환경을 확인하세요.');
  const results = await Promise.all(Array.from({ length: 21 }, (_, i) => probeDatabase(DEFAULT_PORT + i, preferredPlatform, signal)));
  if (signal?.aborted) throw new PairingError('aborted', '연결을 취소했습니다.');
  const helpers = results.filter((r): r is DatabaseHelper => !!r?.inline);
  return helpers.find(r => r.background) ?? helpers.find(r => r.desktop) ?? helpers[0] ?? null;
}

export async function embedDatabase({ driver, iframe, helper, projectId, scopes = ['db:schema'], signal, onReady }: EmbedOptions) {
  const peer = iframe?.contentWindow;
  const address = helper?.address;
  if ((scopes?.includes('db:read') && !helper?.dbRead) || (driver && !helper?.drivers?.includes(driver)) || !peer || !Array.from({ length: 21 }, (_, i) => 'http://' + serveAuthority(DEFAULT_PORT + i)).includes(address) ||
      typeof projectId !== 'string' || !/^[\w.:-]{1,200}$/.test(projectId) ||
      !Array.isArray(scopes) || !scopes.includes('db:schema') || scopes.some(s => !['db:schema', 'db:sample', 'db:read'].includes(s))) {
    throw new PairingError('project', '연결 환경과 프로젝트를 확인하세요.');
  }
  if (signal?.aborted) throw new PairingError('aborted', '연결을 취소했습니다.');
  return new Promise<ReturnType<typeof sessionFor>>((resolve, reject) => {
    let ready = false;
    const timer = setTimeout(() => finish(new PairingError('timeout', '다시 연결해 주세요.')), 600000);
    const abort = () => finish(new PairingError('aborted', '연결을 취소했습니다.'));
    function finish(...[error, session]: [unknown] | [null, ReturnType<typeof sessionFor>]) {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else if (session) resolve(session);
    };
    const receive = ({ source, origin, data }: MessageEvent<unknown>) => {
      if (!isObject(data)) return;
      if (source !== peer || iframe.contentWindow !== peer || origin !== address || data?.projectId !== projectId) return;
      if (data.type === 'axioth.db.ready') {
        ready = true;
        peer.postMessage({ type: 'axioth.db.open', projectId, scopes, ...(driver && { driver }) }, address);
        onReady?.();
      } else if (ready) {
        const session = databaseSession(data, projectId, scopes, helper);
        if (session && (!driver || data.driver === driver)) finish(null, session);
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    window.addEventListener('message', receive);
    iframe.src = address + '/db-helper?' + new URLSearchParams({ origin: location.origin, projectId });
  });
}

// Call directly from a click. Only the loopback page handles connection details.
export async function openDatabase({ projectId, scopes = ['db:schema'], preferredPlatform, signal, showRecovery }: DatabaseOptions = {}) {
  if (preferredPlatform && !['windows', 'wsl', 'linux', 'mac'].includes(preferredPlatform)) throw new PairingError('platform', '연결 환경을 확인하세요.');
  if (typeof projectId !== 'string' || !/^[\w.:-]{1,200}$/.test(projectId)) throw new PairingError('project', '프로젝트를 확인하세요.');
  if (signal?.aborted) throw new PairingError('aborted', '연결을 취소했습니다.');
  const popup = window.open('', '_blank', 'popup,width=500,height=760');
  if (!popup) throw new PairingError('popup', '팝업을 허용하고 다시 열어 주세요.');
  const cancelled = () => {
    if (popup.closed || signal?.aborted) throw new PairingError(signal?.aborted ? 'aborted' : 'cancelled', '연결을 취소했습니다.');
  };
  const message = popup.document.createElement('p');
  message.textContent = '로컬 연결 도우미를 찾는 중입니다…';
  popup.document.body.style.cssText = 'font:16px system-ui;padding:24px';
  popup.document.body.append(message);
  let recovery: Recovery | null = null;
  try {
    let until = Date.now() + 45000;
    let launch: HTMLAnchorElement | undefined;
    let revision = 0;
    // The host may render installation help in the waiting window. It never sees
    // the approval or its credentials here. Switching must discard in-flight probes.
    const retry = (platform = preferredPlatform) => {
      if (signal?.aborted || popup.closed) return;
      if (platform !== preferredPlatform) {
        if (!['windows', 'wsl'].includes(preferredPlatform ?? '') || !['windows', 'wsl'].includes(platform ?? '')) return;
        preferredPlatform = platform;
        scopes = ['db:schema'];
      }
      revision++;
      until = Date.now() + 45000;
    };
    while (Date.now() < until) {
      cancelled();
      const round = revision;
      const results = await Promise.all(Array.from({ length: 21 }, (_, i) => probeDatabase(DEFAULT_PORT + i, preferredPlatform, signal)));
      cancelled();
      if (round !== revision) continue;
      const helper = results.find(r => r?.background) ?? results.find(r => r?.desktop) ?? results.find(Boolean);
      if (helper) {
        recovery?.dispose?.();
        recovery = null;
        const { address } = helper;
        return await new Promise<ReturnType<typeof sessionFor>>((resolve, reject) => {
          const deadline = Date.now() + 600000;
          function finish(...[error, session]: [unknown] | [null, ReturnType<typeof sessionFor>]) {
            clearInterval(timer);
            window.removeEventListener('message', receive);
            if (error) reject(error);
            else if (session) resolve(session);
          };
          const receive = ({ source, origin, data }: MessageEvent<unknown>) => {
            if (!isObject(data)) return;
            if (source !== popup || origin !== address || signal?.aborted) return;
            if (data?.type === 'axioth.db.ready') popup.postMessage({ type: 'axioth.db.open', projectId, scopes }, address);
            const session = databaseSession(data, projectId, scopes, helper);
            if (session) finish(null, session);
          };
          const timer = setInterval(() => {
            try { cancelled(); } catch (e) { return finish(e); }
            if (Date.now() > deadline) finish(new PairingError('timeout', '다시 연결해 주세요.'));
          }, 300);
          window.addEventListener('message', receive);
          try { popup.location.replace(address + '/db-helper'); } catch (e) { finish(e); }
        });
      }
      if (showRecovery) {
        if (!recovery) {
          const container = popup.document.createElement('div');
          popup.document.body.replaceChildren(container);
          const launchUrl = 'axioth://db?' + new URLSearchParams({ origin: location.origin });
          recovery = showRecovery({ container, launchUrl, retry }) || {};
        }
      } else if (preferredPlatform === 'wsl' || preferredPlatform === 'mac') {
        message.textContent = (preferredPlatform === 'wsl' ? 'WSL' : 'macOS') + '에서 실행 중인 도우미가 없습니다. 연결 환경을 확인하거나 해당 환경에서 axioth serve를 시작하세요.';
      } else if (!launch) {
        message.textContent = '설치한 Axioth 앱을 열고 브라우저에서 허용해 주세요.';
        launch = popup.document.createElement('a');
        launch.href = 'axioth://db?' + new URLSearchParams({ origin: location.origin });
        launch.style.cssText = 'display:inline-block;background:#171717;color:white;padding:12px 20px;border-radius:9px;text-decoration:none';
        launch.textContent = 'Axioth 앱 열기';
        launch.onclick = () => {
          message.textContent = '앱 열기를 요청했습니다. 창이 열리지 않으면 Workspace에서 설치와 브라우저 권한을 확인하세요.';
          if (launch) launch.textContent = '다시 열기';
          retry();
        };
        popup.document.body.append(launch);
      }
      await new Promise(resolve => setTimeout(resolve, 1200));
      // Keep instructions visible during installation, without scanning forever.
      if (recovery && Date.now() >= until) {
        recovery.paused?.();
        const deadline = Date.now() + 600000;
        while (Date.now() >= until && Date.now() < deadline) {
          cancelled();
          await new Promise(resolve => setTimeout(resolve, 300));
        }
      }
    }
    throw new PairingError('unavailable', '앱 설치와 로컬 네트워크 권한을 확인하세요.');
  } finally { recovery?.dispose?.(); popup.close(); }
}
const address = (port: number) => 'http://' + serveAuthority(port);
const local: RequestInit = { redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' };
const problem = (kind: string) => Object.assign(new Error(kind), { kind });

export async function loadEngines(preferred: readonly number[], signal: AbortSignal) {
  const ports = new Set([...preferred, ...Array.from({ length: 21 }, (_, i) => DEFAULT_PORT + i)]);
  const found = await Promise.all([...ports].filter(p => Number.isInteger(p) && p >= 1024 && p <= 65535).map(async port => {
    try {
      const response = await fetch(address(port) + '/v1/status?localLoad=1', {
        ...local, signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
      });
      const status: unknown = response.ok && await response.json();
      if (isObject(status) && status.name === 'axioth' && status.localLoad === true && status.api === 1) return { port, platform: status.dbPlatform, background: status.dbBackground };
    } catch { /* unused port or origin refused */ }
  }));
  return found.filter(item => !!item).sort((a, b) => Number(!preferred.includes(a.port)) - Number(!preferred.includes(b.port)) ||
    (preferred.includes(a.port) ? 0 : Number(!a.background) - Number(!b.background)));
}

export function approval({ projectId, graphSlot, rowNumber, port, iframe, base, files = [], signal, restore = false }: { projectId: string, graphSlot?: string, rowNumber?: boolean, port: number, iframe?: (HelperFrame & Pick<HTMLIFrameElement, 'removeAttribute'>) | null, base?: string, files?: unknown[], signal: AbortSignal, restore?: boolean }) {
  const origin = address(port);
  if (signal.aborted) throw problem('cancelled');
  const params = new URLSearchParams({ origin: location.origin, projectId, base: base || 'https://example.org/data/' });
  if (graphSlot !== undefined) {
    if (!/^[\w-]{1,80}$/.test(graphSlot)) throw problem('project');
    params.set('graphSlot', graphSlot);
    if (rowNumber) params.set('rowNumber', '1');
  }
  if (restore) params.set('restore', '1');
  if (iframe) params.set('inline', '1');
  const url = origin + '/load-helper?' + params;
  const popup = iframe ? iframe.contentWindow : window.open(url, '_blank', 'popup,width=620,height=780');
  if (!popup) throw problem('popup');
  return new Promise<{ port: number, scopes: string[], fetch: SessionFetch }>((resolve, reject) => {
    let ready = false;
    const finish = (...[error, token]: [string] | [null, string]) => {
      clearInterval(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', cancel);
      if (iframe) iframe.removeAttribute('src');
      else popup.close?.();
      if (error) reject(problem(error));
      else resolve({
        port, scopes: ['graph:read'],
        fetch(path: string, init: RequestInit = {}) {
          const url = new URL(path, origin);
          if (url.origin !== origin || !url.pathname.startsWith('/v1/')) throw problem('expired');
          return fetch(url, {
            ...init, ...local,
            headers: { ...init.headers, Authorization: 'Bearer ' + token, 'X-Axioth-Project': projectId },
          });
        },
      });
    };
    const receive = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (!isObject(data)) return;
      if (event.source !== popup || event.origin !== origin || data?.projectId !== projectId) return;
      if (graphSlot && data.graphSlot !== graphSlot) return finish('offline');
      if (data.type === 'axioth:load-ready') {
        ready = true;
        if (!restore && files.length) popup.postMessage({ type: 'axioth:load-files', projectId, files }, origin);
      }
      if (ready && data.type === 'axioth:load-approved' && typeof data.token === 'string' && data.token &&
          Array.isArray(data.scopes) && (restore ? data.scopes.length === 1 && data.scopes[0] === 'graph:read' : data.scopes.includes('graph:read') && data.scopes.includes('load:run'))) finish(null, data.token);
    };
    const cancel = () => finish('cancelled');
    const deadline = Date.now() + 20000;
    const timer = setInterval(() => {
      if (popup.closed) cancel();
      else if (!ready && Date.now() > deadline) finish('offline');
    }, 350);
    window.addEventListener('message', receive);
    signal.addEventListener('abort', cancel, { once: true });
    if (iframe) iframe.src = url;
  });
}

type Transcript = { origin: string, authority: string, client: string, server: string, request: string };
type Memory = { keys: CryptoKeyPair, memory: string, programKey: string, port: number, createdAt: number, expiresAt: number };
export type PairRecord = Memory | { keys: CryptoKeyPair, memory?: undefined };
export interface PairStore {
  get(account: string): Promise<PairRecord | null | undefined>;
  put(account: string, record: PairRecord): Promise<unknown>;
  remove(account: string): Promise<unknown>;
}
type Transport = { send: typeof fetch, signal?: AbortSignal };
type LocalOptions = { port?: number, account?: string, origin?: string, fetch?: typeof fetch, signal?: AbortSignal, timeoutMs?: number, store?: PairStore };
type Launch = (url: string, client: string) => void;
export interface PairOptions extends Omit<LocalOptions, 'port'> {
  port?: unknown;
  scopes?: unknown;
  /** Accepted for compatibility. The client nonce is always generated locally. */
  client?: string;
  launch?: boolean;
  onLaunch?: Launch;
  remember?: boolean;
  readCode?: (state: { attemptsLeft: number, expiresIn: number, remember?: boolean }) => string | Promise<string>;
}
type RememberProblem = 'unsupported' | 'program' | 'storage' | null;
type SessionFetch = (path: string, init?: RequestInit) => Promise<Response>;
export interface PairSession {
  token: string;
  scopes: string[];
  expiresAt: string;
  address: string;
  port: number;
  remembered: { expiresAt: string } | null;
  rememberProblem?: RememberProblem;
  fetch: SessionFetch;
}
type SessionInput = Omit<PairSession, 'fetch' | 'port' | 'remembered' | 'expiresAt'> & {
  expiresAt: unknown;
  remembered?: PairSession['remembered'];
  send(url: string, init: RequestInit & { headers: Headers }): Promise<Response>;
  dbPlatform?: unknown;
  db?: string;
};
type JsonObject = Record<string, unknown>;
type Reply = { status: number, json: JsonObject | null };
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object';
const tokenString = (v: unknown): v is string => typeof v === 'string' && TOKEN68.test(v);
