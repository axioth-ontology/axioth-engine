// R2RML 실행기를 진짜 PostgreSQL에 대고 확인한다: 타입마다의 값 표기, 커서로 나눠 읽기, 받지 않는 SQL, 읽기 전용, 명령줄.
// AXIOTH_TEST_PG_URL이 있을 때만 돈다(test/db.pg.test.mjs와 같다).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isomorphic } from 'rdf-isomorphic';
import { parseDdl } from '@axioth/core/ddl';
import { SAMPLE_DDL, buildDraft, r2rmlTurtle, sampleTriples } from '@axioth/core/draft';
import { planR2rml, readR2rml } from '@axioth/core/r2rml-plan';
import { naturalLexical } from '@axioth/core/r2rml-values';
import { openReadOnly } from '../src/db/session.mjs';
import { runPlan } from '../src/r2rml/execute.mjs';
import { ADMIN_URL, admin, dataset, skip, sql, tempDatabase } from './helpers/pg.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const P = '@prefix rr: <http://www.w3.org/ns/r2rml#> .\n@prefix ex: <http://example.com/ns#> .\n@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n';
const BASE = 'http://example.com/base/';

let db;
const work = mkdtempSync(join(tmpdir(), 'axioth-r2rml-'));
before(async () => {
  if (skip) return;
  db = await tempDatabase('r2rml');
  await sql(`
    CREATE TABLE thing (id integer PRIMARY KEY, small smallint, big bigint, exact numeric(12,4), whole numeric, single real, wide double precision, flag boolean,
      day date, clock time, clock_tz timetz, stamp timestamp, stamp_tz timestamptz, bytes bytea, fixed char(6), name varchar(20), body text, key uuid, doc jsonb, span interval);
    INSERT INTO thing VALUES
      (1, 7, 9007199254740993, 80.2500, 30, 80.25, 1.65, true, '1981-10-10', '12:12:22', '12:12:22+09', '2009-10-10 12:12:22', '2009-10-10 12:12:22.5+09', '\\x89504e47', 'ab', 'Venus', 'line one
line two "quoted" \\ back', '00000000-0000-4000-8000-000000000001', '{"a": 1}', '1 day 2 hours'),
      (2, NULL, NULL, 0.0000, NULL, 'NaN', '-Infinity', false, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    CREATE TABLE author (id integer PRIMARY KEY, tenant integer NOT NULL, name text);
    CREATE TABLE book (id integer PRIMARY KEY, tenant integer NOT NULL, author_id integer, title text);
    INSERT INTO author VALUES (1, 1, 'Kim'), (2, 1, 'Lee'), (3, 2, 'Other tenant');
    INSERT INTO book VALUES (10, 1, 1, 'One'), (11, 1, 2, 'Two'), (12, 1, NULL, 'No author'), (13, 1, 3, 'Wrong tenant'), (14, 1, 99, 'Dangling');
    CREATE SEQUENCE counter;
    CREATE TABLE numbers AS SELECT n FROM generate_series(1, 5001) AS n;
    -- 세션 기본값이 달라도 값의 표기는 같아야 한다.
    ALTER DATABASE ${db.name} SET datestyle = 'German, DMY';
    ALTER DATABASE ${db.name} SET timezone = 'Asia/Seoul';
    ALTER DATABASE ${db.name} SET bytea_output = 'escape';
    ALTER DATABASE ${db.name} SET intervalstyle = 'sql_standard';
  `, db.name);
});
after(async () => {
  rmSync(work, { recursive: true, force: true });
  if (db) await db.drop();
});

/** 매핑을 실행해 낸 글과 단계별 건수, write가 불린 횟수를 돌려준다. */
async function execute(ttl, { only, batch, conn = db.conn } = {}) {
  const steps = planR2rml(readR2rml([{ path: 'm.ttl', text: P + ttl }]), { base: BASE, only });
  const session = await openReadOnly(conn);
  const chunks = [];
  try {
    const counts = await runPlan(session, steps, (text) => { chunks.push(text); }, batch ? { batch } : {});
    return { text: chunks.join(''), counts, chunks };
  } catch (e) {
    e.written = chunks.join('');
    throw e;
  } finally {
    await session.close();
  }
}
const objects = (text, predicate) => text.split('\n').filter((l) => l.includes(`<http://example.com/ns#${predicate}>`)).map((l) => l.slice(l.indexOf(`#${predicate}>`) + predicate.length + 3, -2));

