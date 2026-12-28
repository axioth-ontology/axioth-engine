// 디스크 저장소에 넘길 글을 다시 쓰는 일(native-query.mjs)이 뜻을 바꾸지 않는가: 원래 글과 다시 쓴 글을 둘 다 내장 엔진에 물어 견준다.
// 네이티브 엔진이 없어도 돈다. 진짜 엔진과 견주는 것은 native-store.test.mjs다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import oxigraph from 'oxigraph';
import sparqljs from 'sparqljs';
import { DATA, MODEL, QUERIES, REWRITTEN } from './helpers/queries.mjs';
import { PREFIXES } from './helpers/loads.mjs';
import { Unreadable, rewriteQuery } from '../src/store/native-query.mjs';

const G = 'urn:axioth:test:g';
const store = new oxigraph.Store();
store.load(PREFIXES + MODEL + DATA, { format: 'text/turtle', to_graph_name: oxigraph.namedNode(G) });
/** 답을 견줄 수 있는 글로: 열의 이름과 차례, 행(차례는 빼고). */
const answer = (sparql: string, union: boolean) => {
  const r = store.query(sparql, { use_default_graph_as_union: union, results_format: /(^|>|\n)\s*(CONSTRUCT|DESCRIBE)\b/.test(sparql) ? 'nt' : 'json' });
  assert.ok(typeof r === 'string');
  if (!r.startsWith('{')) return r.split('\n').sort().join('\n');
  const { head, boolean, results } = JSON.parse(r);
  return JSON.stringify([head.vars, boolean, results?.bindings.map((row: object) => JSON.stringify(Object.entries(row).sort())).sort()]);
};
const same = (sparql: string) => {
  const written = rewriteQuery(sparql, { graphs: [G] });
  assert.equal(answer(written, false), answer(sparql, true), `${sparql}\n→\n${written}`);
};
/** 여럿을 다 돌리고, 틀린 것의 수와 처음 몇 개를 말한다. */
const all = (queries: readonly string[]) => {
  const wrong = [];
  for (const q of queries) try { same(q); } catch (e) { wrong.push(`${q}\n    ${String(e instanceof Error ? e.message : e).split('\n')[0]}`); }
  assert.equal(wrong.length, 0, `${queries.length}개 가운데 ${wrong.length}개가 다릅니다:\n${wrong.slice(0, 8).join('\n')}`);
};

for (const [name, queries] of Object.entries(REWRITTEN)) test(`rewriting keeps the answer: ${name}`, () => all(queries));
test('rewriting keeps the answer: every form of query', () => all(QUERIES));

const ROWS = 'VALUES (?a ?b ?p ?q) { (5 100 true false) (100 5 false true) (0 -1 false false) (1 1 true true) (2.5 "x" UNDEF true) (7 0 true UNDEF) }';
const BINARY = ['||', '&&', '=', '!=', '<', '>=', '+', '-', '*', '/'], UNARY = ['!', '-', '+'];
/** 한 자리에 다른 식이 들어갈 수 있는 모든 꼴. */
const SLOTS = [
  ...BINARY.flatMap((op) => [(x: string) => `${x} ${op} ?a`, (x: string) => `?q ${op} ${x}`]), ...UNARY.map((op) => (x: string) => `${op} ${x}`),
  ...['IN', 'NOT IN'].flatMap((op) => [(x: string) => `${x} ${op} (false, 5)`, (x: string) => `?p ${op} (${x}, ?q)`]),
  (x: string) => `IF(${x}, ?a, ?b)`, (x: string) => `COALESCE(${x}, ?b)`, (x: string) => `xsd:string(${x})`,
];
const LEAVES = [...BINARY.map((op) => `?p ${op} ?b`), ...BINARY.map((op) => `?a ${op} 5`), '! ?p', '- ?a', '+ ?b', '?p IN (true)', '?a NOT IN (5, ?b)', 'BOUND(?p)', 'EXISTS { ?x ?y ?a }', '-5', '1e-3'];
const XSD = 'PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> ';

