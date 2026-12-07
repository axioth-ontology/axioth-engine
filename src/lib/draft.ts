// 스키마(테이블·열·키)에서 온톨로지 초안, R2RML 매핑, 샘플 RDF, 기본 테스트 질의를 만든다.
// 규칙은 W3C의 RDB 직접 매핑(Direct Mapping)에 이름 다듬기를 더한 것이다:
//   테이블 → 클래스, 일반 열 → 값 속성, 외래키 → 객체 속성, 외래키 두 개만 있는 연결 테이블 → 두 클래스를 잇는 객체 속성,
//   외래키 두 개에 다른 열이 더 있는 연결 테이블 → 관계 자체를 클래스로(n항 관계 패턴). IRI는 기본키로 만들어 같은 행은 늘 같은 IRI가 된다.
import type { Schema, Table } from './ddl';

// sub·eq는 상대 용어의 뜻을 내 공리로 받아들인다. close는 skos:closeMatch로 잇기만 하고 뜻은 들이지 않는다.
// 가져오는 용어가 함께 끌고 오는 것(허브의 용어 검색이 알려 준다). sub·eq로 고르면 들어오고, close는 들이지 않는다.
//   foundations  그 용어를 정의한 온톨로지가 기대는 상위 온톨로지(slug)
//   up           상위 클래스(속성) 사슬
//   domain·range 속성의 정의역·치역. inferred가 거짓이면 domainIncludes 같은 권장 사용처라 추론되지 않는다.
export type Hop = { iri: string; label: string };
export type Ends = { classes: Hop[]; inferred: boolean };
export type Brings = { foundations?: string[]; up?: Hop[]; top?: string | null; domain?: Ends | null; range?: Ends | null };
export type Reuse = { iri: string; label: string; ontology: string; rel: 'sub' | 'eq' | 'close' } & Brings;
// keys: owl:hasKey로 적을 식별자 속성 이름
export type DClass = { id: string; table: string; name: string; label: string; labelKo?: string; comment: string | null; include: boolean; reuse?: Reuse | null; reified?: boolean; keys?: string[] };
export type DProp = {
  id: string; kind: 'data' | 'object'; table: string; columns: string[]; name: string; label: string; labelKo?: string; comment: string | null; include: boolean;
  domain: string; range: string; // 데이터 속성의 range는 xsd 타입, 객체 속성은 클래스 id
  refTable?: string; refColumns?: string[]; join?: boolean; reuse?: Reuse | null;
  // codeList: 값을 문자열 대신 SKOS 개념으로(scheme은 개념 체계 이름), unit: 숫자 값의 QUDT 단위
  codeList?: { scheme: string; values: string[] } | null; unit?: { iri: string; label: string } | null;
};
export type Draft = { ns: string; classes: DClass[]; props: DProp[]; tables: Table[]; notes: string[] };

const words = (s: string) => s.replace(/^(tbl|tb|t)_/i, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9\u0080-￿]+/).filter(Boolean);
const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
const singular = (w: string) => (/[^aeiou]ies$/i.test(w) ? w.slice(0, -3) + 'y' : /(ss|us|is)$/i.test(w) ? w : /(xes|ches|shes|sses)$/i.test(w) ? w.slice(0, -2) : /s$/i.test(w) && w.length > 3 ? w.slice(0, -1) : w);
export const pascal = (s: string) => { const ws = words(s); if (!ws.length) return s; ws[ws.length - 1] = singular(ws[ws.length - 1]); return ws.map(cap).join(''); };
export const camel = (s: string) => { const p = words(s).map(cap).join(''); return p.charAt(0).toLowerCase() + p.slice(1); };
const human = (s: string) => words(s).map((w) => w.toLowerCase()).join(' ');

export function xsdOf(type: string): string {
  const t = type.toLowerCase();
  if (/^(tinyint\(1\)|bool)/.test(t)) return 'boolean';
  if (/^(small|big|tiny|medium)?int|^integer|^serial|^bigserial|^smallserial/.test(t)) return 'integer';
  if (/^(numeric|decimal|money)/.test(t)) return 'decimal';
  if (/^(float|double|real)/.test(t)) return 'double';
  if (/^timestamp|^datetime/.test(t)) return 'dateTime';
  if (/^date/.test(t)) return 'date';
  if (/^time/.test(t)) return 'time';
  return 'string';
}