test('each SQL type becomes the literal of the natural mapping in XSD canonical form, whatever the session settings', { skip }, async () => {
  const columns = ['small', 'big', 'exact', 'whole', 'single', 'wide', 'flag', 'day', 'clock', 'clock_tz', 'stamp', 'stamp_tz', 'bytes', 'fixed', 'name', 'body', 'key', 'doc', 'span'];
  const { text, counts } = await execute(`<#T> rr:logicalTable [ rr:tableName "thing" ] ; rr:subjectMap [ rr:template "http://example.com/thing/{id}" ] ;
    ${columns.map((c) => `rr:predicateObjectMap [ rr:predicate ex:${c} ; rr:objectMap [ rr:column "${c}" ] ]`).join(' ;\n')} .`);
  const of = (column, id = 1) => text.split('\n').find((l) => l.startsWith(`<http://example.com/thing/${id}> <http://example.com/ns#${column}> `))?.split(`#${column}> `)[1].slice(0, -2);
  assert.deepEqual(Object.fromEntries(columns.map((c) => [c, of(c)])), {
    small: `"7"^^<${XSD}integer>`, big: `"9007199254740993"^^<${XSD}integer>`, exact: `"80.25"^^<${XSD}decimal>`, whole: `"30.0"^^<${XSD}decimal>`,
    single: `"8.025E1"^^<${XSD}double>`, wide: `"1.65E0"^^<${XSD}double>`, flag: `"true"^^<${XSD}boolean>`,
    day: `"1981-10-10"^^<${XSD}date>`, clock: `"12:12:22"^^<${XSD}time>`, clock_tz: `"12:12:22+09:00"^^<${XSD}time>`,
    stamp: `"2009-10-10T12:12:22"^^<${XSD}dateTime>`,
    // 시간대가 있는 시각은 UTC로 적는다(같은 순간).
    stamp_tz: `"2009-10-10T03:12:22.5Z"^^<${XSD}dateTime>`,
    bytes: `"89504E47"^^<${XSD}hexBinary>`,
    // char(n)은 채움 공백까지가 값이다. 그 밖의 타입은 데이터베이스가 적는 글 그대로의 리터럴이다.
    fixed: '"ab    "', name: '"Venus"', body: '"line one\\nline two \\"quoted\\" \\\\ back"', key: '"00000000-0000-4000-8000-000000000001"', doc: '"{\\"a\\": 1}"', span: '"P1DT2H"',
  });
  // 둘째 행: NULL인 열은 트리플이 없고, NaN과 무한대와 0은 정규형으로 나온다.
  assert.deepEqual(text.split('\n').filter((l) => l.startsWith('<http://example.com/thing/2> ')).map((l) => l.slice(29)).sort(), [
    `<http://example.com/ns#exact> "0.0"^^<${XSD}decimal> .`, `<http://example.com/ns#flag> "false"^^<${XSD}boolean> .`,
    `<http://example.com/ns#single> "NaN"^^<${XSD}double> .`, `<http://example.com/ns#wide> "-INF"^^<${XSD}double> .`,
  ]);
  assert.deepEqual(counts, [{ map: 'T', rows: 2, quads: 19 + 4 }]);
  // 낸 글은 N-Quads로 다시 읽힌다.
  assert.equal(dataset(text).length, 23);
});

test('values in a template are made IRI-safe, and a non-string column gives its canonical form', { skip }, async () => {
  const { text } = await execute(`<#T> rr:logicalTable [ rr:sqlQuery "SELECT * FROM thing WHERE id = 1" ] ;
    rr:subjectMap [ rr:template "http://example.com/{name}/{stamp_tz}/{flag}/{fixed}" ] ; rr:predicateObjectMap [ rr:predicate ex:at ; rr:objectMap [ rr:template "{name} at {stamp}" ; rr:termType rr:Literal ] ] .`);
  assert.equal(text, '<http://example.com/Venus/2009-10-10T03%3A12%3A22.5Z/true/ab%20%20%20%20> <http://example.com/ns#at> "Venus at 2009-10-10T12:12:22" .\n');
});

