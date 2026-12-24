// axioth serve의 문지기: 어느 출처의 페이지가, 어떤 허락을 받아, 무엇까지 읽을 수 있는가.
//
//   Host      요청의 Host가 127.0.0.1:<포트>나 localhost:<포트>가 아니면 받지 않는다(421). 다른 이름으로 이 주소를 가리키게 하는 공격(DNS 리바인딩)을 막는다.
//   Origin    허용 목록에 글자 그대로 있는 출처에만 CORS 머리를 준다. 와일드카드가 없고 쿠키를 쓰지 않는다.
//   짝짓기    페이지가 임의의 값을 만들어 그 해시만 보낸다. 터미널에 출처와 코드와 범위가 뜨고, 사람이 y로 승인해야 토큰이 나온다.
//             토큰은 그 값을 아는 쪽(요청한 페이지)만, 같은 출처에서만 받아 갈 수 있다.
//   토큰      추측할 수 없는 값(256비트). 서버에는 해시만 둔다. 그 출처에서만, 12시간 동안, 승인받은 범위만.
//   범위      graph:read(질의, 적재본 목록, 모델), db:schema(테이블과 열), db:sample(표본 행). 쓰는 일은 범위에 없다: 브라우저는 적재를 시작하거나 지우지 못한다.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const SCOPES = ['graph:read', 'db:schema', 'db:sample'];
export const DEFAULT_ORIGINS = ['https://workspace.axioth.com', 'https://studio.axioth.com'];
export const DEFAULT_PORT = 17880;
/** 기본 포트가 쓰이고 있을 때 옮겨 가 볼 수. */
export const PORT_TRIES = 20;
export const TOKEN_HOURS = 12;
/** 승인을 기다리는 시간(초), 한 번에 기다릴 수 있는 요청 수, 출처 하나가 1분에 낼 수 있는 요청 수, 살아 있는 토큰 수. */
export const PAIRING = { seconds: 120, pending: 3, perMinute: 6, sessions: 20 };

const LOOPBACK = new Set(['localhost', '127.0.0.1']);

/** 허용할 출처 하나를 확인해 정해진 꼴로 돌려준다. https이거나, http면 이 컴퓨터여야 한다. 경로와 와일드카드는 받지 않는다. */
export function checkOrigin(value) {
  let u;
  try { u = new URL(String(value)); } catch { u = null; }
  if (!u || u.origin === 'null' || String(value).includes('*') || u.pathname !== '/' || u.search || u.hash || u.username || u.password || String(value).replace(/\/$/, '') !== u.origin)
    throw new Error(`출처는 https://이름[:포트] 꼴로 적습니다(경로와 *는 쓸 수 없습니다): ${value}`);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) throw new Error(`출처는 https여야 합니다. http는 이 컴퓨터(localhost, 127.0.0.1)만 됩니다: ${value}`);
  return u.origin;
}

/** 이 요청의 Host가 우리가 연 주소인가. */
export const hostAllowed = (host, port) => host === `127.0.0.1:${port}` || host === `localhost:${port}`;

/** 바인딩할 주소: 이 컴퓨터만. 그 밖의 주소(0.0.0.0, 사내 주소)는 받지 않는다. */
export function checkBind(host = '127.0.0.1') {
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`axioth serve는 이 컴퓨터(127.0.0.1)에만 엽니다. ${host}에는 열지 않습니다: 인증서와 사용자 확인 없이 네트워크에 그래프를 내놓게 됩니다.`);
  return '127.0.0.1';
}

const sha256 = (text) => createHash('sha256').update(text).digest();
const b64url = (bytes) => bytes.toString('base64url');
/** 터미널과 페이지가 함께 보여 주는 코드: 페이지가 보낸 해시의 앞 여덟 글자. */
export const pairingCode = (challenge) => (challenge.slice(0, 4) + '-' + challenge.slice(4, 8)).toUpperCase();

/**
 * 짝짓기와 토큰의 장부. 시계와 난수를 바꿔 끼울 수 있다(시험용).
 * @param {{ origins: string[], approve: (request: { origin: string, code: string, scopes: string[] }) => Promise<boolean>, now?: () => number, random?: (n: number) => Buffer }} options
 *   approve: 사람에게 묻는다. 참이면 승인.
 */
