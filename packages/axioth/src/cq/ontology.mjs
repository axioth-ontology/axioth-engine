// 온톨로지와 제약(SHACL) 파일을 읽어, 질문 보드가 쓰는 세 가지를 만든다.
//   terms    내가 정의한 클래스와 속성 (종류, 언어별 이름)
//   defined  이 파일들이 주어로 서술한 모든 IRI (질의가 쓰는 용어가 "있는지" 판정하는 기준)
//   reach    "X를 물으면 Y의 데이터도 답에 들어온다"는 간선. 추론을 따라가 범위를 판정하는 데 쓴다.
import { Parser } from 'n3';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL = 'http://www.w3.org/2002/07/owl#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const SH = 'http://www.w3.org/ns/shacl#';
// 표준 어휘. 내 용어로 세지 않는다.
export const STANDARD = [RDF, RDFS, OWL, SKOS, SH, 'http://www.w3.org/2001/XMLSchema#', 'http://purl.org/dc/terms/', 'http://purl.org/dc/elements/1.1/', 'http://www.w3.org/ns/prov#'];
export const isStandard = (iri) => STANDARD.some((ns) => iri.startsWith(ns));
export const namespaceOf = (iri) => iri.slice(0, Math.max(iri.lastIndexOf('#'), iri.lastIndexOf('/')) + 1);
export const localName = (iri) => iri.slice(namespaceOf(iri).length);

const KIND = {
  [OWL + 'Class']: 'class', [RDFS + 'Class']: 'class',
  [OWL + 'ObjectProperty']: 'objectProperty', [OWL + 'DatatypeProperty']: 'datatypeProperty',
  [OWL + 'AnnotationProperty']: 'annotationProperty', [RDF + 'Property']: 'property',
};

/** Turtle 글을 트리플과 접두어로 읽는다. 문법 오류는 파일 이름을 붙여 던진다. */
export function parseTurtle(text, name = 'input') {
  const prefixes = {};
  let quads;
  try {
    quads = new Parser().parse(text, null, (prefix, ns) => { prefixes[prefix] = ns.value; });
  } catch (e) {
    throw new Error(`${name}: ${e.message}`);
  }
  return { quads, prefixes };
}

/** 주어 → 술어 → 목적어들. 빈 노드를 따라가기 쉽게 한다. */
function index(quads) {
  const bySubject = new Map();
  for (const q of quads) {
    const s = q.subject.value;
    if (!bySubject.has(s)) bySubject.set(s, []);
    bySubject.get(s).push(q);
  }
  return bySubject;
}

/** 한 노드에서 빈 노드만 건너가며 닿는 IRI들 (rdf:List, owl:Restriction 등을 풀어 본다). */
function irisBehind(node, bySubject, seen = new Set()) {
  const out = new Set();
  const walk = (n) => {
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
 * @returns {{terms: Map<string, object>, defined: Set<string>, reach: Map<string, Map<string, string>>, namespaces: Set<string>, prefixes: Record<string,string>}}
 */
export function loadOntology(files) {
  const terms = new Map();
  const defined = new Set();
  const reach = new Map(); // from → (to → 이유)
  const prefixes = {};
  const link = (from, to, why) => {
    if (from === to || isStandard(from) || isStandard(to)) return;
    if (!reach.has(from)) reach.set(from, new Map());
    if (!reach.get(from).has(to)) reach.get(from).set(to, why);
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
        if (p === RDFS + 'domain' || p === RDFS + 'range') link(o.value, s.value, 'domainRange');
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
  return { terms, defined, reach, namespaces, prefixes };
}

/** 데이터 파일(R2RML 매핑, 예시 데이터 등 Turtle)에 나오는 IRI. 질문은 없어도 데이터가 들어오는 용어를 가르는 데 쓴다. */
export function irisInData(files) {
  const out = new Set();
  for (const f of files) for (const q of parseTurtle(f.text, f.name).quads) for (const n of [q.subject, q.predicate, q.object]) if (n.termType === 'NamedNode' && !isStandard(n.value)) out.add(n.value);
  return out;
}

/**
 * 제약 파일에서 shape마다 쓰는 IRI를 모은다. sh:select 같은 SPARQL 글 안의 용어도 센다.
 * shape는 IRI, IRI 끝 이름, 또는 그 shape에 붙은 글자 값(예: 코드 "S-21")으로 찾는다.
 * @param {(text: string, prefixes: Record<string,string>) => Set<string>} termsInSparql
 */
export function loadShapes(files, termsInSparql) {
  const shapes = [];
  for (const f of files) {
    const { quads, prefixes } = parseTurtle(f.text, f.name);
    const bySubject = index(quads);
    const isShape = (s) => (bySubject.get(s) || []).some((q) => q.predicate.value === RDF + 'type' && (q.object.value === SH + 'NodeShape' || q.object.value === SH + 'PropertyShape'));
    for (const [s, qs] of bySubject) {
      if (qs[0].subject.termType !== 'NamedNode' || !isShape(s)) continue;
      const iris = new Set(), keys = new Set([s, localName(s)]);
      const seen = new Set();
      const walk = (subject) => {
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
      shapes.push({ iri: s, keys, iris, file: f.name });
    }
  }
  return shapes;
}