test('a large table is read through a cursor in batches', { skip }, async () => {
  const { counts, chunks, text } = await execute('<#N> rr:logicalTable [ rr:tableName "numbers" ] ; rr:subjectMap [ rr:template "http://example.com/n/{n}" ] ; rr:predicateObjectMap [ rr:predicate ex:value ; rr:objectMap [ rr:column "n" ] ] .', { batch: 500 });
  assert.deepEqual(counts, [{ map: 'N', rows: 5001, quads: 5001 }]);
  // 500행씩 열한 번에 걸쳐 나온다: 한 번에 다 읽어 두지 않는다.
  assert.equal(chunks.length, 11);
  assert.ok(chunks.every((c) => c.split('\n').length - 1 <= 500));
  assert.equal(new Set(text.trim().split('\n')).size, 5001);
  assert.ok(text.includes(`<http://example.com/n/5001> <http://example.com/ns#value> "5001"^^<${XSD}integer> .\n`));
});

test('a referencing object map joins child and parent in SQL; rows without a match give no triple', { skip }, async () => {
  const { text, counts } = await execute(`<#Book> rr:logicalTable [ rr:tableName "book" ] ; rr:subjectMap [ rr:template "http://example.com/book/{id}" ; rr:class ex:Book ] ;
      rr:predicateObjectMap [ rr:predicate ex:writtenBy ; rr:objectMap [ rr:parentTriplesMap <#Author> ; rr:joinCondition [ rr:child "author_id" ; rr:parent "id" ], [ rr:child "tenant" ; rr:parent "tenant" ] ] ] .
    <#Author> rr:logicalTable [ rr:sqlQuery "SELECT id, tenant, name FROM author" ] ; rr:subjectMap [ rr:template "http://example.com/author/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:name ; rr:objectMap [ rr:column "name" ] ] .`, { only: ['Book'] });
  // 10 → 1, 11 → 2. 저자가 없는 책(12), 다른 테넌트의 저자(13), 없는 저자(14)는 잇지 않는다.
  assert.deepEqual(objects(text, 'writtenBy').sort(), ['<http://example.com/author/1>', '<http://example.com/author/2>']);
  assert.deepEqual(counts, [{ map: 'Book', rows: 5, quads: 5 }, { map: 'Book', rows: 2, quads: 2 }]);
  assert.doesNotMatch(text, /ns#name/);
});

test('mistakes in the mapping are found before any row is written', { skip }, async () => {
  const good = '<#A> rr:logicalTable [ rr:tableName "author" ] ; rr:subjectMap [ rr:template "http://example.com/author/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:name ; rr:objectMap [ rr:column "name" ] ] .\n';
  const cases = [
    ['<#B> rr:logicalTable [ rr:tableName "book" ] ; rr:subjectMap [ rr:template "http://example.com/book/{nope}" ] .', /B: column t\.nope does not exist/],
    ['<#B> rr:logicalTable [ rr:tableName "missing" ] ; rr:subjectMap [ rr:template "http://example.com/book/{id}" ] .', /B: relation "missing" does not exist/],
    ['<#B> rr:logicalTable [ rr:sqlQuery "SELECT id FROM book WHERE" ] ; rr:subjectMap [ rr:template "http://example.com/book/{id}" ] .', /B: syntax error/],
    // 같은 이름의 열이 둘인 질의는 R2RML에서 쓸 수 없다. 그 열을 가리키면 데이터베이스가 가려내지 못한다.
    ['<#B> rr:logicalTable [ rr:sqlQuery "SELECT id, tenant AS id FROM book" ] ; rr:subjectMap [ rr:template "http://example.com/book/{id}" ] .', /B: column reference "id" is ambiguous/],
    // 큰따옴표 없는 이름은 PostgreSQL이 소문자로 읽는다.
    ['<#B> rr:logicalTable [ rr:tableName "BOOK" ] ; rr:subjectMap [ rr:template "http://example.com/book/{\\"ID\\"}" ] .', /B: column t\.ID does not exist/],
  ];
  for (const [bad, message] of cases) await assert.rejects(execute(good + bad), (e) => message.test(e.message) && e.written === '', bad);
});

test('rr:sqlQuery cannot change anything: writing statements are refused by the reader, the session or the server', { skip }, async () => {
  const run = (query) => execute(`<#Q> rr:logicalTable [ rr:sqlQuery """${query}""" ] ; rr:subjectMap [ rr:template "http://example.com/q/{id}" ] .`);
  // 읽는 문장이 아니면 실행하기 전에 막는다.
  for (const query of ["INSERT INTO author VALUES (9, 1, 'x') RETURNING id", 'DELETE FROM book RETURNING id', 'SELECT id FROM book; DELETE FROM book', 'COMMIT', "SET default_transaction_read_only = off"]) await assert.rejects(run(query), { name: 'R2rmlError' }, query);
  // 읽는 문장처럼 시작해도 쓰는 것은 서버가 막는다.
  await assert.rejects(run("WITH gone AS (DELETE FROM book RETURNING id) SELECT id FROM gone"), /WITH|read-only/i);
  await assert.rejects(run("SELECT nextval('counter') AS id"), (e) => e.code === '25006');
  await assert.rejects(run('SELECT id FROM book FOR UPDATE'), (e) => e.code === '25006' || /FOR UPDATE/.test(e.message));
  await assert.rejects(run("SELECT id INTO copied FROM book"), /INTO|syntax|read-only/i);
  const { rows: [state] } = await sql("SELECT (SELECT count(*) FROM book)::int AS books, (SELECT count(*) FROM author)::int AS authors, (SELECT last_value FROM counter)::int AS counter, to_regclass('copied') AS copied", db.name);
  assert.deepEqual(state, { books: 5, authors: 3, counter: 1, copied: null });
  // 읽는 문장은 여러 꼴로 받는다.
  for (const query of ['SELECT id FROM book', 'WITH b AS (SELECT id FROM book) SELECT id FROM b', 'VALUES (1), (2)', 'TABLE book', '(SELECT id FROM book) UNION ALL (SELECT id FROM author) -- 주석']) {
    const column = query.startsWith('VALUES') ? 'column1' : 'id';
    assert.ok((await execute(`<#Q> rr:logicalTable [ rr:sqlQuery """${query}""" ] ; rr:subjectMap [ rr:template "http://example.com/q/{${column}}" ; rr:class ex:Q ] .`)).counts[0].quads > 0, query);
  }
});

test('a value that cannot become an IRI stops the run and says which row', { skip }, async () => {
  await assert.rejects(execute('<#A> rr:logicalTable [ rr:sqlQuery "SELECT name FROM author ORDER BY id" ] ; rr:subjectMap [ rr:column "name" ] ; rr:predicateObjectMap [ rr:predicate ex:is ; rr:object ex:Author ] .'),
    (e) => e.name === 'R2rmlDataError' && /A, 3번째 행: IRI로 쓸 수 없는 값입니다: Other tenant/.test(e.message));
});

// 명령줄.
const printed = [];
function axioth(args, { cwd = work, database = db.name } = {}) {
  return new Promise((done) => {
    execFile(process.execPath, [bin, 'r2rml', ...args], {
      cwd, encoding: 'utf8', timeout: 60000,
      env: { PATH: process.env.PATH, HOME: work, AXIOTH_CONFIG_DIR: join(work, 'cfg'), AXIOTH_PG_URL: `postgres://${admin.user}:${encodeURIComponent(admin.password)}@${admin.host}:${admin.port}/${database}` },
    }, (error, stdout, stderr) => { printed.push(stdout, stderr); done({ status: error ? error.code ?? 1 : 0, stdout, stderr }); });
  });
}

test('axioth r2rml writes N-Quads to the screen or to a file, runs chosen maps, and shows the plan without connecting', { skip }, async () => {
  writeFileSync(join(work, 'books.ttl'), P + `<#Book> rr:logicalTable [ rr:tableName "book" ] ; rr:subjectMap [ rr:template "book/{id}" ; rr:class ex:Book ; rr:graph ex:Books ] ;
    rr:predicateObjectMap [ rr:predicate ex:title ; rr:objectMap [ rr:column "title" ] ] .`);
  writeFileSync(join(work, 'authors.ttl'), P + '<#Author> rr:logicalTable [ rr:tableName "author" ] ; rr:subjectMap [ rr:column "name" ] ; rr:predicateObjectMap [ rr:predicate ex:id ; rr:objectMap [ rr:column "id" ] ] .');
  const shown = await axioth(['books.ttl', '--base', 'https://example.org/data/']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout.split('\n').length - 1, 10);
  assert.ok(shown.stdout.includes('<https://example.org/data/book/10> <http://example.com/ns#title> "One" <http://example.com/ns#Books> .\n'));
  assert.match(shown.stderr, /Book: 5행 → 쿼드 10개\n쿼드 10개\. 기준 시각 \d{4}-/);

  const saved = await axioth(['books.ttl', 'authors.ttl', '--base', 'https://example.org/data/', '--only', 'Book', '--out', 'out.nq']);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.stdout, '');
  assert.equal(readFileSync(join(work, 'out.nq'), 'utf8'), shown.stdout);
  assert.ok(isomorphic(dataset(readFileSync(join(work, 'out.nq'), 'utf8')), dataset(shown.stdout)));

  // 중간에 실패하면 파일을 남기지 않는다(이전 결과도 건드리지 않는다).
  const failed = await axioth(['books.ttl', 'authors.ttl', '--base', 'https://example.org/data/', '--out', 'broken.nq']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^axioth: Author, 3번째 행: IRI로 쓸 수 없는 값입니다/);
  assert.deepEqual(readdirSync(work).filter((f) => f.startsWith('broken')), []);
  assert.equal(existsSync(join(work, 'out.nq')), true);

  // --plan은 데이터베이스 없이 SQL만 보인다.
  const plan = await new Promise((done) => execFile(process.execPath, [bin, 'r2rml', 'books.ttl', '--base', 'https://example.org/data/', '--plan'], { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: work, AXIOTH_CONFIG_DIR: join(work, 'none') } }, (e, stdout) => done(stdout)));
  assert.equal(plan, '-- Book\nSELECT t.id AS c0, t.title AS c1\nFROM book AS t;\n\n');

  for (const [args, message] of [[['books.ttl'], /--base <IRI>가 필요합니다/], [['--base', 'https://e/'], /매핑 파일이 필요합니다/], [['books.ttl', '--base', 'data/'], /절대 IRI/], [['books.ttl', '--base', 'https://e/', '--only', 'Nope'], /"Nope"이라는 TriplesMap이 없습니다/], [['nope.ttl', '--base', 'https://e/'], /ENOENT/]]) {
    const r = await axioth(args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, message);
  }
  const screen = printed.join('\n');
  assert.ok(!screen.includes(admin.password) && !screen.includes(encodeURIComponent(admin.password)));
  assert.ok(ADMIN_URL);
});

