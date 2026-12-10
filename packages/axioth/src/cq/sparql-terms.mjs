// SPARQL 글에서 쓰인 IRI를 뽑는다. 질의를 실행하지 않고 글만 읽는다.
// 완전한 문법 해석기는 아니다: 주석과 문자열을 지운 뒤 <IRI>와 접두어:이름 꼴을 찾는다.
// 변수로만 가리키는 용어(?p), 문자열을 이어 만든 IRI(IRI(CONCAT(...)))는 찾지 못한다.

// 선언 없이 쓰는 일이 흔한 접두어. 질의 끝점이 미리 정해 두는 것들이라 글에 PREFIX가 없는 질의가 많다.
export const WELL_KNOWN = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#', rdfs: 'http://www.w3.org/2000/01/rdf-schema#', owl: 'http://www.w3.org/2002/07/owl#',
  xsd: 'http://www.w3.org/2001/XMLSchema#', skos: 'http://www.w3.org/2004/02/skos/core#', sh: 'http://www.w3.org/ns/shacl#',
};

/** 주석(#…)과 문자열을 지운다. <…> 안의 #은 IRI의 일부이므로 남긴다. */
function strip(text) {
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
export function termsInSparql(text, defaults = {}) {
  const clean = strip(text);
  const prefixes = { ...WELL_KNOWN, ...defaults };
  for (const m of clean.matchAll(/\bPREFIX\s+([A-Za-z][\w.-]*)?:\s*<([^>]*)>/gi)) prefixes[m[1] || ''] = m[2];
  const body = clean.replace(/\b(PREFIX\s+([A-Za-z][\w.-]*)?:\s*<[^>]*>|BASE\s*<[^>]*>)/gi, ' ');
  const out = new Set();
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
const TOKEN = /<[^<>\s]*>|[?$][A-Za-z_]\w*|(?:[A-Za-z][\w.-]*)?:[\w.-]*|""(?:\^\^(?:<[^>]*>|[\w.-]*:[\w.-]*)|@[A-Za-z-]+)?|[A-Za-z_]\w*|\d+(?:\.\d+)?|[{}()\[\].;,\/^|*+?!]/g;

/**
 * SPARQL 글에서 트리플 패턴을 읽는다: [{ s, p, o }]. s와 o는 { v: 변수 이름 } 또는 { iri } 또는 { lit: true }, p는 IRI.
 * 개념 지도에서 "어떤 클래스가 어떤 속성으로 어떤 클래스에 이어지는가"를 알아내는 데 쓴다.
 * 순서 경로(a/b)는 사이에 이름 없는 변수를 두어 풀고, 역경로(^a)는 방향을 뒤집고, 선택 경로(a|b)는 각각 낸다.
 * 괄호나 부정이 든 경로, 변수 술어는 건너뛴다. 읽지 못한 문장은 버리고 다음으로 간다.
 */
export function patternsInSparql(text, defaults = {}) {
  const clean = strip(text);
  const prefixes = { ...WELL_KNOWN, ...defaults };
  for (const m of clean.matchAll(/\bPREFIX\s+([A-Za-z][\w.-]*)?:\s*<([^>]*)>/gi)) prefixes[m[1] || ''] = m[2];
  const body = clean.replace(/\b(PREFIX\s+([A-Za-z][\w.-]*)?:\s*<[^>]*>|BASE\s*<[^>]*>)/gi, ' ');
  const tokens = [];
  for (const m of body.matchAll(TOKEN)) {
    let t = m[0];
    // 접두어 이름 끝의 마침표는 문장의 끝이다.
    if (/^([A-Za-z][\w.-]*)?:/.test(t) && !t.startsWith('""')) {
      const dots = /\.+$/.exec(t);
      if (dots) { tokens.push(t.slice(0, -dots[0].length), '.'); continue; }
    }
    tokens.push(t);
  }

  const out = [];
  let i = 0, fresh = 0;
  const isVar = (t) => /^[?$][A-Za-z_]/.test(t || '');
  const isIri = (t) => /^<.*>$/.test(t || '');
  const isPname = (t) => /^([A-Za-z][\w.-]*)?:/.test(t || '') && !(t || '').startsWith('""');
  const iriOf = (t) => {
    if (isIri(t)) return t.slice(1, -1);
    const m = /^([A-Za-z][\w.-]*)?:(.*)$/.exec(t);
    const ns = prefixes[m[1] || ''];
    return ns === undefined ? null : ns + m[2];
  };
  const skipBalanced = (open, close) => { let depth = 0; do { if (tokens[i] === open) depth++; else if (tokens[i] === close) depth--; i++; } while (depth > 0 && i < tokens.length); };

  // 주어나 목적어 하나. 읽지 못하면 undefined.
  function node() {
    const t = tokens[i];
    if (isVar(t)) { i++; return { v: t.slice(1) }; }
    if (isIri(t) || isPname(t)) { i++; const iri = iriOf(t); return iri ? { iri } : { lit: true }; }
    if (t === '[') { i++; const b = { v: `_b${fresh++}` }; if (tokens[i] !== ']') propertyList(b); if (tokens[i] === ']') i++; return b; }
    if (t === '(') { skipBalanced('(', ')'); return { lit: true }; }
    if (t !== undefined && (t.startsWith('""') || /^\d/.test(t) || /^(true|false)$/i.test(t))) { i++; return { lit: true }; }
    return undefined;
  }
  // 경로: [[{ iri, inverse }, …], …] (선택지마다 순서 한 줄). 읽을 수 없는 경로는 null, 경로가 아니면 undefined.
  function path() {
    const alternatives = [[]];
    let complex = false, any = false;
    for (;;) {
      let inverse = false;
      if (tokens[i] === '^') { inverse = true; i++; }
      const t = tokens[i];
      if (t === 'a') { alternatives.at(-1).push({ iri: RDF_TYPE, inverse }); i++; }
      else if (isIri(t) || isPname(t)) { const iri = iriOf(t); if (iri) alternatives.at(-1).push({ iri, inverse }); else complex = true; i++; }
      else if (t === '(') { skipBalanced('(', ')'); complex = true; }
      else if (t === '!') { i++; if (tokens[i] === '(') skipBalanced('(', ')'); else i++; complex = true; }
      else if (isVar(t) && !any) { i++; return null; }
      else return any ? null : undefined;
      any = true;
      if (tokens[i] === '*' || tokens[i] === '+' || tokens[i] === '?') { i++; complex = true; }
      if (tokens[i] === '/') { i++; continue; }
      if (tokens[i] === '|') { i++; alternatives.push([]); continue; }
      break;
    }
    return complex ? null : alternatives;
  }
  function propertyList(subject) {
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
export function relationsInSparql(text, defaults = {}) {
  const triples = patternsInSparql(text, defaults);
  const OWL = WELL_KNOWN.owl, SUB = WELL_KNOWN.rdfs + 'subClassOf';
  const FILLER = new Set(['someValuesFrom', 'allValuesFrom', 'onClass', 'hasValue'].map((x) => OWL + x));
  const STRUCTURE = new Set([RDF_TYPE, SUB, OWL + 'equivalentClass', OWL + 'onProperty', OWL + 'intersectionOf', OWL + 'unionOf', OWL + 'disjointWith', WELL_KNOWN.rdf + 'first', WELL_KNOWN.rdf + 'rest', ...FILLER]);
  const isMeta = (iri) => iri.startsWith(OWL) || iri.startsWith(WELL_KNOWN.rdfs) || iri.startsWith(WELL_KNOWN.rdf);
  // 변수가 어떤 클래스의 것인지: 개체로 묻는 질의(?x a C)와 온톨로지로 묻는 질의(?x rdfs:subClassOf C) 둘 다 읽는다.
  const types = new Map();
  const classes = new Set();
  const typed = (v, c) => { if (!types.has(v)) types.set(v, new Set()); types.get(v).add(c); };
  for (const t of triples) {
    if ((t.p === RDF_TYPE || t.p === SUB) && t.o.iri && !isMeta(t.o.iri)) { classes.add(t.o.iri); if (t.s.v) typed(t.s.v, t.o.iri); }
    if (t.p === SUB && t.s.iri && !isMeta(t.s.iri)) classes.add(t.s.iri);
  }
  const classesOf = (node) => (node.iri ? (isMeta(node.iri) ? [] : [node.iri]) : [...(types.get(node.v) || [])]);
  const out = new Map();
  const add = (froms, property, tos) => {
    if (!froms.length && !tos.length) return;
    for (const from of froms.length ? froms : [null]) for (const to of tos.length ? tos : [null]) out.set(`${from} ${property} ${to}`, { from, property, to });
  };
  // 개체 수준의 길: ?x 속성 ?y
  for (const t of triples) if (!STRUCTURE.has(t.p)) add(classesOf(t.s), t.p, classesOf(t.o));
  // 온톨로지 수준의 길: X rdfs:subClassOf [ owl:onProperty P ; owl:someValuesFrom F ] 는 "X가 P로 F에 이어진다"를 묻는다.
  const restrictions = new Map(); // 제한 노드 → { properties, fillers }
  const at = (v) => { if (!restrictions.has(v)) restrictions.set(v, { properties: [], fillers: [] }); return restrictions.get(v); };
  for (const t of triples) {
    if (t.p === OWL + 'onProperty' && t.s.v && t.o.iri) at(t.s.v).properties.push(t.o.iri);
    if (FILLER.has(t.p) && t.s.v) at(t.s.v).fillers.push(t.o);
  }
  for (const t of triples) {
    if ((t.p !== SUB && t.p !== OWL + 'equivalentClass') || !t.o.v || !restrictions.has(t.o.v)) continue;
    const r = restrictions.get(t.o.v);
    const tos = r.fillers.flatMap((f) => (f.lit ? [] : classesOf(f)));
    for (const p of r.properties) { add(classesOf(t.s), p, tos); for (const c of tos) classes.add(c); }
  }
  return { relations: [...out.values()], classes };
}