export function buildDraft(schema: Schema, ns: string): Draft {
  const notes: string[] = [];
  const byName = new Map(schema.tables.map((t) => [t.name.toLowerCase(), t]));
  const fkCols = (t: Table) => new Set(t.fks.flatMap((f) => f.columns.map((c) => c.toLowerCase())));
  // 연결 테이블: 외래키가 정확히 둘이고 둘 다 아는 테이블을 가리킨다.
  const isLink = (t: Table) => t.fks.length === 2 && t.fks.every((f) => byName.has(f.table.toLowerCase()));
  const pureLink = (t: Table) => isLink(t) && t.columns.every((c) => fkCols(t).has(c.name.toLowerCase()) || (t.pk.length === 1 && t.pk[0] === c.name && /^id$/i.test(c.name)));
  const classes: DClass[] = [];
  const classOf = new Map<string, string>();
  const used = new Set<string>();
  const uniq = (n: string) => { let x = n, i = 2; while (used.has(x)) x = `${n}${i++}`; used.add(x); return x; };
  for (const t of schema.tables) {
    if (pureLink(t)) continue;
    const name = uniq(pascal(t.name));
    classes.push({ id: name, table: t.name, name, label: human(pascal(t.name).replace(/([a-z])([A-Z])/g, '$1 $2')), comment: t.comment, include: true, reified: isLink(t) });
    classOf.set(t.name.toLowerCase(), name);
    if (!t.pk.length) notes.push(`noPk:${t.name}`);
  }
  const props: DProp[] = [];
  const pused = new Set<string>();
  const puniq = (n: string) => { let x = n, i = 2; while (pused.has(x)) x = `${n}${i++}`; pused.add(x); return x; };
  for (const t of schema.tables) {
    if (pureLink(t)) {
      const [a, b] = t.fks;
      const ca = classOf.get(a.table.toLowerCase()), cb = classOf.get(b.table.toLowerCase());
      if (!ca || !cb) continue;
      const name = puniq(camel(`has ${pascal(b.table)}`));
      props.push({ id: `${t.name}.link`, kind: 'object', table: t.name, columns: [...a.columns, ...b.columns], name, label: human(`has ${pascal(b.table)}`), comment: t.comment, include: true, domain: ca, range: cb, refTable: b.table, refColumns: b.refColumns, join: true });
      continue;
    }
    const cls = classOf.get(t.name.toLowerCase())!;
    const fcs = fkCols(t);
    for (const fk of t.fks) {
      const target = classOf.get(fk.table.toLowerCase());
      if (!target) { notes.push(`unknownRef:${t.name}.${fk.columns.join(',')}`); continue; }
      const base = fk.columns.length === 1 ? fk.columns[0].replace(/[_-]?(id|no|code|key|fk)$/i, '') || fk.table : fk.table;
      let name = camel(base);
      if (!name || pused.has(name)) name = camel(`has ${pascal(fk.table)}`);
      name = puniq(name);
      props.push({ id: `${t.name}.${fk.columns.join(',')}`, kind: 'object', table: t.name, columns: fk.columns, name, label: human(base), comment: t.columns.find((c) => c.name === fk.columns[0])?.comment ?? null, include: true, domain: cls, range: target, refTable: fk.table, refColumns: fk.refColumns });
    }
    for (const c of t.columns) {
      if (fcs.has(c.name.toLowerCase())) continue;
      if (t.pk.length === 1 && t.pk[0] === c.name && /^id$/i.test(c.name)) continue; // 대리키 id는 IRI에만 쓴다
      // 같은 이름·같은 타입의 값 속성(예: 앨범과 곡의 title)은 하나로 쓰고, 정의역은 두 클래스의 합집합이 된다.
      const shared = props.find((x) => x.kind === 'data' && x.name === camel(c.name) && x.range === xsdOf(c.type));
      const name = shared ? shared.name : puniq(camel(c.name));
      props.push({ id: `${t.name}.${c.name}`, kind: 'data', table: t.name, columns: [c.name], name, label: human(c.name), comment: c.comment, include: true, domain: cls, range: xsdOf(c.type) });
    }
  }
  return { ns, classes, props, tables: schema.tables, notes };
}

