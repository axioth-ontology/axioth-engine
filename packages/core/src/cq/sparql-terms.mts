// SPARQL 글에서 쓰인 IRI를 뽑는다. 질의를 실행하지 않고 글만 읽는다.
// 완전한 문법 해석기는 아니다: 주석과 문자열을 지운 뒤 <IRI>와 접두어:이름 꼴을 찾는다.
// 변수로만 가리키는 용어(?p), 문자열을 이어 만든 IRI(IRI(CONCAT(...)))는 찾지 못한다.

import type { Relation } from './ontology.mjs';

// 선언 없이 쓰는 일이 흔한 접두어. 질의 끝점이 미리 정해 두는 것들이라 글에 PREFIX가 없는 질의가 많다.
export const WELL_KNOWN = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', rdfs: 'http://www.w3.org/2000/01/rdf-schema#', owl: 'http://www.w3.org/2002/07/owl#',
  xsd: 'http://www.w3.org/2001/XMLSchema#', skos: 'http://www.w3.org/2004/02/skos/core#', sh: 'http://www.w3.org/ns/shacl#',
};

/** 주석(#…)과 문자열을 지운다. <…> 안의 #은 IRI의 일부이므로 남긴다. */
function strip(text: string) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '<') {
      // IRI는 공백 없이 >로 닫힌다. 아니면 비교 연산자다.
      const m = /^<[^<>"{}|^`\\\s]*>/.exec(text.slice(i));
      if (m) { out += m[0]; i += m[0].length - 1; continue; }
    }
    if (c === '"' || c === "'") {
      const long = text.startsWith(c.repeat(3), i);
      const quote = long ? c.repeat(3) : c;
      let j = i + quote.length;
      while (j < text.length && !text.startsWith(quote, j)) j += text[j] === '\\' ? 2 : 1;
      i = j + quote.length - 1;
      out += '""';
      continue;
    }
    if (c === '#') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    out += c;
  }
  return out;
}

/**
 * @param {string} text SPARQL 글
 * @param {Record<string,string>} [defaults] 글에 PREFIX 선언이 없을 때 쓸 접두어 (SHACL 파일의 접두어 등)
 * @returns {Set<string>} 쓰인 IRI
 */
export function termsInSparql(text: string, defaults: Record<string, string> = {}) {
  const clean = strip(text);
  const prefixes: Record<string, string> = { ...WELL_KNOWN, ...defaults };
  for (const m of clean.matchAll(/\bPREFIX\s+([A-Za-z][\w.-]*)?:\s*<([^>]*)>/gi)) prefixes[m[1] || ''] = m[2];
  const body = clean.replace(/\b(PREFIX\s+([A-Za-z][\w.-]*)?:\s*<[^>]*>|BASE\s*<[^>]*>)/gi, ' ');
  const out = new Set<string>();
  for (const m of body.matchAll(/<([^<>\s]+)>/g)) if (/^[a-z][a-z0-9+.-]*:/i.test(m[1])) out.add(m[1]);
  // 접두어:이름. 앞이 글자·숫자·?·$·: 이면 변수나 다른 토큰의 일부다.
  for (const m of body.replace(/<[^<>\s]*>/g, ' ').matchAll(/(?<![\w?$:.-])([A-Za-z][\w.-]*)?:([A-Za-z_0-9][\w.-]*)/g)) {
    const ns = prefixes[m[1] || ''];
    if (ns === undefined) continue;
    out.add(ns + m[2].replace(/\.+$/, ''));
  }
  return out;
}

// ---------- 트리플 패턴 ----------
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
// 목록의 구성원을 가리키는 표시 (질의에 있는 술어가 아니라 읽는 쪽이 붙인 것).
const MEMBER = 'urn:axioth:member';
export type PatternNode =
  | { v: string; iri?: never; lit?: never }
  | { iri: string; v?: never; lit?: never }
  | { lit: true; v?: never; iri?: never };
export type TriplePattern = { s: PatternNode; p: string; o: PatternNode };
const TOKEN = /<[^<>\s]*>|\$\??[A-Za-z_]\w*\$|[?$][A-Za-z_]\w*|(?:[A-Za-z][\w.-]*)?:[\w.-]*|""(?:\^\^(?:<[^>]*>|[\w.-]*:[\w.-]*)|@[A-Za-z-]+)?|[A-Za-z_]\w*|\d+(?:\.\d+)?|[{}()\[\].;,\/^|*+?!]/g;