export function gatekeeper({ origins, approve, now = Date.now, random = randomBytes }) {
  const allowed = new Set(origins.map(checkOrigin));
  /** @type {Map<string, { origin: string, challenge: Buffer, scopes: string[], created: number, state: 'pending' | 'approved' | 'denied' }>} */
  const requests = new Map();
  /** @type {{ hash: Buffer, origin: string, scopes: string[], expires: number }[]} */
  let sessions = [];
  const recent = new Map(); // 출처 → 최근 요청 시각들
  const sweep = () => {
    const t = now();
    for (const [id, r] of requests) if (t - r.created > PAIRING.seconds * 1000) requests.delete(id);
    sessions = sessions.filter((s) => s.expires > t);
  };

  return {
    origins: [...allowed],
    originAllowed: (origin) => allowed.has(origin),
    /**
     * 짝짓기를 청한다. challenge는 페이지가 만든 임의의 값(verifier)의 SHA-256(16진수 64자)이다.
     * @returns {{ status: number, body: object }}
     */
    request(origin, { challenge, scopes }) {
      sweep();
      if (!allowed.has(origin)) return { status: 403, body: { error: 'origin' } };
      if (typeof challenge !== 'string' || !/^[0-9a-f]{64}$/.test(challenge)) return { status: 400, body: { error: 'challenge' } };
      if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !SCOPES.includes(s)) || new Set(scopes).size !== scopes.length) return { status: 400, body: { error: 'scopes', allowed: SCOPES } };
      const t = now();
      const times = (recent.get(origin) ?? []).filter((x) => t - x < 60_000);
      if (times.length >= PAIRING.perMinute) return { status: 429, body: { error: 'too_many' } };
      if ([...requests.values()].filter((r) => r.state === 'pending').length >= PAIRING.pending) return { status: 429, body: { error: 'busy' } };
      recent.set(origin, [...times, t]);
      const id = b64url(random(16));
      const entry = { origin, challenge: Buffer.from(challenge, 'hex'), scopes: SCOPES.filter((s) => scopes.includes(s)), created: t, state: 'pending' };
      requests.set(id, entry);
      const code = pairingCode(challenge);
      // 사람의 답을 기다린다. 답이 오기 전에 요청이 사라졌으면(시간이 지났다) 승인해도 소용없다.
      Promise.resolve().then(() => approve({ origin, code, scopes: entry.scopes })).then((yes) => { if (requests.get(id) === entry) entry.state = yes ? 'approved' : 'denied'; }, () => { if (requests.get(id) === entry) entry.state = 'denied'; });
      return { status: 202, body: { request: id, code, expiresIn: PAIRING.seconds } };
    },
    /**
     * 승인됐으면 토큰을 한 번 내준다. verifier의 해시가 처음 보낸 challenge와 같아야 하고, 같은 출처여야 한다.
     * @returns {{ status: number, body: object }}
     */
    redeem(origin, { request, verifier }) {
      sweep();
      const entry = typeof request === 'string' ? requests.get(request) : undefined;
      // 없는 요청, 다른 출처, 틀린 값은 같은 답을 받는다.
      if (!entry || entry.origin !== origin || typeof verifier !== 'string' || !timingSafeEqual(sha256(verifier), entry.challenge)) return { status: 404, body: { error: 'unknown' } };
      if (entry.state === 'pending') return { status: 202, body: { state: 'pending' } };
      requests.delete(request);
      if (entry.state === 'denied') return { status: 403, body: { error: 'denied' } };
      if (sessions.length >= PAIRING.sessions) sessions.shift();
      const token = b64url(random(32));
      const expires = now() + TOKEN_HOURS * 3600_000;
      sessions.push({ hash: sha256(token), origin, scopes: entry.scopes, expires });
      return { status: 200, body: { token, scopes: entry.scopes, expiresAt: new Date(expires).toISOString() } };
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
    counts: () => (sweep(), { sessions: sessions.length, pending: [...requests.values()].filter((r) => r.state === 'pending').length }),
  };
}
