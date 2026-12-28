// 기억된 브라우저의 장부(docs/adr/0037). 사용자가 짝짓기에서 "이 브라우저 기억"을 고른 연결 하나가 한 줄이다.
//
// 설정 폴더의 remembered.json(0600)에 둔다. 한 줄에는 브라우저의 공개 키와, 그 브라우저에만 쓰는 이 프로그램의 비밀 키가 있다.
//   파일이 읽히면: 이 프로그램인 척할 수는 있어도 브라우저인 척할 수는 없다(브라우저의 비밀 키는 브라우저 안에만 있다).
//   파일이 고쳐지면: 남이 제 브라우저를 넣을 수 있다. 그래서 권한을 되돌리지 못하는 자리에서는 기억하지 않는다.
// 범위는 적지 않는다. 기억되는 범위는 코드의 상수(REMEMBER_SCOPES)뿐이라, 파일을 고쳐 넓힐 수 없다.
// 요청마다 파일을 읽는다: 터미널에서 지우면 떠 있는 axioth serve에도 바로 통한다. 고칠 때는 잠금을 잡고, 옆에 쓴 뒤 이름을 바꾼다.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { chmod, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { REMEMBER_DAYS } from '@axioth/core/pairing';
import { configDir, readJson, replaceSecret, tightenSecret, withLock } from '../config.mjs';

const FILE = 'remembered.json', LOCK = 'remembered.lock';
export const rememberedFile = () => join(configDir(), FILE);
const DAY = 24 * 3600_000;
/**
 *   max      기억할 수 있는 브라우저의 수. 넘으면 가장 오래 쓰지 않은 것을 지운다
 *   skewMs   시계가 이만큼까지 뒤로 간 것은 시각을 맞춘 것으로 본다. 넘으면 시계가 돌아올 때까지 받지 않는다
 */
export const REMEMBER = { max: 20, skewMs: 5 * 60_000, lockWaitMs: 5000, lockStaleMs: 30_000 };

