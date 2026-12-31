import type { BrowserMemory, createMemories } from './remember.mjs';
import type { Connection, DatabaseVault } from './db-vault.mjs';
import type { graphHost } from './graph-host.mjs';

export interface Desktop {
  vault?: DatabaseVault;
  database?: boolean;
  background?: boolean;
  secret?: string | null;
  until?: number;
  client?: string;
  cancelled?: boolean;
  remember?: boolean;
}
export interface LocalLoad {
  projectId: string;
  restored?: boolean;
  running?: boolean;
  graph?: ReturnType<typeof graphHost>;
  close(): Promise<void>;
  run?(action: string, input: Record<string, unknown>): unknown;
}
interface Grant {
  memory: string | null;
  reconnected: boolean;
  database: { projectId: string; conn: Connection } | null;
  localLoad: LocalLoad | null;
}
export interface Session extends Grant {
  closeRead?: () => Promise<void>;
  hash: Buffer;
  origin: string;
  scopes: string[];
  expires: number;
}
export type GateEvent = { origin: string } & (
  | { type: 'code'; scopes: string[]; code: string; seconds: number; waiting: number; remember?: boolean }
  | { type: 'paired'; scopes: string[]; expiresAt: string; remembered?: string }
  | { type: 'reconnected'; scopes: string[]; expiresAt: string; name: string; label: string }
  | { type: 'forgotten'; name: string }
  | { type: 'locked' | 'expired' }
);
export interface GateOptions {
  desktop?: Desktop | null;
  origins: string[];
  port: number;
  scopes?: string[];
  notify?: (event: GateEvent) => void;
  now?: () => number;
  random?: (size: number) => Buffer;
  memories?: ReturnType<typeof createMemories> | null;
  onEnd?: (session: Session) => void;
}
interface PendingPair {
  origin: string; scopes: string[]; created: number; attempts: number;
  key: Buffer | null; transcript: string | null;
  keep: (ReturnType<typeof newProgramKey> & { id: string; pageKey: string; label: string }) | null;
}
interface Challenge {
  origin: string; created: number; memory: string;
  transcript: string | null; pageKey: string | null; privateKey: string | null;
}
export type Gate = ReturnType<typeof gatekeeper>;

