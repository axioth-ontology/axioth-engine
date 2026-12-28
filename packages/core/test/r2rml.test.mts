// R2RML 매핑과 코드 표를 화면에 보이려고 읽는 함수들. Axioth Workspace의 tests/r2rml.test.js에서 이 파일의 테스트를 옮겨 왔다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readCodes, readMapping, readSources, sourceOf, tablesOf } from '@axioth/core/r2rml';

const P = '@prefix rr: <http://www.w3.org/ns/r2rml#> .\n@prefix km: <https://example.org/music/> .\n';

test('source of a mapping file is its folder under mappings/', () => {
  assert.equal(sourceOf('backend/mappings/acme/acme.r2rml.ttl'), 'acme');
  assert.equal(sourceOf('mappings/partner_a/x.ttl'), 'partner_a');
  assert.equal(sourceOf('maps/shop.r2rml.ttl'), 'shop');
});

test('tables read by SQL skip IS DISTINCT FROM', () => {
  assert.deepEqual(tablesOf('SELECT * FROM a JOIN b ON a.x IS DISTINCT FROM b.y LEFT JOIN s.c ON 1=1'), ['a', 'b', 's.c']);
});

test('TriplesMap: SQL dedented, subject, predicate and object maps, parents', () => {
  const [m, n] = readMapping(
    P +
      '<#A> a rr:TriplesMap ;\n  rr:logicalTable [ rr:sqlQuery """\n        SELECT id,\n          name FROM album\n    """ ] ;\n' +
      '  rr:subjectMap [ rr:template "x/{id}" ; rr:class km:Release ] ;\n' +
      '  rr:predicateObjectMap [ rr:predicate km:name ; rr:objectMap [ rr:column "name" ; rr:language "ko" ] ] ;\n' +
      '  rr:predicateObjectMap [ rr:predicateMap [ rr:column "role" ] ; rr:object km:X ] .\n' +
      '<#B> a rr:TriplesMap ; rr:logicalTable [ rr:tableName "\\"track\\"" ] ;\n' +
      '  rr:predicateObjectMap [ rr:predicate km:on ; rr:objectMap [ rr:parentTriplesMap <#A> ; rr:joinCondition [ rr:child "a" ; rr:parent "id" ] ] ] .\n',
    'mappings/s/s.r2rml.ttl',
  );
  assert.equal(m.name, 'A');
  assert.equal(m.line, 3);
  assert.equal(m.sql, 'SELECT id,\n  name FROM album');
  assert.deepEqual(m.tables, ['album']);
  assert.ok(m.subject);
  assert.equal(m.subject.kind, 'template');
  assert.deepEqual(m.subject.classes, ['https://example.org/music/Release']);
  const label = m.poms[0].objects[0];
  assert.ok(label && 'language' in label);
  assert.equal(label.language, 'ko');
  assert.equal(m.poms[1].predicates[0]?.kind, 'column');
  const object = m.poms[1].objects[0];
  assert.ok(object && 'iri' in object);
  assert.equal(object.iri, true);
  assert.deepEqual(n.tables, ['track']);
  assert.deepEqual(n.poms[0].objects[0], { kind: 'parent', value: 'A', joins: [{ child: 'a', parent: 'id' }] });
});

test('code tables: column, default, exact and close matches, unmatched codes', () => {
  const [c] = readCodes(
    '@prefix skos: <http://www.w3.org/2004/02/skos/core#> .\n@prefix kmap: <https://example.org/music/mapping#> .\n@prefix km: <https://example.org/music/> .\n' +
      '<#t> a skos:ConceptScheme ; skos:prefLabel "Types"@en, "유형"@ko ; kmap:sourceColumn "Party.tp" ; kmap:default km:Org .\n' +
      '<#a> a skos:Concept ; skos:inScheme <#t> ; skos:notation "A" ; skos:exactMatch km:Label .\n' +
      '<#b> a skos:Concept ; skos:inScheme <#t> ; skos:notation "B" ; skos:closeMatch km:Company .\n' +
      '<#c> a skos:Concept ; skos:inScheme <#t> ; skos:notation "C" .\n',
    'mappings/s/s.codes.ttl',
  );
  assert.equal(c.label, '유형');
  assert.equal(c.table, 'party');
  assert.equal(c.fallback, 'https://example.org/music/Org');
  assert.deepEqual(
    c.concepts.map((k) => [k.notation, k.exact.length, k.close.length, k.line]),
    [['A', 1, 0, 5], ['B', 0, 1, 6], ['C', 0, 0, 7]],
  );
});

test('sources group files by folder and keep parse errors', () => {
  const s = readSources([
    { path: 'mappings/b/x.ttl', kind: 'mapping', text: P + '<#M> a rr:TriplesMap .\n' },
    { path: 'mappings/a/x.ttl', kind: 'mapping', text: 'not turtle {' },
    { path: 'ontology/o.ttl', kind: 'ontology', text: '' },
  ]);
  assert.deepEqual(s.map((g) => [g.source, g.maps.length, g.errors.length]), [['a', 0, 1], ['b', 1, 0]]);
});

test('a TriplesMap is read with its tables, subject and line whether or not the file calls it one', () => {
  const body = (type: string) => P + `<#A>${type} rr:logicalTable [ rr:sqlQuery "SELECT * FROM album JOIN artist ON true" ] ;\n  rr:subjectMap [ rr:template "x/{id}" ; rr:class km:Release ] ;\n  rr:predicateObjectMap [ rr:predicate km:by ; rr:objectMap [ rr:parentTriplesMap <#B> ] ] .\n<#B>${type} rr:logicalTable [ rr:tableName "Track" ] ; rr:subject km:One .\n`;
  const typed = readMapping(body(' a rr:TriplesMap ;'), 'mappings/s/s.ttl'), untyped = readMapping(body(''), 'mappings/s/s.ttl');
  assert.deepEqual(untyped, typed);
  assert.deepEqual(untyped.map((m) => [m.name, m.line, m.tables]), [['A', 3, ['album', 'artist']], ['B', 6, ['track']]]);
  assert.deepEqual(untyped[1].subject, { kind: 'constant', value: 'https://example.org/music/One', iri: true, classes: [] });
  // 섞여 있어도 하나를 두 번 세지 않고, 용어 맵이나 목적어 맵을 TriplesMap으로 보지 않는다.
  assert.equal(readMapping(body('') + '<#A> a rr:TriplesMap .\n', 'mappings/s/s.ttl').length, 2);
  assert.deepEqual(readMapping(P + 'rr:logicalTable a km:Term . km:A km:p "rr:logicalTable" .\n', 'o.ttl'), []);
});
