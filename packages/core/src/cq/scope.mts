// 질문에서 범위를 읽는 계산 (ADR 0013). 파일을 읽지 않는 순수 함수이고 언어 모델을 쓰지 않는다.
//   전제     질문에 답이 있으려면 온톨로지에 있어야 하는 것: 클래스, 속성, 그 속성이 두 클래스를 잇는다는 사실.
//            Ren 외(ESWC 2014)의 "presupposition"을 따랐다. 질문 파일의 asks에 적거나, 질의의 트리플 패턴에서 읽는다.
//   용어집   용어마다 몇 개의 질문이 전제하는가, 그중 가장 높은 우선순위는 무엇인가 (NeOn ORSD의 사전 용어집).
//   품질     질문 글만 보고 하는 표시. 기준은 어림이므로 참고로만 낸다.
//   제안     어떤 질문도 닿지 않는 용어에 틀로 만든 질문.
import { localName } from './ontology.mjs';

import type { Relation } from './ontology.mjs';
import type { Language, BoardText } from './text.mjs';

export type Ask = { from: string | null; via: string | null; to: string | null };
export type Priority = keyof BoardText['priority'];
export type QualityIssue = { id: string; code: keyof BoardText['qualityCode']; detail?: string };
type Known = { defined: Set<string>; links: Relation[]; parentsOf: Map<string, string[]>; mine?: (iri: string) => boolean };
export const PRIORITIES: Priority[] = ['must', 'should', 'could'];
export const priorityOf = (q: { priority?: string }) => PRIORITIES.find((p) => p === q.priority) ?? 'should';

/** 클래스와 그 상위 클래스들. parentsOf: 하위 → 상위 목록. */
function withAncestors(iri: string, parentsOf: Map<string, string[]>) {
  const seen = new Set([iri]);
  const queue = [iri];
  while (queue.length) for (const p of parentsOf.get(queue.pop()!) || []) if (!seen.has(p)) { seen.add(p); queue.push(p); }
  return seen;
}

/**
 * 전제 하나하나의 상태를 정한다.
 * @param {{from: string|null, via: string|null, to: string|null}[]} asks IRI로 푼 전제
 * @param {object} known
 * @param {Set<string>} known.defined 온톨로지가 정의한 용어
 * @param {{from: string|null, property: string, to: string|null}[]} known.links 온톨로지·제약·데이터에서 읽은 연결
 * @param {Map<string, string[]>} known.parentsOf
 * @returns {{from: string|null, via: string|null, to: string|null, missing: string[], link: 'linked'|'unlinked'|'unknown'|null}[]}
 *   link: 속성이 두 클래스를 잇는가. linked 잇는다 / unlinked 그 속성의 연결은 아는데 이 두 클래스는 아니다 /
 *         unknown 그 속성이 무엇을 잇는지 어디에도 없다 / null 볼 수 없다(속성이나 클래스가 없거나, 한쪽만 적었다).
 */
export function judge(asks: Ask[], { defined, links, parentsOf, mine = () => true }: Known) {
  return asks.map((a) => {
    // 내 온톨로지의 것이 아닌 용어는 없다고 하지 않는다: 밖에서 가져다 쓰는 것으로 따로 적는다.
    const external = [a.from, a.via, a.to].filter((t): t is string => !!t && !defined.has(t) && !mine(t));
    const missing = [a.from, a.via, a.to].filter((t): t is string => !!t && !defined.has(t) && mine(t));
    let link: keyof BoardText['askLink'] | null = null;
    if (a.via && defined.has(a.via) && (a.from || a.to) && !missing.length && !external.length) {
      const about = links.filter((l) => l.property === a.via);
      // 같은 계열이면 맞는 것으로 본다: 선언이 상위 클래스에 있거나(물려받는다), 하위 클래스에 있다(상위를 물으면 하위의 것이 답에 들어온다).
      const kin = (asked: string, declared: string) => withAncestors(asked, parentsOf).has(declared) || withAncestors(declared, parentsOf).has(asked);
      const fits = (l: Relation) => (!a.from || !l.from || kin(a.from, l.from)) && (!a.to || !l.to || kin(a.to, l.to));
      link = !about.length ? 'unknown' : about.some(fits) ? 'linked' : 'unlinked';
    }
    return { ...a, missing, external, link };
  });
}