// axioth serve의 문지기: 어느 출처의 페이지가, 어떤 허락을 받아, 무엇까지 읽을 수 있는가.
//
//   Host      요청의 Host가 127.0.0.1:<포트>가 아니면 받지 않는다(421). 다른 이름으로 이 주소를 가리키게 하는 공격(DNS 리바인딩)을 막는다.
//             localhost도 받지 않는다: 그 이름은 ::1로도 풀리고, 거기에는 다른 프로그램이 같은 포트 번호로 앉아 있을 수 있다.
//   Origin    허용 목록에 글자 그대로 있는 출처에만 CORS 머리를 준다. 와일드카드가 없고 쿠키를 쓰지 않는다.
//   짝짓기    페이지가 연결을 청하면 서버가 일회용 코드를 만들어 터미널에만 보인다. 사람이 그 코드를 페이지에 입력한다.
//             코드는 오가지 않는다: 페이지와 서버가 코드에서 같은 열쇠를 만들어, 서로 그 열쇠를 안다는 증명만 주고받는다.
//             증명에는 페이지가 부른 주소(127.0.0.1:<포트>)가 들어간다. 사이에 낀 프로그램은 다른 포트에 있으므로, 그것이 넘겨준 증명은 맞지 않는다.
//   토큰      추측할 수 없는 값(256비트). 서버에는 해시만 둔다. 그 출처에서만, 12시간 동안, 터미널에 보인 범위만.
//   기억      사용자가 고르면 llm:run만 30일 기억한다. 다시 연결할 때는 코드 대신 양쪽이 짝짓기 때 나눈 키로 서로 서명한다(remember.mjs, ADR 0037).
//   범위      graph:read(질의, 적재본 목록, 모델), db:schema(테이블과 열), db:sample(표본 행). metrics:write는 지표 확정과 소비처 등록만 허용한다: 브라우저는 적재를 시작하거나 지우지 못한다.
//             llm:run(내 AI에 글 하나를 보내 JSON 하나를 받는다)은 성격이 다르다: 읽는 것이 아니라 내 계정의 사용량을 쓴다. serve를 --llm으로 띄웠을 때만 내준다.
import { createHash, createHmac, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { PAIR_ATTEMPTS, PAIR_KDF, PAIR_SCOPES, PAIR_VERSION, REMEMBER_SCOPES, REMEMBER_VERSION, normalizeCode, pairingTranscript, reconnectTranscript } from '@axioth/core/pairing';
import { browserLabel, nameOf, newMemoryId, newProgramKey, publicKeyOf, signText, verifyText } from './remember.mjs';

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
/**
 * 기억된 브라우저가 다시 연결할 때의 한도. 한 출처가 1분에 청할 수 있는 횟수와 떠 있을 수 있는 전체의 수는 짝짓기와 같고, 따로 센다.
 *   seconds       일회용 값이 사는 시간(초). 사람이 할 일이 없으므로 짧다
 *   tokenMinutes  다시 연결해 받은 토큰이 사는 시간(분). 지나면 페이지가 다시 서명한다
 */
export const RECONNECT = { seconds: 30, tokenMinutes: 60, pending: PAIRING.pending, perMinute: PAIRING.perMinute, sessions: PAIRING.sessions };
/** 코드에서 열쇠를 만드는 계산은 버전에 묶인 상수다(@axioth/core/pairing의 PAIR_KDF). 바꿀 손잡이가 없다: 페이지도 서버도 응답이나 옵션으로 약하게 만들 수 없다. */
/** 코드의 글자: 헷갈리는 것(0과 O, 1과 I)을 뺀 32가지. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const derive = promisify(pbkdf2);

/** 허용할 출처 하나를 확인해 정해진 꼴로 돌려준다. https이거나, http면 이 컴퓨터여야 한다. 경로와 와일드카드는 받지 않는다. */
export function checkOrigin(value: string) {
  let u;
  try { u = new URL(String(value)); } catch { u = null; }
  if (!u || u.origin === 'null' || String(value).includes('*') || u.pathname !== '/' || u.search || u.hash || u.username || u.password || String(value).replace(/\/$/, '') !== u.origin)
    throw new Error(`출처는 https://이름[:포트] 꼴로 적습니다(경로와 *는 쓸 수 없습니다): ${value}`);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) throw new Error(`출처는 https여야 합니다. http는 이 컴퓨터(localhost, 127.0.0.1)만 됩니다: ${value}`);
  return u.origin;
}

/** 이 서버의 주소. 페이지는 이 글자 그대로 부르고, 짝짓기의 증명에도 이 글자 그대로 넣는다. */
export const authorityOf = (port: number) => `127.0.0.1:${port}`;
/** 이 요청의 Host가 우리가 연 주소인가. */
export const hostAllowed = (host: string, port: number) => host === authorityOf(port);

/** 바인딩할 주소: 이 컴퓨터만. 그 밖의 주소(0.0.0.0, 사내 주소)는 받지 않는다. */
export function checkBind(host = '127.0.0.1') {
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`axioth serve는 이 컴퓨터(127.0.0.1)에만 엽니다. ${host}에는 열지 않습니다: 인증서와 사용자 확인 없이 네트워크에 그래프를 내놓게 됩니다.`);
  return '127.0.0.1';
}

const sha256 = (text: string) => createHash('sha256').update(text).digest();
const b64url = (bytes: Buffer) => bytes.toString('base64url');

/** 코드를 읽기 좋게 다섯 글자씩 끊는다. */
export const formatCode = (code: string) => code.replace(/(.{5})(?=.)/g, '$1-');

/**
 * 짝짓기의 계산. 페이지는 같은 계산을 WebCrypto로 한다(@axioth/core/pairing). 상수와 기록의 꼴은 거기서 가져오고, 계산은 여기서 Node의 crypto로 따로 한다.
 *   열쇠   PBKDF2-HMAC-SHA256(코드, salt, 60만 번) 32바이트. 코드는 normalizeCode를 거친 글, salt는 base64url을 푼 바이트
 *   기록   pairingTranscript의 일곱 줄. 무엇에 대한 증명인지를 못박는다
 *   증명   base64url(HMAC-SHA256(열쇠, 역할 + "\n" + 기록 [+ "\n" + 토큰]))
 */