/**
 * SPARQL 글에서 트리플 패턴을 읽는다: [{ s, p, o }]. s와 o는 { v: 변수 이름 } 또는 { iri } 또는 { lit: true }, p는 IRI.
 * 개념 지도에서 "어떤 클래스가 어떤 속성으로 어떤 클래스에 이어지는가"를 알아내는 데 쓴다.
 * 순서 경로(a/b)는 사이에 이름 없는 변수를 두어 풀고, 역경로(^a)는 방향을 뒤집고, 선택 경로(a|b)는 각각 낸다.
 * 괄호나 부정이 든 경로, 변수 술어는 건너뛴다. 읽지 못한 문장은 버리고 다음으로 간다.
 */
export function patternsInSparql(text: string, defaults: Record<string, string> = {}) {
  const clean = strip(text);
  const prefixes: Record<string, string> = { ...WELL_KNOWN, ...defaults };
  for (const m of clean.matchAll(/\bPREFIX\s+([A-Za-z][\w.-]*)?:\s*<([^>]*)>/gi)) prefixes[m[1] || ''] = m[2];
  const body = clean.replace(/\b(PREFIX\s+([A-Za-z][\w.-]*)?:\s*<[^>]*>|BASE\s*<[^>]*>)/gi, ' ');
  const tokens: string[] = [];
  for (const m of body.matchAll(TOKEN)) {
    let t = m[0];
    // 질의 틀의 자리 표시($PPx1$)는 변수로 읽는다. 틀로 적어 둔 질의가 많다.
    if (/^\$\??[A-Za-z_]\w*\$$/.test(t)) { tokens.push('?' + t.replace(/[$?]/g, '')); continue; }
    // 접두어 이름 끝의 마침표는 문장의 끝이다.
    if (/^([A-Za-z][\w.-]*)?:/.test(t) && !t.startsWith('""')) {
      const dots = /\.+$/.exec(t);
      if (dots) { tokens.push(t.slice(0, -dots[0].length), '.'); continue; }
    }
    tokens.push(t);
  }

  const out: TriplePattern[] = [];
  let i = 0, fresh = 0;
  const isVar = (t: string) => /^[?$][A-Za-z_]/.test(t || '');
  const isIri = (t: string) => /^<.*>$/.test(t || '');
  const isPname = (t: string) => /^([A-Za-z][\w.-]*)?:/.test(t || '') && !(t || '').startsWith('""');
  const iriOf = (t: string) => {
    if (isIri(t)) return t.slice(1, -1);
    const m = /^([A-Za-z][\w.-]*)?:(.*)$/.exec(t);
    if (!m) return null;
    const ns = prefixes[m[1] || ''];
    return ns === undefined ? null : ns + m[2];
  };
  const skipBalanced = (open: string, close: string) => { let depth = 0; do { if (tokens[i] === open) depth++; else if (tokens[i] === close) depth--; i++; } while (depth > 0 && i < tokens.length); };

  // 주어나 목적어 하나. 읽지 못하면 undefined.
  function node(): PatternNode | undefined {
    const t = tokens[i];
    if (isVar(t)) { i++; return { v: t.slice(1) }; }
    if (isIri(t) || isPname(t)) { i++; const iri = iriOf(t); return iri ? { iri } : { lit: true }; }
    if (t === '[') { i++; const b = { v: `_b${fresh++}` }; if (tokens[i] !== ']') propertyList(b); if (tokens[i] === ']') i++; return b; }
    if (t === '(') {
      // RDF 목록. owl:intersectionOf ( A [ … ] ) 처럼 클래스 식에 쓰인다. 구성원마다 이름 없는 관계로 적어 둔다.
      i++;
      const list = { v: `_l${fresh++}` };
      while (i < tokens.length && tokens[i] !== ')') { const at = i; const member = node(); if (member === undefined) { if (i === at) i++; continue; } if (!member.lit) out.push({ s: list, p: MEMBER, o: member }); }
      if (tokens[i] === ')') i++;
      return list;
    }
    if (t !== undefined && (t.startsWith('""') || /^\d/.test(t) || /^(true|false)$/i.test(t))) { i++; return { lit: true }; }
    return undefined;
  }
  // 경로: [[{ iri, inverse }, …], …] (선택지마다 순서 한 줄). 읽을 수 없는 경로는 null, 경로가 아니면 undefined.
  function path() {
    const alternatives: { iri: string; inverse: boolean }[][] = [[]];
    let complex = false, hasStep = false;
    for (;;) {
      let inverse = false;
      if (tokens[i] === '^') { inverse = true; i++; }
      const t = tokens[i];
      if (t === 'a') { alternatives.at(-1)!.push({ iri: RDF_TYPE, inverse }); i++; }
      else if (isIri(t) || isPname(t)) { const iri = iriOf(t); if (iri) alternatives.at(-1)!.push({ iri, inverse }); else complex = true; i++; }
      else if (t === '(') { skipBalanced('(', ')'); complex = true; }
      else if (t === '!') { i++; if (tokens[i] === '(') skipBalanced('(', ')'); else i++; complex = true; }
      else if (isVar(t) && !hasStep) { i++; return null; }
      else return hasStep ? null : undefined;
      hasStep = true;
      // 반복 표시(*, +, ?)는 떼고 읽는다: rdfs:subClassOf* 는 "그 클래스의 것"이라는 뜻으로는 rdfs:subClassOf와 같다.
      if (tokens[i] === '*' || tokens[i] === '+' || tokens[i] === '?') i++;
      if (tokens[i] === '/') { i++; continue; }
      if (tokens[i] === '|') { i++; alternatives.push([]); continue; }
      break;
    }
    return complex ? null : alternatives;
  }
  function propertyList(subject: PatternNode) {
    for (;;) {
      const alternatives = path();
      if (alternatives === undefined) return;
      for (;;) {
        const object = node();
        if (object === undefined) return;
        for (const steps of alternatives || []) {
          let from = subject;
          steps.forEach((step, k) => {
            const to = k === steps.length - 1 ? object : { v: `_p${fresh++}` };
            out.push(step.inverse ? { s: to, p: step.iri, o: from } : { s: from, p: step.iri, o: to });
            from = to;
          });
        }
        if (tokens[i] === ',') { i++; continue; }
        break;
      }
      if (tokens[i] !== ';') return;
      while (tokens[i] === ';') i++;
    }
  }

  while (i < tokens.length) {
    const t = tokens[i];
    if (/^(filter|bind|having)$/i.test(t)) { i++; while (/^(not|exists)$/i.test(tokens[i] || '')) i++; if (tokens[i] === '(') skipBalanced('(', ')'); continue; }
    if (/^values$/i.test(t)) { while (i < tokens.length && tokens[i] !== '{') i++; skipBalanced('{', '}'); continue; }
    if (/^(select|construct|ask|describe|order|group|limit|offset)$/i.test(t)) { i++; while (i < tokens.length && tokens[i] !== '{' && tokens[i] !== '}') { if (tokens[i] === '(') skipBalanced('(', ')'); else i++; } continue; }
    if (isVar(t) || isIri(t) || isPname(t) || t === '[') {
      const at = i;
      const subject = node();
      if (subject && !subject.lit) propertyList(subject);
      if (i === at) i++;
      continue;
    }
    i++;
  }
  return out;
}

