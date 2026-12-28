// R2RML 실행기를 진짜 PostgreSQL에 대고 확인한다: 타입마다의 값 표기, 커서로 나눠 읽기, 받지 않는 SQL, 읽기 전용, 명령줄.
// AXIOTH_TEST_PG_URL이 있을 때만 돈다(test/db.pg.test.mjs와 같다).
import './helpers/guard.mjs';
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
import { ADMIN_URL, admin as configuredAdmin, dataset, mustNotSkip, skip, sql, tempDatabase } from './helpers/pg.mjs';

mustNotSkip(test);

let admin: { host: string, port: number, user: string, password: string };

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const slowOpen = new URL('./helpers/slow-open.mjs', import.meta.url).href;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const P = '@prefix rr: <http://www.w3.org/ns/r2rml#> .\n@prefix ex: <http://example.com/ns#> .\n@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n';
const BASE = 'http://example.com/base/';

let db: Awaited<ReturnType<typeof tempDatabase>>;
const work = mkdtempSync(join(tmpdir(), 'axioth-r2rml-'));
before(async () => {
  if (skip) return;
  assert.ok(configuredAdmin?.user && configuredAdmin.password);
  admin = { ...configuredAdmin, user: configuredAdmin.user, password: configuredAdmin.password };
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
async function execute(ttl: string, { only, batch, conn = db.conn }: { only?: string[], batch?: number, conn?: typeof db.conn } = {}) {
  const steps = planR2rml(readR2rml([{ path: 'm.ttl', text: P + ttl }]), { base: BASE, only });
  assert.ok(conn.user);
  const session = await openReadOnly({ ...conn, user: conn.user });
  const chunks: string[] = [];
  try {
    const counts = await runPlan(session, steps, (text) => { chunks.push(text); }, batch ? { batch } : {});
    return { text: chunks.join(''), counts, chunks };
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    Object.assign(e, { written: chunks.join('') });
    throw e;
  } finally {
    await session.close();
  }
}
const objects = (text: string, predicate: string) => text.split('\n').filter((l) => l.includes(`<http://example.com/ns#${predicate}>`)).map((l) => l.slice(l.indexOf(`#${predicate}>`) + predicate.length + 3, -2));

test('each SQL type becomes the literal of the natural mapping in XSD canonical form, whatever the session settings', { skip }, async () => {
  const columns = ['small', 'big', 'exact', 'whole', 'single', 'wide', 'flag', 'day', 'clock', 'clock_tz', 'stamp', 'stamp_tz', 'bytes', 'fixed', 'name', 'body', 'key', 'doc', 'span'];
  const { text, counts } = await execute(`<#T> rr:logicalTable [ rr:tableName "thing" ] ; rr:subjectMap [ rr:template "http://example.com/thing/{id}" ] ;
    ${columns.map((c) => `rr:predicateObjectMap [ rr:predicate ex:${c} ; rr:objectMap [ rr:column "${c}" ] ]`).join(' ;\n')} .`);
  const of = (column: string, id = 1) => text.split('\n').find((l) => l.startsWith(`<http://example.com/thing/${id}> <http://example.com/ns#${column}> `))?.split(`#${column}> `)[1].slice(0, -2);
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
  const cases: [string, RegExp][] = [
    ['<#B> rr:logicalTable [ rr:tableName "book" ] ; rr:subjectMap [ rr:template "http://example.com/book/{nope}" ] .', /B: column t\.nope does not exist/],
    ['<#B> rr:logicalTable [ rr:tableName "missing" ] ; rr:subjectMap [ rr:template "http://example.com/book/{id}" ] .', /B: relation "missing" does not exist/],
    ['<#B> rr:logicalTable [ rr:sqlQuery "SELECT id FROM book WHERE" ] ; rr:subjectMap [ rr:template "http://example.com/book/{id}" ] .', /B: syntax error/],
    // 같은 이름의 열이 둘인 질의는 R2RML에서 쓸 수 없다(권고안 5.2절). 그 열을 가리키든 가리키지 않든 마찬가지다.
    ['<#B> rr:logicalTable [ rr:sqlQuery "SELECT id, tenant AS id FROM book" ] ; rr:subjectMap [ rr:template "http://example.com/book/{id}" ] .', /B: rr:sqlQuery의 결과에 같은 이름의 열이 있습니다: id/],
    ['<#B> rr:logicalTable [ rr:sqlQuery "SELECT title, id, tenant AS id, 1 AS title FROM book" ] ; rr:subjectMap [ rr:template "http://example.com/book/{author_id}" ] .', /B: rr:sqlQuery의 결과에 같은 이름의 열이 있습니다: id, title/],
    ['<#C> rr:logicalTable [ rr:tableName "author" ] ; rr:subjectMap [ rr:template "http://example.com/a/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:p ; rr:objectMap [ rr:parentTriplesMap <#P> ; rr:joinCondition [ rr:child "id" ; rr:parent "x" ] ] ] . <#P> rr:logicalTable [ rr:sqlQuery "SELECT id AS x, tenant AS x FROM author" ] ; rr:subject ex:s .', /같은 이름의 열이 있습니다: x/],
    // 큰따옴표 없는 이름은 PostgreSQL이 소문자로 읽는다.
    ['<#B> rr:logicalTable [ rr:tableName "BOOK" ] ; rr:subjectMap [ rr:template "http://example.com/book/{\\"ID\\"}" ] .', /B: column t\.ID does not exist/],
  ];
  for (const [bad, message] of cases) await assert.rejects(execute(good + bad), (e) => e instanceof Error && 'written' in e && message.test(e.message) && e.written === '', bad);
});

test('rr:sqlQuery cannot change anything: writing statements are refused by the reader, the session or the server', { skip }, async () => {
  const run = (query: string) => execute(`<#Q> rr:logicalTable [ rr:sqlQuery """${query}""" ] ; rr:subjectMap [ rr:template "http://example.com/q/{id}" ] .`);
  // 읽는 문장이 아니면 실행하기 전에 막는다.
  for (const query of ["INSERT INTO author VALUES (9, 1, 'x') RETURNING id", 'DELETE FROM book RETURNING id', 'SELECT id FROM book; DELETE FROM book', 'COMMIT', "SET default_transaction_read_only = off"]) await assert.rejects(run(query), { name: 'R2rmlError' }, query);
  // 읽는 문장처럼 시작해도 쓰는 것은 서버가 막는다.
  await assert.rejects(run("WITH gone AS (DELETE FROM book RETURNING id) SELECT id FROM gone"), /WITH|read-only/i);
  await assert.rejects(run("SELECT nextval('counter') AS id"), (e) => e instanceof Error && 'code' in e && e.code === '25006');
  await assert.rejects(run('SELECT id FROM book FOR UPDATE'), (e) => e instanceof Error && 'code' in e && e.code === '25006' || e instanceof Error && /FOR UPDATE/.test(e.message));
  await assert.rejects(run("SELECT id INTO copied FROM book"), /INTO|syntax|read-only/i);
  const { rows: [state] } = await sql("SELECT (SELECT count(*) FROM book)::int AS books, (SELECT count(*) FROM author)::int AS authors, (SELECT last_value FROM counter)::int AS counter, to_regclass('copied') AS copied", db.name);
  assert.deepEqual(state, { books: 5, authors: 3, counter: 1, copied: null });
  // 읽는 문장은 여러 꼴로 받는다.
  for (const query of ['SELECT id FROM book', 'WITH b AS (SELECT id FROM book) SELECT id FROM b', 'VALUES (1), (2)', 'TABLE book', '(SELECT id FROM book) UNION ALL (SELECT id FROM author) -- 주석']) {
    const column = query.startsWith('VALUES') ? 'column1' : 'id';
    assert.ok((await execute(`<#Q> rr:logicalTable [ rr:sqlQuery """${query}""" ] ; rr:subjectMap [ rr:template "http://example.com/q/{${column}}" ; rr:class ex:Q ] .`)).counts[0].quads > 0, query);
  }
});

test('the SQL in a mapping runs as written: what it can reach is decided by the role, and the limits are put back before every statement', { skip }, async () => {
  // 매핑의 rr:sqlQuery는 읽는 문장이어야 하지만, 그 안에서 부르는 함수가 하는 일은 검사하지 않는다.
  // 아래는 그 길 셋을, 슈퍼유저와 SELECT만 가진 역할에서 돌려 본 결과다.
  const reader = 'axioth_r2rml_reader_' + db.name.slice(-6);
  const secret = 'r' + db.name.slice(-10);
  await sql(`CREATE ROLE ${reader} LOGIN PASSWORD '${secret}'; GRANT CONNECT ON DATABASE ${db.name} TO ${reader};`);
  await sql(`CREATE EXTENSION IF NOT EXISTS dblink; CREATE TABLE written (id integer); GRANT USAGE ON SCHEMA public TO ${reader}; GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${reader};
    ALTER ROLE ${reader} SET default_transaction_read_only = on;`, db.name);
  const asReader = { ...db.conn, user: reader, password: secret };
  const map = (name: string, query: string) => `<#${name}> rr:logicalTable [ rr:sqlQuery """${query}""" ] ; rr:subjectMap [ rr:template "http://example.com/x/{a}" ; rr:class ex:X ] .\n`;
  const run = async (ttl: string, conn: typeof db.conn, timeouts?: { statement: number }) => {
    const steps = planR2rml(readR2rml([{ path: 'm.ttl', text: P + ttl }]), { base: BASE });
    assert.ok(conn.user);
    const session = await openReadOnly({ ...conn, user: conn.user }, { timeouts });
    try { let out = ''; await runPlan(session, steps, (t) => { out += t; }); return out; } finally { await session.close(); }
  };
  try {
    for (const conn of [db.conn, asReader]) {
      const who = conn.user === reader ? 'SELECT만 가진 역할' : '슈퍼유저';
      // A. 시간 제한을 푸는 set_config: 어느 역할이든 부를 수 있다. 하지만 다음 문장 앞에서 제한을 다시 걸므로 풀린 채로 가지 않는다.
      const started = Date.now();
      await assert.rejects(run(map('A1', "SELECT set_config('statement_timeout', '0', false) AS a") + map('A2', "SELECT pg_sleep(8)::text AS a"), conn, { statement: 1 }), (e) => e instanceof Error && 'code' in e && e.code === '57014', who);
      assert.ok(Date.now() - started < 5000, who);
      // 같은 맵 안에서 행마다 푸는 경우도: 다음 묶음(FETCH) 앞에서 다시 걸린다.
      await assert.rejects(run(map('A3', "SELECT set_config('statement_timeout', '0', false) AS a, pg_sleep(CASE WHEN n > 3 THEN 8 ELSE 0 END) FROM generate_series(1, 6) AS n"), conn, { statement: 1 }), (e) => e instanceof Error && 'code' in e && e.code === '57014', who);
      // 세션의 읽기 전용 기본값을 풀어도 진행 중인 트랜잭션은 읽기 전용이다.
      assert.match(await run(map('A4', "SELECT set_config('default_transaction_read_only', 'off', false) || current_setting('transaction_read_only') AS a"), conn), /x\/offon>/, who);
    }

    // B. dblink로 세션 밖에 새 연결을 열어 쓰기.
    const viaDblink = (user: string, password: string) => map('B', `SELECT * FROM dblink('host=127.0.0.1 port=${db.conn.port} dbname=${db.name} user=${user}${password ? ' password=' + password : ''}', 'INSERT INTO written VALUES (42) RETURNING id') AS r(a int)`);
    //   슈퍼유저: 된다. 읽기 전용 트랜잭션 밖의 새 연결이라 막을 길이 없다. 그래서 믿을 수 없는 매핑을 이런 역할로 돌리면 안 된다.
    assert.match(await run(viaDblink(admin.user, admin.password), db.conn), /x\/42>/);
    assert.equal((await sql('SELECT count(*)::int AS n FROM written', db.name)).rows[0].n, 1);
    //   SELECT만 가진 역할: dblink가 연결을 열어 주지 않는다(2F003). 슈퍼유저가 아니면 서버가 비밀번호를 실제로 확인하는 연결만 열 수 있고,
    //   열린다 해도 이 역할에는 쓸 권한이 없다.
    await assert.rejects(run(viaDblink(admin.user, ''), asReader), (e) => e instanceof Error && 'code' in e && e.code === '2F003');
    await assert.rejects(run(viaDblink(reader, secret), asReader), (e) => e instanceof Error && 'code' in e && e.code === '2F003' || e instanceof Error && /read-only|permission denied/.test(e.message));
    assert.equal((await sql('SELECT count(*)::int AS n FROM written', db.name)).rows[0].n, 1);

    // C. 서버의 파일 읽기: 슈퍼유저는 되고, 일반 역할은 권한이 없다(42501).
    assert.match(await run(map('C', "SELECT length(pg_read_file('PG_VERSION'))::text AS a"), db.conn), /x\/\d+>/);
    await assert.rejects(run(map('C', "SELECT length(pg_read_file('PG_VERSION'))::text AS a"), asReader), (e) => e instanceof Error && 'code' in e && e.code === '42501');
  } finally {
    await sql(`DROP TABLE written; REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${reader}; REVOKE ALL ON SCHEMA public FROM ${reader};`, db.name);
    await sql(`REVOKE ALL ON DATABASE ${db.name} FROM ${reader}; DROP ROLE ${reader};`);
  }
});

test('a date or time that XSD does not write is left out and reported, not written wrong', { skip }, async () => {
  const one = (expr: string) => execute(`<#D> rr:logicalTable [ rr:sqlQuery "SELECT 1 AS id, ${expr} AS v" ] ; rr:subjectMap [ rr:template "http://example.com/d/{id}" ] ; rr:predicateObjectMap [ rr:predicate ex:v ; rr:objectMap [ rr:column "v" ] ] .`);
  for (const expr of ["date 'infinity'", "date '-infinity'", "date '0044-03-15 BC'", "timestamp 'infinity'", "timestamptz 'infinity'", "timestamp '0044-03-15 12:00:00 BC'"]) {
    const { text, counts } = await one(expr);
    assert.equal(text, '', expr);
    const datatype = `http://www.w3.org/2001/XMLSchema#${expr.startsWith('date ') ? 'date' : 'dateTime'}`;
    assert.deepEqual(counts, [{ map: 'D', rows: 1, quads: 0, skipped: [{ column: 'v', datatype, reason: / BC'/.test(expr) ? 'bc' : 'infinity', rows: 1 }] }], expr);
  }
  // 적을 수 있는 가장자리 값은 그대로 나온다. 다섯 자리 연도도 XSD의 값이다.
  assert.match((await one("date '12345-01-01'")).text, /"12345-01-01"\^\^<[^>]+#date>/);
  assert.match((await one("timestamptz '12345-01-01 00:00:00+00'")).text, /"12345-01-01T00:00:00Z"\^\^<[^>]+#dateTime>/);
  assert.match((await one("date '0001-01-01'")).text, /"0001-01-01"\^\^<[^>]+#date>/);
  assert.match((await one("timestamptz '9999-12-31 23:59:59.999999+00'")).text, /"9999-12-31T23:59:59\.999999Z"\^\^<[^>]+#dateTime>/);
  assert.match((await one("float8 'Infinity'")).text, /"INF"\^\^<[^>]+#double>/);
});

test('graph maps that give no graph for a row give no triple; a query may end in a semicolon and a comment', { skip }, async () => {
  // book 12는 저자가 없다: 그래프 맵이 NULL이므로 그 책의 사실은 어느 그래프에도 들어가지 않는다.
  const { text } = await execute(`<#B> rr:logicalTable [ rr:sqlQuery "SELECT id, title, 'http://example.com/by/' || author_id AS g FROM book WHERE id IN (10, 12); -- 두 권만" ] ;
    rr:subjectMap [ rr:template "http://example.com/book/{id}" ; rr:class ex:Book ; rr:graphMap [ rr:column "g" ; rr:termType rr:IRI ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:title ; rr:objectMap [ rr:column "title" ] ] .`);
  assert.equal(text, [
    '<http://example.com/book/10> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.com/ns#Book> <http://example.com/by/1> .',
    '<http://example.com/book/10> <http://example.com/ns#title> "One" <http://example.com/by/1> .',
  ].join('\n') + '\n');
});

test('a value that cannot become an IRI stops the run and says which row', { skip }, async () => {
  await assert.rejects(execute('<#A> rr:logicalTable [ rr:sqlQuery "SELECT name FROM author ORDER BY id" ] ; rr:subjectMap [ rr:column "name" ] ; rr:predicateObjectMap [ rr:predicate ex:is ; rr:object ex:Author ] .'),
    (e) => e instanceof Error && e.name === 'R2rmlDataError' && /A, 3번째 행: IRI로 쓸 수 없는 값입니다: Other tenant/.test(e.message));
});

// 명령줄.
const printed: string[] = [];
function axioth(args: string[], { cwd = work, database = db.name, extra = {} } = {}) {
  return new Promise<{ status: number | string, stdout: string, stderr: string }>((done) => {
    execFile(process.execPath, [bin, 'r2rml', ...args], {
      cwd, encoding: 'utf8', timeout: 60000,
      env: { PATH: process.env.PATH, HOME: work, AXIOTH_CONFIG_DIR: join(work, 'cfg'), AXIOTH_PG_URL: `postgres://${admin.user}:${encodeURIComponent(admin.password)}@${admin.host}:${admin.port}/${database}`, ...extra },
    }, (error, stdout, stderr) => { printed.push(stdout, stderr); done({ status: error ? error.code ?? 1 : 0, stdout, stderr }); });
  });
}

test('a run that fails before its file has even opened still leaves no file behind', { skip }, async () => {
  writeFileSync(join(work, 'late.ttl'), P + '<#Author> rr:logicalTable [ rr:tableName "author" ] ; rr:subjectMap [ rr:column "name" ] ; rr:predicateObjectMap [ rr:predicate ex:id ; rr:objectMap [ rr:column "id" ] ] .');
  const r = await axioth(['late.ttl', '--base', 'https://example.org/data/', '--out', 'late.nq'], { extra: { NODE_OPTIONS: `--import=${slowOpen}` } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^axioth: Author, 3번째 행: IRI로 쓸 수 없는 값입니다/);
  assert.deepEqual(readdirSync(work).filter((f) => f.startsWith('late.nq')), []);
});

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

  // 없는 폴더로 내라고 하면 접속하기 전에 읽을 수 있는 말로 알린다.
  const nowhere = await axioth(['books.ttl', '--base', 'https://example.org/data/', '--out', join(work, 'no-such-folder', 'x.nq')]);
  assert.equal(nowhere.status, 1);
  assert.match(nowhere.stderr, /^axioth: --out: 폴더가 없습니다: .*no-such-folder\n$/);

  // --plan은 데이터베이스 없이 SQL만 보인다.
  const plan = await new Promise<string>((done) => execFile(process.execPath, [bin, 'r2rml', 'books.ttl', '--base', 'https://example.org/data/', '--plan'], { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: work, AXIOTH_CONFIG_DIR: join(work, 'none') } }, (e, stdout) => done(stdout)));
  assert.equal(plan, '-- Book\nSELECT t.id AS c0, t.title AS c1\nFROM book AS t;\n\n');

  for (const [args, message] of [[['books.ttl'], /--base <IRI>가 필요합니다/], [['--base', 'https://e/'], /매핑 파일이 필요합니다/], [['books.ttl', '--base', 'data/'], /절대 IRI/], [['books.ttl', '--base', 'https://e/', '--only', 'Nope'], /"Nope"이라는 TriplesMap이 없습니다/], [['nope.ttl', '--base', 'https://e/'], /ENOENT/]] satisfies [string[], RegExp][]) {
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
  const found: Record<string, string> = {};
  for (const [name, ddl] of [['library', LIBRARY], ...Object.entries(SAMPLE_DDL)]) {
    const draft = buildDraft(parseDdl(ddl), `https://example.org/${name}#`);
    const copy = await tempDatabase('draft');
    try {
      // 예시(label)에는 일부러 넣은 끊긴 참조가 있어, 외래 키 검사를 끄고 넣는다.
      await sql('SET session_replication_role = replica;\n' + ddl, copy.name);
      const steps = planR2rml(readR2rml([{ path: 'draft.ttl', text: r2rmlTurtle(draft) }]), { base: 'https://example.org/base/' });
      assert.ok(copy.conn.user);
      const session = await openReadOnly({ ...copy.conn, user: copy.conn.user });
      let out = '';
      try { await runPlan(session, steps, (text) => { out += text; }); } finally { await session.close(); }
      const executed = dataset(out), sample = dataset(sampleTriples(draft));
      assert.ok(sample.length > 20, name);
      assert.equal(executed.length, sample.length, name);
      const key = (q: import('n3').Quad) => `${q.subject.id} ${q.predicate.id} ${q.object.id}`;
      const mine = new Set(executed.map(key));
      const differing = sample.filter((q) => !mine.has(key(q)));
      found[name] = differing.map((q) => {
        assert.equal(q.object.termType, 'Literal');
        return q.object.datatype.value.slice(XSD.length);
      }).sort().join(',');
      // 어긋난 것은 모두 위의 두 종류이고, sampleTriples의 글을 정규형으로 바꾸면 실행기의 것과 같다.
      for (const q of differing) {
        assert.equal(q.object.termType, 'Literal');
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
