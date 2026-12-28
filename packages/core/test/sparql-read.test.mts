// 읽기 전용 SPARQL 검사. 첫 테스트는 Axioth Workspace의 tests/ask.test.js에서 옮겨 왔다(checkQuery를 보는 테스트 하나).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SPARQL, bare, cappedSelect, checkQuery, queryForm } from '@axioth/core/sparql-read';

test('only one read-only SELECT over the loaded project is accepted', () => {
  assert.equal(checkQuery('PREFIX km: <https://x/#> SELECT ?s WHERE { ?s ?p ?o }'), null);
  assert.equal(checkQuery('# INSERT here is a comment\nSELECT ?s WHERE { ?s ?p "DELETE this" ; <http://x/add#DROP> ?add ; km:create ?from }'), null);
  assert.equal(checkQuery('INSERT DATA { <a:b> <a:c> <a:d> }'), 'update');
  assert.equal(checkQuery('SELECT ?s WHERE { ?s ?p ?o } ; DROP ALL'), 'update');
  assert.equal(checkQuery('DELETE WHERE { ?s ?p ?o }'), 'update');
  assert.equal(checkQuery('SELECT ?s WHERE { SERVICE <https://evil.example/sparql> { ?s ?p ?o } }'), 'external');
  assert.equal(checkQuery('SELECT ?s FROM <https://other.example/project> WHERE { ?s ?p ?o }'), 'external');
  assert.equal(checkQuery('ASK { ?s ?p ?o }'), 'notSelect');
  assert.equal(checkQuery('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'), 'notSelect');
  assert.equal(checkQuery('hello'), 'notQuery');
  assert.equal(checkQuery(''), 'empty');
  assert.equal(checkQuery('SELECT ?s WHERE { ?s ?p ?o } #' + 'x'.repeat(MAX_SPARQL)), 'tooLong');
});

