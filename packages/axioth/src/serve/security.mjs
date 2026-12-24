// axioth serve의 문지기: 어느 출처의 페이지가, 어떤 허락을 받아, 무엇까지 읽을 수 있는가.
//
//   Host      요청의 Host가 127.0.0.1:<포트>가 아니면 받지 않는다(421). 다른 이름으로 이 주소를 가리키게 하는 공격(DNS 리바인딩)을 막는다.
//             localhost도 받지 않는다: 그 이름은 ::1로도 풀리고, 거기에는 다른 프로그램이 같은 포트 번호로 앉아 있을 수 있다.
//   Origin    허용 목록에 글자 그대로 있는 출처에만 CORS 머리를 준다. 와일드카드가 없고 쿠키를 쓰지 않는다.
//   짝짓기    페이지가 연결을 청하면 서버가 일회용 코드를 만들어 터미널에만 보인다. 사람이 그 코드를 페이지에 입력한다.
//             코드는 오가지 않는다: 페이지와 서버가 코드에서 같은 열쇠를 만들어, 서로 그 열쇠를 안다는 증명만 주고받는다.
//             증명에는 페이지가 부른 주소(127.0.0.1:<포트>)가 들어간다. 사이에 낀 프로그램은 다른 포트에 있으므로, 그것이 넘겨준 증명은 맞지 않는다.
//   토큰      추측할 수 없는 값(256비트). 서버에는 해시만 둔다. 그 출처에서만, 12시간 동안, 터미널에 보인 범위만.
//   범위      graph:read(질의, 적재본 목록, 모델), db:schema(테이블과 열), db:sample(표본 행). 쓰는 일은 범위에 없다: 브라우저는 적재를 시작하거나 지우지 못한다.
//             llm:run(내 AI에 글 하나를 보내 JSON 하나를 받는다)은 성격이 다르다: 읽는 것이 아니라 내 계정의 사용량을 쓴다. serve를 --llm으로 띄웠을 때만 내준다.
import { createHash, createHmac, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { PAIR_ATTEMPTS, PAIR_KDF, PAIR_SCOPES, PAIR_VERSION, normalizeCode, pairingTranscript } from '@axioth/core/pairing';

export { PAIR_VERSION, normalizeCode, pairingTranscript };

export const SCOPES = [...PAIR_SCOPES];
export const DEFAULT_ORIGINS = ['https://workspace.axioth.com', 'https://studio.axioth.com'];
export const DEFAULT_PORT = 17880;
/** 기본 포트가 쓰이고 있을 때 옮겨 가 볼 수. */
export const PORT_TRIES = 20;
export const TOKEN_HOURS = 12;
/**
 * 짝짓기의 한도.
 *   seconds      코드가 사는 시간(초)
 *   attempts     코드 하나에 틀릴 수 있는 횟수. 넘으면 그 코드를 버린다
 *   perOrigin    출처 하나가 한 번에 띄워 둘 수 있는 코드의 수
 *   pending      모든 출처를 합쳐 띄워 둘 수 있는 코드의 수
 *   perMinute    출처 하나가 1분에 청할 수 있는 횟수
 *   sessions     살아 있는 토큰의 수
 *   codeLength   코드의 글자 수. 글자는 32가지이므로 글자마다 5비트다(10글자면 50비트)
 */
export const PAIRING = { seconds: 120, attempts: PAIR_ATTEMPTS, perOrigin: 3, pending: 12, perMinute: 6, sessions: 20, codeLength: 10 };
/** 코드에서 열쇠를 만드는 계산은 버전에 묶인 상수다(@axioth/core/pairing의 PAIR_KDF). 바꿀 손잡이가 없다: 페이지도 서버도 응답이나 옵션으로 약하게 만들 수 없다. */
/** 코드의 글자: 헷갈리는 것(0과 O, 1과 I)을 뺀 32가지. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const derive = promisify(pbkdf2);

/** 허용할 출처 하나를 확인해 정해진 꼴로 돌려준다. https이거나, http면 이 컴퓨터여야 한다. 경로와 와일드카드는 받지 않는다. */
export function checkOrigin(value) {
  let u;
  try { u = new URL(String(value)); } catch { u = null; }
  if (!u || u.origin === 'null' || String(value).includes('*') || u.pathname !== '/' || u.search || u.hash || u.username || u.password || String(value).replace(/\/$/, '') !== u.origin)
    throw new Error(`출처는 https://이름[:포트] 꼴로 적습니다(경로와 *는 쓸 수 없습니다): ${value}`);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) throw new Error(`출처는 https여야 합니다. http는 이 컴퓨터(localhost, 127.0.0.1)만 됩니다: ${value}`);
  return u.origin;
}