/** 같은 전제는 하나로. 클래스만 적은 전제는 그 클래스가 다른 전제에 나오면 뺀다. */
export function mergeAsks(asks: Ask[]) {
  const out = new Map<string, Ask>();
  for (const a of asks) out.set(`${a.from} ${a.via} ${a.to}`, a);
  const inLink = new Set([...out.values()].filter((a) => a.via).flatMap((a) => [a.from, a.to]));
  return [...out.values()].filter((a) => a.via || !inLink.has(a.from));
}

/**
 * 사전 용어집: 내 용어마다 그것을 전제하는 질문.
 * @param {{id: string, status: string, priority: string, terms: string[]}[]} rows terms는 그 질문이 전제하는 용어(IRI)
 * @param {Set<string>} ignore 질문을 붙이지 않기로 한 용어 (이름)
 * @returns {{iri: string, name: string, questions: string[], held: string[], top: string|null, edge: 'single-could'|'held-only'|null}[]}
 *   edge: 범위의 가장자리. single-could 낮은 우선순위 질문 하나만 전제한다(뺄 후보) / held-only 범위 밖 질문만 전제한다.
 */
export function glossary(rows: { id: string; status: string; priority: string; terms: string[] }[]) {
  const by = new Map<string, { iri: string; name: string; questions: string[]; held: string[]; priorities: string[] }>();
  const at = (iri: string) => { if (!by.has(iri)) by.set(iri, { iri, name: localName(iri), questions: [], held: [], priorities: [] }); return by.get(iri)!; };
  for (const r of rows) for (const t of r.terms) {
    const g = at(t);
    if (r.status === 'held') g.held.push(r.id);
    else { g.questions.push(r.id); g.priorities.push(r.priority); }
  }
  return [...by.values()].map(({ priorities, ...g }) => {
    const top = PRIORITIES.find((p) => priorities.includes(p)) || null;
    const edge: keyof BoardText['edgeWhy'] | null = !g.questions.length && g.held.length ? 'held-only' : g.questions.length === 1 && top === 'could' ? 'single-could' : null;
    return { ...g, top, edge };
  }).sort((a, b) => b.questions.length - a.questions.length || a.name.localeCompare(b.name));
}

