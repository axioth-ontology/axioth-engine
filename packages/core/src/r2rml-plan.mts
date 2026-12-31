// R2RML 실행 계획: 매핑 문서를 읽어, 실행할 SQL과 그 결과의 행에서 쿼드를 만드는 함수로 바꾼다.
// 데이터베이스에 접속하지 않는 순수 로직이라 브라우저에서도 돈다(계획 미리보기). SQL을 실행하는 일은 axioth CLI가 한다.
//
// 다루는 범위(W3C R2RML 권고안): rr:tableName, rr:sqlQuery, 주어·술어·목적어·그래프 맵의 rr:constant·rr:column·rr:template,
// rr:termType, rr:datatype, rr:language, rr:class, 줄임 속성(rr:subject, rr:predicate, rr:object, rr:graph),
// 참조 목적어 맵(rr:parentTriplesMap, rr:joinCondition). NULL이 낀 용어는 만들지 않고, 그 용어가 든 트리플도 만들지 않는다.
// 다루지 않는 것: rr:inverseExpression(결과에 영향이 없는 최적화 힌트라 읽지 않는다), rr:sqlVersion에 따른 분기, PostgreSQL 밖의 방언.
import { Parser, type Quad, type Term as Node } from 'n3';
import { TRIPLES_MAP_PROPERTIES } from './file-kinds.mjs';
import { type Term, type R2rmlQuad, NATURAL_DATATYPE, R2rmlDataError, blankLabel, holdsNonFinite, holdsUndated, iriSafe, naturalLexical, nonFinite, toIri, undated, wellTyped } from './r2rml-values.mjs';

type Position = 'subject' | 'predicate' | 'object' | 'graph';
type LogicalTable = { table: string } | { sql: string };
type TermMap = { kind: 'constant'; term: Term } | (
  ({ kind: 'column'; column: string } | { kind: 'template'; parts: ReturnType<typeof parseTemplate> }) &
  { termType: 'IRI' | 'BlankNode' | 'Literal'; language: string | null; datatype: string | null }
);
type ObjectMap = TermMap | { kind: 'ref'; parent: string; joins: { child: string; parent: string }[] };
export interface TriplesMap {
  id: string;
  iri: string;
  name: string;
  logical: LogicalTable;
  subject: TermMap & { classes: string[]; graphs: TermMap[] };
  poms: { predicates: TermMap[]; objects: ObjectMap[]; graphs: TermMap[] }[];
}
export interface Mapping { maps: TriplesMap[] }
export interface MappingFile { path: string; text: string }
export type SkipReason = 'empty' | 'number' | 'infinity' | 'bc';
export type Skip = (column: string, datatype: string, reason: SkipReason) => void;
type Cell = { text: string; kind: string; emptyAsNull?: boolean };
type Get = (column: string) => Cell | null;
type Read = (index: number) => Cell | null;
type Bound = (read: Read, skip?: Skip) => Term | null;
export interface PlanStep {
  // Dialects other than PostgreSQL compile from identifiers only, never from SQL text.
  relation?: { table: string; parent?: string; joins?: { child: string; parent: string }[]; limit?: number };
  joinStep?: boolean;
  classStep?: boolean;
  map: string;
  sql: string;
  columns: string[];
  views: string[];
  quads(row: (string | null)[], kinds: string[], skip?: Skip, emptyAsNull?: boolean): R2rmlQuad[];
}
export interface PlanOptions { rowNumber?: boolean; base?: string; only?: readonly string[]; limitRows?: unknown; graphs?: boolean }

const RR = 'http://www.w3.org/ns/r2rml#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

/** 매핑 문서가 권고안에 맞지 않는다. */
export class R2rmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'R2rmlError';
  }
}