/** 이 서버의 주소. 페이지는 이 글자 그대로 부르고, 짝짓기의 증명에도 이 글자 그대로 넣는다. */
export const authorityOf = (port) => `127.0.0.1:${port}`;
/** 이 요청의 Host가 우리가 연 주소인가. */
export const hostAllowed = (host, port) => host === authorityOf(port);

/** 바인딩할 주소: 이 컴퓨터만. 그 밖의 주소(0.0.0.0, 사내 주소)는 받지 않는다. */
export function checkBind(host = '127.0.0.1') {
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`axioth serve는 이 컴퓨터(127.0.0.1)에만 엽니다. ${host}에는 열지 않습니다: 인증서와 사용자 확인 없이 네트워크에 그래프를 내놓게 됩니다.`);
  return '127.0.0.1';
}

const sha256 = (text) => createHash('sha256').update(text).digest();
const b64url = (bytes) => bytes.toString('base64url');

/** 코드를 읽기 좋게 다섯 글자씩 끊는다. */
export const formatCode = (code) => code.replace(/(.{5})(?=.)/g, '$1-');

/**
 * 짝짓기의 계산. 페이지는 같은 계산을 WebCrypto로 한다(@axioth/core/pairing). 상수와 기록의 꼴은 거기서 가져오고, 계산은 여기서 Node의 crypto로 따로 한다.
 *   열쇠   PBKDF2-HMAC-SHA256(코드, salt, 60만 번) 32바이트. 코드는 normalizeCode를 거친 글, salt는 base64url을 푼 바이트
 *   기록   pairingTranscript의 일곱 줄. 무엇에 대한 증명인지를 못박는다
 *   증명   base64url(HMAC-SHA256(열쇠, 역할 + "\n" + 기록 [+ "\n" + 토큰]))
 */
export async function pairingKey(code, salt) {
  return derive(normalizeCode(code), Buffer.from(salt, 'base64url'), PAIR_KDF.iterations, PAIR_KDF.bytes, 'sha256');
}
/** @param {Buffer} key @param {'client' | 'server'} role @param {string} transcript @param {string} [token] 서버의 증명에는 내주는 토큰도 넣는다 */
export const pairingProof = (key, role, transcript, token) => createHmac('sha256', key).update(role + '\n' + transcript + (token ? '\n' + token : '')).digest('base64url');

/**
 * 짝짓기와 토큰의 장부. 시계와 난수를 바꿔 끼울 수 있다(시험용).
 * @param {{ origins: string[], port: number, scopes?: string[], notify?: (event: object) => void, now?: () => number, random?: (n: number) => Buffer }} options
 *   scopes: 이 서버가 내줄 수 있는 범위. DB를 열지 않는 서버는 db 범위를, LLM 실행을 켜지 않은 서버는 llm:run을 빼고 준다: 열리지 않을 것을 허락해 달라고 터미널에 띄우지 않는다.
 *   notify: 터미널에 알릴 일. { type: 'code', origin, scopes, code, seconds, waiting } | { type: 'paired', origin, scopes, expiresAt } | { type: 'locked' | 'expired', origin }
 *   코드는 notify로만 나간다. HTTP 응답에는 싣지 않는다.
 */
