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
// 서버(packages/axioth/src/serve/security.mjs)는 여기의 상수와 기록의 꼴을 가져다 쓰고, 계산은 Node의 crypto로 따로 한다.

/** 주고받는 꼴의 버전. 아래 계산(PAIR_KDF)과 기록의 꼴이 이 글자에 묶여 있다. */
export const PAIR_VERSION = 'axioth-pair/1';
/** 이 버전에서 코드로 열쇠를 만드는 계산. 바꾸려면 버전을 바꾼다. */
export const PAIR_KDF = Object.freeze({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, bytes: 32 });
/** 코드 하나에 틀릴 수 있는 횟수. */
export const PAIR_ATTEMPTS = 3;
/** 청할 수 있는 범위. 기록에는 이 차례로 적는다. */
export const PAIR_SCOPES = Object.freeze(['graph:read', 'db:schema', 'db:sample', 'llm:run']);
export const DEFAULT_PORT = 17880;
/** 요청 하나를 기다리는 시간(밀리초)과, 답 하나에서 읽는 크기의 끝(바이트). 답하지 않거나 끝없이 보내는 상대가 페이지를 붙잡아 두지 못하게 한다. */
export const PAIR_LIMITS = Object.freeze({ timeoutMs: 15_000, maxBytes: 64 * 1024 });

/** 사람이 적은 코드를 정해진 꼴로: 대문자로 바꾸고 코드의 글자(2-9, I와 O를 뺀 A-Z)가 아닌 것(줄표, 빈칸)을 뺀다. */
export const normalizeCode = (text) => String(text).toUpperCase().replace(/[^2-9A-HJ-NP-Z]/g, '');

/**
 * 증명이 덮는 글: 일곱 줄을 줄바꿈으로 잇는다. 무엇에 대한 증명인지를 못박는다.
 * @param {{ origin: string, authority: string, request: string, client: string, server: string, scopes: string[] }} t authority: 페이지가 부른 주소 "127.0.0.1:<포트>"
 */
export const pairingTranscript = ({ origin, authority, request, client, server, scopes }) => [PAIR_VERSION, origin, authority, request, client, server, scopes.join(' ')].join('\n');

/** 이 컴퓨터의 axioth serve 주소. 글자 그대로 127.0.0.1이다(localhost는 ::1로도 풀리고, 거기에는 다른 프로그램이 앉아 있을 수 있다). */
export function serveAuthority(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new PairingError('port', '포트는 1024에서 65535 사이의 정수입니다.');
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
 *   server                답한 쪽이 코드를 알지 못한다: 진짜 axioth serve가 아니다. 토큰은 버렸다
 *   timeout               상대가 정한 시간 안에 답하지 않았다
 *   aborted               부른 쪽이 그만두었다(signal)
 */
export class PairingError extends Error {
  constructor(reason, message, extra = {}) {
    super(message ?? reason);
    this.name = 'PairingError';
    this.reason = reason;
    Object.assign(this, extra);
  }
}

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const utf8 = (text) => new TextEncoder().encode(text);
const TOKEN68 = /^[A-Za-z0-9_-]{16,200}$/;

/** 답의 본문을 정한 크기까지만 읽어 JSON으로. 넘치거나 JSON이 아니면 null. */
async function readJson(response) {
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
    if (e?.name === 'AbortError' || e?.name === 'TimeoutError') throw e;
    return null;
  }
}

async function keyOf(code, salt) {
  const { subtle } = globalThis.crypto;
  const material = await subtle.importKey('raw', utf8(normalizeCode(code)), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: PAIR_KDF.name, hash: PAIR_KDF.hash, salt: fromB64url(salt), iterations: PAIR_KDF.iterations }, material, PAIR_KDF.bytes * 8);
  return subtle.importKey('raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
const proofOf = async (key, text) => b64url(await globalThis.crypto.subtle.sign('HMAC', key, utf8(text)));
/** 길이와 글자를 모두 본 뒤에 같은지 말한다. */
const same = (a, b) => { let diff = a.length ^ b.length; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1)); return diff === 0; };

/**
 * 이 컴퓨터의 axioth serve와 짝짓고 토큰을 받는다.
 * @param {{ port?: number, scopes: string[], readCode: (state: { attemptsLeft: number, expiresIn: number }) => string | Promise<string>, origin?: string, fetch?: typeof fetch, signal?: AbortSignal, timeoutMs?: number }} options
 *   port: axioth serve의 포트. 주소는 이 번호에서만 만든다.
 *   scopes: 청할 범위. readCode: 사람이 터미널에서 읽어 적은 코드를 돌려준다. 코드가 틀리면 남은 횟수와 함께 다시 불린다.
 *   origin: 이 페이지의 출처. 브라우저에서는 주지 않는다(location.origin). fetch: 브라우저 밖에서 돌릴 때 넣는다.
 *   signal: 그만두게 할 때. timeoutMs: 요청 하나를 기다리는 시간(기본 15초). 사람이 코드를 적는 동안은 재지 않는다.
 * @returns {Promise<{ token: string, scopes: string[], expiresAt: string, address: string, fetch: (path: string, init?: RequestInit) => Promise<Response> }>}
 *   서버의 증명을 확인한 뒤의 토큰. fetch는 그 토큰을 짝지은 주소로만 보낸다(path는 "/v1/…").
 * @throws {PairingError}
 */