// ── 생성 ──
const lit = (s: string) => JSON.stringify(s);
const tableOf = (d: Draft, name: string) => d.tables.find((t) => t.name === name)!;
const classById = (d: Draft, id: string) => d.classes.find((c) => c.id === id);
const iriOfClass = (d: Draft, c: DClass) => `${d.ns}${c.name}`;
const iriOfProp = (d: Draft, p: DProp) => `${d.ns}${p.name}`;
// 행의 IRI: 기본키 열로 만든다(…/Class/키). 기본키가 없으면 모든 열을 쓴다.
const keyCols = (t: Table) => (t.pk.length ? t.pk : t.columns.map((c) => c.name));
const resBase = (d: Draft, c: DClass) => `${d.ns.replace(/[#/]$/, '')}/${c.name.toLowerCase()}/`;
const nsBase = (d: Draft) => d.ns.replace(/[#/]$/, '');
export const conceptBase = (d: Draft, p: DProp) => `${nsBase(d)}/${p.codeList!.scheme.replace(/Scheme$/, '').toLowerCase()}/`;
const templ = (d: Draft, c: DClass, cols: string[]) => `${resBase(d, c)}${cols.map((x) => `{${x}}`).join('/')}`;

export const REUSE_CLASS = { sub: 'rdfs:subClassOf', eq: 'owl:equivalentClass', close: 'skos:closeMatch' } as const;
export const REUSE_PROP = { sub: 'rdfs:subPropertyOf', eq: 'owl:equivalentProperty', close: 'skos:closeMatch' } as const;

// title은 화면 언어로 적었을 수 있으므로 그 언어 태그를 붙인다(영어 글자만이면 @en).
export function ontologyTurtle(d: Draft, title: string, date: string, locale = 'en') {
  const titleLang = /^[\x00-\x7f]*$/.test(title) ? 'en' : locale.toLowerCase();
  const L = [`@prefix : <${d.ns}> .`, '@prefix owl: <http://www.w3.org/2002/07/owl#> .', '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .', '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .', '@prefix dcterms: <http://purl.org/dc/terms/> .', '@prefix skos: <http://www.w3.org/2004/02/skos/core#> .', '@prefix qudt: <http://qudt.org/schema/qudt/> .', '',
    `<${d.ns.replace(/[#/]$/, '')}> a owl:Ontology ;`, `  rdfs:label ${lit(title)}@${titleLang} ;`, `  dcterms:created "${date}"^^xsd:date ;`, `  rdfs:comment "Draft made from a relational schema by Axioth Ontology Hub. Review the names, definitions and reuse choices before publishing."@en .`, ''];
  for (const c of d.classes.filter((x) => x.include)) {
    const parts = [`:${c.name} a owl:Class`, `rdfs:label ${lit(c.label)}@en`];
    if (c.labelKo) parts.push(`rdfs:label ${lit(c.labelKo)}@${locale.toLowerCase()}`);
    if (c.comment) parts.push(`rdfs:comment ${lit(c.comment)}@en`);
    if (c.reuse) parts.push(`${REUSE_CLASS[c.reuse.rel]} <${c.reuse.iri}>`);
    // 식별자마다 따로 적는다(하나의 hasKey에 여럿을 넣으면 '모두 같아야 같은 것'인 복합 키가 된다).
    for (const k of c.keys || []) parts.push(`owl:hasKey ( :${k} )`);
    L.push(parts.join(' ;\n  ') + ' .');
  }
  L.push('');
  // 이름이 같은 속성은 하나로 쓴다. 정의역이 여럿이면 합집합(owl:unionOf)으로 적는다.
  const groups = new Map<string, DProp[]>();
  for (const p of d.props.filter((x) => x.include && classById(d, x.domain)?.include)) groups.set(p.name, [...(groups.get(p.name) || []), p]);
  for (const [, ps] of groups) {
    const p = ps[0];
    const doms = [...new Set(ps.map((x) => classById(d, x.domain)!.name))];
    const code = ps.find((x) => x.codeList)?.codeList;
    const range = code ? `skos:Concept` : p.kind === 'data' ? `xsd:${p.range}` : classById(d, p.range)?.include ? `:${classById(d, p.range)!.name}` : null;
    const parts = [`:${p.name} a ${p.kind === 'data' && !code ? 'owl:DatatypeProperty' : 'owl:ObjectProperty'}`, `rdfs:label ${lit(p.label)}@en`];
    if (p.labelKo) parts.push(`rdfs:label ${lit(p.labelKo)}@${locale.toLowerCase()}`);
    const comment = ps.find((x) => x.comment)?.comment;
    if (comment) parts.push(`rdfs:comment ${lit(comment)}@en`);
    parts.push(doms.length === 1 ? `rdfs:domain :${doms[0]}` : `rdfs:domain [ a owl:Class ; owl:unionOf ( ${doms.map((x) => `:${x}`).join(' ')} ) ]`);
    if (range) parts.push(`rdfs:range ${range}`);
    if (p.reuse) parts.push(`${REUSE_PROP[p.reuse.rel]} <${p.reuse.iri}>`);
    const unit = ps.find((x) => x.unit)?.unit;
    if (unit) parts.push(`qudt:hasUnit <${unit.iri}>`);
    L.push(parts.join(' ;\n  ') + ' .');
  }
  // 코드 목록: 개념 체계와 값마다 개념 하나
  const schemes = new Map<string, { p: DProp; values: Set<string> }>();
  for (const p of d.props.filter((x) => x.include && x.codeList && classById(d, x.domain)?.include)) {
    const e = schemes.get(p.codeList!.scheme) || { p, values: new Set<string>() };
    p.codeList!.values.forEach((v) => e.values.add(v));
    schemes.set(p.codeList!.scheme, e);
  }
  for (const [scheme, { p, values }] of schemes) {
    L.push('', `:${scheme} a skos:ConceptScheme ;\n  rdfs:label ${lit(`${p.label} codes`)}@en .`);
    for (const v of values) L.push(`<${conceptBase(d, p)}${encodeURIComponent(v)}> a skos:Concept ;\n  skos:prefLabel ${lit(v)} ;\n  skos:notation ${lit(v)} ;\n  skos:inScheme :${scheme} .`);
  }
  return L.join('\n') + '\n';
}

export function r2rmlTurtle(d: Draft) {
  const L = [`@prefix rr: <http://www.w3.org/ns/r2rml#> .`, `@prefix : <${d.ns}> .`, '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .', `@prefix map: <${d.ns.replace(/[#/]$/, '')}/mapping#> .`, ''];
  for (const c of d.classes.filter((x) => x.include)) {
    const t = tableOf(d, c.table);
    const poms: string[] = [];
    for (const p of d.props.filter((x) => x.include && x.domain === c.id && x.table === c.table && !x.join)) {
      if (p.kind === 'data' && p.codeList) poms.push(`rr:predicateObjectMap [ rr:predicate :${p.name} ; rr:objectMap [ rr:template "${conceptBase(d, p)}{${p.columns[0]}}" ] ]`);
      else if (p.kind === 'data') poms.push(`rr:predicateObjectMap [ rr:predicate :${p.name} ; rr:objectMap [ rr:column "${p.columns[0]}" ; rr:datatype xsd:${p.range} ] ]`);
      else {
        const target = classById(d, p.range);
        if (!target?.include) continue;
        const tt = tableOf(d, target.table);
        const direct = p.refColumns && tt.pk.length && p.refColumns.join() === tt.pk.join();
        // 외래키가 대상의 기본키를 가리키면 같은 IRI 틀로 바로 만들고, 다른 열을 가리키면 조인 조건으로 잇는다.
        poms.push(direct
          ? `rr:predicateObjectMap [ rr:predicate :${p.name} ; rr:objectMap [ rr:template "${templ(d, target, p.columns)}" ] ]`
          : `rr:predicateObjectMap [ rr:predicate :${p.name} ; rr:objectMap [ rr:parentTriplesMap map:${target.name} ; ${p.columns.map((col, i) => `rr:joinCondition [ rr:child "${col}" ; rr:parent "${p.refColumns?.[i] ?? col}" ]`).join(' ; ')} ] ]`);
      }
    }
    L.push(`map:${c.name} a rr:TriplesMap ;\n  rr:logicalTable [ rr:tableName "${t.name}" ] ;\n  rr:subjectMap [ rr:template "${templ(d, c, keyCols(t))}" ; rr:class :${c.name} ]${poms.length ? ' ;\n  ' + poms.join(' ;\n  ') : ''} .`);
  }
  for (const p of d.props.filter((x) => x.include && x.join)) {
    const t = tableOf(d, p.table);
    const [a, b] = t.fks;
    const ca = classById(d, p.domain), cb = classById(d, p.range);
    if (!ca?.include || !cb?.include) continue;
    L.push(`map:${p.name}Link a rr:TriplesMap ;\n  rr:logicalTable [ rr:tableName "${t.name}" ] ;\n  rr:subjectMap [ rr:template "${templ(d, ca, a.columns)}" ] ;\n  rr:predicateObjectMap [ rr:predicate :${p.name} ; rr:objectMap [ rr:template "${templ(d, cb, b.columns)}" ] ] .`);
  }
  return L.join('\n\n') + '\n';
}

// 샘플 행을 위 매핑과 같은 규칙으로 N-Triples로 바꾼다(R2RML 처리기 대신, 생성한 매핑의 범위만).
const enc = (v: unknown) => encodeURIComponent(String(v));
const ntLit = (v: unknown, xsd: string) => `${JSON.stringify(String(v))}^^<http://www.w3.org/2001/XMLSchema#${xsd}>`;
export function sampleTriples(d: Draft) {
  const out: string[] = [];
  const subj = (c: DClass, row: Record<string, unknown>, cols: string[]) => cols.every((x) => row[x] != null) ? `<${resBase(d, c)}${cols.map((x) => enc(row[x])).join('/')}>` : null;
  for (const c of d.classes.filter((x) => x.include)) {
    const t = tableOf(d, c.table);
    for (const row of t.rows) {
      const s = subj(c, row, keyCols(t));
      if (!s) continue;
      out.push(`${s} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${iriOfClass(d, c)}> .`);
      for (const p of d.props.filter((x) => x.include && x.domain === c.id && x.table === c.table && !x.join)) {
        if (p.kind === 'data') { const v = row[p.columns[0]]; if (v != null) out.push(`${s} <${iriOfProp(d, p)}> ${p.codeList ? `<${conceptBase(d, p)}${enc(v)}>` : ntLit(v, p.range)} .`); continue; }
        const target = classById(d, p.range);
        if (!target?.include) continue;
        const tt = tableOf(d, target.table);
        let o: string | null = null;
        if (p.refColumns && tt.pk.length && p.refColumns.join() === tt.pk.join()) o = subj(target, Object.fromEntries(p.columns.map((col, i) => [tt.pk[i], row[col]])), tt.pk);
        else { const hit = tt.rows.find((r) => p.columns.every((col, i) => r[p.refColumns?.[i] ?? col] === row[col])); if (hit) o = subj(target, hit, keyCols(tt)); }
        if (o) out.push(`${s} <${iriOfProp(d, p)}> ${o} .`);
      }
    }
  }
  for (const p of d.props.filter((x) => x.include && x.join)) {
    const t = tableOf(d, p.table);
    const [a, b] = t.fks;
    const ca = classById(d, p.domain), cb = classById(d, p.range);
    if (!ca?.include || !cb?.include) continue;
    for (const row of t.rows) {
      const s = subj(ca, Object.fromEntries(a.columns.map((col, i) => [tableOf(d, ca.table).pk[i] ?? col, row[col]])), tableOf(d, ca.table).pk.length ? tableOf(d, ca.table).pk : a.columns);
      const o = subj(cb, Object.fromEntries(b.columns.map((col, i) => [tableOf(d, cb.table).pk[i] ?? col, row[col]])), tableOf(d, cb.table).pk.length ? tableOf(d, cb.table).pk : b.columns);
      if (s && o) out.push(`${s} <${iriOfProp(d, p)}> ${o} .`);
    }
  }
  return out.join('\n') + (out.length ? '\n' : '');
}

// 기본 테스트: 클래스마다 인스턴스가 있는지, 객체 속성이 가리키는 대상이 실제로 있는지(끊긴 참조), 한 단계 조인이 답을 내는지.
export type DTest = { id: string; kind: 'count' | 'dangling' | 'join' | 'code'; title: string; sparql: string; expect: 'some' | 'none' };
export function draftTests(d: Draft): DTest[] {
  const P = `PREFIX : <${d.ns}>\n`;
  const tests: DTest[] = [];
  const live = d.classes.filter((c) => c.include && tableOf(d, c.table).rows.length);
  for (const c of live) tests.push({ id: `count-${c.name}`, kind: 'count', title: c.name, sparql: `${P}SELECT (COUNT(?x) AS ?n) WHERE { ?x a :${c.name} }`, expect: 'some' });
  for (const p of d.props.filter((x) => x.include && x.codeList && classById(d, x.domain)?.include)) {
    tests.push({ id: `code-${p.id}`, kind: 'code', title: `${classById(d, p.domain)!.name} → ${p.name} → ${p.codeList!.scheme}`, sparql: `${P}PREFIX skos: <http://www.w3.org/2004/02/skos/core#>\nSELECT ?s ?o WHERE { ?s :${p.name} ?o FILTER NOT EXISTS { ?o skos:inScheme :${p.codeList!.scheme} } } LIMIT 20`, expect: 'none' });
  }
  for (const p of d.props.filter((x) => x.include && x.kind === 'object' && classById(d, x.domain)?.include && classById(d, x.range)?.include)) {
    const dom = classById(d, p.domain)!, rng = classById(d, p.range)!;
    tests.push({ id: `dangling-${p.name}`, kind: 'dangling', title: `${dom.name} → ${p.name} → ${rng.name}`, sparql: `${P}SELECT ?s ?o WHERE { ?s :${p.name} ?o FILTER NOT EXISTS { ?o a :${rng.name} } } LIMIT 20`, expect: 'none' });
    const label = d.props.find((x) => x.include && x.kind === 'data' && x.domain === rng.id);
    if (tableOf(d, dom.table).rows.length || tableOf(d, p.table).rows.length) tests.push({ id: `join-${p.name}`, kind: 'join', title: `${dom.name} → ${rng.name}`, sparql: `${P}SELECT ?${dom.name.toLowerCase()} ?${rng.name.toLowerCase()}${label ? ` ?${label.name}` : ''} WHERE {\n  ?${dom.name.toLowerCase()} :${p.name} ?${rng.name.toLowerCase()} .${label ? `\n  OPTIONAL { ?${rng.name.toLowerCase()} :${label.name} ?${label.name} }` : ''}\n} LIMIT 20`, expect: 'some' });
  }
  return tests;
}

export const SAMPLE_DDL: Record<'label' | 'shop', string> = {
  label: `-- 음반사 데이터베이스 (예시)
CREATE TABLE artists (
  id SERIAL PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  debut_date DATE,
  country CHAR(2)
);
COMMENT ON TABLE artists IS 'A performer or group that releases recordings.';

CREATE TABLE albums (
  id SERIAL PRIMARY KEY,
  title VARCHAR(300) NOT NULL,
  release_date DATE,
  artist_id INTEGER NOT NULL REFERENCES artists(id)
);

CREATE TABLE tracks (
  id SERIAL PRIMARY KEY,
  album_id INTEGER NOT NULL REFERENCES albums(id),
  title VARCHAR(300) NOT NULL,
  duration_sec INTEGER,
  isrc CHAR(12) UNIQUE
);

CREATE TABLE writers (
  id SERIAL PRIMARY KEY,
  full_name VARCHAR(200) NOT NULL
);

-- 곡과 작가의 연결: 역할과 지분이 있어 관계 자체가 의미를 가진다
CREATE TABLE track_credits (
  track_id INTEGER REFERENCES tracks(id),
  writer_id INTEGER REFERENCES writers(id),
  role VARCHAR(20),
  share_percent NUMERIC(5,2),
  PRIMARY KEY (track_id, writer_id)
);

CREATE TABLE playlists (id SERIAL PRIMARY KEY, name VARCHAR(100));
CREATE TABLE playlist_tracks (
  playlist_id INTEGER REFERENCES playlists(id),
  track_id INTEGER REFERENCES tracks(id),
  PRIMARY KEY (playlist_id, track_id)
);

INSERT INTO artists (id, name, debut_date, country) VALUES (1, 'Aurora Lane', '2019-03-14', 'KR'), (2, 'North Signal', '2016-08-01', 'JP');
INSERT INTO albums (id, title, release_date, artist_id) VALUES (10, 'First Light', '2020-05-01', 1), (11, 'Static Bloom', '2022-11-20', 2);
INSERT INTO tracks (id, album_id, title, duration_sec, isrc) VALUES (100, 10, 'Dawn', 212, 'KRA402000001'), (101, 10, 'Harbor', 198, 'KRA402000002'), (102, 11, 'Static', 240, 'JPA112200001'), (103, 12, 'Lost Track', 180, NULL);
INSERT INTO writers (id, full_name) VALUES (7, 'Min Seo'), (8, 'Kenji Arai');
INSERT INTO track_credits VALUES (100, 7, 'lyrics', 50.00), (100, 8, 'composition', 50.00), (102, 8, 'composition', 100.00);
INSERT INTO playlists VALUES (1, 'Morning');
INSERT INTO playlist_tracks VALUES (1, 100), (1, 102);
`,
  shop: `-- 쇼핑몰 주문 데이터베이스 (예시)
CREATE TABLE customers (
  customer_id BIGINT PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  joined_at TIMESTAMP
);
CREATE TABLE products (
  sku VARCHAR(32) PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  price DECIMAL(10,2)
);
CREATE TABLE orders (
  order_id BIGINT PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  ordered_at TIMESTAMP NOT NULL,
  status VARCHAR(20),
  CONSTRAINT fk_customer FOREIGN KEY (customer_id) REFERENCES customers (customer_id)
);
CREATE TABLE order_items (
  order_id BIGINT REFERENCES orders(order_id),
  sku VARCHAR(32) REFERENCES products(sku),
  quantity INT NOT NULL,
  PRIMARY KEY (order_id, sku)
);
INSERT INTO customers VALUES (7, 'kim@example.org', '2026-01-02 10:00:00'), (8, 'lee@example.org', '2026-03-11 09:30:00');
INSERT INTO products VALUES ('A-100', 'Linen shirt', 39.90), ('B-200', 'Canvas bag', 24.50);
INSERT INTO orders VALUES (1042, 7, '2026-11-30 14:05:00', 'paid'), (1043, 7, '2026-12-01 08:12:00', 'paid'), (1044, 8, '2026-12-02 19:40:00', 'refunded');
INSERT INTO order_items VALUES (1042, 'A-100', 1), (1042, 'B-200', 2), (1043, 'B-200', 1), (1044, 'A-100', 3);
`,
};

// 가져온 속성이 내 클래스를 다른 클래스로 추론하게 만드는가.
// 하위 속성·같은 속성으로 들이면 상대의 rdfs:domain·range를 물려받는다. 내 클래스가 그 클래스(나 그 하위)로 이미 연결되어 있으면 문제없다.
export type PropIssue = { prop: string; kind: 'dom' | 'ran' | 'type'; cls: string; to: string };
const isDatatypeIri = (iri: string) => iri.startsWith('http://www.w3.org/2001/XMLSchema#') || iri === 'http://www.w3.org/2000/01/rdf-schema#Literal' || iri.startsWith('http://www.w3.org/1999/02/22-rdf-syntax-ns#');
const fits = (ends: Ends, cls?: DClass | null) => {
  if (!cls?.reuse || cls.reuse.rel === 'close') return false;
  const mine = new Set([cls.reuse.iri, ...(cls.reuse.up || []).map((h) => h.iri)]);
  return ends.classes.some((h) => mine.has(h.iri));
};
export function propIssues(d: Draft, p: DProp, b: Brings | null | undefined): PropIssue[] {
  if (!b) return [];
  const out: PropIssue[] = [];
  const names = (e: Ends) => e.classes.map((h) => h.label).join(' | ');
  const dom = d.classes.find((c) => c.id === p.domain);
  if (b.domain?.inferred && dom && !fits(b.domain, dom)) out.push({ prop: p.name, kind: 'dom', cls: dom.name, to: names(b.domain) });
  if (b.range?.inferred) {
    const typed = b.range.classes.every((h) => isDatatypeIri(h.iri));
    if (p.kind === 'object' && !typed) { const ran = d.classes.find((c) => c.id === p.range); if (ran && !fits(b.range, ran)) out.push({ prop: p.name, kind: 'ran', cls: ran.name, to: names(b.range) }); }
    // 값 타입이 다르면 OWL에서는 모순이 된다. rdfs:Literal은 무엇이든 받는다.
    if (p.kind === 'data' && !p.codeList && typed && !b.range.classes.some((h) => h.iri.endsWith('#Literal') || h.iri === `http://www.w3.org/2001/XMLSchema#${p.range}`)) out.push({ prop: p.name, kind: 'type', cls: `xsd:${p.range}`, to: b.range.classes.map((h) => h.label).join(' | ') });
  }
  return out;
}