export function gatekeeper({ origins, port, scopes: offered = SCOPES, notify = () => {}, now = Date.now, random = randomBytes }) {
  const allowed = new Set(origins.map(checkOrigin));
  const authority = authorityOf(port);
  /** @type {Map<string, { origin: string, scopes: string[], created: number, attempts: number, transcript: string, key: Buffer }>} */
  const requests = new Map();
  /** @type {{ hash: Buffer, origin: string, scopes: string[], expires: number }[]} */
  let sessions = [];
  const recent = new Map(); // 출처 → 최근 요청 시각들
  const sweep = () => {
    const t = now();
    for (const [id, r] of requests) if (t - r.created > PAIRING.seconds * 1000) { requests.delete(id); notify({ type: 'expired', origin: r.origin }); }
    sessions = sessions.filter((s) => s.expires > t);
  };
  const newCode = () => [...random(PAIRING.codeLength)].map((b) => CODE_ALPHABET[b & 31]).join('');
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

  return {
    origins: [...allowed],
    authority,
    originAllowed: (origin) => allowed.has(origin),
    /**
     * 짝짓기를 청한다. client는 페이지가 만든 임의의 값(base64url, 16바이트 이상)이다.
     * 코드를 만들어 터미널에 알리고(notify), 페이지에는 증명을 만드는 데 쓸 값들만 돌려준다.
     * @returns {Promise<{ status: number, body: object }>}
     */
    async request(origin, { scopes, client, version }) {
      sweep();
      if (!allowed.has(origin)) return { status: 403, body: { error: 'origin' } };
      // 다른 버전의 계산을 기대하는 페이지와는 하지 않는다(버전을 적지 않은 요청은 이 버전으로 본다).
      if (version !== undefined && version !== PAIR_VERSION) return { status: 400, body: { error: 'version', supported: PAIR_VERSION } };
      if (typeof client !== 'string' || !/^[A-Za-z0-9_-]{22,86}$/.test(client)) return { status: 400, body: { error: 'client' } };
      if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !offered.includes(s)) || new Set(scopes).size !== scopes.length) return { status: 400, body: { error: 'scopes', allowed: offered } };
      const t = now();
      const times = (recent.get(origin) ?? []).filter((x) => t - x < 60_000);
      if (times.length >= PAIRING.perMinute) return { status: 429, body: { error: 'too_many' } };
      // 한 출처가 다른 출처의 자리를 쓰지 못하게, 띄워 둘 수 있는 수는 출처마다 센다.
      const waiting = [...requests.values()];
      if (waiting.filter((r) => r.origin === origin).length >= PAIRING.perOrigin || waiting.length >= PAIRING.pending) return { status: 429, body: { error: 'busy' } };
      recent.set(origin, [...times, t]);
      const id = b64url(random(16)), server = b64url(random(32)), salt = b64url(random(16)), code = newCode();
      const entry = { origin, scopes: SCOPES.filter((s) => scopes.includes(s)), created: t, attempts: 0, key: null, transcript: null };
      entry.transcript = pairingTranscript({ origin, authority, request: id, client, server, scopes: entry.scopes });
      // 자리를 먼저 잡고(한도가 동시에 온 요청에도 지켜지게) 열쇠를 만든다.
      requests.set(id, entry);
      try { entry.key = await pairingKey(code, salt); } catch (e) { requests.delete(id); throw e; }
      notify({ type: 'code', origin, scopes: entry.scopes, code: formatCode(code), seconds: PAIRING.seconds, waiting: requests.size });
      return { status: 202, body: { request: id, server, salt, version: PAIR_VERSION, scopes: entry.scopes, expiresIn: PAIRING.seconds, attempts: PAIRING.attempts } };
    },
    /**
     * 페이지의 증명이 맞으면 토큰을 한 번 내준다. 응답에는 서버도 코드를 안다는 증명이 들어간다.
     * 틀리면 그 코드의 남은 횟수가 줄고, 다 쓰면 코드를 버린다.
     * @returns {{ status: number, body: object }}
     */
    redeem(origin, { request, proof }) {
      sweep();
      const entry = typeof request === 'string' ? requests.get(request) : undefined;
      // 없는 요청, 다른 출처, 아직 열쇠를 만드는 중인 요청은 같은 답을 받는다.
      if (!entry || entry.origin !== origin || !entry.key) return { status: 404, body: { error: 'unknown' } };
      if (typeof proof !== 'string' || !same(proof, pairingProof(entry.key, 'client', entry.transcript))) {
        entry.attempts++;
        const left = PAIRING.attempts - entry.attempts;
        if (left <= 0) { requests.delete(request); notify({ type: 'locked', origin }); }
        return { status: 403, body: { error: 'code', attemptsLeft: Math.max(left, 0) } };
      }
      requests.delete(request);
      if (sessions.length >= PAIRING.sessions) sessions.shift();
      const token = b64url(random(32));
      const expires = now() + TOKEN_HOURS * 3600_000;
      sessions.push({ hash: sha256(token), origin, scopes: entry.scopes, expires });
      const expiresAt = new Date(expires).toISOString();
      notify({ type: 'paired', origin, scopes: entry.scopes, expiresAt });
      return { status: 200, body: { token, scopes: entry.scopes, expiresAt, proof: pairingProof(entry.key, 'server', entry.transcript, token) } };
    },
    /**
     * 요청의 토큰을 확인한다. 장부의 모든 토큰과 같은 시간에 견준다(먼저 맞았다고 일찍 끝내지 않는다).
     * @returns {{ origin: string, scopes: string[], expires: number } | null}
     */
    session(origin, authorization) {
      sweep();
      const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(authorization ?? '');
      const hash = sha256(m ? m[1] : '');
      let found = null;
      for (const s of sessions) if (timingSafeEqual(hash, s.hash) && s.origin === origin) found = s;
      return m ? found : null;
    },
    /** 토큰을 버린다(페이지가 끝낼 때). */
    revoke(origin, authorization) {
      const s = this.session(origin, authorization);
      if (s) sessions = sessions.filter((x) => x !== s);
      return Boolean(s);
    },
    counts: () => (sweep(), { sessions: sessions.length, pending: requests.size }),
  };
}