/** WebCrypto의 raw 꼴(0x04, x, y) 공개 키. 곡선 위의 점이 아니면 던진다. @param {string} raw base64url */
export function publicKeyOf(raw: unknown) {
  const bytes = Buffer.from(typeof raw === 'string' ? raw : '', 'base64url');
  if (bytes.length !== 65 || bytes[0] !== 4 || bytes.toString('base64url') !== raw) throw new Error('P-256 공개 키가 아닙니다.');
  return createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: bytes.subarray(1, 33).toString('base64url'), y: bytes.subarray(33).toString('base64url') } });
}
const rawOf = (key: import("node:crypto").KeyObject) => { const { x, y } = key.export({ format: 'jwk' }); return Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url'); };

/** 이 프로그램의 새 키 쌍. 비밀 키는 파일에 적을 글(pkcs8, base64url)로 준다. */
export function newProgramKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { publicKey: rawOf(publicKey), privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url') };
}
/** ECDSA P-256, SHA-256. 서명은 WebCrypto와 같은 꼴(r과 s를 이은 64바이트)이다. */
export const signText = (privateKey: string, text: string) => sign('sha256', Buffer.from(text), { key: createPrivateKey({ key: Buffer.from(privateKey, 'base64url'), type: 'pkcs8', format: 'der' }), dsaEncoding: 'ieee-p1363' }).toString('base64url');
export function verifyText(publicKey: string, text: string, signature: unknown) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try { return verify('sha256', Buffer.from(text), { key: publicKeyOf(publicKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')); } catch { return false; }
}

export const newMemoryId = () => randomBytes(16).toString('hex');
/** 사람에게 보이고 명령으로 받는 이름: id의 앞 여덟 글자. */
export const nameOf = (id: string) => id.slice(0, 8);

/** 어느 브라우저인지 알아보게 할 짧은 말. 브라우저가 보낸 글은 저장하지 않고, 아는 낱말로만 바꾼다(꾸밀 수 있으므로 참고일 뿐이다). */
export function browserLabel(userAgent?: unknown) {
  const ua = String(userAgent ?? '');
  const app = /\bEdg\//.test(ua) ? 'Edge' : /\bFirefox\//.test(ua) ? 'Firefox' : /\b(Headless)?Chrom(e|ium)\//.test(ua) ? 'Chrome' : /\bSafari\//.test(ua) ? 'Safari' : null;
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : null;
  return [app, os].filter(Boolean).join(', ') || '알 수 없는 브라우저';
}

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
/** 꼴이 맞는 줄만. 출처와 이름표는 터미널에 찍히므로 글자를 가린다. 기간이 30일을 넘게 적힌 줄은 고쳐진 것이므로 버린다. */
export interface BrowserMemory {
  id: string; origin: string; pageKey: string; privateKey: string; label: string; desktop?: boolean;
  createdAt: number; usedAt: number; expiresAt: number;
}
const wellFormed = (r: BrowserMemory) => Boolean(r) && /^[0-9a-f]{32}$/.test(r.id) && text(r.origin, 300) && /^https?:\/\/[\x21-\x7e]+$/.test(r.origin) && text(r.pageKey, 87) && text(r.privateKey, 400) && text(r.label, 60) && /^[A-Za-z가-힣, ]+$/.test(r.label)
  && [r.createdAt, r.usedAt, r.expiresAt].every(Number.isSafeInteger) && r.createdAt <= r.usedAt && r.expiresAt > r.createdAt && r.expiresAt - r.createdAt <= REMEMBER_DAYS * DAY;

/** 다른 사용자가 고칠 수 있는 폴더면 되돌린다: 폴더를 고칠 수 있으면 파일을 바꿔치기할 수 있다. */
async function tightenDir() {
  const dir = configDir(), loose = async () => process.platform !== 'win32' && Boolean((await stat(dir)).mode & 0o077);
  try {
    if (!(await loose())) return 'tight';
    await chmod(dir, 0o700);
    return (await loose()) ? 'stuck' : 'tightened';
  } catch (e) { return e instanceof Error && 'code' in e && e.code === 'ENOENT' ? 'tight' : 'stuck'; }
}

/**
 * @typedef {{ id: string, origin: string, pageKey: string, privateKey: string, label: string, createdAt: number, usedAt: number, expiresAt: number }} Memory
 * @param {{ now?: () => number, onNotice?: (line: string) => void }} [options] onNotice: 권한을 되돌렸거나 파일이 깨진 것을 알린다. 같은 말은 한 번만 한다
 */
export function createMemories({ now = Date.now, onNotice = () => {} }: { now?: () => number; onNotice?: (line: string) => void } = {}) {
  let told = '';
  const tell = (line: string) => { if (line !== told) { told = line; if (line) onNotice(line); } };

  /** @returns {Promise<{ safe: boolean, all: Memory[] }>} safe: 이 자리에 비밀을 둘 수 있는가 */
  async function read(): Promise<{ safe: boolean; all: BrowserMemory[] }> {
    const file = rememberedFile();
    const states = [await tightenDir(), await tightenSecret(file)];
    if (states.includes('stuck')) {
      tell(`주의: 설정 폴더나 ${file}의 권한을 나만 쓰게(0700, 0600) 되돌리지 못했습니다. 브라우저를 기억하지 않습니다.`);
      return { safe: false, all: [] };
    }
    if (states.includes('tightened')) tell(`주의: 설정 폴더나 ${file}이 다른 사용자에게 열려 있어 권한을 되돌렸습니다(0700, 0600). 그동안 바뀌었을 수 있으면 axioth llm browsers forget --all로 모두 끊으세요.`);
    let raw;
    try { raw = await readJson(file); } catch {
      // 오류 글에는 파일의 내용이 섞일 수 있어 싣지 않는다.
      tell(`주의: ${file}을 읽을 수 없어, 기억된 브라우저가 없는 것으로 봅니다. 다음에 브라우저를 기억할 때 새로 만듭니다.`);
      return { safe: true, all: [] };
    }
    if (!states.includes('tightened')) told = '';
    return { safe: true, all: (Array.isArray(raw?.browsers) ? raw.browsers : []).filter(wellFormed) };
  }

  /** 지금 통하는가. 만료됐거나, 시계가 마지막으로 쓴 때보다 뒤로 갔으면 아니다(시계를 돌려 기간을 늘리지 못하게). */
  const usable = (r: BrowserMemory) => { const t = now(); return t < r.expiresAt && t >= r.usedAt - REMEMBER.skewMs; };
  const change = <T,>(work: (all: BrowserMemory[]) => { result: T; next?: BrowserMemory[] }) => withLock(LOCK, async () => {
    const { safe, all } = await read();
    if (!safe) throw new Error('unsafe');
    const alive = all.filter((r) => now() < r.expiresAt);
    const { next, result } = work(alive);
    if (next) await replaceSecret(FILE, { version: 1, browsers: next });
    return result;
  }, { waitMs: REMEMBER.lockWaitMs, staleMs: REMEMBER.lockStaleMs });

  return {
    /** 여기에 기억을 저장해도 되는가(나만 읽고 쓰는 자리인가). */
    async available() {
      try { await mkdir(configDir(), { recursive: true, mode: 0o700 }); return (await read()).safe; } catch { return false; }
    },
    /** 기한이 남은 것. 최근에 쓴 것이 앞에 온다. */
    async list() { return (await read()).all.filter((r) => now() < r.expiresAt).sort((a, b) => b.usedAt - a.usedAt); },
    /** 지금 통하는 기억. 없거나, 다른 출처의 것이거나, 만료됐거나, 끊었으면 null. @returns {Promise<Memory | null>} */
    async find(id: string, origin: string) {
      const r = (await read()).all.find((x) => x.id === id);
      return r && r.origin === origin && usable(r) ? r : null;
    },
    /** 새로 기억한다. 같은 브라우저(출처와 공개 키가 같다)의 옛 기억은 바뀐다. @returns {Promise<Memory>} */
    add: ({ id, origin, pageKey, privateKey, label, desktop = false }: Omit<BrowserMemory, "createdAt" | "usedAt" | "expiresAt">) => change((all) => {
      const t = now(), made = { id, origin, pageKey, privateKey, label, ...(desktop ? { desktop: true } : {}), createdAt: t, usedAt: t, expiresAt: t + REMEMBER_DAYS * DAY };
      const rest = all.filter((r) => r.id !== id && !(r.origin === origin && r.pageKey === pageKey)).sort((a, b) => b.usedAt - a.usedAt).slice(0, REMEMBER.max - 1);
      return { next: [made, ...rest], result: made };
    }),
    /** 다시 연결할 때: 아직 통하면 쓴 때를 적고 돌려준다. 그 사이 끊었거나 만료됐으면 null. 기한은 늘리지 않는다. @returns {Promise<Memory | null>} */
    use: (id: string, origin: string) => change((all) => {
      const r = all.find((x) => x.id === id && x.origin === origin);
      if (!r || !usable(r)) return { result: null };
      const used = { ...r, usedAt: Math.max(r.usedAt, now()) };
      return { next: all.map((x) => (x === r ? used : x)), result: used };
    }),
    /** 끊는다. ids를 주지 않으면 모두. @param {string[]} [ids] @returns {Promise<Memory[]>} 지운 것 */
    forget: (ids?: string[] | null) => change((all) => {
      const gone = all.filter((r) => !ids || ids.includes(r.id));
      return { next: ids && !gone.length ? undefined : all.filter((r) => !gone.includes(r)), result: gone };
    }),
  };
}