test('rewriting keeps the answer: every operator inside every operator, two and three deep', () => {
  const within = (list: string[]) => list.flatMap((x: string) => SLOTS.map((f) => f(`(${x})`)));
  // 세 겹의 맨 안은 종류마다 하나씩이면 된다.
  const expressions = [...within(LEAVES), ...within(within(['?p || ?b', '?p && ?b', '?a < 5', '?a - 5', '?a * 5', '! ?p', '- ?a', '?p IN (true)']))];
  assert.ok(expressions.length > 8000, String(expressions.length));
  const queries = [];
  for (let i = 0; i < expressions.length; i += 60) queries.push(`${XSD}SELECT ${expressions.slice(i, i + 60).map((x, n) => `(${x} AS ?x${n})`).join(' ')} WHERE { ${ROWS} }`);
  all(queries);
});

test('rewriting keeps the answer: operators in a row without parentheses, read by their precedence', () => {
  const ops = [...BINARY, 'IN', 'NOT IN'], queries = [];
  const term = (op: string, name: string) => (op.endsWith('IN') ? `(${name}, true)` : name);
  for (const a of ops) for (const b of ops) for (const c of ops) for (const u of ['', '! ', '- ']) queries.push(`SELECT (${u}?a ${a} ${term(a, '?b')} ${b} ${term(b, '?p')} ${c} ${term(c, '?q')} AS ?x) WHERE { ${ROWS} }`);
  // 문법에 맞지 않는 줄(비교를 잇단 것)은 내장 엔진이 거절한다. 그런 것은 다시 쓴 글도 답하지 않아야 한다.
  const valid = [], invalid = [];
  for (const q of queries) { try { store.query(q); valid.push(q); } catch { invalid.push(q); } }
  assert.ok(valid.length > 1000 && invalid.length > 500, `${valid.length} ${invalid.length}`);
  all(valid);
  for (const q of invalid) assert.throws(() => rewriteQuery(q, { graphs: [G] }), Unreadable, q);
});

test('relative IRIs are resolved as RFC 3986 says, against every kind of base', () => {
  const bases = ['http://a/b/c/d;p?q', 'http://e', 'http://e/', 'http://e/x/y', 'http://e/x/y/', 'http://e/x?q=/a/b', 'http://e?q', 'http://e/x#f/g', 'http://e/a/../b/./c', 'urn:x:y', 'mailto:a@b', 'file:///a/b', 'http://e/한글/길', 'HTTP://E:80/a//b'];
  const refs = ['', 'g', './g', 'g/', '/g', '//g', '//g/h/../i', '?y', 'g?y', '#s', 'g#s', 'g?y#s', ';x', 'g;x?y#s', '.', './', '..', '../', '../g', '../..', '../../', '../../g', '../../../g', '../../../../g', '/./g', '/../g', 'g.', '.g', 'g..', '..g', './../g', './g/.', 'g/./h', 'g/../h', 'g;x=1/./y', 'g;x=1/../y', 'g?y/./x', 'g?y/../x', 'g#s/../x', 'http:g', 'http://f/a/../b', 'g//h', '//', '///g', '한글', '?', '#', '..//g'];
  const queries = [];
  for (const base of bases) for (const ref of refs) queries.push(`BASE <${base}> SELECT (STR(<${ref}>) AS ?x) (STR(IRI("${ref}")) AS ?y) WHERE {}`, `BASE <${base}> PREFIX p: <${ref}> SELECT (STR(p:z) AS ?x) WHERE {}`);
  // 기준이 기준으로 풀리는 것, 접두어가 그때의 기준으로 풀리는 것.
  queries.push('BASE <http://e/x/> BASE <../y/> PREFIX p: <z/> BASE <http://f/> SELECT (STR(p:a) AS ?x) (STR(<b>) AS ?y) WHERE {}');
  const valid = queries.filter((q: string) => { try { store.query(q); return true; } catch { assert.throws(() => rewriteQuery(q, { graphs: [G] }), q); return false; } });
  assert.ok(valid.length > 1200, String(valid.length));
  // 호스트가 없는 기준에서 뿌리 위로 올라가는 것만은 표준과 내장 엔진이 달리 푼다. 답하지 않는다.
  const above = valid.filter((q) => /^BASE <(urn|mailto):.*<\/\.\.\/g>/.test(q));
  assert.equal(above.length, 4);
  for (const q of above) assert.throws(() => rewriteQuery(q, { graphs: [G] }), Unreadable);
  all(valid.filter((q) => !above.includes(q)));
  assert.throws(() => rewriteQuery('SELECT * WHERE { ?s <p> ?o }', { graphs: [G] }), Unreadable);
});

