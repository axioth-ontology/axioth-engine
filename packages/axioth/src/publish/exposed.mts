import type { SnapshotSources } from './build.mjs';
// 뺀 속성의 값이 나가는 주소에 들어 있는지 찾는다. 주소는 키로 만들므로 --exclude로는 빠지지 않는다: 사람이 보고 정하도록 알린다.
// 알리는 것이지 막는 것이 아니다. 값을 바꿔 만든 주소(해시, 앞부분만)는 찾지 못한다.
import { eachLine, split } from './build.mjs';
import { keyOf } from './blank-key.mjs';

const decode = (text: string) => { try { return decodeURIComponent(text); } catch { return text; } };
const plain = (text: string) => decode(text).normalize('NFC').toLowerCase();
/** 주소의 조각들. 나누는 글자가 값 안에 있을 수 있어 여러 굵기로 나눈다. 퍼센트 인코딩은 나눈 뒤에 푼다. */
const pieces = (address: string) => new Set([/[/#?]+/, /[/#?&=;,:]+/, /[/#?&=;,:_|-]+/].flatMap((by) => address.slice(1, -1).split(by)).filter(Boolean).map(plain));
const ESCAPED: Record<string, string> = { t: '\t', b: '\b', n: '\n', r: '\r', f: '\f' };
function valueOf(literal: string) {
  const text = literal.slice(1, literal.lastIndexOf('"'));
  const raw = text.includes('\\') ? text.replace(/\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(.))/g, (_, u: string, U: string, ch: string) => (ch ? ESCAPED[ch] ?? ch : String.fromCodePoint(parseInt(u ?? U, 16)))) : text;
  return raw.trim().normalize('NFC').toLowerCase();
}

/**
 * @param {{ data: string, model?: string }} files 적재본의 자료
 * @param {(term: string) => string} address survey가 준 것
 * @param {string[]} addresses 나가는 주소(<…>)
 * @param {(property: string) => boolean} leftOut
 * @returns {Promise<{ property: string, count: number, example: string }[]>} count: 적어도 이만큼의 주소에 들어 있다
 */
export async function exposedValues(files: SnapshotSources, address: (s: string) => string, addresses: string[], leftOut: (p: string) => boolean) {
  const names = new Map<string, string>(), where = new Map<string, string>(); // 객체의 열쇠 → 주소, 주소의 조각 → 그것이 든 주소 하나
  for (const a of addresses) {
    if (a.startsWith('<urn:axioth:blank:')) continue;
    names.set(keyOf(a), a);
    for (const piece of pieces(a)) if (!where.has(piece)) where.set(piece, a);
  }
  const found = new Map<string, Set<string>>();
  for (const source of [files.data, files.model]) {
    if (!source) continue;
    let last: string | null = null, name: string | undefined;
    await eachLine(source, (line) => {
      const { s, p, o } = split(line);
      if (!o.startsWith('"') || !leftOut(p)) return;
      const value = valueOf(o);
      if (value.length < 2 || value.length > 1000) return;
      if (s !== last) { last = s; name = names.get(keyOf(address(s))); }
      // 자기 주소에서는 부분까지 본다. 남의 주소에서는 조각 하나와 똑같을 때만 보고, 우연히 같을 짧은 수는 넘어간다.
      let hit = name && (pieces(name).has(value) || (value.length >= 4 && plain(name).includes(value))) ? name : null;
      if (!hit && (value.length >= 6 || (value.length >= 3 && /[^\d.,:+-]/.test(value)))) hit = where.get(value) ?? null;
      if (!hit) return;
      let hits = found.get(p);
      if (!hits) found.set(p, hits = new Set<string>());
      hits.add(hit);
    });
  }
  return [...found].map(([property, set]) => ({ property, count: set.size, example: [...set].sort()[0] })).sort((a, b) => (a.property < b.property ? -1 : 1));
}
