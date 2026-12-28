// 온톨로지와 제약(SHACL) 파일을 읽어, 질문 보드가 쓰는 세 가지를 만든다.
//   terms    내가 정의한 클래스와 속성 (종류, 언어별 이름)
//   defined  이 파일들이 주어로 서술한 모든 IRI (질의가 쓰는 용어가 "있는지" 판정하는 기준)
//   reach    "X를 물으면 Y의 데이터도 답에 들어온다"는 간선. 추론을 따라가 범위를 판정하는 데 쓴다.
import type { Quad } from '@rdfjs/types';
import { Parser } from 'n3';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL = 'http://www.w3.org/2002/07/owl#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const SH = 'http://www.w3.org/ns/shacl#';
// 표준 어휘. 내 용어로 세지 않는다.
export const STANDARD = [RDF, RDFS, OWL, SKOS, SH, 'http://www.w3.org/2001/XMLSchema#', 'http://purl.org/dc/terms/', 'http://purl.org/dc/elements/1.1/', 'http://www.w3.org/ns/prov#'];
export const isStandard = (iri: string) => STANDARD.some((ns) => iri.startsWith(ns));
// 언어 자체의 어휘(RDF, RDFS, OWL, XSD, SHACL, SKOS). 질문이 전제하는 용어로 세지 않는다.
// PROV나 Dublin Core는 표준이지만 프로젝트가 가져다 쓰는 어휘이므로 여기에 넣지 않는다.
const LANGUAGE = [RDF, RDFS, OWL, SKOS, SH, 'http://www.w3.org/2001/XMLSchema#'];
export const isLanguage = (iri: string) => LANGUAGE.some((ns) => iri.startsWith(ns));
export const namespaceOf = (iri: string) => iri.slice(0, Math.max(iri.lastIndexOf('#'), iri.lastIndexOf('/')) + 1);
export const localName = (iri: string) => iri.slice(namespaceOf(iri).length);

export type TurtleFile = { name: string; text: string };
export type Relation = { from: string | null; property: string; to: string | null };
export type TermKind = 'class' | 'objectProperty' | 'datatypeProperty' | 'annotationProperty' | 'property';
export interface OntologyTerm {
  iri: string;
  kind: TermKind;
  labels: Record<string, string>;
  comments?: Record<string, string>;
  file: string;
}
export type Ontology = ReturnType<typeof loadOntology>;
export type Shape = ReturnType<typeof loadShapes>[number];
type SubjectIndex = Map<string, Quad[]>;

const KIND: Record<string, TermKind> = {
  [OWL + 'Class']: 'class', [RDFS + 'Class']: 'class',
  [OWL + 'ObjectProperty']: 'objectProperty', [OWL + 'DatatypeProperty']: 'datatypeProperty',
  [OWL + 'AnnotationProperty']: 'annotationProperty', [RDF + 'Property']: 'property',
};

