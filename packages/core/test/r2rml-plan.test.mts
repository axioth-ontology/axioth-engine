// R2RML 실행 계획: 값의 정규형, IRI 안전 변환, 매핑 읽기와 검사, SQL 만들기, 행에서 쿼드 만들기. 데이터베이스 없이 돈다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type PlanOptions, type PlanStep, type Skip, R2rmlError, checkQuery, graphMapCount, parseTemplate, planR2rml, readR2rml } from '@axioth/core/r2rml-plan';
import { R2rmlDataError, blankLabel, iriSafe, naturalLexical, quadLine, toIri, wellTyped } from '@axioth/core/r2rml-values';

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const P = '@prefix rr: <http://www.w3.org/ns/r2rml#> .\n@prefix ex: <http://example.com/ns#> .\n@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n';
const BASE = 'http://example.com/base/';
const plan = (ttl: string, options: Partial<PlanOptions> = {}) => planR2rml(readR2rml([{ path: 'm.ttl', text: P + ttl }]), { base: BASE, ...options });
const lines = (step: PlanStep, row: (string | null)[], kinds: string[]) => step.quads(row, kinds ?? row.map(() => 'string')).map(quadLine).join('');

test('naturalLexical writes each SQL type in its XSD canonical form', () => {
  const cases = [
    ['integer', '42', '42'], ['integer', '-7', '-7'],
    ['decimal', '80.2500', '80.25'], ['decimal', '30', '30.0'], ['decimal', '-0.50', '-0.5'], ['decimal', '0.00', '0.0'], ['decimal', '007', '7.0'],
    ['double', '80.25', '8.025E1'], ['double', '1.65', '1.65E0'], ['double', '30', '3.0E1'], ['double', '0', '0.0E0'], ['double', '-0.001', '-1.0E-3'], ['double', '1e+20', '1.0E20'],
    ['double', '1.5e-07', '1.5E-7'], ['double', '100', '1.0E2'], ['double', 'NaN', 'NaN'], ['double', 'Infinity', 'INF'], ['double', '-Infinity', '-INF'],
    ['boolean', 't', 'true'], ['boolean', 'f', 'false'],
    ['date', '1981-10-10', '1981-10-10'], ['time', '12:12:22', '12:12:22'], ['timetz', '12:12:22+00', '12:12:22Z'], ['timetz', '12:12:22+05:30', '12:12:22+05:30'],
    ['timestamp', '2009-10-10 12:12:22', '2009-10-10T12:12:22'], ['timestamp', '2009-10-10 12:12:22.5', '2009-10-10T12:12:22.5'],
    ['timestamptz', '2009-10-10 12:12:22+00', '2009-10-10T12:12:22Z'], ['timestamptz', '2009-10-10 12:12:22.25-08', '2009-10-10T12:12:22.25-08:00'],
    ['binary', '\\x89504e47', '89504E47'], ['string', 'Venus   ', 'Venus   '],
  ];
  for (const [kind, text, expected] of cases) assert.equal(naturalLexical(text, kind), expected, `${kind} ${text}`);
  assert.throws(() => naturalLexical('abc', 'double'), R2rmlDataError);
  // XSD로 적을 수 없는 값은 잘못된 리터럴로 내지 않고 data error로 알린다: 무한대인 날짜와 시각, 기원전 날짜.
  for (const [kind, text] of [['date', 'infinity'], ['date', '-infinity'], ['date', '0044-03-15 BC'], ['timestamp', 'infinity'], ['timestamp', '0044-03-15 12:00:00 BC'],
    ['timestamptz', 'infinity'], ['timestamptz', '0044-03-15 12:00:00+00 BC'], ['boolean', 'maybe'], ['integer', '1.5'], ['binary', 'xyz']]) assert.throws(() => naturalLexical(text, kind), R2rmlDataError, `${kind} ${text}`);
  assert.equal(naturalLexical('12026-01-01', 'date'), '12026-01-01');
  assert.throws(() => naturalLexical('NaN', 'decimal'), R2rmlDataError);
});

test('iriSafe percent-encodes everything outside iunreserved, octet by octet', () => {
  // 권고안 7.3절의 예.
  assert.equal(iriSafe('42'), '42');
  assert.equal(iriSafe('Hello World!'), 'Hello%20World%21');
  assert.equal(iriSafe('2011-08-23T22:17:00Z'), '2011-08-23T22%3A17%3A00Z');
  assert.equal(iriSafe('~A_17.1-2'), '~A_17.1-2');
  assert.equal(iriSafe('葉篤正'), '葉篤正');
  assert.equal(iriSafe('a/b?c#d%e'), 'a%2Fb%3Fc%23d%25e');
  // 유로 기호는 ucschar라 그대로 두고, 사설 영역 글자는 UTF-8 옥텟마다 바꾼다.
  assert.equal(iriSafe('€'), '€');
  assert.equal(iriSafe('\uE000'), '%EE%80%80');
  assert.equal(iriSafe('é'), 'é');
  assert.equal(iriSafe('\u007F'), '%7F');
  assert.equal(iriSafe('한글 😀'), '한글%20😀');
});

