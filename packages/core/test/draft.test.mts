// DDL 파서와 초안 생성기가 Node에서 원본 그대로 불리고, 예시 스키마로 온톨로지와 R2RML 초안을 내는지 본다.
// (화면 쪽 동작은 사이트의 "데이터로 온톨로지 만들기"가 같은 함수로 확인한다.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDdl } from '@axioth/core/ddl';
import { SAMPLE_DDL, buildDraft, draftTests, ontologyTurtle, r2rmlTurtle, sampleTriples } from '@axioth/core/draft';
import { kindOf } from '@axioth/core/file-kinds';

test('parseDdl reads tables, keys and comments', () => {
  const schema = parseDdl(`
    CREATE TABLE author (id INT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE book (id INT PRIMARY KEY, title TEXT NOT NULL, author_id INT REFERENCES author(id));
    COMMENT ON TABLE book IS 'A book in the library';
    INSERT INTO author (id, name) VALUES (1, 'Kim');
  `);
  assert.deepEqual(schema.tables.map((t) => t.name), ['author', 'book']);
  const book = schema.tables[1];
  assert.deepEqual(book.pk, ['id']);
  assert.deepEqual(book.fks, [{ columns: ['author_id'], table: 'author', refColumns: ['id'] }]);
  assert.equal(book.comment, 'A book in the library');
  assert.deepEqual(schema.tables[0].rows, [{ id: 1, name: 'Kim' }]);
});

test('the sample schemas become an ontology draft and an R2RML mapping that the file filter recognises', () => {
  for (const name of Object.keys(SAMPLE_DDL)) {
    const schema = parseDdl(SAMPLE_DDL[name]);
    assert.ok(schema.tables.length > 1, name);
    const draft = buildDraft(schema, 'https://example.org/' + name + '#');
    assert.ok(draft.classes.length && draft.props.length, name);
    assert.match(ontologyTurtle(draft, name, '2026-12-23'), /owl:Class/);
    const mapping = r2rmlTurtle(draft);
    assert.equal(kindOf('mappings/' + name + '.ttl', mapping), 'mapping');
    assert.ok(sampleTriples(draft).length > 0, name);
    assert.ok(draftTests(draft).every((t) => /^(PREFIX|SELECT|ASK)/m.test(t.sparql)), name);
  }
});
