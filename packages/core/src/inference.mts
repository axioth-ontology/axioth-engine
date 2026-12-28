// 적재 시점 추론의 규칙 컴파일러. 모델 파일(온톨로지, 정렬, vendor)과 rules.json에서 공리를 읽어,
// 계층을 닫고, 공리마다 술어와 클래스가 정해진 규칙으로 바꾼다. 규칙을 실행하는 일은 저장소가 한다(GraphStore의 derive).
// 순수 로직이라 브라우저에서도 돈다.
//
// 규칙 집합(OWL 2 RL의 이름으로): Hub 사이트의 브라우저 추론(infer)과 같은 결과에 속성 연쇄 하나를 더한 것이다.
//   scm-sco, cax-sco   하위 클래스 전이, 타입 상속             subclass
//   scm-spo, prp-spo1  하위 속성 전이, 상위 속성으로 전파       subproperty
//   prp-dom, prp-rng   정의역, 치역(목적어가 리터럴이면 제외)   domainRange
//   cax-eqc, prp-eqp   동치 클래스, 동치 속성(양쪽 하위 관계로)  equivalence
//   prp-inv1, prp-inv2 역관계                                 inverse
//   prp-symp           대칭 관계                               symmetric
//   prp-trp            이행 관계                               transitive
//   prp-spo2           속성 연쇄(owl:propertyChainAxiom, rules.json의 chains)  chains
// 넣지 않는 것: sameAs 전파, 함수적·역함수적 속성(eq-*, prp-fp, prp-ifp), 클래스 식(cls-*), 불일치 검출.
import type { Term as RdfTerm } from '@rdfjs/types';
import { Parser } from 'n3';
import { asTurtle } from './cq/formats.mjs';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL = 'http://www.w3.org/2002/07/owl#';
export const RDF_TYPE = RDF + 'type';

/** 규칙 스위치와 프로필. 프로필이 켜는 스위치를 설정의 rules가 하나씩 끄거나 켠다. */
export const SWITCHES = ['subclass', 'subproperty', 'domainRange', 'equivalence', 'inverse', 'symmetric', 'transitive', 'chains'];
export const PROFILES = { none: [], rdfs: ['subclass', 'subproperty', 'domainRange'], 'rdfs-plus': SWITCHES };
const isProfile = (name: string): name is keyof typeof PROFILES => Object.hasOwn(PROFILES, name);
export const DEFAULT_PROFILE = 'rdfs-plus';
/** 상한의 기본값: 회차, 규칙 하나의 시간(초), 파생 총량(아래 defaultMaxDerived). */
export const LIMITS = { rounds: 8, ruleSeconds: 120, derivedFactor: 2, derivedMin: 100_000, derivedMax: 5_000_000 };
/** 파생 총량의 기본 상한: 원본의 두 배. 다만 작은 자료에서 이행·연쇄가 바로 걸리지 않게 10만 아래로는 내려가지 않고, 500만을 넘지 않는다. */
export const defaultMaxDerived = (source: number) => Math.min(Math.max(LIMITS.derivedFactor * source, LIMITS.derivedMin), LIMITS.derivedMax);