test('toIri keeps an absolute IRI, puts the base before a relative one, and refuses what is not an IRI', () => {
  assert.equal(toIri('http://example.com/ns#Jhon', BASE), 'http://example.com/ns#Jhon');
  assert.equal(toIri('Carlos', BASE), BASE + 'Carlos');
  assert.equal(toIri('urn:isbn:1', BASE), 'urn:isbn:1');
  for (const bad of ['Juan Daniel', 'a<b', 'tab\there', 'http://example.com/a b', 'x"y', 'a\\b', '{x}']) assert.throws(() => toIri(bad, BASE), R2rmlDataError, bad);
});

test('blankLabel gives equal strings equal names and different strings different names', () => {
  assert.equal(blankLabel('Bob Smith'), blankLabel('Bob Smith'));
  const labels = ['Bob Smith', 'Bob_Smith', 'BobSmith', 'Bob_20_Smith', '', ' '].map(blankLabel);
  assert.equal(new Set(labels).size, labels.length);
  for (const l of labels) assert.match(l, /^[A-Za-z0-9_]+$/);
});

test('wellTyped checks the datatypes of the natural mapping and lets others through', () => {
  assert.equal(wellTyped('12', XSD + 'integer'), true);
  assert.equal(wellTyped('twelve', XSD + 'integer'), false);
  assert.equal(wellTyped('2009-10-10T12:12:22Z', XSD + 'dateTime'), true);
  assert.equal(wellTyped('2009-10-10 12:12:22', XSD + 'dateTime'), false);
  assert.equal(wellTyped('yes', XSD + 'boolean'), false);
  assert.equal(wellTyped('anything', XSD + 'string'), true);
  assert.equal(wellTyped('anything', 'http://example.com/myType'), true);
});

test('quadLine escapes literals and writes the graph only when there is one', () => {
  const s = { type: 'iri' as const, value: 'http://e/s' }, p = { type: 'iri' as const, value: 'http://e/p' };
  assert.equal(quadLine({ s, p, o: { type: 'literal', value: 'a "b"\\c\nd\re' }, g: null }), '<http://e/s> <http://e/p> "a \\"b\\"\\\\c\\nd\\re" .\n');
  assert.equal(quadLine({ s: { type: 'blank', value: 'b1' }, p, o: { type: 'literal', value: 'x', language: 'en' }, g: { type: 'iri', value: 'http://e/g' } }), '_:b1 <http://e/p> "x"@en <http://e/g> .\n');
  assert.equal(quadLine({ s, p, o: { type: 'literal', value: '1', datatype: XSD + 'integer' } }), `<http://e/s> <http://e/p> "1"^^<${XSD}integer> .\n`);
});

test('parseTemplate splits text and column references and honours the escapes', () => {
  assert.deepEqual(parseTemplate('http://e/{"ID"}/{name}'), ['http://e/', { column: '"ID"' }, '/', { column: 'name' }]);
  assert.deepEqual(parseTemplate('\\{\\{ {"ISO 3166"} \\}\\}'), ['{{ ', { column: '"ISO 3166"' }, ' }}']);
  assert.deepEqual(parseTemplate('a\\\\b'), ['a\\b']);
  for (const bad of ['{open', 'close}', '{a b}', '{a; drop table x}', '{}', '{t.a}']) assert.throws(() => parseTemplate(bad), R2rmlError, bad);
});