test('the accepted forms and the length can be widened, the refusals cannot', () => {
  const all = { forms: ['SELECT', 'ASK', 'CONSTRUCT', 'DESCRIBE'], maxLength: 100_000 };
  for (const q of ['ASK { ?s ?p ?o }', 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', 'DESCRIBE <http://x/a>', 'BASE <http://x/> PREFIX : <http://x/#> select * { ?s :p ?o }', 'SELECT ?s WHERE { ?s ?p ?o } #' + 'x'.repeat(MAX_SPARQL)]) assert.equal(checkQuery(q, all), null, q);
  assert.equal(checkQuery('ASK { ?s ?p ?o }', { allowAsk: true }), null);
  const refused = [
    ['INSERT DATA { <a:b> <a:c> <a:d> }', 'update'], ['PREFIX : <http://x/> DELETE { ?s ?p ?o } WHERE { ?s ?p ?o }', 'update'], ['WITH <urn:g> DELETE { ?s ?p ?o } WHERE { ?s ?p ?o }', 'update'],
    ['LOAD <http://x/data.ttl>', 'update'], ['CLEAR ALL', 'update'], ['DROP GRAPH <urn:g>', 'update'], ['CREATE GRAPH <urn:g>', 'update'], ['COPY <urn:a> TO <urn:b>', 'update'], ['MOVE DEFAULT TO <urn:b>', 'update'], ['ADD <urn:a> TO <urn:b>', 'update'],
    ['SELECT * { ?s ?p ?o } ; INSERT DATA { <a:b> <a:c> <a:d> }', 'update'], ['select * { ?s ?p ?o }\n;\ninsert data { <a:b> <a:c> <a:d> }', 'update'],
    ['SELECT * { SERVICE SILENT <http://x/sparql> { ?s ?p ?o } }', 'external'], ['SELECT * FROM NAMED <urn:g> { GRAPH ?g { ?s ?p ?o } }', 'external'], ['CONSTRUCT { ?s ?p ?o } FROM <urn:g> WHERE { ?s ?p ?o }', 'external'],
    ['EXPLAIN SELECT * { ?s ?p ?o }', 'notQuery'], ['', 'empty'], ['   ', 'empty'],
  ];
  for (const [q, code] of refused) assert.equal(checkQuery(q, all), code, q);
  assert.equal(checkQuery('SELECT * { ?s ?p ?o }' + ' '.repeat(100_000), all), 'tooLong');
});

test('keywords inside comments, strings, IRIs, variables and prefixed names are not keywords', () => {
  assert.equal(bare('SELECT ?x WHERE { ?x <http://x/DROP#a> "INSERT" } # DELETE'), 'SELECT  _  WHERE {  _  <> "" }  ');
  for (const q of ["SELECT ?insert WHERE { ?insert <urn:delete> 'drop' ; ex:load \"\"\"clear\nall\"\"\" }", 'SELECT ?s WHERE { ?s rdfs:label "a # b ; DROP ALL" }', 'SELECT ?s WHERE { ?s <http://x/a#b> ?from }']) assert.equal(checkQuery(q), null, q);
  assert.equal(queryForm('PREFIX : <http://x/> ask { ?s ?p ?o }'), 'ASK');
  assert.equal(queryForm('# SELECT\nDESCRIBE <urn:a>'), 'DESCRIBE');
  assert.equal(queryForm('INSERT DATA { <a:b> <a:c> <a:d> }'), null);
});

test('what slipped past the text check in review is refused: keywords hidden between comparison operators, glued to a name, or spelled with escapes', () => {
  const wide = { forms: ['SELECT', 'ASK', 'CONSTRUCT', 'DESCRIBE'], maxLength: 100_000 };
  // 비교 연산자 <와 > 사이의 글은 IRI가 아니다. 그 안의 낱말이 지워지면 안 된다.
  assert.equal(checkQuery('PREFIX :<http://127.0.0.1:18999/> SELECT * WHERE { ?a ?b ?c FILTER(1<2)SERVICE:s{?s?p?o}FILTER(2>1) } LIMIT 3', wide), 'external');
  assert.equal(checkQuery('SELECT * WHERE { ?a ?b ?c FILTER(1<2)SERVICE<http://x/>{?s?p?o}FILTER(2>1) }', wide), 'external');
  assert.equal(bare('FILTER(1<2)SERVICE:s{?s?p?o}FILTER(2>1)').includes('SERVICE'), true);
  // 낱말 바로 뒤에 접두어 없는 이름을 붙여 쓴 것: 문법대로면 접두어 이름이지만 낱말과 이름으로 끊어 읽는 엔진이 있다.
  assert.equal(checkQuery('PREFIX :<urn:axioth:load:> SELECT(1<2 AS?b)FROM:nope{?s?p?o FILTER(2>1)}', wide), 'external');
  assert.equal(checkQuery('PREFIX : <http://e/> SELECT * WHERE { ?s ?p ?o } ; DELETE:x', wide), 'update');
  assert.equal(checkQuery('PREFIX : <http://e/> INSERT:x { ?s ?p ?o }', wide), 'update');
  // 그 대가: 낱말과 같은 이름의 접두어는 쓸 수 없다. 그 밖의 접두어와, 이름 쪽에 낱말이 오는 것은 그대로 된다.
  assert.equal(checkQuery('PREFIX from: <http://e/> SELECT * WHERE { ?s from:p ?o }', wide), 'external');
  assert.equal(checkQuery('PREFIX km: <http://e/> SELECT ?from WHERE { ?from km:add km:service ; km:from ?with }', wide), null);
  // 코드포인트 이스케이프로 적은 낱말: 그것을 먼저 푸는 엔진에서는 낱말이 된다.
  assert.equal(checkQuery('SELECT * WHERE { S\\u0045RVICE <http://x/> { ?s ?p ?o } }', wide), 'external');
  assert.equal(checkQuery('SELECT * FR\\U0000004FM <urn:x> WHERE { ?s ?p ?o }', wide), 'external');
  assert.equal(checkQuery('\\u0044ROP ALL', wide), 'update');
  assert.equal(checkQuery('SELECT * WHERE { ?s ?p "caf\\u00e9" }', wide), null);
  // 이름 안의 역슬래시 글자(ex:a\\#): 그 #은 주석의 시작이 아니다. 주석으로 보고 줄 끝까지 지우면 뒤의 SERVICE가 숨는다(재검토에서 통과했던 꼴).
  assert.equal(checkQuery('PREFIX ex:<http://e/> SELECT * { BIND(ex:a\\# AS ?z) SERVICE <http://127.0.0.1:18999/s> { ?a ?b ?c }\n}', wide), 'external');
  assert.equal(checkQuery('PREFIX ex:<http://e/> SELECT * FROM <urn:x> { ?s ex:a\\#b ?o }', wide), 'external');
  assert.equal(checkQuery('PREFIX ex:<http://e/> SELECT * { ?s ex:a\\# ?o } ; DROP ALL', wide), 'update');
  assert.equal(bare('ex:a\\# SERVICE').includes('SERVICE'), true);
  // 진짜 주석과 문자열 안의 역슬래시는 그대로다.
  assert.equal(checkQuery('PREFIX ex:<http://e/> SELECT * { ?s ex:a\\#b ?o } # SERVICE in a comment', wide), null);
  assert.equal(checkQuery('SELECT * { ?s ?p "a\\"b # not a comment" } # FROM here', wide), null);
  // 비교 연산자와 진짜 IRI는 그대로 읽힌다.
  for (const ok of ['SELECT ?s WHERE { ?s <http://e/p> ?o FILTER(?o < 3 && ?o > 1) }', 'SELECT ?s WHERE { ?s ?p ?o FILTER(1<2 && 2>1) }', 'SELECT ?s WHERE { ?s <http://e/from#service> <urn:x:insert> }', 'ASK { <http://e/a> <http://e/b> "x<y>z" }'])
    assert.equal(checkQuery(ok, wide), null, ok);
  // 글이 아닌 것은 질의가 아니다(글로 바꿔 읽지 않는다).
  for (const notText of [['SELECT * WHERE { ?s ?p ?o }'], { toString: () => 'SELECT * WHERE { ?s ?p ?o }' }, 5]) assert.equal(checkQuery(notText, wide), 'notQuery');
  assert.equal(checkQuery(undefined, wide), 'empty');
});

test('a SELECT is wrapped so the engine can stop at the row limit; the prologue stays outside and other forms are left alone', () => {
  assert.equal(cappedSelect('SELECT ?s WHERE { ?s ?p ?o }', 11), 'SELECT * WHERE { {\nSELECT ?s WHERE { ?s ?p ?o }\n} } LIMIT 11');
  assert.equal(cappedSelect('# c\nPREFIX e: <http://e/> # x\nBASE <http://b/>\nselect ?p ?s { ?s ?p ?o } # tail', 3, ['p', 's']),
    '# c\nPREFIX e: <http://e/> # x\nBASE <http://b/>\nSELECT ?p ?s WHERE { {\nselect ?p ?s { ?s ?p ?o } # tail\n} } LIMIT 3');
  for (const other of ['ASK { ?s ?p ?o }', 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', 'DESCRIBE <http://e/a>', 'hello', '']) assert.equal(cappedSelect(other, 5), null, other);
  assert.equal(cappedSelect('SELECT ?s WHERE { ?s ?p ?o }', 5, ['s } } #']), null);
});