export async function pairingKey(code: string, salt: string) {
  return derive(normalizeCode(code), Buffer.from(salt, 'base64url'), PAIR_KDF.iterations, PAIR_KDF.bytes, 'sha256');
}
/** @param {Buffer} key @param {'client' | 'server'} role @param {string} transcript @param {string} [token] 서버의 증명에는 내주는 토큰도 넣는다 */
export const pairingProof = (key: Buffer, role: 'client' | 'server', transcript: string, token?: string) => createHmac('sha256', key).update(role + '\n' + transcript + (token ? '\n' + token : '')).digest('base64url');

/**
 * 짝짓기와 토큰의 장부. 시계와 난수를 바꿔 끼울 수 있다(시험용).
 * @param {{ origins: string[], port: number, scopes?: string[], notify?: (event: object) => void, now?: () => number, random?: (n: number) => Buffer, memories?: ReturnType<typeof import('./remember.mjs').createMemories> | null, onEnd?: (session: object) => void }} options
 *   scopes: 이 서버가 내줄 수 있는 범위. DB를 열지 않는 서버는 db 범위를, LLM 실행을 켜지 않은 서버는 llm:run을 빼고 준다: 열리지 않을 것을 허락해 달라고 터미널에 띄우지 않는다.
 *   notify: 터미널에 알릴 일. { type: 'code', origin, scopes, code, seconds, waiting } | { type: 'paired', origin, scopes, expiresAt } | { type: 'locked' | 'expired', origin }
 *     code에 remember가 있으면 페이지가 기억을 청한 것이다(false면 이 자리에 저장할 수 없어 기억하지 않는다). paired의 remembered는 기억한 이름.
 *     | { type: 'reconnected', origin, scopes, expiresAt, name, label } | { type: 'forgotten', origin, name }
 *   코드는 notify로만 나간다. HTTP 응답에는 싣지 않는다.
 *   memories: 기억된 브라우저의 장부. 없으면 기억하지 않는다. onEnd: 기억을 끊어 끝난 세션(돌던 실행을 멈추게 한다).
 */
