// 질문 보드의 계산. 질문 파일, 질의, 온톨로지, 제약을 받아 "질문 × 용어"를 양방향으로 맞춘다.
//   질문 쪽: 질문마다 쓰는 용어, 그중 온톨로지에 없는 용어 (아직 답할 수 없는 이유)
//   용어 쪽: 용어마다 어떤 질문이 직접 쓰는지, 추론으로 닿는지, 답으로 나오는지, 쓰이는 용어의 상위인지,
//            제약에서만 쓰는지, 데이터에만 있는지, 아무 데도 닿지 않는지
// 파일을 읽지 않는 순수 함수다. 읽기는 load.mjs가 한다.
import { isLanguage, isStandard, localName, namespaceOf } from './ontology.mjs';
import { glossary, judge, lint, mergeAsks, priorityOf, suggest } from './scope.mjs';
import { relationsInSparql, termsInSparql } from './sparql-terms.mjs';

import type { Ontology, Relation, Shape } from './ontology.mjs';
import type { Ask } from './scope.mjs';
import type { BoardText, Language } from './text.mjs';
import type { ManifestEntry } from './verdict.mjs';

export interface Question extends ManifestEntry {
  title?: string;
  status?: string;
  reason?: string;
  buildsOn?: string[];
  askedBy?: string | string[];
  area?: string | string[];
  needs?: string[];
  asks?: Partial<Ask>[];
}
export interface AnalyzeInput {
  questions: Question[];
  queries: Record<string, string>;
  ontology: Ontology;
  shapes?: Shape[];
  data?: Set<string>;
  dataRelations?: Relation[];
  ignore?: string[];
  lang?: Language;
}
export type Analysis = ReturnType<typeof analyze>;
export interface Problem {
  level: keyof BoardText['level'];
  code: keyof BoardText['problem'];
  id?: string;
  detail?: string;
}
type Via = { from: string; why: string };
type Usage = { direct: string[]; reached: (Via & { id: string })[]; answers: string[]; shapes: string[] };
type Bundle = { terms: string[]; questions: string[] };
type Source = keyof BoardText['source'];
type Link = Relation & { sources: Set<Source>; questions: string[] };

export const statusOf = (q: Pick<Question, 'status' | 'implemented'>) => (q.status === 'held' ? 'held' : q.implemented === false ? 'pending' : 'answerable');

/** start에서 reach 간선을 따라 닿는 용어들. 값은 그 용어에 닿게 한 바로 앞 용어와 이유. */
function closure(start: Set<string>, reach: Ontology['reach']) {
  const seen = new Map<string, Via>();
  const queue = [...start];
  while (queue.length) {
    const from = queue.shift()!;
    for (const [to, why] of reach.get(from) || []) {
      if (start.has(to) || seen.has(to)) continue;
      seen.set(to, { from, why });
      queue.push(to);
    }
  }
  return seen;
}

/**
 * @param {object} input
 * @param {object[]} input.questions 질문 목록 (id, title, question, file, shape, layer, implemented, status, reason, buildsOn, askedBy, expected, needs)
 * @param {Record<string,string>} input.queries 파일 이름 → SPARQL 글
 * @param {ReturnType<import('./ontology.mjs').loadOntology>} input.ontology
 * @param {ReturnType<import('./ontology.mjs').loadShapes>} [input.shapes]
 * @param {Set<string>} [input.data] 데이터 파일(매핑, 예시 데이터)에 나오는 IRI
 * @param {{from: string, property: string, to: string}[]} [input.dataRelations] 데이터에서 읽은 클래스 사이의 연결
 * @param {string[]} [input.ignore] 질문을 붙이지 않기로 한 용어 이름 (범위의 가장자리와 제안에서 뺀다)
 * @param {'ko'|'en'} [input.lang] 제안 질문을 쓸 언어
 */