const local = (iri: string) => iri.replace(/^.*[#/]/, '') || iri;

// SQL 식별자 하나: "큰따옴표로 감싼 것"이거나 글자·숫자·밑줄. 매핑에 적힌 그대로 SQL에 넣으므로 이 꼴만 받는다.
const IDENT = String.raw`(?:"(?:[^"\u0000]|"")+"|[\p{L}_][\p{L}\p{N}_$]*)`;
const COLUMN = new RegExp(`^${IDENT}$`, 'u');
const TABLE = new RegExp(`^${IDENT}(?:\\.${IDENT}){0,2}$`, 'u');
// 유효한 언어 태그(BCP 47): 첫 부분은 등록된 언어 코드(두세 글자)이거나 사설(x)·옛 등록(i) 표시다. 다섯 글자 넘는 언어 코드는 등록된 것이 없다.
const LANGUAGE = /^(?:[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*|[xXiI](?:-[A-Za-z0-9]{1,8})+)$/;
const SQL_VERSIONS = new Set([RR + 'SQL2008', RR + 'PostgreSQL']);

/**
 * rr:sqlQuery로 받을 수 있는 문장인가 살피고, 하위 질의로 쓸 수 있게 다듬는다.
 * 읽는 문장(SELECT, WITH, VALUES, TABLE) 하나만 받는다. 끝의 세미콜론 하나는 뗀다(그 뒤에 주석이 있어도).
 * 이 검사는 실수를 일찍 알려 주려는 것이지 방어선이 아니다: 매핑의 SQL은 그대로 실행된다. 함수 호출로 할 수 있는 일은
 * 데이터베이스의 권한이 막아야 한다(SELECT만 가진 역할).
 */
export function checkQuery(sql: string, where = 'rr:sqlQuery') {
  // 주석과 글자 값을 가려 낸 글(bare)을 만들면서, 그 밖에 놓인 세미콜론의 자리를 적어 둔다.
  let bare = '', i = 0;
  const semicolons = [];
  while (i < sql.length) {
    const c = sql[i], n = sql[i + 1];
    if (c === '-' && n === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { const end = sql.indexOf('*/', i + 2); if (end < 0) throw new R2rmlError(`${where}: 주석이 닫히지 않았습니다.`); bare += ' '; i = end + 2; continue; }
    if (c === "'" || c === '"') {
      // E'…' 꼴의 글자 값에서는 역슬래시가 다음 글자를 살린다(\').
      const escapes = c === "'" && /[eE]/.test(sql[i - 1] ?? '') && !/[\w$]/.test(sql[i - 2] ?? '');
      let j = i + 1;
      for (; j < sql.length; j++) {
        if (escapes && sql[j] === '\\') { j++; continue; }
        if (sql[j] === c) { if (sql[j + 1] === c) j++; else break; }
      }
      if (j >= sql.length) throw new R2rmlError(`${where}: 따옴표가 닫히지 않았습니다.`);
      bare += c + 'x' + c;
      i = j + 1;
      continue;
    }
    if (c === '$' && /^\$[A-Za-z_]*\$/.test(sql.slice(i))) throw new R2rmlError(`${where}: 달러 따옴표($$)는 받지 않습니다.`);
    if (c === ';') semicolons.push({ at: i, bare: bare.length });
    bare += c;
    i++;
  }
  // 세미콜론은 맨 끝에 하나만 올 수 있다(뒤에는 공백과 주석뿐).
  const last = semicolons.at(-1);
  if (semicolons.length > 1 || (last && bare.slice(last.bare + 1).trim())) throw new R2rmlError(`${where}: 문장은 하나만 적습니다.`);
  const statement = last ? bare.slice(0, last.bare) : bare;
  if (!/^\s*\(*\s*(select|with|values|table)\b/i.test(statement)) throw new R2rmlError(`${where}: SELECT, WITH, VALUES, TABLE로 시작하는 읽기 문장만 받습니다.`);
  // 원문에서 그 세미콜론 한 글자만 뺀다. 주석은 그대로 둔다(쓰는 쪽에서 줄을 바꿔 감싸므로 줄 주석이 닫는 괄호를 삼키지 않는다).
  return (last ? sql.slice(0, last.at) + sql.slice(last.at + 1) : sql).trim();
}

/** 틀 문자열을 조각으로: 글자 조각과 { 열 }. \\, \{, \}는 그 글자다. */
export function parseTemplate(template: string, where = 'rr:template') {
  const parts = [];
  let text = '';
  for (let i = 0; i < template.length; i++) {
    const c = template[i];
    if (c === '\\' && i + 1 < template.length) { text += template[++i]; continue; }
    if (c === '}') throw new R2rmlError(`${where}: 짝이 없는 } 가 있습니다: ${template}`);
    if (c !== '{') { text += c; continue; }
    let column = '';
    for (i++; i < template.length && template[i] !== '}'; i++) column += template[i] === '\\' && i + 1 < template.length ? template[++i] : template[i];
    if (i >= template.length) throw new R2rmlError(`${where}: { 가 닫히지 않았습니다: ${template}`);
    if (text) parts.push(text);
    text = '';
    parts.push({ column: checkColumn(column, where) });
  }
  if (text) parts.push(text);
  return parts;
}

function checkColumn(name: string, where: string) {
  if (!COLUMN.test(name)) throw new R2rmlError(`${where}: 열 이름은 SQL 식별자 하나여야 합니다: ${name}`);
  return name;
}

/**
 * 매핑 문서들을 읽는다. 권고안에 맞지 않으면 R2rmlError를 던진다.
 * @param {{ path: string, text: string }[]} files
 * @returns {{ maps: TriplesMap[] }}
 */
export function readR2rml(files: readonly MappingFile[]): Mapping {
  const quads: Quad[] = [];
  for (const f of files) {
    try {
      quads.push(...new Parser({ baseIRI: 'file:///' + f.path.replace(/^\/+/, ''), blankNodePrefix: `_:f${quads.length}_` }).parse(f.text));
    } catch (e) {
      throw new R2rmlError(`${f.path}: ${String(e instanceof Error ? e.message : e).split('\n')[0]}`);
    }
  }
  const out = (s: Node, p: string) => quads.filter((q) => q.subject.equals(s) && q.predicate.value === RR + p).map((q) => q.object);
  const atMostOne = (s: Node, p: string, where: string) => { const v = out(s, p); if (v.length > 1) throw new R2rmlError(`${where}: rr:${p}는 하나만 적습니다.`); return v.at(0); };
  const constant = (node: Node): Term | null => (node.termType === 'NamedNode' ? { type: 'iri', value: node.value }
    : node.termType === 'Literal' ? { type: 'literal', value: node.value, language: node.language || null, datatype: node.language || node.datatype.value === 'http://www.w3.org/2001/XMLSchema#string' ? null : node.datatype.value }
    : null);

  /** 용어 맵 하나. position: subject | predicate | object | graph */
  function termMap(node: Node, position: Position, where: string): TermMap {
    const given = (['constant', 'column', 'template'] as const).filter((k) => out(node, k).length);
    if (given.length !== 1) throw new R2rmlError(`${where}: rr:constant, rr:column, rr:template 가운데 꼭 하나가 있어야 합니다.`);
    const kind = given[0];
    const value = atMostOne(node, kind, where);
    if (!value) throw new R2rmlError(`${where}: rr:${kind}의 값이 없습니다.`);
    const language = atMostOne(node, 'language', where)?.value ?? null;
    const datatype = atMostOne(node, 'datatype', where)?.value ?? null;
    const declared = atMostOne(node, 'termType', where)?.value ?? null;
    if (declared && ![RR + 'IRI', RR + 'BlankNode', RR + 'Literal'].includes(declared)) throw new R2rmlError(`${where}: 모르는 rr:termType입니다: ${declared}`);
    if (kind === 'constant') {
      const term = constant(value);
      if (!term) throw new R2rmlError(`${where}: rr:constant는 IRI나 리터럴이어야 합니다.`);
      if (position !== 'object' && term.type !== 'iri') throw new R2rmlError(`${where}: ${position} 자리의 상수는 IRI여야 합니다.`);
      return { kind, term };
    }
    if (value.termType !== 'Literal') throw new R2rmlError(`${where}: rr:${kind}의 값은 글자여야 합니다.`);
    const termType = declared ? declared.slice(RR.length) : position === 'object' && (kind === 'column' || language || datatype) ? 'Literal' : 'IRI';
    const allowed = { subject: ['IRI', 'BlankNode'], predicate: ['IRI'], graph: ['IRI'], object: ['IRI', 'BlankNode', 'Literal'] }[position];
    if (!allowed.includes(termType) || (termType !== 'IRI' && termType !== 'BlankNode' && termType !== 'Literal')) throw new R2rmlError(`${where}: ${position} 자리에는 rr:${termType}을 만들 수 없습니다.`);
    if (termType !== 'Literal' && (language || datatype)) throw new R2rmlError(`${where}: rr:language와 rr:datatype은 리터럴에만 붙입니다.`);
    if (language && datatype) throw new R2rmlError(`${where}: rr:language와 rr:datatype을 함께 적을 수 없습니다.`);
    if (language && !LANGUAGE.test(language)) throw new R2rmlError(`${where}: 유효한 언어 태그가 아닙니다: ${language}`);
    return kind === 'column' ? { kind, column: checkColumn(value.value, where), termType, language, datatype } : { kind, parts: parseTemplate(value.value, where), termType, language, datatype };
  }
  // 줄임 속성(rr:subject 등)은 상수 용어 맵이다.
  const shortcut = (node: Node, position: Position, where: string): TermMap => {
    const term = constant(node);
    if (!term || (position !== 'object' && term.type !== 'iri')) throw new R2rmlError(`${where}: ${position} 자리의 상수는 IRI여야 합니다.`);
    return { kind: 'constant', term };
  };
  const graphs = (node: Node, where: string) => [...out(node, 'graph').map((g) => shortcut(g, 'graph', where)), ...out(node, 'graphMap').map((g) => termMap(g, 'graph', where + '의 그래프 맵'))];

  const subjects = new Map<string, Quad["subject"]>();
  for (const q of quads) {
    if ((q.predicate.value === RDF_TYPE && q.object.value === RR + 'TriplesMap') || TRIPLES_MAP_PROPERTIES.some((p) => q.predicate.value === RR + p)) subjects.set(q.subject.id, q.subject);
  }
  const maps = [...subjects.values()].map((tm) => {
    const name = local(tm.value);
    const lt = out(tm, 'logicalTable');
    if (lt.length !== 1) throw new R2rmlError(`${name}: rr:logicalTable이 꼭 하나 있어야 합니다.`);
    const tableName = atMostOne(lt[0], 'tableName', name);
    const sqlQuery = atMostOne(lt[0], 'sqlQuery', name);
    let logical: LogicalTable;
    if (tableName && !sqlQuery) logical = { table: tableName.value };
    else if (sqlQuery && !tableName) logical = { sql: sqlQuery.value };
    else throw new R2rmlError(`${name}: 논리 테이블에는 rr:tableName과 rr:sqlQuery 가운데 꼭 하나가 있어야 합니다.`);
    if (tableName && !TABLE.test(tableName.value)) throw new R2rmlError(`${name}: rr:tableName은 SQL 식별자여야 합니다(스키마를 붙일 수 있다): ${tableName.value}`);
    for (const v of out(lt[0], 'sqlVersion')) if (!SQL_VERSIONS.has(v.value)) throw new R2rmlError(`${name}: 지원하지 않는 rr:sqlVersion입니다: ${v.value}`);
    if ('sql' in logical) logical.sql = checkQuery(logical.sql, `${name}의 rr:sqlQuery`);

    const subjectNodes = [...out(tm, 'subjectMap').map((n) => () => termMap(n, 'subject', `${name}의 주어 맵`)), ...out(tm, 'subject').map((n) => () => shortcut(n, 'subject', `${name}의 rr:subject`))];
    if (subjectNodes.length !== 1) throw new R2rmlError(`${name}: 주어 맵이 꼭 하나 있어야 합니다(${subjectNodes.length}개).`);
    const sm = out(tm, 'subjectMap')[0];
    const subject = {
      ...subjectNodes[0](),
      classes: sm ? out(sm, 'class').map((c) => { if (c.termType !== 'NamedNode') throw new R2rmlError(`${name}: rr:class는 IRI여야 합니다.`); return c.value; }) : [],
      graphs: sm ? graphs(sm, `${name}의 주어 맵`) : [],
    };
    const poms = out(tm, 'predicateObjectMap').map((pom, i) => {
      const where = `${name}의 술어·목적어 맵 ${i + 1}`;
      const predicates = [...out(pom, 'predicate').map((p) => shortcut(p, 'predicate', where)), ...out(pom, 'predicateMap').map((p) => termMap(p, 'predicate', where + '의 술어 맵'))];
      const objects = [
        ...out(pom, 'object').map((o) => shortcut(o, 'object', where)),
        ...out(pom, 'objectMap').map((o): ObjectMap => {
          const parent = atMostOne(o, 'parentTriplesMap', where);
          if (!parent) return termMap(o, 'object', where + '의 목적어 맵');
          const joins = out(o, 'joinCondition').map((j) => {
            const child = atMostOne(j, 'child', where), parentColumn = atMostOne(j, 'parent', where);
            if (!child || !parentColumn) throw new R2rmlError(`${where}: rr:joinCondition에는 rr:child와 rr:parent가 있어야 합니다.`);
            return { child: checkColumn(child.value, where), parent: checkColumn(parentColumn.value, where) };
          });
          return { kind: 'ref', parent: parent.id, joins };
        }),
      ];
      if (!predicates.length || !objects.length) throw new R2rmlError(`${where}: 술어와 목적어가 하나 이상 있어야 합니다.`);
      return { predicates, objects, graphs: graphs(pom, where) };
    });
    return { id: tm.id, iri: tm.value, name, logical, subject, poms };
  });
  const byId = new Map(maps.map((m) => [m.id, m]));
  for (const m of maps) for (const pom of m.poms) for (const o of pom.objects) if (o.kind === 'ref' && !byId.has(o.parent)) throw new R2rmlError(`${m.name}: rr:parentTriplesMap이 가리키는 TriplesMap이 없습니다: ${local(o.parent)}`);
  return { maps };
}

const columnsOf = (map: TermMap) => (map.kind === 'column' ? [map.column] : map.kind === 'template' ? map.parts.filter((p) => typeof p !== 'string').map((p) => p.column) : []);
// 논리 테이블을 FROM 절로. limit을 주면 그 테이블에서 앞의 몇 행만 읽는다(순서는 정해져 있지 않다).
const from = (logical: LogicalTable, alias: string, limit?: number) => {
  if (!limit) return 'table' in logical ? `${logical.table} AS ${alias}` : `(\n${logical.sql}\n) AS ${alias}`;
  return 'table' in logical ? `(SELECT * FROM ${logical.table} LIMIT ${limit}) AS ${alias}` : `(SELECT * FROM (\n${logical.sql}\n) AS axioth_all LIMIT ${limit}) AS ${alias}`;
};

/** 매핑에 적힌 그래프 맵(rr:graph, rr:graphMap)의 수. */
export const graphMapCount = (mapping: Mapping) => mapping.maps.reduce((n, m) => n + m.subject.graphs.length + m.poms.reduce((k, pom) => k + pom.graphs.length, 0), 0);

/** @typedef {(column: string, datatype: string, reason: 'number' | 'infinity' | 'bc') => void} Skip */
/**
 * 용어 맵을 "행 → 용어" 함수로. get(열)은 { text, kind }나 null(NULL)을 준다.
 * skip(열, 데이터타입, 까닭): 그 값(유한하지 않은 수, 무한대나 기원전인 날짜)을 그 데이터타입으로 적을 수 없어 이 용어를 만들지 않는다고 알린다. 주지 않으면 던진다(조용히 빼지 않는다).
 * @returns {(get: (column: string) => { text: string, kind: string } | null, skip?: Skip) => import('./r2rml-values.mjs').Term | null}
 */
function generator(map: TermMap, base: string): (get: Get, skip?: Skip) => Term | null {
  if (map.kind === 'constant') return () => map.term;
  // 데이터타입이 정해지지 않는 자리(IRI, 빈 노드, 틀로 만든 글)에서는 유한하지 않은 수도 글이다: 실수 열이든 numeric 열이든 NaN, INF, -INF로 적는다.
  // 무한대나 기원전인 날짜도 거기서는 데이터베이스가 적은 글 그대로 쓴다.
  const natural = (v: Cell) => nonFinite(v.text, v.kind) ?? (undated(v.text, v.kind) ? v.text : naturalLexical(v.text, v.kind));
  /** 이 값을 이 데이터타입으로 적을 수 없는 까닭. @returns {'number' | 'infinity' | 'bc' | null} */
  const why = (v: Cell, datatype: string): SkipReason | null => (nonFinite(v.text, v.kind) ? (holdsNonFinite(datatype) ? null : 'number') : holdsUndated(datatype) ? null : undated(v.text, v.kind));
  const unwritable = (get: Get, datatype: string, skip?: Skip) => {
    const columns = columnsOf(map).flatMap((c) => {
      const v = get(c);
      const reason = v && why(v, datatype);
      return reason ? [[c, reason] as const] : [];
    });
    if (!columns.length) return false;
    if (!skip) throw new R2rmlDataError(`열 ${columns.map(([c]) => c).join(', ')}의 값(${get(columns[0][0])?.text})은 <${datatype}>로 적을 수 없습니다.`);
    for (const [c, reason] of columns) skip(c, datatype, reason);
    return true;
  };
  const lexical: (get: Get) => string | null = map.kind === 'column'
    ? (get) => { const v = get(map.column); return v && natural(v); }
    : (get) => {
      let text = '';
      for (const part of map.parts) {
        if (typeof part === 'string') { text += part; continue; }
        const v = get(part.column);
        if (!v) return null;
        const value = natural(v);
        text += map.termType === 'IRI' ? iriSafe(value) : value;
      }
      return text;
    };
  if (map.termType === 'IRI') return (get) => { const text = lexical(get); return text === null ? null : { type: 'iri', value: toIri(text, base) }; };
  if (map.termType === 'BlankNode') return (get) => { const text = lexical(get); return text === null ? null : { type: 'blank', value: blankLabel(text) }; };
  if (map.language) return (get) => { const text = lexical(get); return text === null ? null : { type: 'literal', value: text, language: map.language }; };
  const datatype = map.datatype;
  if (datatype) {
    return (get, skip) => {
      const text = lexical(get);
      if (text === null || unwritable(get, datatype, skip)) return null;
      if (!wellTyped(text, datatype)) throw new R2rmlDataError(`"${text}"은 <${map.datatype}>의 값이 아닙니다.`);
      return { type: 'literal', value: text, datatype: map.datatype };
    };
  }
  // 열 하나에서 만드는 리터럴은 SQL 타입의 자연 매핑을 따른다. 틀에서 만든 리터럴은 타입 없는 글이다.
  if (map.kind === 'column') {
    return (get, skip) => {
      const v = get(map.column);
      if (!v) return null;
      const datatype = NATURAL_DATATYPE[v.kind] ?? null;
      return datatype && unwritable(get, datatype, skip) ? null : { type: 'literal', value: natural(v), datatype };
    };
  }
  return (get) => { const text = lexical(get); return text === null ? null : { type: 'literal', value: text }; };
}

const DEFAULT_GRAPH = RR + 'defaultGraph';

/**
 * 실행 계획. TriplesMap마다 질의 하나, 조인 조건이 있는 참조 목적어 맵마다 질의 하나가 나온다.
 * @param {ReturnType<typeof readR2rml>} mapping
 * @param {{ base: string, only?: string[] }} options base: 상대 IRI 앞에 붙일 기준 IRI. only: 실행할 TriplesMap의 이름이나 IRI.
 *   graphs: false면 매핑의 그래프 맵을 없는 것으로 친다. 모든 쿼드가 그래프 없이 한 번씩 나온다(그래프 맵이 NULL인 행도 나온다).
 *   limitRows: 논리 테이블마다 읽을 행 수의 상한(표본 실행). 조인 질의에서는 자식과 부모의 논리 테이블 각각에 걸리므로,
 *   부모 쪽 앞의 limitRows행 안에 짝이 없는 자식 행은 이어지지 않는다. 전체를 읽었을 때보다 관계가 적게 나온다.
 * @returns {{ map: string, sql: string, columns: string[], views: string[], quads: (row: (string | null)[], kinds: string[], skip?: Skip) => { s: object, p: object, o: object, g: object | null }[] }[]}
 *   views: 이 단계가 읽는 R2RML 뷰(rr:sqlQuery)의 SQL. 실행하는 쪽이 결과에 같은 이름의 열이 없는지 확인한다(권고안 5.2절).
 *   quads(row, kinds): 질의 결과의 한 행(열마다 데이터베이스가 준 글이나 null)과 열마다의 SQL 타입 종류를 받아 쿼드를 돌려준다.
 *     skip: 유한하지 않은 수(NaN, Infinity)를 담을 수 없는 데이터타입이라 그 값만 뺄 때 열과 데이터타입을 알린다. 주지 않으면 R2rmlDataError를 던진다.
 */
export function planR2rml(mapping: Mapping, { base, only = [], limitRows, rowNumber, graphs: useGraphs = true }: PlanOptions) {
  if (limitRows !== undefined && !(typeof limitRows === 'number' && Number.isInteger(limitRows) && limitRows > 0)) throw new R2rmlError('limitRows는 1 이상의 정수입니다.');
  if (!base) throw new R2rmlError('기준 IRI(base)가 필요합니다.');
  const byId = new Map(mapping.maps.map((m) => [m.id, m]));
  const parentOf = (id: string) => {
    const parent = byId.get(id);
    if (!parent) throw new R2rmlError(`rr:parentTriplesMap이 가리키는 TriplesMap이 없습니다: ${local(id)}`);
    return parent;
  };
  const picked = only.length ? mapping.maps.filter((m) => only.includes(m.name) || only.includes(m.iri)) : mapping.maps;
  for (const o of only) if (!mapping.maps.some((m) => m.name === o || m.iri === o)) throw new R2rmlError(`"${o}"이라는 TriplesMap이 없습니다. 있는 것: ${mapping.maps.map((m) => m.name).join(', ')}`);
  const steps: PlanStep[] = [];
  // 그래프 맵을 쓰지 않을 때는 매핑에서 걷어 낸 사본으로 계획한다.
  const bare = (tm: TriplesMap): TriplesMap => (useGraphs ? tm : { ...tm, subject: { ...tm.subject, graphs: [] }, poms: tm.poms.map((pom) => ({ ...pom, graphs: [] })) });
  for (const tm of picked.map(bare)) {
    // 그래프: 주어 맵의 그래프와 술어·목적어 맵의 그래프를 합친다. 하나도 없으면 기본 그래프다.
    const graphsOf = (maps: Bound[], read: Read) => {
      const out = [];
      for (const g of maps) { const t = g(read); if (t) out.push(t.value === DEFAULT_GRAPH ? null : t); }
      return out;
    };
    // 대상 그래프(권고안 11.1절): 그래프 맵이 하나도 없으면 기본 그래프. 있으면 그것들이 만든 그래프뿐이다.
    // 그래프 맵이 있는데 이 행에서 모두 NULL이면 대상 그래프가 없으므로 그 트리플은 만들지 않는다.
    const emit = (quads: R2rmlQuad[], s: Term, p: Term, o: Term, graphs: (Term | null)[], mapped: boolean) => { for (const g of mapped ? graphs : [null]) quads.push({ s, p, o, g }); };

    // 질의 하나를 만드는 틀: 쓰는 열을 모아 SELECT 목록으로, 행을 받아 열 이름으로 값을 찾는 함수로.
    const query = (fromClause: string, where?: string) => {
      const refs: string[] = [];
      const ref = (alias: string, column: string) => {
        const synthetic = rowNumber && (column === '__axioth_row_number' || column === '"__axioth_row_number"');
        const key = synthetic ? 'row_number() OVER ()' : alias + '.' + column;
        const i = refs.indexOf(key);
        return i < 0 ? refs.push(key) - 1 : i;
      };
      // 용어 맵의 열 참조를 이 질의의 결과 위치에 묶는다.
      const bind = (map: TermMap, alias: string): Bound => {
        const index = new Map(columnsOf(map).map((c) => [c, ref(alias, c)]));
        const gen = generator(map, base);
        // Keep the original substitution in composite resource templates.
        // A real SQL NULL still suppresses the term, as does an entirely empty key.
        const composite = map.kind === 'template' && map.termType !== 'Literal' && index.size > 1;
        return (read, skip) => gen((column) => {
          const cell = read(index.get(column) ?? -1);
          if (!cell?.emptyAsNull || cell.text !== '') return cell;
          if (composite && [...index.values()].some(i => read(i)?.text)) return cell;
          if (map.kind !== 'constant' && map.termType === 'Literal')
            skip?.(column, map.datatype ?? 'http://www.w3.org/2001/XMLSchema#string', 'empty');
          return null;
        }, skip);
      };
      const sql = () => `SELECT ${refs.length ? refs.map((r, i) => `${r} AS c${i}`).join(', ') : '1 AS c0'}\nFROM ${fromClause}${where ? '\nWHERE ' + where : ''}`;
      return { bind, sql, columns: () => (refs.length ? [...refs] : ['1']) };
    };
    const reader = (row: (string | null)[], kinds: string[], emptyAsNull?: boolean): Read => (i) => (row[i] === null || row[i] === undefined ? null : { text: row[i], kind: kinds[i], emptyAsNull });

    // 1. TriplesMap 자신의 질의: 주어, 클래스, 참조가 아닌 목적어, 조인 조건 없는 참조(같은 행에서 부모의 주어를 만든다).
    const main = query(from(tm.logical, 't', limitRows));
    const subject = main.bind(tm.subject, 't');
    const subjectGraphs = tm.subject.graphs.map((g) => main.bind(g, 't'));
    const poms = tm.poms.map((pom) => ({
      predicates: pom.predicates.map((p) => main.bind(p, 't')),
      objects: pom.objects.filter((o) => o.kind !== 'ref' || !o.joins.length).map((o) => main.bind(o.kind === 'ref' ? stripGraphs(parentOf(o.parent).subject) : o, 't')),
      graphs: pom.graphs.map((g) => main.bind(g, 't')),
    }));
    steps.push({
      ...('table' in tm.logical && { relation: { table: tm.logical.table, limit: limitRows } }),
      classStep: tm.subject.classes.length > 0, map: tm.name, sql: main.sql(), columns: main.columns(), views: 'sql' in tm.logical ? [tm.logical.sql] : [],
      quads(row, kinds, skip, emptyAsNull) {
        const read = reader(row, kinds, emptyAsNull);
        const quads: R2rmlQuad[] = [];
        const s = subject(read);
        if (!s) return quads;
        const sg = graphsOf(subjectGraphs, read);
        for (const c of tm.subject.classes) emit(quads, s, { type: 'iri', value: RDF_TYPE }, { type: 'iri', value: c }, sg, subjectGraphs.length > 0);
        for (const pom of poms) {
          const graphs = [...sg, ...graphsOf(pom.graphs, read)];
          const mapped = subjectGraphs.length + pom.graphs.length > 0;
          for (const predicate of pom.predicates) {
            const p = predicate(read);
            if (!p) continue;
            for (const object of pom.objects) { const o = object(read, skip); if (o) emit(quads, s, p, o, graphs, mapped); }
          }
        }
        return quads;
      },
    });

    // 2. 조인 조건이 있는 참조 목적어 맵마다: 자식과 부모의 논리 테이블을 조인 조건으로 잇는 질의.
    for (const pom of tm.poms) {
      for (const o of pom.objects) {
        if (o.kind !== 'ref' || !o.joins.length) continue;
        const parent = parentOf(o.parent);
        const join = query(`${from(tm.logical, 'child', limitRows)},\n     ${from(parent.logical, 'parent', limitRows)}`, o.joins.map((j) => `child.${j.child} = parent.${j.parent}`).join(' AND '));
        const childSubject = join.bind(tm.subject, 'child');
        const childGraphs = [...tm.subject.graphs, ...pom.graphs].map((g) => join.bind(g, 'child'));
        const predicates = pom.predicates.map((p) => join.bind(p, 'child'));
        const object = join.bind(stripGraphs(parent.subject), 'parent');
        steps.push({
          ...('table' in tm.logical && 'table' in parent.logical && {
            relation: { table: tm.logical.table, parent: parent.logical.table, joins: o.joins, limit: limitRows },
          }),
          joinStep: true, map: tm.name, sql: join.sql(), columns: join.columns(), views: [tm.logical, parent.logical].filter((l) => 'sql' in l).map((l) => l.sql),
          quads(row, kinds, _skip, emptyAsNull) {
            const read = reader(row, kinds, emptyAsNull);
            const quads: R2rmlQuad[] = [];
            const s = childSubject(read), obj = object(read);
            if (!s || !obj) return quads;
            const graphs = graphsOf(childGraphs, read);
            for (const predicate of predicates) { const p = predicate(read); if (p) emit(quads, s, p, obj, graphs, childGraphs.length > 0); }
            return quads;
          },
        });
      }
    }
  }
  return steps;
}

// 부모의 주어 맵을 목적어 자리에 쓸 때는 용어만 쓴다(클래스와 그래프는 부모의 것이다).
const stripGraphs = ({ classes, graphs, ...term }: TriplesMap["subject"]) => term;

export { R2rmlDataError };