export function gatekeeper({ desktop, origins, port, scopes: offered = SCOPES, notify = () => {}, now = Date.now, random = randomBytes, memories = null, onEnd = () => {} }: GateOptions) {
  const end = (session: Session) => {
    void session.closeRead?.();
    onEnd(session);
  };
  const allowed = new Set(origins.map(checkOrigin));
  const authority = authorityOf(port);
  /** @type {Map<string, { origin: string, scopes: string[], created: number, attempts: number, transcript: string, key: Buffer }>} */
  const requests = new Map<string, PendingPair>();
  /** 다시 연결하는 중인 것. @type {Map<string, { origin: string, created: number, memory: string, transcript: string, pageKey: string, privateKey: string } | null>} */
  const challenges = new Map<string, Challenge>();
  /** memory: 이 세션이 기대는 기억. 그것이 없어지면 세션도 끝난다. reconnected: 코드 없이 다시 연결한 것인가.
   * @type {{ hash: Buffer, origin: string, scopes: string[], expires: number, memory: string | null, reconnected: boolean }[]} */
  let sessions: Session[] = [];
  // 출처 → 최근 요청 시각들
  const recent = new Map<string, number[]>(), recentReconnects = new Map<string, number[]>();
  /** 이 출처가 지난 1분에 청한 시각들. 시계가 뒤로 갔으면 앞날의 시각은 버린다(시계가 따라올 때까지 막혀 있지 않게). */
  const lastMinute = (map: Map<string, number[]>, origin: string) => { const t = now(); return (map.get(origin) ?? []).filter((x) => x <= t && t - x < 60_000); };
  const sweep = () => {
    const t = now();
    for (const [id, r] of requests) if (t - r.created > PAIRING.seconds * 1000) { requests.delete(id); notify({ type: 'expired', origin: r.origin }); }
    for (const [id, c] of challenges) if (t - c.created > RECONNECT.seconds * 1000 || t < c.created) challenges.delete(id);
    for (const s of sessions) if (s.expires <= t) end(s);
    sessions = sessions.filter((s) => s.expires > t);
  };
  const newCode = () => [...random(PAIRING.codeLength)].map((b) => CODE_ALPHABET[b & 31]).join('');
  const same = (a: string, b: string) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

  /** 토큰 하나를 내준다. 짝지은 것과 다시 연결한 것의 자리는 따로 센다(탭을 여러 번 열어도 짝지은 연결이 밀려나지 않게). */
  const grant = (origin: string, scopes: string[], ms: number, { memory = null, reconnected = false, database = null, localLoad = null }: Partial<Grant> = {}) => {
    const same = sessions.filter((s) => Boolean(s.localLoad) === Boolean(localLoad) && s.reconnected === reconnected && Boolean(s.database) === Boolean(database));
    if (same.length >= (reconnected ? RECONNECT.sessions : PAIRING.sessions)) {
      // Restoring a graph on another page must never evict a live import.
      const victim = same.find(s => !s.localLoad?.running);
      if (!victim) throw new Error('busy');
      sessions = sessions.filter(s => s !== victim);
      end(victim);
    }
    const token = b64url(random(32)), expires = now() + ms;
    sessions.push({ hash: sha256(token), origin, scopes, expires, memory, reconnected, database, localLoad });
    return { token, expiresAt: new Date(expires).toISOString() };
  };
  /** 이 기억에 기댄 세션을 모두 끝낸다. */
  const endMemory = (id: string) => {
    const gone = sessions.filter((s) => s.memory === id);
    if (!gone.length) return;
    sessions = sessions.filter((s) => s.memory !== id);
    for (const s of gone) end(s);
    notify({ type: 'forgotten', origin: gone[0].origin, name: nameOf(id) });
  };

  return {
    closeLoads: () => Promise.all(sessions.flatMap(s => [s.localLoad?.close(), s.closeRead?.()])),
    load(origin: string, localLoad: LocalLoad) {
      sweep();
      if (!allowed.has(origin)) throw new Error('origin');
      const scopes = localLoad.restored ? ['graph:read'] : ['graph:read', 'load:run'];
      return { scopes, ...grant(origin, scopes, TOKEN_HOURS * 3600_000, { localLoad }) };
    },
    database(origin: string, projectId: string, conn: Connection, sample: boolean, read = false) {
      sweep();
      if (!allowed.has(origin)) throw new Error('origin');
      const scopes = sample ? ['db:schema', 'db:sample'] : ['db:schema'];
      if (read) scopes.push('db:read');
      return { scopes, ...grant(origin, scopes, TOKEN_HOURS * 3600_000, { database: { projectId, conn } }) };
    },
    origins: [...allowed],
    authority,
    originAllowed: (origin: unknown): origin is string => typeof origin === "string" && allowed.has(origin),
    /**
     * 짝짓기를 청한다. client는 페이지가 만든 임의의 값(base64url, 16바이트 이상)이다.
     * 코드를 만들어 터미널에 알리고(notify), 페이지에는 증명을 만드는 데 쓸 값들만 돌려준다.
     * remember: { version, key }. 페이지가 이 연결(llm:run만)을 기억해 달라고 한다. key는 페이지의 공개 키다. 모르는 버전이면 기억하지 않을 뿐 짝짓기는 한다.
     * @returns {Promise<{ status: number, body: object }>}
     */
    async request(origin: string, { scopes, client, version, remember, launch }: Record<string, unknown>, { userAgent = null }: { userAgent?: string | null } = {}) {
      sweep();
      if (!allowed.has(origin)) return { status: 403 as const, body: { error: 'origin' } };
      // 다른 버전의 계산을 기대하는 페이지와는 하지 않는다(버전을 적지 않은 요청은 이 버전으로 본다).
      if (version !== undefined && version !== PAIR_VERSION) return { status: 400 as const, body: { error: 'version', supported: PAIR_VERSION } };
      if (typeof client !== 'string' || !/^[A-Za-z0-9_-]{22,86}$/.test(client)) return { status: 400 as const, body: { error: 'client' } };
      if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !offered.includes(s)) || new Set(scopes).size !== scopes.length) return { status: 400 as const, body: { error: 'scopes', allowed: offered } };
      if (desktop ? (launch !== true || !desktop.secret || desktop.cancelled || desktop.client !== client || desktop.until! < now() ||
        (remember && !desktop.remember)) : launch !== undefined) return { status: 403 as const, body: { error: 'launch' } };
      const asked = !!remember && typeof remember === 'object' && 'version' in remember && remember.version === REMEMBER_VERSION;
      let pageKey: string | undefined;
      if (asked) {
        // 기억되는 것은 llm:run뿐이다. 그것을 청하지 않은 연결에는 기억할 것이 없다.
        try { if (!('key' in remember) || typeof remember.key !== 'string') throw Error();
          publicKeyOf(remember.key);
          pageKey = remember.key; } catch { return { status: 400 as const, body: { error: 'remember' } }; }
        if (!REMEMBER_SCOPES.every((s) => scopes.includes(s))) return { status: 400 as const, body: { error: 'remember' } };
      }
      const t = now(), times = lastMinute(recent, origin);
      if (times.length >= PAIRING.perMinute) return { status: 429 as const, body: { error: 'too_many' } };
      // 한 출처가 다른 출처의 자리를 쓰지 못하게, 띄워 둘 수 있는 수는 출처마다 센다.
      const waiting = [...requests.values()];
      if (waiting.filter((r) => r.origin === origin).length >= PAIRING.perOrigin || waiting.length >= PAIRING.pending) return { status: 429 as const, body: { error: 'busy' } };
      recent.set(origin, [...times, t]);
      const id = b64url(random(16)), server = b64url(random(32)), salt = b64url(random(16)), code = desktop ? desktop.secret! : newCode();
      if (desktop) desktop.secret = null;
      const entry: PendingPair = { origin, scopes: SCOPES.filter((s) => scopes.includes(s)), created: t, attempts: 0, key: null, transcript: null, keep: null };
      // 자리를 먼저 잡고(한도가 동시에 온 요청에도 지켜지게) 열쇠를 만든다.
      requests.set(id, entry);
      try {
        if (pageKey && memories && await memories.available()) entry.keep = { id: newMemoryId(), ...newProgramKey(), pageKey, label: browserLabel(userAgent) };
        // 양쪽의 공개 키도 증명이 덮는다: 코드를 아는 쪽끼리만 키를 나눈다.
        entry.transcript = pairingTranscript({ origin, authority, request: id, client, server, scopes: entry.scopes, ...(entry.keep ? { remember: { pageKey: entry.keep.pageKey, memory: entry.keep.id, programKey: entry.keep.publicKey } } : {}) });
        entry.key = await pairingKey(code, salt);
      } catch (e) { requests.delete(id); throw e; }
      if (!desktop) notify({ type: 'code', origin, scopes: entry.scopes, code: formatCode(code), seconds: PAIRING.seconds, waiting: requests.size, ...(asked ? { remember: Boolean(entry.keep) } : {}) });
      return { status: 202 as const, body: { request: id, server, salt, version: PAIR_VERSION, scopes: entry.scopes, expiresIn: PAIRING.seconds, attempts: PAIRING.attempts, ...(asked ? { remember: entry.keep && { version: REMEMBER_VERSION, memory: entry.keep.id, key: entry.keep.publicKey } } : {}) } };
    },
    /**
     * 페이지의 증명이 맞으면 토큰을 한 번 내준다. 응답에는 서버도 코드를 안다는 증명이 들어간다.
     * 틀리면 그 코드의 남은 횟수가 줄고, 다 쓰면 코드를 버린다.
     * 기억을 청한 연결이면 저장하고 답하므로 Promise다. 저장하지 못했으면 기억 없이 연결한다(remember: null).
     * @returns {{ status: number, body: object } | Promise<{ status: number, body: object }>}
     */
    redeem(origin: string, { request, proof }: Record<string, unknown>) {
      sweep();
      const entry = typeof request === 'string' ? requests.get(request) : undefined;
      // 없는 요청, 다른 출처, 아직 열쇠를 만드는 중인 요청은 같은 답을 받는다.
      if (typeof request !== 'string' || !entry || entry.origin !== origin || !entry.key || !entry.transcript) return { status: 404 as const, body: { error: 'unknown' } };
      if (typeof proof !== 'string' || !same(proof, pairingProof(entry.key, 'client', entry.transcript))) {
        entry.attempts++;
        const left = PAIRING.attempts - entry.attempts;
        if (left <= 0) { requests.delete(request); notify({ type: 'locked', origin }); }
        return { status: 403 as const, body: { error: 'code', attemptsLeft: Math.max(left, 0) } };
      }
      requests.delete(request);
      const { keep, key, transcript } = entry;
      const connect = (memory: BrowserMemory | null) => {
        const { token, expiresAt } = grant(origin, entry.scopes, TOKEN_HOURS * 3600_000, { memory: memory?.id ?? null });
        notify({ type: 'paired', origin, scopes: entry.scopes, expiresAt, ...(memory ? { remembered: nameOf(memory.id) } : {}) });
        return { status: 200 as const, body: { token, scopes: entry.scopes, expiresAt, proof: pairingProof(key, 'server', transcript, token), ...(keep ? { remember: memory && { expiresAt: new Date(memory.expiresAt).toISOString() } } : {}) } };
      };
      return keep && memories ? memories.add({ desktop: Boolean(desktop), id: keep.id, origin, pageKey: keep.pageKey, privateKey: keep.privateKey, label: keep.label }).catch(() => null).then(connect) : connect(null);
    },
    /**
     * 기억된 브라우저가 다시 연결을 청한다. 이 프로그램이 먼저 서명해, 페이지가 전에 짝지은 그 프로그램인지 확인하게 한다.
     * 없는 기억, 다른 출처의 기억, 만료됐거나 끊은 기억은 같은 답(404 unknown)을 받는다.
     * @returns {Promise<{ status: number, body: object }>}
     */
    async startReconnect(origin: string, { memory, client, version }: Record<string, unknown>) {
      sweep();
      if (!allowed.has(origin)) return { status: 403 as const, body: { error: 'origin' } };
      if (version !== REMEMBER_VERSION) return { status: 400 as const, body: { error: 'version', supported: REMEMBER_VERSION } };
      if (typeof client !== 'string' || !/^[A-Za-z0-9_-]{22,86}$/.test(client) || typeof memory !== 'string') return { status: 400 as const, body: { error: 'client' } };
      if (!memories || !REMEMBER_SCOPES.every((s) => offered.includes(s))) return { status: 409 as const, body: { error: 'no_llm' } };
      const times = lastMinute(recentReconnects, origin);
      if (times.length >= RECONNECT.perMinute) return { status: 429 as const, body: { error: 'too_many' } };
      if (challenges.size >= RECONNECT.pending) return { status: 429 as const, body: { error: 'busy' } };
      recentReconnects.set(origin, [...times, now()]);
      const id = b64url(random(16)), server = b64url(random(32));
      const entry = { origin, created: now(), memory, transcript: null, pageKey: null, privateKey: null };
      // 파일을 읽는 동안에도 한도가 지켜지게 자리를 먼저 잡는다.
      challenges.set(id, entry);
      const found = await memories.find(memory, origin).catch(() => null);
      const transcript = reconnectTranscript({ origin, authority, memory, request: id, client, server });
      let proof = null;
      // 파일의 비밀 키가 깨졌으면 서명할 수 없다: 없는 기억과 같다.
      // 데스크톱에서 승인한 두 CLI의 범위를 일반 서버의 다른 드라이버까지 넓히지 않는다.
      if (found && (!found.desktop || desktop)) try { proof = signText(found.privateKey, 'program\n' + transcript); } catch {}
      if (!proof || !found) { challenges.delete(id); return { status: 404 as const, body: { error: 'unknown' } }; }
      Object.assign(entry, { pageKey: found.pageKey, privateKey: found.privateKey, transcript });
      return { status: 200 as const, body: { request: id, server, version: REMEMBER_VERSION, proof } };
    },
    /**
     * 페이지의 서명이 맞으면 llm:run만 열리는 짧은 토큰을 내준다. 일회용 값은 맞든 틀리든 한 번 쓰면 끝이다.
     * @returns {Promise<{ status: number, body: object }>}
     */
    async finishReconnect(origin: string, { request, proof }: Record<string, unknown>) {
      sweep();
      const entry = typeof request === 'string' ? challenges.get(request) : undefined;
      if (typeof request !== 'string' || !entry || entry.origin !== origin || !entry.transcript || !entry.pageKey || !entry.privateKey || !memories) return { status: 404 as const, body: { error: 'unknown' } };
      challenges.delete(request);
      if (!verifyText(entry.pageKey, 'page\n' + entry.transcript, proof)) return { status: 403 as const, body: { error: 'proof' } };
      let memory;
      // 그 사이에 끊었는지 다시 본다. 쓴 때를 적지 못하면 시계를 되돌리는 것을 알아볼 수 없으므로 내주지 않는다.
      try { memory = await memories.use(entry.memory, origin); } catch { return { status: 503 as const, body: { error: 'memory' } }; }
      if (!memory) return { status: 404 as const, body: { error: 'unknown' } };
      const scopes = [...REMEMBER_SCOPES];
      const { token, expiresAt } = grant(origin, scopes, Math.min(RECONNECT.tokenMinutes * 60_000, memory.expiresAt - now()), { memory: memory.id, reconnected: true });
      notify({ type: 'reconnected', origin, scopes, expiresAt, name: nameOf(memory.id), label: memory.label });
      return { status: 200 as const, body: { token, scopes, expiresAt, proof: signText(entry.privateKey, 'token\n' + entry.transcript + '\n' + token) } };
    },
    /**
     * 요청의 토큰을 확인한다. 장부의 모든 토큰과 같은 시간에 견준다(먼저 맞았다고 일찍 끝내지 않는다).
     * @returns {{ origin: string, scopes: string[], expires: number } | null}
     */
    session(origin: string | null, authorization?: string | null) {
      sweep();
      const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(authorization ?? '');
      const hash = sha256(m ? m[1] : '');
      let found = null;
      for (const s of sessions) if (timingSafeEqual(hash, s.hash) && s.origin === origin) found = s;
      return m ? found : null;
    },
    /** session과 같되, 기억에 기댄 세션이면 그 기억이 아직 있는지 파일에서 본다(터미널에서 끊은 것이 바로 통하게). */
    async live(origin: string | null, authorization?: string | null) {
      const s = this.session(origin, authorization);
      if (!s?.memory) return s;
      if (!(await memories!.find(s.memory, s.origin).catch(() => null))) { endMemory(s.memory); return null; }
      return sessions.includes(s) ? s : null;
    },
    /** 이 브라우저의 기억을 지운다(페이지가 스스로 끊을 때). 그 기억으로 연결된 것이 모두 끝난다. @returns {Promise<{ status: number, body: object }>} */
    async forget(origin: string | null, authorization?: string | null) {
      const s = this.session(origin, authorization);
      if (!s) return { status: 401 as const, body: { error: 'token' } };
      if (!s.memory) return { status: 409 as const, body: { error: 'not_remembered' } };
      try { await memories!.forget([s.memory]); } catch { return { status: 503 as const, body: { error: 'memory' } }; }
      endMemory(s.memory);
      return { status: 200 as const, body: {} };
    },
    /** 요청이 없어도, 끊은 기억에 기댄 세션과 그것이 돌리던 실행을 끝낸다. */
    async checkMemories() {
      if (desktop) sweep();
      for (const id of new Set(sessions.map((s) => s.memory).filter(id => id !== null))) {
        const origin = sessions.find((s) => s.memory === id)?.origin;
        if (origin && memories && !(await memories.find(id, origin).catch(() => null))) endMemory(id);
      }
    },
    /** 토큰을 버린다(페이지가 끝낼 때). */
    revoke(origin: string | null, authorization?: string | null) {
      const s = this.session(origin, authorization);
      if (s) { sessions = sessions.filter((x) => x !== s); end(s); }
      return Boolean(s);
    },
    counts: () => (sweep(), { sessions: sessions.length, pending: requests.size }),
  };
}