/** Turtle 글을 트리플과 접두어로 읽는다. 문법 오류는 파일 이름을 붙여 던진다. */
export function parseTurtle(text: string, name = 'input') {
  const prefixes: Record<string, string> = {};
  let quads;
  try {
    quads = new Parser().parse(text, null, (prefix, ns) => { prefixes[prefix] = ns.value; });
  } catch (e) {
    throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { quads, prefixes };
}

/** 주어 → 술어 → 목적어들. 빈 노드를 따라가기 쉽게 한다. */
function index(quads: Quad[]) {
  const bySubject: SubjectIndex = new Map();
  for (const q of quads) {
    const s = q.subject.value;
    if (!bySubject.has(s)) bySubject.set(s, []);
    bySubject.get(s)!.push(q);
  }
  return bySubject;
}

const SCHEMA_DOMAIN = 'https://schema.org/domainIncludes', SCHEMA_RANGE = 'https://schema.org/rangeIncludes';

/**
 * 한 노드 뒤에 있는 제한들: [{ properties, fillers }]. 교집합·합집합의 목록은 건너가되, 제한의 값 안에 또 든 제한은 보지 않는다
 * (그것은 이름 없는 클래스의 것이지 이 클래스의 것이 아니다).
 */
function restrictionsBehind(node: Quad['object'], bySubject: SubjectIndex) {
  const out: { properties: string[]; fillers: string[] }[] = [], seen = new Set<string>();
  const FILL = [OWL + 'someValuesFrom', OWL + 'allValuesFrom', OWL + 'onClass'];
  const walk = (n: Quad['object']) => {
    if (n.termType !== 'BlankNode' || seen.has(n.value)) return;
    seen.add(n.value);
    const quads = bySubject.get(n.value) || [];
    const properties = quads.filter((q) => q.predicate.value === OWL + 'onProperty' && q.object.termType === 'NamedNode').map((q) => q.object.value);
    if (properties.length) {
      const fillers = quads.filter((q) => FILL.includes(q.predicate.value)).flatMap((q) => [...irisBehind(q.object, bySubject, new Set<string>())].filter((i) => !isStandard(i)));
      out.push({ properties, fillers: q0(fillers) });
      return;
    }
    for (const q of quads) if ([OWL + 'intersectionOf', OWL + 'unionOf', RDF + 'first', RDF + 'rest'].includes(q.predicate.value)) walk(q.object);
  };
  const q0 = (xs: string[]) => [...new Set(xs)];
  walk(node);
  return out;
}

/** 한 노드에서 빈 노드만 건너가며 닿는 IRI들 (rdf:List, owl:Restriction 등을 풀어 본다). */
function irisBehind(node: Quad['object'], bySubject: SubjectIndex, seen = new Set<string>()) {
  const out = new Set<string>();
  const walk = (n: Quad['object']) => {
    if (n.termType === 'NamedNode') { out.add(n.value); return; }
    if (n.termType !== 'BlankNode' || seen.has(n.value)) return;
    seen.add(n.value);
    for (const q of bySubject.get(n.value) || []) walk(q.object);
  };
  walk(node);
  return out;
}

/**
 * @param {{name: string, text: string}[]} files 온톨로지 파일들
 * @returns {{terms: Map<string, object>, defined: Set<string>, reach: Map<string, Map<string, string>>, namespaces: Set<string>, prefixes: Record<string,string>, relations: {from: string, property: string, to: string}[]}}
 */
export function loadOntology(files: TurtleFile[]) {
  const terms = new Map<string, OntologyTerm>();
  const defined = new Set<string>();
  const reach = new Map<string, Map<string, string>>(); // from → (to → 이유)
  const domains = new Map<string, Set<string>>(), ranges = new Map<string, Set<string>>(); // 속성 → 클래스들
  const restricted: Relation[] = []; // 제한으로 적은 연결 { from, property, to }
  const prefixes: Record<string, string> = {};
  const link = (from: string, to: string, why: string) => {
    if (from === to || isStandard(from) || isStandard(to)) return;
    if (!reach.has(from)) reach.set(from, new Map());
    if (!reach.get(from)!.has(to)) reach.get(from)!.set(to, why);
  };

  for (const f of files) {
    const { quads, prefixes: px } = parseTurtle(f.text, f.name);
    Object.assign(prefixes, px);
    const bySubject = index(quads);
    for (const q of quads) {
      const s = q.subject, p = q.predicate.value, o = q.object;
      if (s.termType !== 'NamedNode') continue;
      defined.add(s.value);
      if (p === RDF + 'type' && KIND[o.value] && !isStandard(s.value)) {
        const t = terms.get(s.value) || { iri: s.value, kind: KIND[o.value], labels: {}, file: f.name };
        // 더 구체적인 종류가 이긴다 (rdf:Property 보다 owl:ObjectProperty).
        if (t.kind === 'property') t.kind = KIND[o.value];
        terms.set(s.value, t);
      }
      if (o.termType === 'NamedNode') {
        // 하위 클래스·속성의 개체는 상위를 묻는 질문의 답에 들어온다.
        if (p === RDFS + 'subClassOf' || p === RDFS + 'subPropertyOf') link(o.value, s.value, 'sub');
        if (p === OWL + 'inverseOf') { link(s.value, o.value, 'inverse'); link(o.value, s.value, 'inverse'); }
        if (p === OWL + 'equivalentClass' || p === OWL + 'equivalentProperty') { link(s.value, o.value, 'equivalent'); link(o.value, s.value, 'equivalent'); }
        // 정의역·치역: 속성을 쓰면 그 클래스의 개체로 추론되므로, 클래스를 묻는 질문은 속성의 데이터에 기댄다.
        if (p === RDFS + 'domain' || p === RDFS + 'range') {
          link(o.value, s.value, 'domainRange');
          const side = p === RDFS + 'domain' ? domains : ranges;
          if (!side.has(s.value)) side.set(s.value, new Set<string>());
          side.get(s.value)!.add(o.value);
        }
      }
      // 제한으로 적은 연결: C rdfs:subClassOf [ owl:onProperty P ; owl:someValuesFrom F ] 는 "C가 P로 F에 이어진다"는 선언이다.
      // 정의역·치역을 적지 않고 이렇게만 적는 온톨로지가 많다 (OBO 계열 등).
      if ((p === RDFS + 'subClassOf' || p === OWL + 'equivalentClass') && o.termType === 'BlankNode' && s.termType === 'NamedNode')
        for (const r of restrictionsBehind(o, bySubject)) for (const property of r.properties) for (const to of r.fillers.length ? r.fillers : [null]) restricted.push({ from: s.value, property, to });
      // schema.org 방식의 느슨한 정의역·치역
      if ((p === SCHEMA_DOMAIN || p === SCHEMA_RANGE) && o.termType === 'NamedNode') {
        const side = p === SCHEMA_DOMAIN ? domains : ranges;
        if (!side.has(s.value)) side.set(s.value, new Set<string>());
        side.get(s.value)!.add(o.value);
      }
      // 속성 체인: 체인으로 만들어지는 속성을 물으면 체인을 이루는 속성들의 데이터에 기댄다.
      if (p === OWL + 'propertyChainAxiom') for (const m of irisBehind(o, bySubject)) link(s.value, m, 'chain');
      // 정의(동치)가 제한·교집합이면, 그 클래스의 소속은 안에 쓰인 속성과 클래스에서 추론된다.
      if (p === OWL + 'equivalentClass' && o.termType === 'BlankNode') for (const m of irisBehind(o, bySubject)) link(s.value, m, 'definition');
    }
    for (const q of quads) {
      const t = terms.get(q.subject.value);
      if (!t || q.object.termType !== 'Literal') continue;
      const p = q.predicate.value;
      if (p === RDFS + 'label' || p === SKOS + 'prefLabel') t.labels[q.object.language || ''] ??= q.object.value;
      if (p === RDFS + 'comment' || p === SKOS + 'definition') (t.comments ??= {})[q.object.language || ''] ??= q.object.value;
    }
  }
  const namespaces = new Set([...terms.keys()].map(namespaceOf));
  // 정의역과 치역이 모두 선언된 속성은 클래스와 클래스를 잇는다. 한쪽만 선언했으면 그쪽만 적는다 (값 속성은 보통 정의역만 있다).
  const relations = restricted.filter((r) => terms.has(r.property) && (!r.to || terms.has(r.to)));
  for (const [property, froms] of domains) for (const from of froms) {
    const tos = [...(ranges.get(property) || [])].filter((to) => terms.has(to));
    for (const to of tos.length ? tos : [null]) relations.push({ from, property, to });
  }
  for (const [property, tos] of ranges) if (!domains.has(property)) for (const to of tos) if (terms.has(to)) relations.push({ from: null, property, to });
  return { terms, defined, reach, namespaces, prefixes, relations };
}

const RR = 'http://www.w3.org/ns/r2rml#';

/**
 * 데이터 파일(R2RML 매핑, 예시 데이터 등 Turtle)을 읽는다.
 *   iris       파일에 나오는 IRI. 질문은 없어도 데이터가 들어오는 용어를 가르는 데 쓴다.
 *   relations  "클래스 —속성→ 클래스". R2RML 매핑(주어 클래스, 술어, 목적어가 가리키는 다른 매핑의 클래스)과
 *              예시 데이터(양쪽 개체의 rdf:type)에서 읽는다.
 */
export function loadData(files: TurtleFile[]) {
  const iris = new Set<string>();
  const relations = new Map<string, { from: string; property: string; to: string }>();
  const add = (from: string, property: string, to: string) => { if (![from, property, to].some(isStandard)) relations.set(`${from} ${property} ${to}`, { from, property, to }); };
  for (const f of files) {
    const { quads } = parseTurtle(f.text, f.name);
    const bySubject = index(quads);
    const objects = (s: string, p: string) => (bySubject.get(s) || []).filter((q) => q.predicate.value === p).map((q) => q.object);
    const types = new Map<string, string[]>();
    for (const q of quads) {
      for (const n of [q.subject, q.predicate, q.object]) if (n.termType === 'NamedNode' && !isStandard(n.value) && !n.value.startsWith(RR)) iris.add(n.value);
      if (q.predicate.value === RDF + 'type' && q.object.termType === 'NamedNode') { if (!types.has(q.subject.value)) types.set(q.subject.value, []); types.get(q.subject.value)!.push(q.object.value); }
    }
    // R2RML: 매핑 하나가 만드는 개체의 클래스
    const classesOf = (map: string) => objects(map, RR + 'subjectMap').flatMap((sm) => objects(sm.value, RR + 'class')).map((c) => c.value);
    for (const [s] of bySubject) {
      for (const pom of objects(s, RR + 'predicateObjectMap')) {
        const predicates = [...objects(pom.value, RR + 'predicate'), ...objects(pom.value, RR + 'predicateMap').flatMap((pm) => objects(pm.value, RR + 'constant'))].map((p) => p.value);
        const parents = objects(pom.value, RR + 'objectMap').flatMap((om) => objects(om.value, RR + 'parentTriplesMap')).map((p) => p.value);
        for (const from of classesOf(s)) for (const property of predicates) for (const parent of parents) for (const to of classesOf(parent)) add(from, property, to);
      }
    }
    // 예시 데이터: 두 개체가 모두 클래스에 속하면 그 사이의 속성은 클래스를 잇는다.
    for (const q of quads) {
      if (q.object.termType !== 'NamedNode' || q.predicate.value === RDF + 'type' || q.predicate.value.startsWith(RR)) continue;
      for (const from of types.get(q.subject.value) || []) for (const to of types.get(q.object.value) || []) if (!from.startsWith(RR) && !to.startsWith(RR) && !from.startsWith(OWL) && !to.startsWith(OWL)) add(from, q.predicate.value, to);
    }
  }
  return { iris, relations: [...relations.values()] };
}

/**
 * 제약 파일에서 shape마다 쓰는 IRI를 모은다. sh:select 같은 SPARQL 글 안의 용어도 센다.
 * shape는 IRI, IRI 끝 이름, 또는 그 shape에 붙은 글자 값(예: 코드 "S-21")으로 찾는다.
 * @param {(text: string, prefixes: Record<string,string>) => Set<string>} termsInSparql
 */
export function loadShapes(files: TurtleFile[], termsInSparql: (text: string, prefixes: Record<string, string>) => Set<string>) {
  const shapes = [];
  for (const f of files) {
    const { quads, prefixes } = parseTurtle(f.text, f.name);
    const bySubject = index(quads);
    const isShape = (s: string) => (bySubject.get(s) || []).some((q) => q.predicate.value === RDF + 'type' && (q.object.value === SH + 'NodeShape' || q.object.value === SH + 'PropertyShape'));
    for (const [s, qs] of bySubject) {
      if (qs[0].subject.termType !== 'NamedNode' || !isShape(s)) continue;
      const iris = new Set<string>(), keys = new Set([s, localName(s)]);
      const seen = new Set<string>();
      const walk = (subject: string) => {
        for (const q of bySubject.get(subject) || []) {
          const o = q.object;
          // shape에 직접 붙인 글자 값(코드, 표시)은 꼬리표다. 그 술어를 쓰는 용어로 세지 않는다.
          const tag = subject === s && o.termType === 'Literal';
          if (!isStandard(q.predicate.value) && !tag) iris.add(q.predicate.value);
          if (o.termType === 'NamedNode') { if (!isStandard(o.value)) iris.add(o.value); }
          else if (o.termType === 'BlankNode') { if (!seen.has(o.value)) { seen.add(o.value); walk(o.value); } }
          else if (o.termType === 'Literal') {
            if (q.predicate.value === SH + 'select' || q.predicate.value === SH + 'ask') for (const t of termsInSparql(o.value, prefixes)) iris.add(t);
            else if (subject === s && o.value.length <= 40) keys.add(o.value);
          }
        }
      };
      walk(s);
      iris.delete(s);
      // 대상 클래스 —경로→ sh:class 인 제약은 두 클래스를 잇는다.
      const value = (subject: string, p: string) => (bySubject.get(subject) || []).filter((q) => q.predicate.value === p && q.object.termType === 'NamedNode').map((q) => q.object.value);
      const relations = [];
      const propertyShapes = [s, ...(bySubject.get(s) || []).filter((q) => q.predicate.value === SH + 'property').map((q) => q.object.value)];
      for (const from of value(s, SH + 'targetClass')) for (const ps of propertyShapes) for (const property of value(ps, SH + 'path')) { const tos = value(ps, SH + 'class'); for (const to of tos.length ? tos : [null]) relations.push({ from, property, to }); } // sh:class가 없으면(값 속성 등) 대상 클래스만 적는다
      shapes.push({ iri: s, keys, iris, relations, file: f.name });
    }
  }
  return shapes;
}