// ---- 품질 ----
// 길이 기준은 우리가 정한 어림이다. 참고한 수치: 사람이 쓴 질문 42~52자, 언어 모델이 쓴 질문 90자 이상 (영어, Alharbi 외 2025).
const LIMIT = { ko: 60, en: 90 };
const VAGUE = {
  ko: ['정보', '데이터', '관련', '사항', '내용', '등등'],
  en: ['information', 'data', 'resource', 'resources', 'thing', 'things', 'stuff', 'related', 'relevant', 'details'],
};
const NOT_CHECKABLE = { ko: /(왜\s|어떻게\s*해야|해야\s*하는가|좋은가|바람직)/, en: /\b(why|should|how\s+(should|can\s+we|do\s+we))\b/i };
const TWO = { ko: /(는가|인가|는지|인지|나요|습니까)[^?？]*(그리고|또한|및)\s[^?？]*(는가|인가|는지|인지|나요|습니까)/, en: /\?.*\?|\b(and|or)\s+(what|which|who|how|when|where|does|do|is|are)\b/i };
// 한국어: 서로 다른 물음말 둘이 이음말(…이고, …이며, 그리고)로 이어지면 둘을 묻는 것으로 본다. "누가 언제 빌렸는가"처럼 이음말이 없으면 하나다.
const ASKING_KO = ['누구', '누가', '무엇', '뭐', '언제', '어디', '어느', '어떤', '몇', '얼마', '어떻게'];
const twoAskedKo = (text: string) => { const m = /(이고|이며|하고|하며|그리고|또한)[,\s]/.exec(text); if (!m) return false; const has = (part: string) => ASKING_KO.filter((w) => part.includes(w)); const before = has(text.slice(0, m.index)), after = has(text.slice(m.index)); return before.length > 0 && after.some((w) => !before.includes(w)); };
const langOf = (text: string): Language => (/[가-힣]/.test(text) ? 'ko' : 'en');
const words = (text: string) => new Set(text.toLowerCase().replace(/[?？.,!"'()\[\]]/g, ' ').split(/\s+/).filter((w) => w.length > 1));

/**
 * 질문 글을 보고 표시할 것.
 * @param {{id: string, question?: string, status?: string, expected?: object, file?: string, shape?: string}[]} questions
 * @param {Set<string>} [names] 온톨로지에 있는 이름과 라벨(소문자). 여기 있는 말은 넓은 말로 보지 않는다.
 * @returns {{id: string, code: string, detail?: string}[]}
 */
export function lint(questions: { id: string; question?: string; status?: string; implemented?: boolean; expected?: object; file?: string; shape?: string }[], names = new Set<string>()) {
  const out: QualityIssue[] = [];
  const writesExpected = questions.some((q) => q.expected);
  const texts = questions.flatMap((q) => typeof q.question === 'string' && q.question.trim() ? [{ q, text: q.question.trim(), lang: langOf(q.question) }] : []);
  for (const { q, text, lang } of texts) {
    if ([...text].length > LIMIT[lang]) out.push({ id: q.id, code: 'longQuestion', detail: String([...text].length) });
    if ((text.match(/[?？]/g) || []).length > 1 || TWO[lang].test(text) || (lang === 'ko' && twoAskedKo(text))) out.push({ id: q.id, code: 'twoQuestions' });
    const vague = VAGUE[lang].filter((w) => !names.has(w) && (lang === 'ko' ? text.includes(w) : new RegExp(`\\b${w}\\b`, 'i').test(text)));
    if (vague.length) out.push({ id: q.id, code: 'vagueTerm', detail: vague.join(', ') });
    if (NOT_CHECKABLE[lang].test(text)) out.push({ id: q.id, code: 'notCheckable' });
    // 기대 답은 그것을 적는 프로젝트에서만 본다 (하나도 적지 않았으면 그 프로젝트의 방식이 아니다).
    if (writesExpected && q.status !== 'held' && q.implemented !== false && (q.file || q.shape) && !q.expected) out.push({ id: q.id, code: 'noExpected' });
  }
  // 낱말이 거의 겹치는 두 질문. 뒤에 나온 쪽에 표시한다.
  for (let i = 0; i < texts.length; i++) for (let j = 0; j < i; j++) {
    const a = words(texts[i].text), b = words(texts[j].text);
    if (a.size < 4 || b.size < 4) continue;
    const both = [...a].filter((w) => b.has(w)).length;
    if (both / (a.size + b.size - both) >= 0.8) { out.push({ id: texts[i].q.id, code: 'nearDuplicate', detail: texts[j].q.id }); break; }
  }
  return out;
}

// ---- 제안 ----
// 한국어 조사: 앞말의 마지막 글자에 받침이 있는지에 따라 고른다. 한글로 끝나지 않으면 "이(가)"처럼 둘 다 적는다.
const josa = (word: string, withFinal: string, without: string) => {
  const code = word.charCodeAt(word.length - 1);
  if (code < 0xac00 || code > 0xd7a3) return `${word}${withFinal}(${without})`;
  return word + ((code - 0xac00) % 28 ? withFinal : without);
};
type Labelled = { name: string; labels: Record<string, string> };
type SuggestOptions = { lang?: Language; ignore?: Set<string>; byIri?: Map<string, Labelled>; near?: Set<string> };
export interface Suggestion {
  id: string;
  question: string;
  asks: Partial<Ask>[];
  implemented: false;
  priority: 'could';
  suggestedFor: string;
  near?: boolean;
}
const ASK = {
  ko: {
    class: (c: string) => `어떤 ${josa(c, '이', '가')} 있는가?`, object: (d: string, p: string, r: string) => `이 ${d}의 ${josa(p, '은', '는')} 어떤 ${r}인가?`, objectLoose: (p: string) => `${josa(p, '으로', '로')} 이어진 것은 무엇인가?`,
    data: (d: string, p: string) => `이 ${d}의 ${josa(p, '은', '는')} 무엇인가?`, dataLoose: (p: string) => `${p} 값이 있는 것은 무엇인가?`,
  },
  en: { class: (c: string) => `Which ${c} are there?`, object: (d: string, p: string, r: string) => `Which ${r} is the ${p} of this ${d}?`, objectLoose: (p: string) => `What is connected by ${p}?`, data: (d: string, p: string) => `What is the ${p} of this ${d}?`, dataLoose: (p: string) => `Which things have a ${p}?` },
};

/**
 * 어떤 질문도 닿지 않는 용어마다 질문을 하나씩 제안한다. 틀로 만든 초안이므로 어색하다: 고쳐 쓰라고 내는 것이다.
 * @param {{iri: string, name: string, kind: string, coverage: string, labels: Record<string,string>}[]} terms
 * @param {{from: string|null, property: string, to: string|null}[]} links IRI
 * @param {object} [opts]
 * @param {'ko'|'en'} [opts.lang]
 * @param {Set<string>} [opts.ignore] 질문을 붙이지 않기로 한 용어 이름
 * @param {Map<string, {name: string, labels: Record<string,string>}>} [opts.byIri]
 */
export function suggest(terms: (Labelled & { iri: string; kind: string; coverage: string })[], links: Relation[], { lang = 'ko', ignore = new Set<string>(), byIri = new Map<string, Labelled>(), near = new Set<string>() }: SuggestOptions = {}) {
  // 라벨은 그 언어 것, 없으면 언어 표시가 없는 것, 영어, 아무 것, 이름 순으로 고른다 (이름이 번호뿐인 온톨로지가 있다).
  const labelOf = (t: Labelled) => t.labels?.[lang] || t.labels?.[''] || t.labels?.en || Object.values(t.labels || {})[0] || t.name;
  const say = (iri: string) => { const t = byIri.get(iri); return t ? labelOf(t) : localName(iri); };
  const A = ASK[lang];
  const out: Suggestion[] = [];
  for (const t of terms) {
    if (!['none', 'data'].includes(t.coverage) || ignore.has(t.name) || t.kind === 'annotationProperty') continue;
    const label = labelOf(t);
    const id = `S-${t.name}`;
    const isNear = near.has(t.iri);
    if (t.kind === 'class') { out.push({ id, question: A.class(label), asks: [{ from: t.name }], implemented: false, priority: 'could', suggestedFor: t.name, ...(isNear && { near: true }) }); continue; }
    const l = links.find((x) => x.property === t.iri && x.from) || links.find((x) => x.property === t.iri);
    const from = l?.from ? localName(l.from) : undefined, to = l?.to ? localName(l.to) : undefined;
    const question = t.kind === 'datatypeProperty'
      ? (l?.from ? A.data(say(l.from), label) : A.dataLoose(label))
      : (l?.from && l?.to ? A.object(say(l.from), label, say(l.to)) : A.objectLoose(label));
    out.push({ id, question, asks: [{ ...(from && { from }), via: t.name, ...(to && { to }) }], implemented: false, priority: 'could', suggestedFor: t.name, ...(isNear && { near: true }) });
  }
  // 질문이 닿은 용어와 바로 이어진 것을 앞에 둔다.
  return out.sort((a, b) => (b.near ? 1 : 0) - (a.near ? 1 : 0));
}