const LABEL = {
  'scm-sco': '하위 클래스 전이', 'cax-sco': '타입 상속', 'scm-spo': '하위 속성 전이', 'prp-spo1': '상위 속성으로 전파', 'prp-dom': '정의역', 'prp-rng': '치역',
  'prp-inv1': '역관계', 'prp-inv2': '역관계', 'prp-symp': '대칭 관계', 'prp-trp': '이행 관계', 'prp-spo2': '속성 연쇄',
};

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(x => typeof x === 'string');
const short = (iri: string) => iri.replace(/^.*[#/]/, '') || iri;
// SPARQL에 그대로 넣을 수 있는 IRI만 규칙에 쓴다.
/** 질의 글에 꺾쇠로 싸서 넣어도 되는 IRI인가. */
export const safeIri = (iri: unknown) => typeof iri === 'string' && /^[A-Za-z][A-Za-z0-9+.\-]*:[^\s<>"{}|\\^`]*$/.test(iri);

/**
 * 설정에서 쓸 규칙을 정한다.
 * @param {{ profile?: string, rules?: Record<string, boolean>, exclude?: string[], maxDerived?: number } | undefined} config 프로젝트 설정의 inference
 * @param {string} [profileOption] 명령줄에서 준 프로필(설정보다 먼저다)
 */
export function inferenceSettings(config: Omit<InferenceConfig, 'exclude'> & {exclude?: unknown} = {}, profileOption?: string) {
  const profile = profileOption ?? config.profile ?? DEFAULT_PROFILE;
  if (!isProfile(profile)) throw new Error(`추론 프로필은 ${Object.keys(PROFILES).join(', ')} 가운데 하나입니다: ${profile}`);
  const on = new Set(PROFILES[profile]);
  for (const [name, value] of Object.entries(config.rules ?? {})) {
    if (!SWITCHES.includes(name)) throw new Error(`모르는 추론 규칙 스위치입니다: ${name}. 쓸 수 있는 것: ${SWITCHES.join(', ')}`);
    // none은 아무것도 켜지 않는다. 그 밖의 프로필에서는 스위치로 끄고 켠다.
    if (profile !== 'none') value ? on.add(name) : on.delete(name);
  }
  const exclude: unknown = config.exclude ?? [];
  if (!isStringList(exclude)) throw new Error('inference.exclude는 IRI의 목록입니다.');
  if (config.maxDerived !== undefined && !(Number.isInteger(config.maxDerived) && config.maxDerived > 0)) throw new Error('inference.maxDerived는 1 이상의 정수입니다.');
  return { profile, rules: Object.fromEntries(SWITCHES.map((s) => [s, on.has(s)])), exclude, maxDerived: config.maxDerived ?? null };
}

/**
 * 모델 파일에서 추론에 쓰는 공리를 읽는다.
 * @param {{ path: string, kind: string, text: string }[]} files 온톨로지·정렬·vendor 파일(Turtle, N-Triples, RDF/XML)과 rules.json(kind 'rules')
 * @returns {Promise<{ axioms: Axiom[], warnings: string[] }>}
 */
export async function readAxioms(files: ModelFile[]) {
  const axioms: Axiom[] = [], warnings: string[] = [], seen = new Set<string>();
  const add = (relation: Relation, text: string, file: ModelFile, find: unknown) => {
    const { type, terms } = relation;
    if (!terms.flat().every(safeIri)) return;
    const key = type + '|' + terms.flat().join('|');
    if (seen.has(key)) return;
    seen.add(key);
    // triple: 모델 그래프에 사실로도 들어 있는 공리인가(rules.json에서 온 것은 아니다).
    const source = { text, file: file.path, line: lineOf(file.text, find), triple: file.kind !== 'rules' };
    axioms.push({ ...relation, ...source });
  };
  const declared = new Map<string, number>(); // 이름 공간마다 선언된 용어 수(rules.json의 짧은 이름을 풀 때 쓴다)
  for (const f of files.filter((x) => x.kind !== 'rules')) {
    let quads;
    try {
      if (/\.jsonld$/i.test(f.path)) throw new Error('JSON-LD는 아직 읽지 않습니다');
      quads = new Parser({ baseIRI: 'file:///' + f.path }).parse(await asTurtle(f.text, f.path));
    } catch (e) {
      warnings.push(`${f.path}: 읽지 못해 추론 규칙에서 뺐습니다(${(e instanceof Error ? e.message : String(e)).split('\n')[0]})`);
      continue;
    }
    const out = (s: RdfTerm, p: string) => quads.filter((q) => q.subject.equals(s) && q.predicate.value === p).map((q) => q.object);
    const list = (node: RdfTerm) => { const items = []; for (let n = node, i = 0; n && n.value !== RDF + 'nil' && i < 50; n = out(n, RDF + 'rest')[0], i++) { const first = out(n, RDF + 'first')[0]; if (first) items.push(first); } return items; };
    const iri = (t: RdfTerm) => t.termType === 'NamedNode';
    for (const q of quads) {
      const s = q.subject, o = q.object, p = q.predicate.value;
      // 계층은 빈 노드를 거쳐 이어질 수 있으므(A ⊑ [제한] ⊑ B) 빈 노드도 마디로 둔다. 이름은 파일마다 따로다.
      const id = (t: RdfTerm) => (iri(t) ? t.value : `_:${f.path}#${t.value}`);
      if (p === RDF_TYPE && iri(s) && iri(o) && [OWL + 'Class', RDFS + 'Class', OWL + 'ObjectProperty', OWL + 'DatatypeProperty', RDF + 'Property'].includes(o.value)) {
        const ns = s.value.slice(0, Math.max(s.value.lastIndexOf('#'), s.value.lastIndexOf('/')) + 1);
        declared.set(ns, (declared.get(ns) ?? 0) + 1);
      }
      if (o.termType === 'Literal') continue;
      if (p === RDFS + 'subClassOf') axioms.push({ type: 'subClassOf', terms: [id(s), id(o)], text: `${short(id(s))} ⊑ ${short(id(o))}`, file: f.path, line: iri(s) ? lineOf(f.text, short(s.value)) : null, blank: !iri(s) || !iri(o), triple: true });
      else if (p === RDFS + 'subPropertyOf') axioms.push({ type: 'subPropertyOf', terms: [id(s), id(o)], text: `${short(id(s))} ⊑ ${short(id(o))}`, file: f.path, line: iri(s) ? lineOf(f.text, short(s.value)) : null, blank: !iri(s) || !iri(o), triple: true });
      else if (p === OWL + 'equivalentClass' && iri(s) && iri(o)) add({ type: 'equivalentClass', terms: [s.value, o.value] }, `${short(s.value)} ≡ ${short(o.value)}`, f, short(s.value));
      else if (p === OWL + 'equivalentProperty' && iri(s) && iri(o)) add({ type: 'equivalentProperty', terms: [s.value, o.value] }, `${short(s.value)} ≡ ${short(o.value)}`, f, short(s.value));
      else if (p === RDFS + 'domain' && iri(s) && iri(o)) add({ type: 'domain', terms: [s.value, o.value] }, `domain(${short(s.value)}) = ${short(o.value)}`, f, short(s.value));
      else if (p === RDFS + 'range' && iri(s) && iri(o)) add({ type: 'range', terms: [s.value, o.value] }, `range(${short(s.value)}) = ${short(o.value)}`, f, short(s.value));
      else if (p === OWL + 'inverseOf' && iri(s) && iri(o)) add({ type: 'inverseOf', terms: [s.value, o.value] }, `${short(s.value)} ≡ ${short(o.value)}⁻`, f, short(s.value));
      else if (p === RDF_TYPE && iri(s) && o.value === OWL + 'SymmetricProperty') add({ type: 'symmetric', terms: [s.value] }, `${short(s.value)} 대칭`, f, short(s.value));
      else if (p === RDF_TYPE && iri(s) && o.value === OWL + 'TransitiveProperty') add({ type: 'transitive', terms: [s.value] }, `${short(s.value)} 이행`, f, short(s.value));
      else if (p === OWL + 'propertyChainAxiom' && iri(s)) {
        const chain = list(o);
        if (chain.length >= 2 && chain.every(iri)) add({ type: 'chain', terms: [s.value, chain.map((c) => c.value)] }, `${chain.map((c) => short(c.value)).join(' ∘ ')} ⊑ ${short(s.value)}`, f, short(s.value));
        else warnings.push(`${f.path}: ${short(s.value)}의 속성 연쇄는 이름 있는 속성 둘 이상이어야 해서 뺐습니다(역관계가 낀 연쇄는 다루지 않습니다)`);
      }
    }
  }
  // rules.json: 하위 클래스, 속성의 상위 속성과 역관계, 연쇄(left ∘ right ⊑ result). 짧은 이름은 모델에서 용어가 가장 많은 이름 공간에 붙인다.
  const namespace = [...declared].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
  for (const f of files.filter((x) => x.kind === 'rules')) {
    let r: unknown;
    try { r = JSON.parse(f.text); } catch (e) { warnings.push(`${f.path}: JSON이 아니어서 뺐습니다(${(e instanceof Error ? e.message : String(e))})`); continue; }
    if (!isRecord(r)) continue;
    const entries = (value: unknown): [string, unknown][] => Object.entries(value ?? {});
    const full = (name: string) => (/^[A-Za-z][A-Za-z0-9+.\-]*:/.test(name) ? name : namespace + name);
    const names = (...list: string[]) => list.every((n) => n) && (namespace || list.every((n) => /^[A-Za-z][A-Za-z0-9+.\-]*:/.test(n)));
    for (const [sub, sup] of entries(r.subclasses)) if (typeof sup === 'string' && names(sub, sup)) add({ type: 'subClassOf', terms: [full(sub), full(sup)] }, `${short(full(sub))} ⊑ ${short(full(sup))}`, f, sub);
    for (const [prop, spec] of entries(r.properties)) {
      if (!isRecord(spec)) continue;
      if (typeof spec.subPropertyOf === 'string' && names(prop, spec.subPropertyOf)) add({ type: 'subPropertyOf', terms: [full(prop), full(spec.subPropertyOf)] }, `${short(full(prop))} ⊑ ${short(full(spec.subPropertyOf))}`, f, prop);
      if (typeof spec.inverse === 'string' && names(prop, spec.inverse)) add({ type: 'inverseOf', terms: [full(prop), full(spec.inverse)] }, `${short(full(prop))} ≡ ${short(full(spec.inverse))}⁻`, f, prop);
    }
    const chains: unknown[] = Array.isArray(r.chains) ? r.chains : [];
    for (const c of chains) {
      if (!isRecord(c) || typeof c.left !== 'string' || typeof c.right !== 'string' || typeof c.result !== 'string') continue;
      if (names(c.left, c.right, c.result)) add({ type: 'chain', terms: [full(c.result), [full(c.left), full(c.right)]] }, `${short(full(c.left))} ∘ ${short(full(c.right))} ⊑ ${short(full(c.result))}`, f, c.id ?? c.result);
    }
    if (!namespace && (Object.keys(r.subclasses ?? {}).length || Object.keys(r.properties ?? {}).length || ((isRecord(r.chains) || typeof r.chains === 'string') && r.chains.length))) warnings.push(`${f.path}: 짧은 이름을 붙일 이름 공간을 모델에서 찾지 못해, 온전한 IRI로 적힌 규칙만 읽었습니다`);
  }
  return { axioms, warnings };
}

// 파일에서 그 이름이 처음 나오는 줄(대략의 자리).
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

function lineOf(text: string, name: unknown) {
  if (!name) return null;
  const i = text.split('\n').findIndex((l) => l.includes(String(name)));
  return i >= 0 ? i + 1 : null;
}

/** 관계의 닫힘: 마디마다 닿는 마디와, 거기까지의 길(첫 간선의 공리를 설명에 쓴다). */
function closure(edges: Edge[]) {
  const next = new Map<string, Edge[]>();
  for (const e of edges) { if (!next.has(e.from)) next.set(e.from, []); next.get(e.from)?.push(e); }
  const reach = new Map<string, Map<string, Edge[]>>();
  for (const start of next.keys()) {
    const found = new Map<string, Edge[]>(); // 닿은 마디 → 길(간선들)
    const queue: [string, Edge[]][] = [[start, []]];
    for (let i = 0; i < queue.length; i++) {
      const [at, path] = queue[i];
      for (const e of next.get(at) ?? []) {
        if (e.to === start || found.has(e.to)) continue;
        found.set(e.to, [...path, e]);
        queue.push([e.to, [...path, e]]);
      }
    }
    reach.set(start, found);
  }
  return reach;
}

/**
 * 공리를 규칙으로 컴파일한다.
 * @param {Axiom[]} axioms
 * @param {ReturnType<typeof inferenceSettings>} settings
 * @returns {{ rules: Rule[], loop: boolean, skipped: string[] }}
 *   rules: 실행 순서대로(schema → property → domainRange → type). loop: 타입 사실이 속성 규칙의 전제가 되어 전체를 되풀이해야 하는가.
 */
export function compileRules(axioms: Axiom[], settings: InferenceSettings) {
  const on = settings.rules;
  const excluded = new Set(settings.exclude);
  const rules: Rule[] = [], skipped: string[] = [];
  const isBlank = (t: string) => t.startsWith('_:');
  const iri = (t: string) => `<${t}>`;
  const push = (rule: Omit<Rule, 'label' | 'id'>) => {
    const named = [...new Set(rule.iris)];
    const hit = named.filter((i) => excluded.has(i));
    if (hit.length) { skipped.push(`${rule.rule} ${rule.axiom.text}: 제외한 용어(${hit.map(short).join(', ')})`); return; }
    rules.push({ ...rule, label: LABEL[rule.rule], id: `${rule.rule} ${rule.axiom.text}` });
  };
  // 상위 하나로 모이는 규칙(타입 상속, 상위 속성으로 전파): 하위 용어마다 어느 공리에서 왔는지 따로 적어 둔다.
  const grouped = (rule: Rule['rule'], layer: Rule['layer'], sw: string, top: string, subs: Sub[], head: Triple<string>, body: Triple<string>) => {
    if (excluded.has(top)) { skipped.push(`${rule} → ${short(top)}: 제외한 용어`); return; }
    const kept = subs.filter((x) => !excluded.has(x.sub)).sort((a, b) => (a.sub < b.sub ? -1 : 1));
    for (const x of subs) if (excluded.has(x.sub)) skipped.push(`${rule} ${short(x.sub)} → ${short(top)}: 제외한 용어`);
    if (!kept.length) return;
    rules.push({ rule, label: LABEL[rule], id: `${rule} → ${short(top)}`, layer, switch: sw, head, body: [body], values: { name: '?sub', iris: kept.map((x) => x.sub) },
      axioms: Object.fromEntries(kept.map((x) => [x.sub, via(x.path)])), axiom: { text: `${kept.map((x) => short(x.sub)).join(', ')} ⊑ ${short(top)}`, file: kept[0].path[0].axiom.file, line: kept[0].path[0].axiom.line }, iris: [top, ...kept.map((x) => x.sub)] });
  };
  const of = <T extends Axiom['type'],>(type: T) => axioms.filter((a): a is Axiom & { type: T } => a.type === type);
  const direct = (a: Axiom) => ({ text: a.text, file: a.file, line: a.line });
  const via = (path: Edge[]) => ({ text: path.length === 1 ? path[0].axiom.text : [short(path[0].from), ...path.map((e) => short(e.to))].join(' ⊑ '), file: path[0].axiom.file, line: path[0].axiom.line });

  // 1. 계층: 하위 관계와 동치(양쪽 하위 관계)를 간선으로 놓고 닫는다. 빈 노드는 거쳐 가는 마디로만 쓴다.
  const hierarchy = (sub: Binary, eq: Binary, useSub: boolean, useEq: boolean, schemaRule: Rule['rule'], predicate: string) => {
    const edges: Edge[] = [];
    if (useSub) for (const a of of(sub)) edges.push({ from: a.terms[0], to: a.terms[1], axiom: a });
    if (useEq) for (const a of of(eq)) edges.push({ from: a.terms[0], to: a.terms[1], axiom: a }, { from: a.terms[1], to: a.terms[0], axiom: a });
    const reach = closure(edges);
    const asserted = new Set(of(sub).filter((a) => a.triple).map((a) => a.terms.join(' ')));
    const supers = new Map<string, Sub[]>(); // 상위 → [{ sub, path }]
    for (const [from, found] of reach) {
      if (isBlank(from)) continue;
      for (const [to, path] of found) {
        if (isBlank(to)) continue;
        if (!supers.has(to)) supers.set(to, []);
        supers.get(to)?.push({ sub: from, path });
        // 닫힘으로 생긴 계층 사실도 파생으로 적는다(모델에 적힌 것은 뺀다).
        if (!asserted.has(from + ' ' + to)) push({ rule: schemaRule, layer: 'schema', switch: useSub && path.every((e) => e.axiom.type === sub) ? (sub === 'subClassOf' ? 'subclass' : 'subproperty') : 'equivalence',
          head: { s: iri(from), p: iri(predicate), o: iri(to) }, body: [], premises: path.map((e) => ({ s: e.from, p: e.axiom.type === sub ? predicate : (sub === 'subClassOf' ? OWL + 'equivalentClass' : OWL + 'equivalentProperty'), o: e.to })).filter((t) => !isBlank(t.s) && !isBlank(t.o)),
          axiom: via(path), iris: [from, to] });
      }
    }
    return supers;
  };
  const superClasses = hierarchy('subClassOf', 'equivalentClass', on.subclass, on.equivalence, 'scm-sco', RDFS + 'subClassOf');
  const superProps = hierarchy('subPropertyOf', 'equivalentProperty', on.subproperty, on.equivalence, 'scm-spo', RDFS + 'subPropertyOf');

  // 2. 속성 규칙: 상위 속성으로 전파, 역관계, 대칭, 이행, 연쇄. 서로의 결과를 전제로 삼으므로 변화가 없을 때까지 되풀이한다.
  // 상위 속성 하나에 규칙 하나: 하위 속성들을 VALUES로 한꺼번에 본다(규칙 수가 계층의 쌍 수만큼 늘지 않게).
  for (const [q, subs] of superProps) grouped('prp-spo1', 'property', 'subproperty', q, subs, { s: '?s', p: iri(q), o: '?o' }, { s: '?s', p: '?sub', o: '?o' });
  if (on.inverse) for (const a of of('inverseOf')) {
    const [p, q] = a.terms;
    push({ rule: 'prp-inv1', layer: 'property', switch: 'inverse', head: { s: '?o', p: iri(q), o: '?s' }, body: [{ s: '?s', p: iri(p), o: '?o' }], filter: '!isLiteral(?o)', axiom: direct(a), iris: [p, q] });
    push({ rule: 'prp-inv2', layer: 'property', switch: 'inverse', head: { s: '?o', p: iri(p), o: '?s' }, body: [{ s: '?s', p: iri(q), o: '?o' }], filter: '!isLiteral(?o)', axiom: direct(a), iris: [p, q] });
  }
  if (on.symmetric) for (const a of of('symmetric')) push({ rule: 'prp-symp', layer: 'property', switch: 'symmetric', head: { s: '?o', p: iri(a.terms[0]), o: '?s' }, body: [{ s: '?s', p: iri(a.terms[0]), o: '?o' }], filter: '!isLiteral(?o)', axiom: direct(a), iris: a.terms });
  // 이행: 실행은 경로식 한 번으로 닫고, 설명은 "s p m, m p o"의 한 단계로 한다.
  if (on.transitive) for (const a of of('transitive')) push({ rule: 'prp-trp', layer: 'property', switch: 'transitive', head: { s: '?s', p: iri(a.terms[0]), o: '?o' }, body: [{ s: '?s', p: iri(a.terms[0]), o: '?m' }, { s: '?m', p: iri(a.terms[0]), o: '?o' }],
    path: `?s ${iri(a.terms[0])}+ ?o`, filter: '?s != ?o', explainFilter: '?m != ?s && ?m != ?o', axiom: direct(a), iris: a.terms });
  if (on.chains) for (const a of of('chain')) {
    const [result, chain] = a.terms;
    push({ rule: 'prp-spo2', layer: 'property', switch: 'chains', head: { s: '?s', p: iri(result), o: '?o' }, body: chain.map((p, i) => ({ s: i === 0 ? '?s' : `?x${i}`, p: iri(p), o: i === chain.length - 1 ? '?o' : `?x${i + 1}` })), axiom: direct(a), iris: [result, ...chain] });
  }
  // 3. 정의역과 치역: 닫힌 속성 사실 위에서 한 번.
  if (on.domainRange) {
    for (const a of of('domain')) push({ rule: 'prp-dom', layer: 'domainRange', switch: 'domainRange', head: { s: '?s', p: iri(RDF_TYPE), o: iri(a.terms[1]) }, body: [{ s: '?s', p: iri(a.terms[0]), o: '?o' }], axiom: direct(a), iris: a.terms });
    for (const a of of('range')) push({ rule: 'prp-rng', layer: 'domainRange', switch: 'domainRange', head: { s: '?o', p: iri(RDF_TYPE), o: iri(a.terms[1]) }, body: [{ s: '?s', p: iri(a.terms[0]), o: '?o' }], filter: '!isLiteral(?o)', axiom: direct(a), iris: a.terms });
  }
  // 4. 타입 상속: 계층이 이미 닫혀 있으므로 한 번이면 된다.
  for (const [c, subs] of superClasses) grouped('cax-sco', 'type', 'subclass', c, subs, { s: '?x', p: iri(RDF_TYPE), o: iri(c) }, { s: '?x', p: iri(RDF_TYPE), o: '?sub' });
  const order = { schema: 0, property: 1, domainRange: 2, type: 3 };
  rules.sort((a, b) => order[a.layer] - order[b.layer] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { rules, loop: needsLoop(rules), skipped };
}

/** 타입 사실(rdf:type)을 전제로 삼는 속성·정의역·치역 규칙이 있으면, 타입 상속의 결과가 다시 그 규칙을 움직인다: 전체를 되풀이해야 한다. @param {Rule[]} rules */
export const needsLoop = (rules: Rule[]) => rules.some((r) => r.layer !== 'type' && r.layer !== 'schema' && (r.body.some((t) => t.p === `<${RDF_TYPE}>`) || Boolean(r.values?.iris.includes(RDF_TYPE))));

/**
 * 컴파일된 규칙 가운데 계층만 닫는 것: 하위 클래스·하위 속성의 전이(동치 포함), 타입 상속, 상위 속성으로 전파.
 * SHACL 검증은 원본에 이것만 더한 사실을 본다. 정의역·치역으로 얻은 타입은 잘못 이어진 자료를 맞는 클래스로 만들어
 * 검증을 통과시키므로 넣지 않고, 역관계·대칭·이행·연쇄로 얻은 사실도 넣지 않는다.
 * @param {Rule[]} rules @returns {{ rules: Rule[], loop: boolean }}
 */
export function hierarchyRules(rules: Rule[]) {
  const kept = rules.filter((r) => ['scm-sco', 'scm-spo', 'prp-spo1', 'cax-sco'].includes(r.rule));
  // rdf:type의 하위 속성이 있으면 타입 상속의 결과가 다시 속성 전파를 움직인다.
  return { rules: kept, loop: kept.some((r) => r.rule === 'prp-spo1' && (r.head.p === `<${RDF_TYPE}>` || r.values?.iris.includes(RDF_TYPE))) };
}

const pattern = (t: Triple<string>) => `${t.s} ${t.p} ${t.o}`;

/**
 * 규칙 하나를 SPARQL 갱신으로. 전제는 sources(원본, 모델, 파생 그래프)의 합에서 읽고, 이미 있는 사실은 빼고, 파생 그래프에만 쓴다.
 * limit을 주면 그 수만큼만 더한다(상한).
 * @param {Rule} rule @param {{ derived: string, sources: string[], limit?: number }} graphs
 */
export function ruleUpdate(rule: Rule, { derived, sources, limit }: { derived: string, sources: string[], limit?: number }) {
  const using = sources.map((g) => `USING <${g}>`).join(' ');
  const head = pattern(rule.head);
  if (!rule.body.length) return `INSERT { GRAPH <${derived}> { ${head} } } ${using} WHERE { FILTER NOT EXISTS { ${head} } }`;
  const body = rule.path ?? (rule.values ? `VALUES ${rule.values.name} { ${rule.values.iris.map((i) => `<${i}>`).join(' ')} } ` : '') + rule.body.map(pattern).join(' . ');
  const vars = [...new Set([rule.head.s, rule.head.o].filter((v) => v.startsWith('?')))].join(' ');
  return `INSERT { GRAPH <${derived}> { ${head} } } ${using} WHERE { SELECT DISTINCT ${vars} WHERE { ${body} ${rule.filter ? `FILTER(${rule.filter}) ` : ''}FILTER NOT EXISTS { ${head} } }${limit ? ` LIMIT ${limit}` : ''} }`;
}

/**
 * ruleUpdate가 더할 사실을 더하지 않고 내는 질의(CONSTRUCT). 갱신을 한꺼번에 메모리에 쌓는 저장소가 결과를 파일로 받아 대량으로 넣을 때 쓴다.
 * @param {Rule} rule 전제가 있는 규칙 @param {{ sources: string[], limit?: number, unseen?: boolean }} graphs unseen: 결론의 술어(타입이면 클래스)가 어디에도 없다. 이미 있는지 보지 않는다
 * 이미 있는 사실은 NOT EXISTS가 아니라 MINUS로 뺀다. 결론의 변수는 모두 전제에서 묶이므로 뜻이 같고, 네이티브 엔진은 하나씩 찾지 않고 한 번에 견주어 몇 배 빠르다.
 */
export function ruleConstruct(rule: Rule, { sources, limit, unseen = false }: { sources: string[], limit?: number, unseen?: boolean }) {
  const update = ruleUpdate(rule, { derived: 'urn:x', sources: [], limit });
  const where = update.slice(update.indexOf('WHERE {'));
  return `CONSTRUCT { ${pattern(rule.head)} } ${sources.map((g) => `FROM <${g}>`).join(' ')} ${where.replace(`FILTER NOT EXISTS { ${pattern(rule.head)} }`, () => (unseen ? '' : `MINUS { ${pattern(rule.head)} }`))}`;
}

/** 이 규칙이 아직 만들 사실이 남았는가를 묻는 ASK(전제가 있고 머리가 아직 없는 경우가 하나라도 있는가). 상한에 닿았는지 가릴 때 쓴다. */
export function ruleAsk(rule: Rule) {
  const head = pattern(rule.head);
  if (!rule.body.length) return `ASK { FILTER NOT EXISTS { ${head} } }`;
  const body = rule.path ?? (rule.values ? `VALUES ${rule.values.name} { ${rule.values.iris.map((i) => `<${i}>`).join(' ')} } ` : '') + rule.body.map(pattern).join(' . ');
  return `ASK { ${body} ${rule.filter ? `FILTER(${rule.filter}) ` : ''}FILTER NOT EXISTS { ${head} } }`;
}

/** 규칙 집합의 해시: 같은 모델과 같은 설정이면 같다. 적재본의 그래프 이름과는 무관하다. */
export async function ruleSetHash(rules: Rule[]) {
  const text = rules.map((r) => `${r.rule}|${pattern(r.head)}|${r.path ?? r.body.map(pattern).join(' . ')}|${r.values?.iris.join(' ') ?? ''}|${r.filter ?? ''}`).sort().join('\n');
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return 'sha256:' + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- 설명: 사실 하나가 원본인지 파생인지, 파생이면 어떤 규칙의 어떤 전제에서 나왔는지 한 단계.

const escapeLiteral = (s: string) => s.replace(/[\\"\n\r]/g, (c) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r' })[c] ?? c);
/** SPARQL JSON 꼴의 용어를 SPARQL 글로. 빈 노드는 질의에서 가리킬 수 없어 null. */
export function termSparql(t: Term) {
  if (t.type === 'uri') return safeIri(t.value) ? `<${t.value}>` : null;
  if (t.type === 'literal') {
    // 언어 표시와 자료형도 바깥에서 온 글이다: 정해진 꼴이 아니면 용어로 쓰지 않는다(질의에 다른 글을 끼워 넣지 못하게).
    if (t['xml:lang'] !== undefined && t['xml:lang'] !== null && !/^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/.test(t['xml:lang'])) return null;
    if (!t['xml:lang'] && t.datatype !== undefined && t.datatype !== null && !safeIri(t.datatype)) return null;
    return `"${escapeLiteral(t.value)}"${t['xml:lang'] ? '@' + t['xml:lang'] : t.datatype ? `^^<${t.datatype}>` : ''}`;
  }
  return null;
}

/**
 * @param {Rule[]} rules 그 적재본을 만든 규칙들
 * @param {{ s: Term, p: Term, o: Term }} triple SPARQL JSON 꼴의 용어
 * @param {{ ask: (pattern: string, scope: 'asserted' | 'derived') => Promise<boolean>, select: (sparql: string) => Promise<Record<string, Term>[]> }} store
 *   ask: 그 범위(원본과 모델, 또는 파생 그래프)에 이 사실이 있는가. select: 전체(원본 + 모델 + 파생)에 SELECT.
 * @returns {Promise<{ asserted: boolean, derived: boolean, derivations: { rule: string, label: string, axiom: { text: string, file: string, line: number | null }, premises: { s: Term, p: Term, o: Term, derived: boolean | null }[] }[] }>}
 */
export async function explainTriple(rules: Rule[], triple: Triple<Term>, store: ExplanationStore, { limit = 3 } = {}) {
  const text = { s: termSparql(triple.s), p: termSparql(triple.p), o: termSparql(triple.o) };
  if (!text.s || !text.p || !text.o || triple.p.type !== 'uri') throw new Error('빈 노드가 든 사실은 설명하지 못합니다(질의에서 빈 노드를 가리킬 수 없습니다).');
  const whole = `${text.s} ${text.p} ${text.o}`;
  const asserted = await store.ask(whole, 'asserted');
  const derived = !asserted && await store.ask(whole, 'derived');
  const derivations = [];
  const iriTerm = (s: string): Term => ({ type: 'uri', value: s.slice(1, -1) });
  for (const rule of derived ? rules : []) {
    // 규칙의 머리를 이 사실에 맞춘다.
    const bind = new Map<string, { text: string, term: Term }>();
    const unify = (slot: string, value: string, term: Term) => (slot.startsWith('?') ? (bind.has(slot) ? bind.get(slot)?.text === value : (bind.set(slot, { text: value, term }), true)) : slot === value);
    if (!unify(rule.head.p, text.p, triple.p) || !unify(rule.head.s, text.s, triple.s) || !unify(rule.head.o, text.o, triple.o)) continue;
    const base = { rule: rule.rule, label: rule.label, axiom: rule.axiom };
    const flag = async (t: Triple<Term>) => { const st = termSparql(t.s), ot = termSparql(t.o); if (!st || !ot) return null; const pat = `${st} ${termSparql(t.p)} ${ot}`; return !(await store.ask(pat, 'asserted')) && await store.ask(pat, 'derived'); };
    if (!rule.body.length) {
      // 계층의 닫힘: 전제는 길을 이루는 공리들이다.
      const premises = [];
      for (const t of rule.premises ?? []) { const p: Triple<Term> = { s: { type: 'uri', value: t.s }, p: { type: 'uri', value: t.p }, o: { type: 'uri', value: t.o } }; premises.push({ ...p, derived: await flag(p) }); }
      derivations.push({ ...base, premises });
      continue;
    }
    const value = (slot: string) => (slot.startsWith('?') ? bind.get(slot)?.text ?? slot : slot);
    const body = (rule.values ? `VALUES ${rule.values.name} { ${rule.values.iris.map((i) => `<${i}>`).join(' ')} } ` : '') + rule.body.map((t) => `${value(t.s)} ${value(t.p)} ${value(t.o)}`).join(' . ');
    const free = [...new Set(rule.body.flatMap((t) => [t.s, t.p, t.o]).filter((v) => v.startsWith('?') && !bind.has(v)))];
    const substituted = (f: string) => f.replace(/\?\w+/g, (v) => bind.get(v)?.text ?? v);
    const filters = [rule.filter, rule.explainFilter].filter((f): f is string => !!f).map((f) => `FILTER(${substituted(f)})`).join(' ');
    const rows: Record<string, Term>[] = free.length ? await store.select(`SELECT DISTINCT ${free.join(' ')} WHERE { ${body} ${filters} } LIMIT ${limit}`)
      : (await store.select(`SELECT (1 AS ?ok) WHERE { ${body} ${filters} } LIMIT 1`)).length ? [{}] : [];
    for (const row of rows) {
      const term = (slot: string) => (slot.startsWith('?') ? bind.get(slot)?.term ?? row[slot.slice(1)] : iriTerm(slot));
      const premises = [];
      for (const t of rule.body) { const p: Triple<Term> = { s: term(t.s), p: term(t.p), o: term(t.o) }; premises.push({ ...p, derived: await flag(p) }); }
      // 상위 하나로 모인 규칙은 이 행의 하위 용어가 온 공리를 적는다.
      derivations.push({ ...base, ...(rule.values ? { axiom: rule.axioms?.[row[rule.values.name.slice(1)]?.value] ?? rule.axiom } : {}), premises });
    }
  }
  return { asserted, derived, derivations };
}

export type Term = { type: 'uri' | 'literal' | 'bnode', value: string, datatype?: string, 'xml:lang'?: string };
type Triple<T> = { s: T, p: T, o: T };
type Source = { text: string, file: string, line: number | null };
type ModelFile = { path: string, text: string, kind: string };
type Edge = { from: string, to: string, axiom: Axiom };
type Sub = { sub: string, path: Edge[] };
type Binary = 'subClassOf' | 'subPropertyOf' | 'domain' | 'range' | 'equivalentClass' | 'equivalentProperty' | 'inverseOf';
export type Axiom = Source & { triple?: boolean, blank?: boolean } & Relation;
type Relation = (
  { type: Binary, terms: [string, string] } |
  { type: 'symmetric' | 'transitive', terms: [string] } |
  { type: 'chain', terms: [string, string[]] }
);
export interface Rule {
  id: string;
  rule: keyof typeof LABEL;
  label: string;
  layer: 'schema' | 'property' | 'domainRange' | 'type';
  switch: string;
  head: Triple<string>;
  body: Triple<string>[];
  path?: string;
  filter?: string;
  explainFilter?: string;
  values?: { name: string, iris: string[] };
  axioms?: Record<string, Source>;
  premises?: Triple<string>[];
  axiom: Source;
  iris: string[];
}
export type InferenceConfig = { profile?: string, rules?: Record<string, boolean>, exclude?: string[], maxDerived?: number };
export type InferenceSettings = ReturnType<typeof inferenceSettings>;
type ExplanationStore = {
  ask(pattern: string, scope: 'asserted' | 'derived'): Promise<boolean>;
  select(sparql: string): Promise<Record<string, Term>[]>;
};