/**
 * 한 질의에서 클래스에 붙는 속성을 찾는다. 변수가 ?x a 클래스 로 매여 있으면 그 변수의 속성은 그 클래스에 붙는다.
 * 한쪽만 매여 있으면 다른 쪽은 null이다 (질의는 대개 주어 쪽만 맨다).
 * @returns {{relations: {from: string|null, property: string, to: string|null}[], classes: Set<string>}} classes: ?x a 로 쓰인 클래스
 */
export function relationsInSparql(text: string, defaults: Record<string, string> = {}) {
  const triples = patternsInSparql(text, defaults);
  const OWL = WELL_KNOWN.owl, SUB = WELL_KNOWN.rdfs + 'subClassOf';
  const FILLER = new Set(['someValuesFrom', 'allValuesFrom', 'onClass', 'hasValue'].map((x) => OWL + x));
  const SETS = new Set([OWL + 'intersectionOf', OWL + 'unionOf']);
  // 클래스를 클래스 식에 매는 술어. 서로소도 "그 클래스가 이런 것과 겹치는가"를 묻는 것이므로 같이 본다.
  const OWNS = new Set([SUB, OWL + 'equivalentClass', OWL + 'disjointWith']);
  const STRUCTURE = new Set([RDF_TYPE, MEMBER, OWL + 'onProperty', WELL_KNOWN.rdf + 'first', WELL_KNOWN.rdf + 'rest', ...FILLER, ...SETS, ...OWNS]);
  const isMeta = (iri: string) => iri.startsWith(OWL) || iri.startsWith(WELL_KNOWN.rdfs) || iri.startsWith(WELL_KNOWN.rdf);
  // 변수가 어떤 클래스의 것인지: 개체로 묻는 질의(?x a C)와 온톨로지로 묻는 질의(?x rdfs:subClassOf C) 둘 다 읽는다.
  const types = new Map<string, Set<string>>();
  const classes = new Set<string>();
  const typed = (v: string, c: string) => { if (!types.has(v)) types.set(v, new Set<string>()); types.get(v)!.add(c); };
  for (const t of triples) {
    if ((t.p === RDF_TYPE || t.p === SUB) && t.o.iri && !isMeta(t.o.iri)) { classes.add(t.o.iri); if (t.s.v) typed(t.s.v, t.o.iri); }
    if (OWNS.has(t.p) && t.s.iri && !isMeta(t.s.iri)) classes.add(t.s.iri);
  }
  const by = (p: string) => triples.filter((t) => t.p === p);
  const members = new Map<string | undefined, PatternNode[]>(); // 목록 노드 → 구성원들
  for (const t of by(MEMBER)) { if (!members.has(t.s.v)) members.set(t.s.v, []); members.get(t.s.v)!.push(t.o); }
  const setOf = new Map<string, PatternNode[]>(); // 클래스 식 노드 → 그 교집합·합집합의 구성원들
  for (const t of triples) if (SETS.has(t.p) && t.s.v && t.o.v) setOf.set(t.s.v, [...(setOf.get(t.s.v) || []), ...(members.get(t.o.v) || [])]);
  // 한 노드가 가리키는 이름 있는 클래스들. 교집합·합집합이면 그 안의 이름 있는 것들이다.
  const classesOf = (node: PatternNode, seen = new Set<string>()): string[] => {
    if (node.iri) return isMeta(node.iri) ? [] : [node.iri];
    if (!node.v || seen.has(node.v)) return [];
    seen.add(node.v);
    return [...(types.get(node.v) || []), ...(setOf.get(node.v) || []).flatMap((m) => classesOf(m, seen))];
  };
  const out = new Map<string, Relation>();
  const add = (froms: string[], property: string, tos: string[]) => {
    if (!froms.length && !tos.length) return;
    for (const from of froms.length ? froms : [null]) for (const to of tos.length ? tos : [null]) out.set(`${from} ${property} ${to}`, { from, property, to });
  };
  // 개체 수준의 길: ?x 속성 ?y
  for (const t of triples) if (!STRUCTURE.has(t.p)) add(classesOf(t.s), t.p, classesOf(t.o));
  // 온톨로지 수준의 길: X rdfs:subClassOf [ owl:onProperty P ; owl:someValuesFrom F ] 는 "X가 P로 F에 이어진다"를 묻는다.
  const restrictions = new Map<string, { properties: string[]; fillers: PatternNode[] }>(); // 제한 노드 → { properties, fillers }
  const at = (v: string) => { if (!restrictions.has(v)) restrictions.set(v, { properties: [], fillers: [] }); return restrictions.get(v)!; };
  for (const t of triples) {
    if (t.p === OWL + 'onProperty' && t.s.v && t.o.iri) at(t.s.v).properties.push(t.o.iri);
    if (FILLER.has(t.p) && t.s.v) at(t.s.v).fillers.push(t.o);
  }
  // 제한이 누구의 것인가. 클래스에 바로 매였으면 그 클래스, 교집합 안에 있으면 같은 교집합의 이름 있는 클래스와 그 교집합의 주인,
  // 다른 제한의 값 자리에 있으면 그 제한의 값 쪽 클래스다 (P1 some (P2 some C) 에서 P2의 주인은 "P1의 값"이라 이름이 없다).
  const ownersOf = (v: string, seen = new Set<string>()): string[] => {
    if (seen.has(v)) return [];
    seen.add(v);
    const owners = [];
    for (const t of triples) {
      if (OWNS.has(t.p) && t.o.v === v) owners.push(...classesOf(t.s));
      if (t.p === MEMBER && t.o.v === v) for (const [expr, ms] of setOf) if (ms.some((m) => m.v === v)) { owners.push(...ms.filter((m) => m.v !== v).flatMap((m) => classesOf(m))); owners.push(...ownersOf(expr, seen)); }
    }
    return owners;
  };
  for (const [v, r] of restrictions) {
    const tos = r.fillers.flatMap((f) => (f.lit ? [] : classesOf(f)));
    const froms = [...new Set(ownersOf(v))];
    for (const p of r.properties) { add(froms, p, [...new Set(tos)]); for (const c of tos) classes.add(c); }
  }
  for (const ms of setOf.values()) for (const m of ms) if (m.iri && !isMeta(m.iri)) classes.add(m.iri);
  return { relations: [...out.values()], classes };
}