// 보조 검증: 초안 생성기(draft.ts)가 만든 매핑을 실행기로 돌린 결과와, 같은 생성기가 따로 만드는 예시 RDF(sampleTriples).
// 두 길은 아래 두 가지에서 어긋난다. 그 밖에서는 같아야 한다(새로 어긋나면 이 테스트가 실패한다).
//   1. 시각: sampleTriples는 SQL에 적힌 글을 그대로 쓴다("2026-12-01 10:00:00"). xsd:dateTime의 글이 아니다. 실행기는 "2026-12-01T10:00:00".
//   2. 소수: sampleTriples는 DDL 파서가 수로 읽은 값을 쓴다(12.00 → "12"). 실행기는 정규형 "12.0". 값은 같고 글이 다르다.
const LIBRARY = `
CREATE TABLE author (id integer PRIMARY KEY, name varchar(80) NOT NULL, born date);
CREATE TABLE book (id integer PRIMARY KEY, title text NOT NULL, author_id integer REFERENCES author (id), isbn varchar(20) UNIQUE, pages integer, price numeric(8,2), in_print boolean, added timestamp);
CREATE TABLE member (id integer PRIMARY KEY, email text NOT NULL, joined date);
CREATE TABLE loan (id integer PRIMARY KEY, book_id integer NOT NULL REFERENCES book (id), member_id integer NOT NULL REFERENCES member (id), due date, returned boolean);
CREATE TABLE tag (id integer PRIMARY KEY, label text);
CREATE TABLE book_tag (book_id integer REFERENCES book (id), tag_id integer REFERENCES tag (id), PRIMARY KEY (book_id, tag_id));
INSERT INTO author (id, name, born) VALUES (1, 'Kim Hana', '1970-01-02'), (2, 'Lee & Park', NULL);
INSERT INTO book (id, title, author_id, isbn, pages, price, in_print, added) VALUES (1, 'One', 1, '978-1', 100, 9.50, TRUE, '2026-12-01 10:00:00'), (2, 'Two, again', 2, NULL, NULL, 12.00, FALSE, NULL), (3, 'Orphan', NULL, '978-3', 5, NULL, NULL, NULL);
INSERT INTO member (id, email, joined) VALUES (1, 'a@example.org', '2026-01-01'), (2, 'b@example.org', NULL);
INSERT INTO loan (id, book_id, member_id, due, returned) VALUES (1, 1, 1, '2026-12-31', FALSE), (2, 2, 2, NULL, TRUE);
INSERT INTO tag (id, label) VALUES (1, 'classic'), (2, 'new');
INSERT INTO book_tag (book_id, tag_id) VALUES (1, 1), (1, 2), (2, 2);
`;
test('the mapping the draft generator writes, run on the same rows, gives the generator\'s own sample triples except for two known spellings', { skip }, async () => {
  const known = { [XSD + 'dateTime']: 'timestamp', [XSD + 'decimal']: 'decimal' };
  const found = {};
  for (const [name, ddl] of [['library', LIBRARY], ...Object.entries(SAMPLE_DDL)]) {
    const draft = buildDraft(parseDdl(ddl), `https://example.org/${name}#`);
    const copy = await tempDatabase('draft');
    try {
      // 예시(label)에는 일부러 넣은 끊긴 참조가 있어, 외래 키 검사를 끄고 넣는다.
      await sql('SET session_replication_role = replica;\n' + ddl, copy.name);
      const steps = planR2rml(readR2rml([{ path: 'draft.ttl', text: r2rmlTurtle(draft) }]), { base: 'https://example.org/base/' });
      const session = await openReadOnly(copy.conn);
      let out = '';
      try { await runPlan(session, steps, (text) => { out += text; }); } finally { await session.close(); }
      const executed = dataset(out), sample = dataset(sampleTriples(draft));
      assert.ok(sample.length > 20, name);
      assert.equal(executed.length, sample.length, name);
      const key = (q) => `${q.subject.id} ${q.predicate.id} ${q.object.id}`;
      const mine = new Set(executed.map(key));
      const differing = sample.filter((q) => !mine.has(key(q)));
      found[name] = differing.map((q) => q.object.datatype.value.slice(XSD.length)).sort().join(',');
      // 어긋난 것은 모두 위의 두 종류이고, sampleTriples의 글을 정규형으로 바꾸면 실행기의 것과 같다.
      for (const q of differing) {
        const kind = known[q.object.datatype?.value];
        assert.ok(kind, `${name}: ${key(q)}`);
        assert.ok(mine.has(`${q.subject.id} ${q.predicate.id} "${naturalLexical(q.object.value, kind)}"^^${q.object.datatype.value}`), `${name}: ${key(q)}`);
      }
    } finally {
      await copy.drop();
    }
  }
  assert.deepEqual(found, { library: 'dateTime,decimal', label: 'decimal,decimal,decimal', shop: 'dateTime,dateTime,dateTime,dateTime,dateTime' });
});