test('a text that would not read back as the same query is refused, not sent', (t) => {
  // 만드는 쪽에 우리가 모르는 잘못이 더 있다고 치자.
  const { Generator } = sparqljs;
  t.after(() => { Object.assign(sparqljs, { Generator }); });
  const spoil = (change: (text: string) => string) => {
    Object.assign(sparqljs, { Generator: new Proxy(Generator, {
      construct(target, args: ConstructorParameters<typeof Generator>) {
        const g = new target(...args);
        return { ...g, stringify: (tree: Parameters<typeof g.stringify>[0]) => change(g.stringify(tree)) };
      },
    }) });
  };
  const q = 'SELECT ?s WHERE { ?s ?p ?o FILTER((?o + 1) * 2 > 5 && ?o != "a  b") }';
  spoil((x: string) => x);
  rewriteQuery(q, { graphs: [G] });
  for (const change of [(x: string) => x.replace('(?o + "1"', '?o + ("1"').replace('?o + 1', '?o - 1'), (x: string) => x.replace('a  b', 'a b'), (x: string) => x.replace('SELECT', 'SELECT DISTINCT'), (x: string) => x.replace(/FILTER.*/, '')]) {
    spoil(change);
    assert.throws(() => rewriteQuery(q, { graphs: [G] }), Unreadable);
  }
});

test('what the built-in store refuses is refused, and nesting too deep is refused at once', () => {
  for (const q of ['SELECT * WHERE { VALUES (?x ?x) { (1 2) } }', 'SELECT (TRUE AS ?x) WHERE {}', 'SELECT * WHERE { ?s A ?o }']) { assert.throws(() => store.query(q)); assert.throws(() => rewriteQuery(q, { graphs: [G] }), Unreadable, q); }
  same(`SELECT (${'('.repeat(400)}1${')'.repeat(400)} AS ?x) WHERE {}`);
  const started = performance.now();
  for (const [a, b] of ['()', '{}']) assert.throws(() => rewriteQuery(a === '(' ? `ASK { FILTER${a.repeat(20_000)}1${b.repeat(20_000)} }` : `ASK ${a.repeat(20_000)}${b.repeat(20_000)}`, { graphs: [G] }), /겹/);
  assert.ok(performance.now() - started < 1000);
});

test('a comparison written without a space, which reads as an IRI, is refused with what to do about it', () => {
  const said = (q: string) => { try { rewriteQuery(q, { graphs: [G] }); return null; } catch (e) { assert.ok(e instanceof Unreadable, String(e)); return e.message; } };
  const ask = (x: string) => `SELECT * WHERE { ?s ?q ?p ${x} }`;
  for (const x of ['FILTER(?p<100&&?p>1)', 'FILTER(?p<?q&&?q>1)', 'FILTER(IF(?p<?q,?q>1,false))', 'FILTER(?p<-5&&?p>-9)', 'FILTER(?p<=100&&?p>1)', 'FILTER(IF(?p<=?q,?q>1,false))'])
    for (const base of ['', 'BASE <http://e/x/> ']) assert.match(said(base + ask(x)) ?? '', /`<` 뒤에 빈칸을 넣으세요/, base + x);
  // 빈칸이 있거나 IRI로 읽히지 않는 꼴은 그대로 답한다.
  for (const x of ['FILTER(?p < 100&&?p>1)', 'FILTER(?p<= 100&&?p>1)', 'FILTER(?p<=100)', 'FILTER(?p>1&&?p<100)', 'FILTER(?p<100||?p>1)']) same(ask(x));
  // 비교가 아닌 상대 IRI와 다른 문법 오류에는 붙이지 않는다.
  for (const q of ['SELECT * WHERE { ?s <p> ?o }', 'BASE <http://e/> SELECT * WHERE { ?s <p?a=1&b=2> ?o ']) { const message = said(q); assert.ok(typeof message === 'string'); assert.doesNotMatch(message, /빈칸/); }
});