export async function pairWithLocal({ port = DEFAULT_PORT, scopes, readCode, origin = globalThis.location?.origin, fetch: send = globalThis.fetch, signal, timeoutMs = PAIR_LIMITS.timeoutMs } = {}) {
  // 주소는 여기서 한 번 만든다. 아래의 모든 요청과 증명이 이 값을 쓴다.
  const authority = serveAuthority(port);
  const address = `http://${authority}`;
  if (typeof origin !== 'string' || !origin || origin === 'null') throw new PairingError('origin', '이 페이지의 출처를 알 수 없습니다.');
  if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !PAIR_SCOPES.includes(s))) throw new PairingError('scopes', `범위는 ${PAIR_SCOPES.join(', ')} 가운데서 고릅니다.`);
  const wanted = PAIR_SCOPES.filter((s) => scopes.includes(s));
  const post = async (path, body) => {
    if (signal?.aborted) throw new PairingError('aborted', '그만두었습니다.');
    // 요청마다 시간을 잰다. 답의 머리만이 아니라 본문을 다 읽을 때까지다.
    const control = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; control.abort(); }, timeoutMs);
    const stop = () => control.abort();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      let response;
      const gone = new Promise((_, reject) => { control.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }); });
      try { response = await Promise.race([send(address + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: control.signal }), gone]); } catch {
        if (timedOut) throw new PairingError('timeout', `${address}가 ${Math.round(timeoutMs / 1000)}초 안에 답하지 않았습니다.`);
        if (signal?.aborted) throw new PairingError('aborted', '그만두었습니다.');
        throw new PairingError('unreachable', `${address}에 답하는 프로그램이 없습니다.`);
      }
      // 답하지 않는 상대를 fetch가 스스로 끊지 못할 때(끊는 신호를 모르는 fetch)에도 정한 시간에 끝낸다.
      const late = new Promise((_, reject) => { control.signal.addEventListener('abort', () => reject(new PairingError(timedOut ? 'timeout' : 'aborted', timedOut ? `${address}가 ${Math.round(timeoutMs / 1000)}초 안에 답하지 않았습니다.` : '그만두었습니다.')), { once: true }); });
      const json = await Promise.race([readJson(response).catch(() => null), late]);
      return { status: response.status, json };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  };

  const client = b64url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const asked = await post('/v1/pair', { scopes: wanted, client, version: PAIR_VERSION });
  if (asked.status !== 202) throw new PairingError('refused', `연결 요청을 받지 않았습니다(${asked.status}).`, { status: asked.status, error: asked.json?.error ?? null });
  const { request, server, salt, version } = asked.json ?? {};
  // 계산은 버전에 묶여 있다. 다른 버전을 말하는 상대와는 하지 않는다(응답이 계산을 정하게 두지 않는다).
  if (version !== PAIR_VERSION) throw new PairingError('version', `상대가 ${PAIR_VERSION}을 말하지 않습니다.`);
  if (![request, server, salt].every((v) => typeof v === 'string' && TOKEN68.test(v))) throw new PairingError('version', '상대의 답이 정해진 꼴이 아닙니다.');
  // 기록에는 내가 청한 범위와 내가 부른 주소를 넣는다. 상대가 돌려준 값으로 바꾸지 않는다.
  const transcript = pairingTranscript({ origin, authority, request, client, server, scopes: wanted });

  let attemptsLeft = PAIR_ATTEMPTS;
  while (attemptsLeft > 0) {
    const code = await readCode({ attemptsLeft, expiresIn: Number(asked.json.expiresIn) || 0 });
    let key;
    // salt가 정해진 글자여도 풀리지 않는 꼴일 수 있다. 그것도 상대가 이 버전을 제대로 말하지 않는 것이다.
    try { key = await keyOf(code, salt); } catch { throw new PairingError('version', '상대의 답이 정해진 꼴이 아닙니다.'); }
    const answer = await post('/v1/pair/token', { request, proof: await proofOf(key, 'client\n' + transcript) });
    if (answer.status === 200) {
      const { token, proof, expiresAt } = answer.json ?? {};
      // 답한 쪽이 코드를 아는지 확인한다. 아니면 토큰이라고 온 것을 돌려주지 않는다.
      if (typeof token !== 'string' || !TOKEN68.test(token) || typeof proof !== 'string' || !same(proof, await proofOf(key, 'server\n' + transcript + '\n' + token)))
        throw new PairingError('server', '답한 프로그램이 코드를 알지 못합니다. axioth serve가 아닙니다.');
      return {
        token, scopes: wanted, expiresAt: String(expiresAt ?? ''), address,
        fetch(path, init = {}) {
          if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) throw new TypeError('경로는 /로 시작합니다.');
          // 부른 쪽의 머리는 그대로 두고(객체든 Headers든 쌍의 목록이든) 토큰만 더한다.
          const headers = new Headers(init.headers ?? {});
          headers.set('authorization', `Bearer ${token}`);
          return send(address + path, { ...init, headers });
        },
      };
    }
    if (answer.status === 403 && answer.json?.error === 'code') { attemptsLeft--; continue; }
    if (answer.status === 404) throw new PairingError('expired', '연결 요청이 사라졌습니다. 다시 청하세요.');
    throw new PairingError('refused', `연결 요청을 받지 않았습니다(${answer.status}).`, { status: answer.status, error: answer.json?.error ?? null });
  }
  throw new PairingError('code', '코드가 틀렸습니다. 다시 청해 새 코드를 받으세요.');
}
