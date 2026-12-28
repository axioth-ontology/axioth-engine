// 내용 해시: 다시 만든 온톨로지는 같다고 하고, 내용이 달라진 것은 다르다고 한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseDdl } from '../src/ddl.ts';
import { buildDraft, ontologyTurtle } from '../src/draft.ts';
import { CONTENT_RULE, contentHash, contentText } from '../src/content-hash.mjs';

const draft = (ddl: string) => buildDraft(parseDdl(ddl), 'https://example.org/shop#');
const DDL = 'CREATE TABLE customer (id integer PRIMARY KEY, name text NOT NULL); CREATE TABLE orders (id integer PRIMARY KEY, customer_id integer REFERENCES customer (id));';

test('an ontology generated again on another day has the same content hash, and a changed schema has another', async () => {
  const monday = ontologyTurtle(draft(DDL), 'Shop', '2026-12-21'), friday = ontologyTurtle(draft(DDL), 'Shop', '2026-12-25');
  assert.notEqual(monday, friday);
  assert.equal(await contentHash(monday), await contentHash(friday));
  assert.match(contentText(monday), /^ {2}dcterms:created ""\^\^xsd:date ;$/m);
  assert.notEqual(await contentHash(monday), await contentHash(ontologyTurtle(draft(DDL.replace('name text NOT NULL', 'tier text')), 'Shop', '2026-12-21')));
});

test('the rule: BOM, CRLF and the creation date of the ontology header are dropped, and nothing else', async () => {
  assert.equal(CONTENT_RULE, 'axioth-content/1');
  // 문서에 적은 규칙대로 따로 계산한 값과 같다.
  const head = (date: string) => `<http://e/o> a owl:Ontology ;\n  rdfs:label "O"@en ;\n  dcterms:created ${date}^^xsd:date ;\n  rdfs:comment "c"@en .\n`;
  const sha = createHash('sha256').update(head('""')).digest('hex');
  assert.equal(await contentHash(head('"2026-12-24"')), `axioth-content/1:${sha}`);
  assert.equal(await contentHash('\uFEFF' + head('"2027-01-01"').replaceAll('\n', '\r\n')), `axioth-content/1:${sha}`);
  assert.equal(contentText('<http://e/o> a owl:Ontology ;\n  dcterms:created "2026-12-24"^^xsd:date .\n'), '<http://e/o> a owl:Ontology ;\n  dcterms:created ""^^xsd:date .\n');
  // 다른 대상의 만든 날짜, 다른 속성의 날짜, 주석과 빈칸은 그대로 센다.
  for (const text of [':doc1 a :Report ;\n  dcterms:created "2026-12-24"^^xsd:date .\n', '<http://e/o> a owl:Ontology ;\n  dcterms:modified "2026-12-24"^^xsd:date .\n',
    '<http://e/o> a owl:Ontology .\n:doc1 a :Report ;\n  dcterms:created "2026-12-24"^^xsd:date .\n', '# note\n:a  a :B .\n', 'a\rb', '']) assert.equal(contentText(text), text);
});