test('checkQuery accepts one reading statement and nothing else', () => {
  assert.equal(checkQuery('  SELECT 1;  '), 'SELECT 1');
  // 끝의 세미콜론은 뒤에 주석이 있어도 뗀다. 글자 값과 주석 안의 세미콜론은 그대로 둔다.
  assert.equal(checkQuery('SELECT id FROM w; -- c'), 'SELECT id FROM w -- c');
  assert.equal(checkQuery("SELECT ';' AS a /* ; */ FROM w ; /* done */"), "SELECT ';' AS a /* ; */ FROM w  /* done */");
  assert.equal(checkQuery('SELECT 1 -- a; b\n'), 'SELECT 1 -- a; b');
  // E'…'의 역슬래시: 따옴표가 닫힌 줄 알고 뒤의 문장을 놓치지 않는다.
  assert.equal(checkQuery("SELECT E'it\\'s; fine' AS a"), "SELECT E'it\\'s; fine' AS a");
  assert.throws(() => checkQuery("SELECT E'\\'' AS a; DROP TABLE w; SELECT 'z' AS b --'"), R2rmlError);
  assert.throws(() => checkQuery('SELECT 1; ; '), R2rmlError);
  for (const ok of ['select * from t', 'WITH a AS (SELECT 1) SELECT * FROM a', 'VALUES (1), (2)', 'TABLE t', '(SELECT 1) UNION (SELECT 2)', "-- note\nSELECT ';' AS x, \"a;b\" FROM t /* ; */", "SELECT 'it''s; fine'"]) assert.doesNotThrow(() => checkQuery(ok), ok);
  const bad = ['INSERT INTO t VALUES (1)', 'UPDATE t SET a = 1', 'DELETE FROM t', 'DROP TABLE t', 'SELECT 1; DROP TABLE t', 'SELECT 1; SELECT 2', 'COMMIT', 'SET statement_timeout = 0',
    'BEGIN', 'CALL p()', 'COPY t TO STDOUT', 'EXPLAIN ANALYZE DELETE FROM t', 'DO $$ BEGIN END $$', 'SELECT $$;$$', "SELECT 'open", '/* open', 'SELECTED', ''];
  for (const sql of bad) assert.throws(() => checkQuery(sql), R2rmlError, sql);
});

test('a mapping that breaks the Recommendation is refused with a reason', () => {
  const tm = (body: string) => `<#M> a rr:TriplesMap ; ${body} .`;
  const lt = 'rr:logicalTable [ rr:tableName "t" ] ;';
  const cases: [string, RegExp][] = [
    [tm('rr:subjectMap [ rr:template "x/{id}" ]'), /rr:logicalTable/],
    [tm('rr:logicalTable [ rr:tableName "t" ; rr:sqlQuery "SELECT 1" ] ; rr:subjectMap [ rr:template "x/{id}" ]'), /꼭 하나/],
    [tm('rr:logicalTable [ rr:tableName "t; DROP TABLE x" ] ; rr:subjectMap [ rr:template "x/{id}" ]'), /SQL 식별자/],
    [tm('rr:logicalTable [ rr:tableName "a.b.c.d" ] ; rr:subjectMap [ rr:template "x/{id}" ]'), /SQL 식별자/],
    [tm('rr:logicalTable [ rr:sqlQuery "DELETE FROM t" ] ; rr:subjectMap [ rr:template "x/{id}" ]'), /읽기 문장/],
    [tm('rr:logicalTable [ rr:sqlQuery "SELECT 1" ; rr:sqlVersion rr:Oracle ] ; rr:subjectMap [ rr:template "x/{id}" ]'), /sqlVersion/],
    [tm(lt), /주어 맵이 꼭 하나/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ] ; rr:subject ex:b'), /주어 맵이 꼭 하나/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ; rr:column "id" ]'), /꼭 하나/],
    [tm(lt + 'rr:subjectMap [ rr:termType rr:IRI ]'), /꼭 하나/],
    [tm(lt + 'rr:subjectMap [ rr:column "id" ; rr:termType rr:Literal ]'), /subject 자리/],
    [tm(lt + 'rr:subjectMap [ rr:column "id; x" ]'), /열 이름/],
    [tm(lt + 'rr:subjectMap [ rr:constant "literal" ]'), /IRI여야/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ; rr:graphMap [ rr:column "g" ; rr:termType rr:BlankNode ] ]'), /graph 자리/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ] ; rr:predicateObjectMap [ rr:predicateMap [ rr:column "p" ; rr:termType rr:Literal ] ; rr:object ex:o ]'), /predicate 자리/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:p ]'), /술어와 목적어/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:p ; rr:objectMap [ rr:column "n" ; rr:language "english" ] ]'), /언어 태그/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:p ; rr:objectMap [ rr:column "n" ; rr:language "en" ; rr:datatype xsd:string ] ]'), /함께/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:p ; rr:objectMap [ rr:template "a/{n}" ; rr:termType rr:IRI ; rr:language "en" ] ]'), /리터럴에만/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:p ; rr:objectMap [ rr:parentTriplesMap <#Nope> ] ]'), /가리키는 TriplesMap이 없습니다: Nope/],
    [tm(lt + 'rr:subjectMap [ rr:template "a/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:p ; rr:objectMap [ rr:parentTriplesMap <#M> ; rr:joinCondition [ rr:child "a" ] ] ]'), /rr:child와 rr:parent/],
    ['this is not turtle {', /m\.ttl/],
  ];
  for (const [ttl, message] of cases) assert.throws(() => plan(ttl), (e) => e instanceof R2rmlError && message.test(e.message), ttl);
  for (const tag of ['en', 'en-US', 'ko', 'zh-Hans', 'fil', 'x-klingon', 'de-CH-1996']) assert.doesNotThrow(() => plan(tm(lt + `rr:subjectMap [ rr:template "a/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:p ; rr:objectMap [ rr:column "n" ; rr:language "${tag}" ] ]`)), tag);
});

