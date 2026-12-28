type Source = string | string[];
export type SnapshotSources = Partial<Record<'data' | 'model' | 'derived', Source | null>>;
interface Fact {
  text: string;
  p: string;
  target: string | null;
  link: boolean;
  away: string | null;
  cost: number;
  bytes: number;
}
interface Candidate {
  key: string;
  name: string;
  types: Set<string>;
  member: Fact[];
  raw: Fact[];
  derived: Fact[];
  outside: { p: string, derived: boolean }[];
  seen: Set<string> | null;
}
interface Group { iri: string, keys: string[], objects: Candidate[], whole?: boolean }
interface PropertyStats { property: string, triples: number, dropped: number, link: boolean, away: number, awayExample: string | null }

// 적재본에서 고른 클래스의 객체를 뽑아 스냅샷의 조각(N-Triples)을 만든다. 파일만 읽고, 네트워크도 데이터베이스도 쓰지 않는다.
//
// 적재본 파일을 줄 단위로 두 번 훑는다(저장소에 올리지 않는다): 한 번은 어떤 객체가 어느 클래스인지, 한 번은 담을 후보의 사실.
// 같은 적재본, 같은 선택, 같은 예산이면 조각의 바이트가 같다. 순서는 모두 객체 주소의 SHA-256으로 정한다: 큰 클래스를 줄일 때
// 앞 번호만 남는 치우침이 없고, 자료가 늘어도 같은 객체가 계속 뽑힌다.
import { hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { SNAPSHOT_DERIVED, SNAPSHOT_DIR, SNAPSHOT_LIMITS } from '@axioth/core/snapshot';
import { addressWith, keyOf } from './blank-key.mjs';

const TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
/** 모델의 말(온톨로지 언어)이 쓰는 타입. 자료의 클래스로 보지 않는다. */
const META = /^http:\/\/www\.w3\.org\/(2002\/07\/owl|1999\/02\/22-rdf-syntax-ns|2000\/01\/rdf-schema|ns\/shacl)#/;
/** 요청 하나(JSON)에 다 들어가야 한다. 요청의 한도(send.mjs의 REQUEST_BYTES)에서 manifest의 자리를 남긴 바이트. */
const ENCODED = 4_000_000;
/** 타입 사실 한 줄은 아무리 짧아도 이보다 길다. 예산에 들어갈 수 있는 객체 수의 위쪽 한도를 셈할 때 쓴다. */
const MIN_OBJECT = 50;

/** 글 조각들을 줄로. '\n'만 줄의 끝이다(리터럴에는 U+2028 같은 글자가 그대로 들어 있다). @param {string | string[]} source 파일 경로이거나 글의 목록 */
export async function eachLine(source: Source, onLine: (line: string) => void) {
  let pending = '';
  const feed = (text: string) => {
    pending += text;
    let from = 0;
    for (let at; (at = pending.indexOf('\n', from)) >= 0; from = at + 1) if (at > from) onLine(pending.slice(from, at));
    pending = pending.slice(from);
  };
  if (typeof source === 'string') for await (const chunk of createReadStream(source, { encoding: 'utf8', highWaterMark: 1024 * 1024 })) feed(chunk);
  else for (const text of source) feed(text);
  if (pending) onLine(pending);
}

/** 우리가 쓴 N-Quads 한 줄: "주어 술어 목적어 <그래프> ." */
export function split(line: string) {
  const a = line.indexOf(' '), b = line.indexOf(' ', a + 1), c = line.lastIndexOf(' <');
  return { s: line.slice(0, a), p: line.slice(a + 2, b - 1), o: line.slice(b + 1, c) };
}
/** 파서가 만든 조각 글은 큰 글을 붙들고 있다. 오래 들고 있을 글은 따로 떼어 둔다. */
const own = (text: string) => Buffer.from(text).toString();

/**
 * 적재본에 있는 클래스와 속성, 객체가 어느 클래스인지를 읽는다.
 * @param {{ data: string, model?: string, derived?: string | string[] }} files
 * @param {Buffer} blankKey 빈 노드의 주소를 만드는 비밀(blank-key.mjs)
 */
export async function survey(files: SnapshotSources, blankKey: Buffer) {
  const address = addressWith(blankKey);
  const members = new Map<string, Set<string>>(); // 클래스 → 객체 열쇠의 집합
  const properties = new Set<string>(); // 자료와 파생에 나오는 속성
  const present = new Set<string>(); // 적재본의 객체: 자료에 주어로 나오거나, 추론으로 타입을 얻은 것
  for (const [part, source] of Object.entries(files)) {
    if (!source) continue;
    let last: string | null = null, key: string;
    await eachLine(source, (line) => {
      const { s, p, o } = split(line);
      if (s !== last) { last = s; key = keyOf(address(s)); if (part === 'data') present.add(key); }
      if (p !== TYPE) { if (part !== 'model' && !properties.has(p)) properties.add(own(p)); return; }
      if (!o.startsWith('<')) return;
      const type = o.slice(1, -1);
      if (META.test(type)) {
        // 모델에 선언만 있고 객체가 없는 클래스도 고를 수 있다(0건이라고 알려 준다).
        if (/#Class$/.test(type) && s.startsWith('<') && !members.has(s.slice(1, -1))) members.set(own(s.slice(1, -1)), new Set());
        return;
      }
      let keys = members.get(type);
      if (!keys) members.set(own(type), keys = new Set<string>());
      keys.add(key);
      if (part === 'derived') present.add(key);
    });
  }
  for (const c of [...members.keys()]) if (META.test(c)) members.delete(c);
  return { members, properties, present, address };
}

/**
 * 고른 클래스의 객체를 예산 안에서 담는다.
 *
 * 예산 나누기: 클래스마다 남은 예산을 똑같이 나눈 몫을 준다. 몫 안에 다 들어가는 클래스는 전부 담고, 남은 몫은 나머지 클래스가 다시 나눈다.
 * 원본 사실만이면 다 들어가는 클래스는 객체를 전부 담고 파생 사실을 자른다(건수가 전체와 같은 편이 낫다). 그래도 넘치는 클래스는 객체를 골라 담는다.
 * 골라 담은 객체는 사실이 빠짐없다(그 객체의 파생 사실까지 몫에 넣고 센다).
 *
 * 고르는 차례: 클래스는 적은 차례로, 그 안에서는 (1) 이미 담은 객체가 가리키는 것, (2) 이미 담은 객체를 가리키는 것, (3) 나머지. 같은 자리에서는 열쇠 순서다.
 * 처음 골라 담는 클래스는 (3)만 본다: 치우치지 않은 표본이다. 뒤의 클래스는 관계가 덜 끊기는 쪽이다.
 *
 * 끊긴 관계: 적재본에는 있으나 담지 않은 객체를 가리키는 관계는 뺀다. 고르지 않은 자료의 주소(키)가 따라 나가지 않게 하려는 것이다. 속성마다 뺀 수를 센다.
 * 적재본에 객체로 없는 주소(코드 값, 바깥의 IRI, 적재하지 않은 객체)를 가리키는 관계는 값으로 보고 남긴다. 속성마다 그 수(away)를 센다.
 * 타입은 고른 클래스의 것만 담는다: 고르지 않은 상위 클래스가 일부 객체만으로 전체처럼 세어지지 않게.
 *
 * @param {{ data: string, model?: string, derived?: string | string[] }} files
 * @param {Awaited<ReturnType<typeof survey>>} found
 *   found.present에는 원래 적재본의 객체가 다 들어 있어야 한다: 속성을 빼고 다시 추론한 사실로만 보면, 타입을 잃은 객체의 주소가 "바깥의 값"으로 나간다.
 * @param {{ classes: string[], allows: (property: string) => boolean, budget?: number }} options
 */
export async function buildSnapshot(files: SnapshotSources, found: Awaited<ReturnType<typeof survey>>, { classes, allows, budget = SNAPSHOT_LIMITS.bytes }: { classes: string[], allows: (iri: string) => boolean, budget?: number }) {
  const { address } = found;
  // 1. 객체마다 임자 클래스 하나(먼저 적은 클래스).
  const chosen = new Set(classes);
  const isMember = (key: string) => classes.some((c) => found.members.get(c)?.has(key));
  const most = Math.ceil(budget / MIN_OBJECT);
  const taken = new Set<string>();
  const groups: Group[] = classes.map((iri) => {
    const keys = [...(found.members.get(iri) ?? [])].filter((k) => !taken.has(k)).sort((a, b) => (a < b ? -1 : 1));
    for (const k of keys) taken.add(k);
    return { iri, keys, objects: [] };
  });
  taken.clear();

  // 2. 후보의 사실을 모은다.
  const cost = (line: string) => { const bytes = Buffer.byteLength(line); return { bytes, cost: Math.max(bytes, (Buffer.byteLength(JSON.stringify(line)) - 2) * (SNAPSHOT_LIMITS.bytes / ENCODED)) }; };
  const sum = (facts: Fact[]) => facts.reduce((total, f) => total + f.cost, 0);
  const gather = async (candidates: Map<string, Candidate>) => {
    for (const part of candidates.size ? (['data', 'model', 'derived'] as const) : []) {
      if (!files[part]) continue;
      let last: string | null = null, object: Candidate | null = null;
      await eachLine(files[part], (raw) => {
        const { s, p, o } = split(raw);
        if (s !== last) { last = s; const name = address(s); object = candidates.get(keyOf(name)) ?? null; if (object && !object.name) object.name = own(name); }
        if (!object?.seen) return;
        const isType = p === TYPE;
        if (isType ? !chosen.has(o.slice(1, -1)) : !allows(p)) return;
        let target = null, away = false;
        if (!isType && !o.startsWith('"')) {
          target = keyOf(address(o));
          // 담길 수 없는 객체를 가리키면 센 뒤 버린다. 적재본에 객체로 없는 주소(코드 값, 바깥의 IRI)는 값으로 보고 남긴다.
          if (!isMember(target)) {
            if (found.present.has(target) || o.startsWith('_:')) { const id = `${p} ${target}`; if (!object.seen.has(id)) { object.seen.add(id); object.outside.push({ p, derived: part === 'derived' }); } return; }
            target = null;
            away = true;
          }
        }
        const text = own(`${object.name} <${p}> ${target ? address(o) : o} .\n`);
        if (object.seen.has(text)) return;
        object.seen.add(text);
        const fact = { text, p, target, link: !o.startsWith('"'), away: away ? own(o) : null, ...cost(text) };
        if (isType) object.types.add(own(o.slice(1, -1)));
        // 그 클래스의 객체임을 말해 주는 파생 타입은 객체와 함께 간다(잘리면 건수가 틀린다).
        object[part !== 'derived' ? 'raw' : isType ? 'member' : 'derived'].push(fact);
      });
    }
    for (const o of candidates.values()) o.seen = null;
  };
  const blank = (key: string): Candidate => ({ key, name: '', types: new Set(), member: [], raw: [], derived: [], outside: [], seen: new Set() });
  // 예산에 다 들어갈 수 없는 큰 클래스는 뒤에, 무엇과 이어지는지 안 다음에 읽는다.
  for (const g of groups) { g.whole = g.keys.length <= most; if (g.whole) g.objects = g.keys.map(blank); }
  await gather(new Map(groups.flatMap((g) => g.objects.map((o) => [o.key, o]))));

  // 3. 예산을 나눈다. 관계는 양쪽 객체를 다 담았을 때만 나가므로, 뒤에 담는 쪽의 값으로 센다: 셈한 크기가 곧 나가는 크기다.
  const included = new Map<string, Candidate>(); // 열쇠 → 객체
  const withDerived = new Set<string>(); // 파생 사실까지 담는 객체
  const waiting = new Map<string, number>(); // 아직 담지 않은 객체의 열쇠 → 담은 객체에서 그것을 가리키는 사실들의 크기
  let room = budget;
  const none = new Set<string>();
  /** 이 사실들이 지금 나간다면의 크기. together: 함께 담을 객체들 */
  const now = (facts: Fact[], together = none) => sum(facts.filter((f) => !f.target || included.has(f.target) || together.has(f.target)));
  const settle = (facts: Fact[]) => { for (const f of facts) if (f.target && !included.has(f.target)) waiting.set(f.target, (waiting.get(f.target) ?? 0) + f.cost); };
  const base = (o: Candidate) => [...o.raw, ...o.member];
  /** 클래스 하나를 통째로 담는다. extra: 파생 사실에 쓸 수 있는 크기. 객체 하나의 파생 사실은 통째로 담거나 뺀다. @returns 쓴 크기 */
  const takeAll = (g: Group, extra: number) => {
    let spent = 0;
    for (const o of g.objects) { spent += waiting.get(o.key) ?? 0; waiting.delete(o.key); included.set(o.key, o); }
    for (const o of g.objects) { spent += now(base(o)); settle(base(o)); }
    for (const o of g.objects) { const cost = now(o.derived); if (cost > extra) break; extra -= cost; spent += cost; withDerived.add(o.key); settle(o.derived); }
    room -= spent;
  };
  const sizeOf = (g: Group, derived: boolean) => { const keys = new Set(g.objects.map((o) => o.key)); return g.objects.reduce((n, o) => n + (waiting.get(o.key) ?? 0) + now(derived ? [...base(o), ...o.derived] : base(o), keys), 0); };
  let open = groups;
  for (const derived of [true, false]) {
    for (let again = true; again; ) {
      again = false;
      for (const g of open) {
        const share = room / open.length;
        const size = g.whole ? sizeOf(g, derived) : Infinity;
        if (size > share) continue;
        takeAll(g, derived ? Infinity : share - size);
        open = open.filter((x) => x !== g);
        again = true;
        break;
      }
    }
  }
  const sampled = open.length;
  for (const [i, g] of open.entries()) {
    // 처음 고르는 클래스는 이어진 것을 따지지 않는다: 치우치지 않은 표본이 하나는 있어야 한다. 큰 클래스는 앞쪽 열쇠와 이어진 것만 읽는다.
    const linked = i ? new Set(g.keys.filter((k) => waiting.has(k))) : none;
    if (!g.whole) {
      g.objects = [...new Set([...[...linked].slice(0, most), ...g.keys.slice(0, most)])].map(blank);
      await gather(new Map(g.objects.map((o) => [o.key, o])));
    }
    const place = (o: Candidate) => (!i ? 0 : linked.has(o.key) ? 0 : [...o.raw, ...o.derived].some((f) => f.target && included.has(f.target)) ? 1 : 2);
    const order = g.objects.map((o) => ({ o, at: place(o) })).sort((a, b) => a.at - b.at || (a.o.key < b.o.key ? -1 : 1)).map((x) => x.o);
    const all = room / (sampled - i);
    let share = all;
    for (const o of order) {
      const facts = [...base(o), ...o.derived];
      const cost = now(facts, new Set([o.key])) + (waiting.get(o.key) ?? 0);
      if (cost > all) continue; // 혼자서도 몫을 넘는 객체는 건너뛴다
      if (cost > share) break;
      share -= cost;
      room -= cost;
      included.set(o.key, o);
      withDerived.add(o.key);
      waiting.delete(o.key);
      settle(facts);
    }
  }

  // 4. 담은 객체의 사실에서 끊긴 관계를 빼고, 조각으로 나눠 쓴다.
  const properties = new Map<string, PropertyStats>();
  const note = (p: string) => {
    let stats = properties.get(p);
    if (!stats) properties.set(p, stats = { property: p, triples: 0, dropped: 0, link: false, away: 0, awayExample: null });
    return stats;
  };
  const texts = new Map<string, { lines: string[], classes: string[] }>(), derivedText: string[] = [];
  const derived = { total: 0, included: 0 };
  const examples = new Map<string, string>(), addresses = new Set<string>(); // 클래스 → 나가는 주소 하나, 나가는 주소 전부
  const keep = (facts: Fact[], out: string[] | null, count = true) => facts.filter((f) => {
    if (f.target && !included.has(f.target)) { if (count) note(f.p).dropped++; return false; }
    if (out) { out.push(f.text); if (f.p !== TYPE) { const n = note(f.p); n.triples++; n.link ||= f.link; if (f.away) { n.away++; n.awayExample ??= f.away; addresses.add(f.away); } } }
    return true;
  }).length;
  const partOf = (i: number) => `${SNAPSHOT_DIR}part-${Math.min(i, SNAPSHOT_LIMITS.parts - 2) + 1}.nt`;
  groups.forEach((g, i) => {
    const path = partOf(i);
    let part = texts.get(path);
    if (!part) texts.set(path, part = { lines: [], classes: [] });
    part.classes.push(g.iri);
    for (const o of g.objects.sort((a, b) => (a.key < b.key ? -1 : 1))) {
      if (!included.has(o.key)) continue;
      addresses.add(o.name);
      for (const c of o.types) if (!examples.has(c)) examples.set(c, o.name);
      const lines: string[] = [], more: string[] = [];
      keep(o.raw, lines);
      for (const x of o.outside) note(x.p).dropped++;
      const inside = withDerived.has(o.key);
      derived.total += keep(o.member, more) + keep(o.derived, inside ? more : null, inside);
      derived.included += more.length;
      part.lines.push(...lines.sort());
      derivedText.push(...more.sort());
    }
  });
  const parts: { path: string, classes?: string[], derived: boolean, lines: string[] }[] = [...texts].map(([path, { lines, classes: of }]) => ({ path, classes: of, derived: false, lines }));
  parts.push({ path: SNAPSHOT_DERIVED, derived: true, lines: derivedText });
  return {
    parts: parts.filter((p) => p.lines.length).map(({ lines, ...p }) => { const text = lines.join(''); return { ...p, text, bytes: Buffer.byteLength(text), sha256: hash('sha256', text), triples: lines.length }; }),
    coverage: classes.map((c) => ({ class: c, total: found.members.get(c)?.size ?? 0, included: [...included.values()].filter((o) => o.types.has(c)).length })),
    derived: { ...derived, complete: derived.included === derived.total },
    properties: [...properties.values()].sort((a, b) => (a.property < b.property ? -1 : 1)),
    objects: included.size, examples, addresses: [...addresses],
  };
}