export function analyze({ questions, queries, ontology, shapes = [], data = new Set<string>(), dataRelations = [], ignore = [], lang = 'ko' }: AnalyzeInput) {
  const { terms, defined, reach, namespaces } = ontology;
  const prefixes = ontology.prefixes || {}; // 질의에 PREFIX 선언이 없을 때 온톨로지 파일의 접두어로 푼다
  const problems: Problem[] = []; // { level: 'error' | 'warn' | 'note', code, id?, detail }
  const problem = (level: Problem['level'], code: Problem['code'], id?: string, detail?: string) => problems.push({ level, code, id, detail });
  const mine = (iri: string) => !isStandard(iri) && namespaces.has(namespaceOf(iri));
  const byLocal = new Map([...terms.keys()].map((iri: string) => [localName(iri), iri]));
  // 이름만 적은 용어는 내 용어 이름으로 푼다.
  const resolveName = (n: string) => byLocal.get(n) || (/^[a-z][a-z0-9+.-]*:\/\//i.test(n) ? n : [...namespaces][0] + n);
  // 사람이 읽을 이름. 이름이 번호뿐인 온톨로지(OBO 계열 등)에서는 라벨을 앞에 적는다.
  const show = (iri: string) => { const n = localName(iri), t = terms.get(iri); const label = t && (t.labels[lang] || t.labels[''] || t.labels.en || Object.values(t.labels)[0]); return /\d{4,}$/.test(n) && label ? `${label} (${n})` : n; };
  const shapeByKey = new Map<string, Shape>();
  for (const s of shapes) for (const k of s.keys) if (!shapeByKey.has(k)) shapeByKey.set(k, s);

  const ids = new Set<string>();
  const usedShapes = new Set<string>();
  const rows = questions.map((q) => {
    if (ids.has(q.id)) problem('error', 'duplicateId', q.id);
    ids.add(q.id);
    const status = statusOf(q);
    let direct = new Set<string>();
    let source: 'query' | 'shape' | 'query+shape' | null = null;
    if (q.file) {
      const text = queries[q.file];
      if (text === undefined) problem('error', 'queryFileMissing', q.id, q.file);
      else { direct = termsInSparql(text, prefixes); source = 'query'; }
    }
    if (q.shape) {
      const s = shapeByKey.get(q.shape);
      if (!s) problem('error', 'shapeMissing', q.id, q.shape);
      else { for (const t of s.iris) direct.add(t); usedShapes.add(s.iri); source = source ? 'query+shape' : 'shape'; }
    }
    // 질의 없이 적어 둔 필요 개념 (보류 질문 등). 접두어 없이 이름만 적으면 내 용어 이름으로 푼다.
    for (const n of q.needs || []) direct.add(resolveName(n));
    // 적어 둔 전제: 질문이 따라가는 길. { from: 클래스, via: 속성, to: 클래스 } (ADR 0013)
    const declared = (q.asks || []).map((a) => ({ from: a.from ? resolveName(a.from) : null, via: a.via ? resolveName(a.via) : null, to: a.to ? resolveName(a.to) : null })).filter((a) => a.from || a.via || a.to);
    for (const a of declared) for (const t of [a.from, a.via, a.to]) if (t) direct.add(t);
    if (!q.file && !q.shape && status !== 'held' && !(q.needs || []).length && !declared.length) problem('warn', 'noQuery', q.id);

    const own = [...direct].filter(mine);
    // 내 온톨로지 밖에서 가져다 쓰는 용어 (다른 어휘를 재사용하는 프로젝트). 있고 없음을 내 파일로는 판정할 수 없다.
    const external = [...direct].filter((t) => !mine(t) && !isLanguage(t));
    const missing = own.filter((t) => !defined.has(t));
    const uses = own.filter((t) => terms.has(t));
    const reached = closure(new Set(uses), reach);
    const answers = (q.expected?.values || []).map((v) => byLocal.get(String(v))).filter((v): v is string => !!v);

    if (status === 'answerable' && missing.length) problem('warn', 'answerableButMissing', q.id, missing.map(localName).join(', '));
    if (status === 'pending' && source && !missing.length) problem('note', 'pendingButComplete', q.id);
    return { ...q, status, priority: priorityOf(q), source, uses, missing, reached, answers, declared, external };
  });
  for (const r of rows) for (const b of r.buildsOn || []) if (!ids.has(b)) problem('error', 'buildsOnUnknown', r.id, b);
  const listed = new Set(questions.map((q) => q.file).filter(Boolean));
  for (const f of Object.keys(queries)) if (!listed.has(f)) problem('note', 'queryNotListed', undefined, f);

  // ---- 용어 쪽 ----
  const active = rows.filter((r) => r.status !== 'held');
  const usage = new Map<string, Usage>([...terms.keys()].map((iri: string) => [iri, { direct: [], reached: [], answers: [], shapes: [] }]));
  for (const r of active) {
    for (const t of r.uses) usage.get(t)!.direct.push(r.id);
    for (const [t, via] of r.reached) usage.get(t)?.reached.push({ id: r.id, from: via.from, why: via.why });
    for (const t of r.answers) usage.get(t)!.answers.push(r.id);
  }
  for (const s of shapes) for (const t of s.iris) usage.get(t)?.shapes.push(localName(s.iri));

  // 쓰이는 용어의 상위 용어: 질문이 직접 묻지는 않지만 계층을 이루므로 "안 닿음"으로 보지 않는다.
  const parentsOf = new Map<string, string[]>();
  for (const [from, tos] of reach) for (const [to, why] of tos) if (why === 'sub') { if (!parentsOf.has(to)) parentsOf.set(to, []); parentsOf.get(to)!.push(from); }
  const above = new Set<string>();
  const climb = [...usage].filter(([, u]) => u.direct.length || u.reached.length || u.answers.length).map(([iri]) => iri);
  while (climb.length) for (const p of parentsOf.get(climb.pop()!) || []) if (!above.has(p)) { above.add(p); climb.push(p); }

  const termRows = [...terms.values()].map((t) => {
    const u = usage.get(t.iri)!;
    const coverage: Exclude<keyof BoardText['coverage'], 'missing'> = u.direct.length ? 'direct' : u.reached.length ? 'reached' : u.answers.length ? 'answer' : above.has(t.iri) ? 'above' : u.shapes.length ? 'guard' : data.has(t.iri) ? 'data' : 'none';
    const parents = [...reach].filter(([, tos]) => tos.get(t.iri) === 'sub').map(([from]) => from).filter((p) => terms.has(p));
    return { ...t, name: localName(t.iri), coverage, ...u, parents, ...(ignore.includes(localName(t.iri)) && { ignored: true }) };
  }).sort((a, b) => a.name.localeCompare(b.name));

  // ---- 만들 개념: 질의는 쓰는데 온톨로지에 없는 용어. 같은 질문들이 쓰는 용어는 한 묶음으로 본다. ----
  const need = new Map<string, string[]>();
  for (const r of active) for (const t of r.missing) { if (!need.has(t)) need.set(t, []); need.get(t)!.push(r.id); }
  const bundles = new Map<string, Bundle>();
  for (const [t, qs] of need) {
    const key = [...qs].sort().join(' ');
    if (!bundles.has(key)) bundles.set(key, { terms: [], questions: [...qs].sort() });
    bundles.get(key)!.terms.push(localName(t));
  }
  const toBuild = [...bundles.values()].map((b) => ({ ...b, terms: b.terms.sort(), opens: new Array<string>() }))
    .sort((a, b) => b.questions.length - a.questions.length || a.terms[0].localeCompare(b.terms[0]));
  // 많이 쓰이는 묶음부터 만든다고 할 때, 그 묶음까지 만들면 필요한 용어가 모두 생기는 준비 중 질문.
  const built = new Set<string>();
  const opened = new Set<string>();
  for (const b of toBuild) {
    for (const t of b.terms) built.add(t);
    b.opens = active.filter((r) => r.status === 'pending' && r.missing.length && !opened.has(r.id) && r.missing.every((t) => built.has(localName(t)))).map((r) => r.id);
    for (const id of b.opens) opened.add(id);
  }

  // ---- 개념 지도: 클래스와, 클래스에 붙는 속성. 속성이 어느 클래스에 붙는지는 네 군데서 읽는다. ----
  //   ontology 정의역·치역 선언 / shape 제약의 대상 클래스·경로·sh:class / query 질의에서 ?x a 클래스 로 매인 변수의 속성 / data 매핑·예시 데이터
  // 한쪽 클래스만 알 때는 다른 쪽을 비워 둔다.
  const links = new Map<string, Link>();
  const typed = new Set<string>(); // 질의가 ?x a 로 쓴 클래스
  const relate = (r: Relation, source: Source, id?: string) => {
    if (isStandard(r.property) || !mine(r.property) || [r.from, r.to].some((c) => c && !mine(c))) return;
    const key = `${r.from} ${r.property} ${r.to}`;
    let link = links.get(key);
    if (!link) {
      link = { ...r, sources: new Set<Source>(), questions: [] };
      links.set(key, link);
    }
    link.sources.add(source);
    if (id && !link.questions.includes(id)) link.questions.push(id);
  };
  for (const r of ontology.relations || []) relate(r, 'ontology');
  for (const s of shapes) for (const r of s.relations || []) relate(r, 'shape');
  for (const r of dataRelations) relate(r, 'data');
  for (const r of active) {
    if (!r.file || queries[r.file] === undefined) continue;
    const found = relationsInSparql(queries[r.file], prefixes);
    for (const rel of found.relations) relate(rel, 'query', r.id);
    for (const c of found.classes) if (mine(c)) typed.add(c);
  }
  // 한쪽만 아는 연결은, 같은 속성의 양쪽을 다 아는 연결이 있으면 버린다 (같은 사실을 덜 아는 것이므로 물음표만 늘린다).
  for (const [key, l] of links) {
    if (l.from && l.to) continue;
    const full = [...links.values()].find((x) => x !== l && x.property === l.property && x.from && x.to && (!l.from || x.from === l.from) && (!l.to || x.to === l.to));
    if (full) { for (const s of l.sources) full.sources.add(s); for (const id of l.questions) if (!full.questions.includes(id)) full.questions.push(id); links.delete(key); }
  }
  const isClass = (iri: string) => terms.get(iri)?.kind === 'class';
  // 온톨로지에 없는 클래스: 질의가 ?x a 로 쓴 것.
  const ghost = new Set([...typed].filter((c) => !defined.has(c)));
  const node = (iri: string | null) => (iri && (isClass(iri) || ghost.has(iri)) ? localName(iri) : null);
  const relations = [...links.values()].map((l) => ({ from: node(l.from), to: node(l.to), property: localName(l.property), missing: !defined.has(l.property), sources: [...l.sources].sort(), questions: l.questions.sort() }))
    .filter((l) => l.from || l.to)
    .sort((a, b) => `${a.from} ${a.property} ${a.to}`.localeCompare(`${b.from} ${b.property} ${b.to}`));
  const classNames = new Set(termRows.filter((t) => t.kind === 'class').map((t) => t.name));
  const concepts = {
    nodes: [
      ...termRows.filter((t) => t.kind === 'class').map((t) => ({ name: t.name, coverage: t.coverage, questions: t.direct, parents: t.parents.map(localName).filter((p) => classNames.has(p)) })),
      ...[...ghost].map((iri: string) => ({ name: localName(iri), coverage: 'missing' as const, questions: [...(need.get(iri) || [])].sort(), parents: [] })).sort((a, b) => a.name.localeCompare(b.name)),
    ],
    relations,
  };

  // ---- 전제: 질문마다 있어야 하는 것과 그 상태 ----
  // 속성이 무엇을 잇는지는 온톨로지·제약·데이터에서만 본다 (질의는 전제를 내는 쪽이지 근거가 아니다).
  const knownLinks = [...(ontology.relations || []), ...shapes.flatMap((s) => s.relations || []), ...dataRelations];
  const childParents = new Map([...parentsOf].map(([child, ps]) => [child, ps]));
  const judged = rows.map((r) => {
    const fromQuery: Ask[] = [];
    if (r.file && queries[r.file] !== undefined) {
      const found = relationsInSparql(queries[r.file], prefixes);
      for (const rel of found.relations) if (!isLanguage(rel.property)) fromQuery.push({ from: rel.from && !isLanguage(rel.from) ? rel.from : null, via: rel.property, to: rel.to && !isLanguage(rel.to) ? rel.to : null });
      for (const c of found.classes) if (!isLanguage(c)) fromQuery.push({ from: c, via: null, to: null });
      // 변수의 클래스를 적지 않은 질의에서는 길을 읽을 수 없다. 그때도 쓰는 속성은 전제로 남긴다 (양쪽은 모름).
      const seen = new Set(fromQuery.flatMap((a) => [a.from, a.via, a.to]));
      for (const t of termsInSparql(queries[r.file], prefixes)) if (!isLanguage(t) && !seen.has(t)) fromQuery.push(terms.get(t)?.kind === 'class' ? { from: t, via: null, to: null } : { from: null, via: t, to: null });
    }
    // 제약으로 답하는 질문은 그 제약이 보는 길이 전제다.
    const shape = r.shape && shapeByKey.get(r.shape);
    if (shape) {
      for (const rel of shape.relations || []) if (mine(rel.property) && !isStandard(rel.property)) fromQuery.push({ from: rel.from && mine(rel.from) ? rel.from : null, via: rel.property, to: rel.to && mine(rel.to) ? rel.to : null });
      const seen = new Set(fromQuery.flatMap((a) => [a.from, a.via, a.to]));
      for (const t of shape.iris) if (mine(t) && !isStandard(t) && !seen.has(t)) fromQuery.push(terms.get(t)?.kind === 'class' ? { from: t, via: null, to: null } : { from: null, via: t, to: null });
    }
    const asks = judge(mergeAsks([...r.declared, ...fromQuery]), { defined, links: knownLinks, parentsOf: childParents, mine });
    for (const a of asks) if (a.link === 'unlinked' && r.status !== 'held') problem('note', 'askUnlinked', r.id, [a.from, a.via, a.to].filter((t): t is string => !!t).map(show).join(' → '));
    // 적어 둔 전제와 질의가 서로 다르면 알린다: 질의가 쓰지 않는 용어를 전제에 적었다.
    if (r.declared.length && r.file && queries[r.file] !== undefined) {
      const inQuery = termsInSparql(queries[r.file], prefixes);
      const extra = [...new Set(r.declared.flatMap((a) => [a.from, a.via, a.to]).filter((t): t is string => !!t && !inQuery.has(t)))];
      if (extra.length) problem('note', 'asksDiffer', r.id, extra.map(localName).sort().join(', '));
    }
    return { ...r, asks };
  });

  // ---- 범위: 사전 용어집과 가장자리, 품질, 제안 ----
  const ignored = new Set(ignore);
  const gloss = glossary(rows.map((r) => ({ id: r.id, status: r.status, priority: r.priority, terms: [...r.uses, ...r.missing] })))
    .map((g) => ({ ...g, defined: defined.has(g.iri), kind: terms.get(g.iri)?.kind || null, edge: ignored.has(g.name) ? null : g.edge }));
  // 온톨로지가 쓰는 낱말: 이름과 라벨을 낱말로 쪼갠 것 (SensorData → sensor, data). 품질 검사가 그 분야의 말을 넓은 말로 잘못 짚지 않게 한다.
  const names = new Set([...terms.values()].flatMap((t) => [localName(t.iri), ...Object.values(t.labels || {})]).flatMap((n) => [String(n), ...String(n).replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_\-./]+/)]).map((n) => n.toLowerCase()).filter(Boolean));
  const quality = lint(questions, names);
  // 범위 밖 질문만 전제하는 용어는 이미 정한 것이므로 질문을 제안하지 않는다.
  const settled = new Set([...ignored, ...gloss.filter((g) => !g.questions.length && g.held.length).map((g) => g.name)]);
  // 가까운 것부터: 질문이 닿은 용어와 바로 이어진 용어(연결, 상위·하위)가 범위의 바로 바깥이다. 큰 온톨로지에서는 이것만 봐도 된다.
  const touched = new Set(termRows.filter((t) => ['direct', 'reached', 'answer', 'above'].includes(t.coverage)).map((t) => t.iri));
  const near = new Set<string>();
  for (const l of knownLinks) { const ends = [l.from, l.property, l.to].filter((t): t is string => !!t); if (ends.some((e) => touched.has(e))) for (const e of ends) near.add(e); }
  for (const [child, ps] of parentsOf) for (const p of ps) { if (touched.has(p)) near.add(child); if (touched.has(child)) near.add(p); }
  const suggestions = suggest(termRows, knownLinks, { lang, ignore: settled, byIri: new Map(termRows.map((t) => [t.iri, t])), near });

  const count = <T,>(xs: T[], f: (item: T) => unknown) => xs.filter(f).length;
  const counted = termRows.filter((t) => t.kind !== 'annotationProperty');
  const summary = {
    questions: rows.length,
    answerable: count(rows, (r) => r.status === 'answerable'),
    pending: count(rows, (r) => r.status === 'pending'),
    held: count(rows, (r) => r.status === 'held'),
    terms: counted.length,
    direct: count(counted, (t) => t.coverage === 'direct'),
    reached: count(counted, (t) => t.coverage === 'reached'),
    answer: count(counted, (t) => t.coverage === 'answer'),
    above: count(counted, (t) => t.coverage === 'above'),
    guard: count(counted, (t) => t.coverage === 'guard'),
    data: count(counted, (t) => t.coverage === 'data'),
    none: count(counted, (t) => t.coverage === 'none'),
    toBuild: need.size,
    edge: count(gloss, (g) => g.edge),
    quality: quality.length,
    suggestions: suggestions.length,
    suggestionsNear: suggestions.filter((x) => x.near).length,
    errors: count(problems, (p) => p.level === 'error'),
    warnings: count(problems, (p) => p.level === 'warn'),
  };
  return {
    summary,
    questions: judged.map((r) => ({ ...r, uses: r.uses.map(localName).sort(), missing: r.missing.map(localName).sort(), reached: [...r.reached.keys()].filter((t) => terms.has(t)).map(localName).sort(), asks: r.asks.map((a) => ({ from: a.from && localName(a.from), via: a.via && localName(a.via), to: a.to && localName(a.to), missing: a.missing.map(localName), link: a.link, ...(a.external.length && { external: a.external.map(localName) }) })), declared: undefined, external: r.external.map(localName).sort(), answers: r.answers.map(localName) })),
    terms: termRows.map((t) => ({ ...t, parents: t.parents.map(localName), reached: t.reached.map((x) => ({ ...x, from: localName(x.from) })) })),
    toBuild,
    concepts,
    glossary: gloss.map(({ iri, ...g }) => g),
    quality,
    suggestions,
    ignored: [...ignored].sort(),
    problems,
  };
}