test('one query per TriplesMap selects just the referenced columns, written as they are in the mapping', () => {
  const [step, ...rest] = plan(`<#Book> a rr:TriplesMap ;
    rr:logicalTable [ rr:tableName "lib.\\"Book\\"" ] ;
    rr:subjectMap [ rr:template "book/{\\"ID\\"}" ; rr:class ex:Book ; rr:graph ex:G ] ;
    rr:predicateObjectMap [ rr:predicate ex:title ; rr:objectMap [ rr:column "title" ; rr:language "en" ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:pages, ex:size ; rr:objectMap [ rr:column "pages" ] ; rr:graph rr:defaultGraph ] ;
    rr:predicateObjectMap [ rr:predicate ex:label ; rr:objectMap [ rr:template "{title} ({\\"ID\\"})" ; rr:termType rr:Literal ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:kind ; rr:object ex:Printed, "book" ] .`);
  assert.equal(rest.length, 0);
  assert.equal(step.map, 'Book');
  assert.equal(step.sql, 'SELECT t."ID" AS c0, t.title AS c1, t.pages AS c2\nFROM lib."Book" AS t');
  assert.equal(lines(step, ['7', 'A & B', '120'], ['integer', 'string', 'integer']), [
    `<${BASE}book/7> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.com/ns#Book> <http://example.com/ns#G> .`,
    `<${BASE}book/7> <http://example.com/ns#title> "A & B"@en <http://example.com/ns#G> .`,
    // 주어의 그래프와 술어·목적어 맵의 그래프(여기서는 기본 그래프) 양쪽에 들어간다.
    `<${BASE}book/7> <http://example.com/ns#pages> "120"^^<${XSD}integer> <http://example.com/ns#G> .`,
    `<${BASE}book/7> <http://example.com/ns#pages> "120"^^<${XSD}integer> .`,
    `<${BASE}book/7> <http://example.com/ns#size> "120"^^<${XSD}integer> <http://example.com/ns#G> .`,
    `<${BASE}book/7> <http://example.com/ns#size> "120"^^<${XSD}integer> .`,
    `<${BASE}book/7> <http://example.com/ns#label> "A & B (7)" <http://example.com/ns#G> .`,
    `<${BASE}book/7> <http://example.com/ns#kind> <http://example.com/ns#Printed> <http://example.com/ns#G> .`,
    `<${BASE}book/7> <http://example.com/ns#kind> "book" <http://example.com/ns#G> .`,
  ].join('\n') + '\n');
  // NULL: 그 값이 든 트리플만 빠진다. 주어가 NULL이면 그 행에서는 아무것도 나오지 않는다.
  const partial = lines(step, ['7', null, null], ['integer', 'string', 'integer']);
  assert.doesNotMatch(partial, /title|pages|size|label/);
  assert.match(partial, /22-rdf-syntax-ns#type/);
  assert.match(partial, /kind/);
  assert.equal(lines(step, [null, 'A', '1'], ['integer', 'string', 'integer']), '');
});

test('target graphs follow the Recommendation: no graph map means the default graph, graph maps that give nothing mean no triple', () => {
  // 주어의 그래프 맵이 열에서 오고, 술어·목적어 맵 하나는 제 그래프 맵을 더 가진다.
  const [step] = plan(`<#T> rr:logicalTable [ rr:tableName "t" ] ;
    rr:subjectMap [ rr:template "http://example.com/s/{id}" ; rr:class ex:C ; rr:graphMap [ rr:column "g" ; rr:termType rr:IRI ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:p ; rr:object "k" ] ;
    rr:predicateObjectMap [ rr:predicate ex:q ; rr:object "k" ; rr:graphMap [ rr:column "h" ; rr:termType rr:IRI ] ] .`);
  const kinds = ['integer', 'string', 'string'];
  // 둘 다 있으면: 주어의 그래프에 전부, q는 제 그래프에도.
  assert.equal(lines(step, ['1', 'http://e/g', 'http://e/h'], kinds).split('\n').filter(Boolean).length, 4);
  // 주어의 그래프가 NULL: 클래스 트리플과 p는 대상 그래프가 없어 나오지 않는다. q는 제 그래프에만 나온다.
  assert.equal(lines(step, ['1', null, 'http://e/h'], kinds), '<http://example.com/s/1> <http://example.com/ns#q> "k" <http://e/h> .\n');
  // 모두 NULL: 아무것도 나오지 않는다. 기본 그래프로 흘러가지 않는다.
  assert.equal(lines(step, ['1', null, null], kinds), '');
  // 그래프 맵이 아예 없는 맵은 기본 그래프다. rr:defaultGraph를 적은 것도 같다.
  const [plain] = plan('<#P> rr:logicalTable [ rr:tableName "t" ] ; rr:subjectMap [ rr:template "http://example.com/s/{id}" ; rr:class ex:C ] .');
  assert.equal(lines(plain, ['1'], ['integer']), '<http://example.com/s/1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.com/ns#C> .\n');
  const [named] = plan('<#D> rr:logicalTable [ rr:tableName "t" ] ; rr:subjectMap [ rr:template "http://example.com/s/{id}" ; rr:class ex:C ; rr:graph rr:defaultGraph ] .');
  assert.equal(lines(named, ['1'], ['integer']), lines(plain, ['1'], ['integer']));
  // 참조 목적어 맵(조인)도 같다: 자식의 그래프 맵이 NULL이면 잇는 트리플이 없다.
  const steps = plan(`<#Child> rr:logicalTable [ rr:tableName "c" ] ; rr:subjectMap [ rr:template "http://example.com/c/{id}" ; rr:graphMap [ rr:column "g" ; rr:termType rr:IRI ] ] ;
      rr:predicateObjectMap [ rr:predicate ex:of ; rr:objectMap [ rr:parentTriplesMap <#Parent> ; rr:joinCondition [ rr:child "pid" ; rr:parent "id" ] ] ] .
    <#Parent> rr:logicalTable [ rr:tableName "p" ] ; rr:subjectMap [ rr:template "http://example.com/p/{id}" ] .`, { only: ['Child'] });
  assert.equal(lines(steps[1], ['1', null, '9'], ['integer', 'string', 'integer']), '');
  assert.equal(lines(steps[1], ['1', 'http://e/g', '9'], ['integer', 'string', 'integer']), '<http://example.com/c/1> <http://example.com/ns#of> <http://example.com/p/9> <http://e/g> .\n');
});

test('a logical table from rr:sqlQuery is wrapped as a subquery; a mapping of constants still reads the rows', () => {
  const [step] = plan(`<#M> rr:logicalTable [ rr:sqlQuery """SELECT id, upper(name) AS n FROM person -- people
      ;""" ] ; rr:subject ex:Everyone ; rr:predicateObjectMap [ rr:predicate ex:has ; rr:objectMap [ rr:column "n" ] ] .
    <#C> rr:logicalTable [ rr:tableName "person" ] ; rr:subject ex:Everyone ; rr:predicateObjectMap [ rr:predicate ex:is ; rr:object ex:Listed ] .`, { only: ['M'] });
  assert.equal(step.sql, 'SELECT t.n AS c0\nFROM (\nSELECT id, upper(name) AS n FROM person -- people\n) AS t');
  assert.deepEqual(step.views, ['SELECT id, upper(name) AS n FROM person -- people']);
  const [constants] = plan('<#C> rr:logicalTable [ rr:tableName "person" ] ; rr:subject ex:Everyone ; rr:predicateObjectMap [ rr:predicate ex:is ; rr:object ex:Listed ] .');
  assert.equal(constants.sql, 'SELECT 1 AS c0\nFROM person AS t');
  assert.equal(lines(constants, ['1'], ['integer']), '<http://example.com/ns#Everyone> <http://example.com/ns#is> <http://example.com/ns#Listed> .\n');
});

test('term types and datatypes: IRIs, blank nodes, natural literals, overrides and data errors', () => {
  const [step] = plan(`<#M> rr:logicalTable [ rr:tableName "t" ] ;
    rr:subjectMap [ rr:column "k" ; rr:termType rr:BlankNode ] ;
    rr:predicateObjectMap [ rr:predicate ex:home ; rr:objectMap [ rr:column "url" ; rr:termType rr:IRI ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:price ; rr:objectMap [ rr:column "price" ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:code ; rr:objectMap [ rr:column "price" ; rr:datatype ex:money ] ] ;
    rr:predicateObjectMap [ rr:predicateMap [ rr:template "http://example.com/p/{k}" ] ; rr:objectMap [ rr:template "http://example.com/at/{since}" ] ] .`);
  assert.equal(step.sql, 'SELECT t.k AS c0, t.url AS c1, t.price AS c2, t.since AS c3\nFROM t AS t');
  const kinds = ['string', 'string', 'decimal', 'timestamptz'];
  assert.equal(lines(step, ['a b', 'page', '80.2500', null], kinds), [
    `_:${blankLabel('a b')} <http://example.com/ns#home> <${BASE}page> .`,
    `_:${blankLabel('a b')} <http://example.com/ns#price> "80.25"^^<${XSD}decimal> .`,
    `_:${blankLabel('a b')} <http://example.com/ns#code> "80.25"^^<http://example.com/ns#money> .`,
  ].join('\n') + '\n');
  // 틀 안에서는 값의 자연 어휘 꼴을 IRI 안전하게 바꿔 넣는다.
  assert.match(lines(step, ['k1', null, null, '2026-12-23 01:02:03+00'], kinds), /<http:\/\/example\.com\/p\/k1> <http:\/\/example\.com\/at\/2026-12-23T01%3A02%3A03Z> \./);
  // 덮어쓴 데이터타입에 맞지 않는 값과, IRI가 될 수 없는 값은 data error다.
  const [typed] = plan('<#D> rr:logicalTable [ rr:tableName "t" ] ; rr:subject ex:s ; rr:predicateObjectMap [ rr:predicate ex:since ; rr:objectMap [ rr:column "since" ; rr:datatype xsd:date ] ] .');
  assert.equal(lines(typed, ['2026-12-23'], ['date']), `<http://example.com/ns#s> <http://example.com/ns#since> "2026-12-23"^^<${XSD}date> .\n`);
  assert.throws(() => typed.quads(['2026-12-23 01:02:03+00'], ['timestamptz']), (e) => e instanceof R2rmlDataError && /date/.test(e.message));
  assert.throws(() => step.quads(['k', 'not an iri', null, null], kinds), R2rmlDataError);
});

test('a referencing object map with join conditions becomes a join query; without them the parent subject is made from the same row', () => {
  const steps = plan(`<#Book> rr:logicalTable [ rr:tableName "book" ] ;
    rr:subjectMap [ rr:template "http://example.com/book/{id}" ; rr:graph ex:Books ] ;
    rr:predicateObjectMap [ rr:predicate ex:writtenBy ; rr:graph ex:Links ; rr:objectMap [ rr:parentTriplesMap <#Author> ; rr:joinCondition [ rr:child "author_id" ; rr:parent "id" ], [ rr:child "tenant" ; rr:parent "tenant" ] ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:sameRowAs ; rr:objectMap [ rr:parentTriplesMap <#BookAlias> ] ] .
    <#Author> rr:logicalTable [ rr:sqlQuery "SELECT * FROM author WHERE active" ] ; rr:subjectMap [ rr:template "http://example.com/author/{id}" ; rr:class ex:Author ; rr:graph ex:Authors ] .
    <#BookAlias> rr:logicalTable [ rr:tableName "book" ] ; rr:subjectMap [ rr:template "http://example.com/item/{isbn}" ] .`, { only: ['Book'] });
  assert.deepEqual(steps.map((s) => s.map), ['Book', 'Book']);
  assert.equal(steps[0].sql, 'SELECT t.id AS c0, t.isbn AS c1\nFROM book AS t');
  assert.equal(lines(steps[0], ['1', '978'], ['integer', 'string']), '<http://example.com/book/1> <http://example.com/ns#sameRowAs> <http://example.com/item/978> <http://example.com/ns#Books> .\n');
  assert.match(steps[1].sql, /^SELECT child\.id AS c0, parent\.id AS c1\nFROM book AS child,\n     \(\nSELECT \* FROM author WHERE active\n\) AS parent\nWHERE /);
  const where = steps[1].sql.split('\nWHERE ')[1].split(' AND ').sort();
  assert.deepEqual(where, ['child.author_id = parent.id', 'child.tenant = parent.tenant']);
  // 목적어는 부모의 주어다. 그래프는 자식의 것만 쓴다(부모의 그래프와 클래스는 따라오지 않는다).
  assert.equal(lines(steps[1], ['1', '9'], ['integer', 'integer']), [
    '<http://example.com/book/1> <http://example.com/ns#writtenBy> <http://example.com/author/9> <http://example.com/ns#Books> .',
    '<http://example.com/book/1> <http://example.com/ns#writtenBy> <http://example.com/author/9> <http://example.com/ns#Links> .',
  ].join('\n') + '\n');
});

test('limitRows caps each logical table, in a join on both sides; graphs: false plans as if the mapping had no graph maps', () => {
  const ttl = `<#Book> rr:logicalTable [ rr:tableName "book" ] ; rr:subjectMap [ rr:template "http://example.com/book/{id}" ; rr:class ex:Book ; rr:graph ex:G ; rr:graphMap [ rr:column "g" ; rr:termType rr:IRI ] ] ;
      rr:predicateObjectMap [ rr:predicate ex:by ; rr:graph ex:Links ; rr:objectMap [ rr:parentTriplesMap <#Author> ; rr:joinCondition [ rr:child "author_id" ; rr:parent "id" ] ] ] .
    <#Author> rr:logicalTable [ rr:sqlQuery "SELECT id FROM author" ] ; rr:subjectMap [ rr:template "http://example.com/author/{id}" ] .`;
  const [main, join, author] = plan(ttl, { limitRows: 100 });
  assert.equal(main.sql, 'SELECT t.id AS c0, t.g AS c1\nFROM (SELECT * FROM book LIMIT 100) AS t');
  assert.equal(join.sql, 'SELECT child.id AS c0, child.g AS c1, parent.id AS c2\nFROM (SELECT * FROM book LIMIT 100) AS child,\n     (SELECT * FROM (\nSELECT id FROM author\n) AS axioth_all LIMIT 100) AS parent\nWHERE child.author_id = parent.id');
  assert.equal(author.sql, 'SELECT t.id AS c0\nFROM (SELECT * FROM (\nSELECT id FROM author\n) AS axioth_all LIMIT 100) AS t');
  for (const bad of [0, -1, 1.5, '10']) assert.throws(() => plan(ttl, { limitRows: bad }), /limitRows/);
  // 그래프 맵이 셋(주어에 둘, 술어·목적어 맵에 하나): 쓰면 그래프마다 한 번씩, 안 쓰면 그래프 없이 한 번만. g 열은 읽지도 않는다.
  assert.equal(graphMapCount(readR2rml([{ path: 'm.ttl', text: P + ttl }])), 3);
  assert.equal(lines(main, ['1', 'http://e/g'], ['integer', 'string']).split('\n').filter(Boolean).length, 2);
  const [flat, flatJoin] = plan(ttl, { graphs: false });
  assert.equal(flat.sql, 'SELECT t.id AS c0\nFROM book AS t');
  assert.equal(lines(flat, ['1'], ['integer']), '<http://example.com/book/1> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.com/ns#Book> .\n');
  assert.equal(lines(flatJoin, ['1', '9'], ['integer', 'integer']), '<http://example.com/book/1> <http://example.com/ns#by> <http://example.com/author/9> .\n');
});

test('--only picks triples maps by name or IRI and names what exists when it finds none', () => {
  const ttl = '<#A> rr:logicalTable [ rr:tableName "a" ] ; rr:subjectMap [ rr:template "a/{id}" ] . <#B> rr:logicalTable [ rr:tableName "b" ] ; rr:subjectMap [ rr:template "b/{id}" ] .';
  assert.deepEqual(plan(ttl).map((s) => s.map), ['A', 'B']);
  assert.deepEqual(plan(ttl, { only: ['B'] }).map((s) => s.map), ['B']);
  assert.deepEqual(plan(ttl, { only: ['file:///m.ttl#A'] }).map((s) => s.map), ['A']);
  assert.throws(() => plan(ttl, { only: ['C'] }), /"C"이라는 TriplesMap이 없습니다. 있는 것: A, B/);
  assert.throws(() => planR2rml(readR2rml([{ path: 'm.ttl', text: P + ttl }]), {}), /기준 IRI/);
});

test('a date that is infinite or before the common era leaves out only its own literal, says why, and stays text where no datatype is meant', () => {
  const [step] = plan(`<#M> rr:logicalTable [ rr:tableName "m" ] ; rr:subjectMap [ rr:template "m/{id}/{v}" ; rr:class ex:M ] ;
    rr:predicateObjectMap [ rr:predicate ex:natural ; rr:objectMap [ rr:column "v" ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:dateTime ; rr:objectMap [ rr:column "v" ; rr:datatype xsd:dateTime ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:string ; rr:objectMap [ rr:column "v" ; rr:datatype xsd:string ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:text ; rr:objectMap [ rr:template "until {v}" ; rr:termType rr:Literal ] ] .`);
  const run = (v: string, kind: string, skip?: Skip) => step.quads(step.columns.map((c) => (c === 't.v' ? v : '1')), step.columns.map((c) => (c === 't.v' ? kind : 'integer')), skip);
  const own: Record<string, string> = { date: 'date', timestamp: 'dateTime', timestamptz: 'dateTime' };
  for (const [v, reason] of [['infinity', 'infinity'], ['-infinity', 'infinity'], ['0044-03-15 BC', 'bc'], ['0044-03-15 12:00:00 BC', 'bc'], ['0044-03-15 12:00:00+00 BC', 'bc']])
    for (const kind of Object.keys(own)) {
      const left: [string, string, string][] = [];
      const quads = run(v, kind, (column, datatype, why) => left.push([column, datatype.slice(XSD.length), why]));
      assert.equal(quads[0].s.value, 'http://example.com/base/m/1/' + encodeURIComponent(v));
      assert.deepEqual(quads.slice(1).map((q) => [q.p.value.split('#')[1], q.o.value]), [['string', v], ['text', `until ${v}`]]);
      assert.deepEqual(left, [['v', own[kind], reason], ['v', 'dateTime', reason]]);
      assert.throws(() => run(v, kind), R2rmlDataError, 'nobody to tell: not left out in silence');
    }
  // 다섯 자리 연도는 XSD의 값이다. 글자 열의 infinity는 날짜가 아니어서 전처럼 매핑의 잘못이다.
  assert.deepEqual(run('12345-01-01 00:00:00', 'timestamp', assert.fail).slice(1, 3).map((q) => q.o.value), ['12345-01-01T00:00:00', '12345-01-01T00:00:00']);
  assert.throws(() => run('infinity', 'string', assert.fail), R2rmlDataError);
});

test('a number that is not finite stays where the datatype has a word for it, and elsewhere only that value is left out and reported', () => {
  const [step] = plan(`<#M> rr:logicalTable [ rr:tableName "m" ] ; rr:subjectMap [ rr:template "m/{id}" ; rr:class ex:M ] ;
    rr:predicateObjectMap [ rr:predicate ex:natural ; rr:objectMap [ rr:column "v" ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:double ; rr:objectMap [ rr:column "v" ; rr:datatype xsd:double ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:float ; rr:objectMap [ rr:column "v" ; rr:datatype xsd:float ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:decimal ; rr:objectMap [ rr:column "v" ; rr:datatype xsd:decimal ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:int ; rr:objectMap [ rr:column "v" ; rr:datatype xsd:int ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:of ; rr:objectMap [ rr:template "{v}/{w}" ; rr:termType rr:Literal ; rr:datatype xsd:decimal ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:text ; rr:objectMap [ rr:template "v {v}" ; rr:termType rr:Literal ] ] .`);
  const run = (v: string, kind: string) => {
    const left: [string, string][] = [];
    const row: Record<string, string | null> = { 't.id': '1', 't.v': v, 't.w': null };
    const quads = step.quads(step.columns.map((c) => row[c]), step.columns.map((c) => (c === 't.v' ? kind : 'integer')), (column, datatype) => left.push([column, datatype.slice(XSD.length)]));
    return [quads.slice(1).map((q) => [q.p.value.split('#')[1], q.o.value, 'datatype' in q.o ? q.o.datatype?.slice(XSD.length) : undefined]), left];
  };
  for (const [given, said] of [['NaN', 'NaN'], ['Infinity', 'INF'], ['-Infinity', '-INF']]) {
    assert.deepEqual(run(given, 'double'), [[['natural', said, 'double'], ['double', said, 'double'], ['float', said, 'float'], ['text', `v ${said}`, undefined]], [['v', 'decimal'], ['v', 'int']]]);
    assert.deepEqual(run(given, 'decimal'), [[['double', said, 'double'], ['float', said, 'float'], ['text', `v ${said}`, undefined]], [['v', 'decimal'], ['v', 'decimal'], ['v', 'int']]]);
  }
  // 글로 온 'NaN'은 수가 아니다: 전처럼 매핑의 잘못으로 알린다. 알릴 곳을 주지 않은 쪽에는 조용히 빼지 않고 던진다.
  assert.throws(() => run('NaN', 'string'), R2rmlDataError);
  assert.throws(() => step.quads(step.columns.map((c) => (c === 't.w' ? null : c === 't.v' ? 'NaN' : '1')), step.columns.map((c) => (c === 't.v' ? 'decimal' : 'integer'))), /v.*NaN.*decimal/);
});

test('empty literal policy keeps composite subject and parent templates but never fills NULLs', () => {
  const [parent, child, join] = plan(`
    <#Item> rr:logicalTable [rr:tableName "item"];
      rr:subjectMap [rr:template "item/{id}-{edition}"; rr:class ex:Item];
      rr:predicateObjectMap [rr:predicate ex:edition; rr:objectMap [rr:column "edition"; rr:datatype xsd:integer]];
      rr:predicateObjectMap [rr:predicate ex:owner; rr:objectMap [rr:template "owner/{id}"]].
    <#Log> rr:logicalTable [rr:tableName "log"];
      rr:subjectMap [rr:template "log/{id}"; rr:class ex:Log];
      rr:predicateObjectMap [rr:predicate ex:item; rr:objectMap [rr:parentTriplesMap <#Item>;
        rr:joinCondition [rr:child "item_id"; rr:parent "id"]]].`);
  const skipped: unknown[] = [];
  const kinds = ['string', 'string'];
  const facts = parent.quads(['7', ''], kinds, (...args) => skipped.push(args), true);
  assert.deepEqual(skipped, [['edition', XSD + 'integer', 'empty']]);
  assert.deepEqual(facts.map(q => q.s.value), [BASE + 'item/7-', BASE + 'item/7-']);
  assert.equal(facts[1].o.value, BASE + 'owner/7');
  assert.deepEqual(parent.quads(['7', null], kinds, undefined, true), []);
  assert.deepEqual(parent.quads(['', ''], kinds, undefined, true), []);
  assert.deepEqual(child.quads([''], kinds, undefined, true), []);
  assert.deepEqual(join.quads(['9', '7', ''], [...kinds, 'string'], undefined, true)[0].o, facts[0].s);
  assert.throws(() => parent.quads(['7', ''], kinds), R2rmlDataError);
});
