// 읽기 전용 SPARQL 검사. 첫 테스트는 Axioth Workspace의 tests/ask.test.js에서 옮겨 왔다(checkQuery를 보는 테스트 하나).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SPARQL, bare, checkQuery, queryForm } from '@axioth/core/sparql-read';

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
