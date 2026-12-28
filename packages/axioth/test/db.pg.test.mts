// axioth db를 진짜 PostgreSQL에 대고 확인한다. AXIOTH_TEST_PG_URL(DB와 역할을 만들 수 있는 관리자 주소)이 있을 때만 돈다.
//   docker run -d --rm --name axioth-test-pg -e POSTGRES_PASSWORD=<임의의 값> -p 127.0.0.1:54329:5432 postgres:16-alpine
//   AXIOTH_TEST_PG_URL=postgres://postgres:<그 값>@127.0.0.1:54329/postgres pnpm run test:cli
// 테스트마다 쓰는 DB와 역할은 여기서 만들고 끝나면 지운다. 비밀번호는 실행할 때마다 새로 만든다.
import './helpers/guard.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseDdl } from '@axioth/core/ddl';
import { xsdOf } from '@axioth/core/draft';
import { fromUrl } from '../src/db/connections.mjs';
import { readSchema } from '../src/db/schema.mjs';
import { inspect, openReadOnly } from '../src/db/session.mjs';

function present<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
const ADMIN_URL = process.env.AXIOTH_TEST_PG_URL;
const skip = ADMIN_URL ? false : 'AXIOTH_TEST_PG_URL이 없어 건너뜁니다';
// CI에서는 조용히 건너뛰지 않는다: 서비스 컨테이너가 빠지면 실패로 드러나야 한다.
test('the PostgreSQL tests are not skipped where they are required', () => {
  if (process.env.AXIOTH_TEST_PG_REQUIRED) assert.ok(ADMIN_URL, 'AXIOTH_TEST_PG_REQUIRED인데 AXIOTH_TEST_PG_URL이 없습니다');
});
const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));

// 원본 DDL: ddl.ts의 파서와 PostgreSQL이 둘 다 읽는 문법으로 적었다. 예약어 이름, 여러 열 키, 다른 스키마를 가리키는 외래 키가 들어 있다.
const ORIGINAL = `
CREATE SCHEMA crm;
CREATE TABLE author (
  id serial PRIMARY KEY,
  name varchar(80) NOT NULL,
  email text UNIQUE,
  born date
);
CREATE TABLE book (
  id integer PRIMARY KEY,
  title text NOT NULL,
  author_id integer NOT NULL REFERENCES author (id),
  status text NOT NULL CHECK (status IN ('in', 'out', 'lost')),
  price numeric(10,2),
  pages smallint,
  rating double precision,
  added timestamp with time zone,
  "group" text
);
CREATE TABLE "order" (
  id bigint NOT NULL,
  line integer NOT NULL,
  book_id integer REFERENCES book (id),
  paid boolean NOT NULL,
  PRIMARY KEY (id, line)
);
CREATE TABLE refund (
  id integer PRIMARY KEY,
  order_id bigint NOT NULL,
  order_line integer NOT NULL,
  reason varchar(20) CHECK (reason IN ('damaged', 'it''s late')),
  FOREIGN KEY (order_id, order_line) REFERENCES "order" (id, line),
  UNIQUE (order_id, order_line)
);
CREATE TABLE crm.contact (
  id integer PRIMARY KEY,
  author_id integer,
  note text
);
ALTER TABLE crm.contact ADD CONSTRAINT contact_author FOREIGN KEY (author_id) REFERENCES public.author (id);
COMMENT ON TABLE book IS 'A book the library owns; one row per copy';
COMMENT ON COLUMN book.title IS 'Title as printed -- it''s not normalised';
COMMENT ON COLUMN "order".paid IS 'Paid in full';
COMMENT ON TABLE crm.contact IS 'How to reach an author';
`;
const ROWS = `
INSERT INTO author (name, email, born) VALUES ('Kim', 'kim@example.org', '1970-01-02'), ('Lee', 'lee@example.org', NULL), ('O''Neil', NULL, NULL);
INSERT INTO book (id, title, author_id, status, price, pages, rating, added, "group") VALUES
  (1, 'One', 1, 'in', 9.50, 100, 4.5, '2026-12-01T00:00:00Z', 'a'), (2, 'Two, again', 1, 'out', NULL, 200, NULL, NULL, NULL), (3, 'Three', 2, 'in', 1.00, 1, 1, NULL, 'b'),
  (4, 'Four', 2, 'lost', 2.00, 2, 2, NULL, 'b'), (5, 'Five', 3, 'in', 3.00, 3, 3, NULL, 'b'), (6, 'Six', 3, 'in', 4.00, 4, 4, NULL, 'b'), (7, 'Seven', 3, 'in', 5.00, 5, 5, NULL, 'b');
`;

const id = randomBytes(4).toString('hex');
const DB = 'axioth_test_' + id;
const READER = 'axioth_reader_' + id;
const READER_PW = randomBytes(12).toString('hex');
const WRONG_PW = 'wrong-' + randomBytes(8).toString('hex');
const admin = (() => {
  if (!ADMIN_URL) return { user: '', password: '', host: '', port: 5432, database: '' };
  const parsed = fromUrl(ADMIN_URL);
  assert.ok(parsed.user && parsed.password);
  return { ...parsed, user: parsed.user, password: parsed.password };
})();
const adminDb = { ...admin, database: DB, ssl: 'disable' as const };
const url = (user: string, password: string, database = DB) => `postgres://${user}:${encodeURIComponent(password)}@${admin.host}:${admin.port}/${database}`;

/** 관리자 권한으로 SQL을 실행한다(우리 읽기 전용 세션을 거치지 않는다). */
async function sql(text: string, database = DB, user = admin.user, password = admin.password) {
  const client = new pg.Client({ host: admin.host, port: admin.port, database, user, password });
  await client.connect();
  try { return await client.query(text); } finally { await client.end(); }
}

// 명령을 돌릴 때마다 화면에 나온 것을 모아 두었다가, 끝에서 비밀번호가 한 번도 나오지 않았는지 본다.
const printed: string[] = [];
const work = mkdtempSync(join(tmpdir(), 'axioth-db-pg-'));
const project = join(work, 'project');
const LINK = JSON.stringify({ url: 'https://workspace.axioth.com', project: 'p', name: 'p', dir: '.' });
function axioth(args: string[], { env = {}, input = '' } = {}) {
  return new Promise<{ status: number | string, stdout: string, stderr: string }>((done) => {
    const child = execFile(process.execPath, [bin, 'db', ...args], {
      cwd: project, encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, HOME: work, AXIOTH_CONFIG_DIR: join(work, 'cfg'), ...env },
    }, (error, stdout, stderr) => {
      printed.push(stdout, stderr);
      done({ status: error ? error.code ?? 1 : 0, stdout, stderr });
    });
    assert.ok(child.stdin);
    child.stdin.end(input);
  });
}
const asAdmin = { env: { AXIOTH_PG_URL: ADMIN_URL ? url(admin.user, admin.password) : '' } };

before(async () => {
  if (skip) return;
  mkdirSync(join(project, '.axioth'), { recursive: true });
  writeFileSync(join(project, '.axioth', 'project.json'), LINK);
  await sql(`CREATE DATABASE ${DB}`, admin.database);
  await sql(ORIGINAL + ROWS);
  await sql('ANALYZE');
});
after(async () => {
  rmSync(work, { recursive: true, force: true });
  if (skip) return;
  await sql(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`, admin.database);
  await sql(`DROP ROLE IF EXISTS ${READER}`, admin.database).catch(() => {});
});

/** 파서가 읽은 스키마에서 견줄 것만: 테이블, 열(이름, 값 종류, NULL 허용, 주석, 값 목록), 기본 키, 외래 키, 유일 키, 주석. 순서는 맞춘다. */
const shape = (schema: ReturnType<typeof parseDdl>) => schema.tables.map((t) => ({
  name: t.name, comment: t.comment, pk: t.pk,
  columns: t.columns.map((c) => ({ name: c.name, xsd: xsdOf(c.type), nullable: c.nullable, comment: c.comment, enumValues: c.enumValues })),
  fks: t.fks.map((f) => `${f.columns} -> ${f.table}(${f.refColumns})`).sort(),
  uniques: t.uniques.map((u) => u.join(',')).sort(),
})).sort((a, b) => a.name.localeCompare(b.name));

test('the DDL read from the database parses to the same tables and keys as the DDL that made it', { skip }, async () => {
  const out = join(work, 'schema.sql');
  const r = await axioth(['schema', '--out', out], asAdmin);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /테이블 5개, 열 24개, 외래 키 4개 \(crm, public\)/);
  const read = parseDdl(readFileSync(out, 'utf8'));
  const original = parseDdl(ORIGINAL);
  assert.deepEqual(read.warnings, []);
  assert.deepEqual(original.warnings, []);
  assert.deepEqual(shape(read), shape(original));
  // 견준 것이 비어 있지 않은지: 키와 주석과 값 목록이 실제로 들어 있다.
  const book = read.tables.find((t) => t.name === 'book');
  assert.ok(book);
  assert.deepEqual(book.pk, ['id']);
  assert.deepEqual(book.fks, [{ columns: ['author_id'], table: 'author', refColumns: ['id'] }]);
  assert.equal(book.comment, 'A book the library owns; one row per copy');
  assert.deepEqual(present(book.columns.find((c: { name: string }) => c.name === 'status')).enumValues, ['in', 'out', 'lost']);
  assert.deepEqual(present(read.tables.find((t) => t.name === 'refund')).fks, [{ columns: ['order_id', 'order_line'], table: 'order', refColumns: ['id', 'line'] }]);
  assert.deepEqual(present(read.tables.find((t) => t.name === 'order')).pk, ['id', 'line']);
  assert.deepEqual(present(read.tables.find((t) => t.name === 'contact')).fks, [{ columns: ['author_id'], table: 'author', refColumns: ['id'] }]);

  // 읽어 낸 DDL은 PostgreSQL이 그대로 받는다: 빈 DB에 넣고 다시 읽으면 같은 글이 나온다.
  const copy = DB + '_copy';
  await sql(`CREATE DATABASE ${copy}`, admin.database);
  try {
    await sql(readFileSync(out, 'utf8'), copy);
    const again = await axioth(['schema'], { env: { AXIOTH_PG_URL: url(admin.user, admin.password, copy) } });
    const body = (text: string) => text.replace(/^--.*\n/, '');
    assert.equal(body(again.stdout), body(readFileSync(out, 'utf8')));
  } finally {
    await sql(`DROP DATABASE ${copy} WITH (FORCE)`, admin.database);
  }
});

test('--json carries the same schema with types as PostgreSQL names them, and nothing about how to connect', { skip }, async () => {
  const r = await axioth(['schema', '--json', '--schema', 'public'], asAdmin);
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(r.stdout);
  assert.deepEqual([json.format, json.database, json.schemas], ['axioth.schema/1', DB, ['public']]);
  assert.deepEqual(json.tables.map((t: { name: string }) => t.name), ['author', 'book', 'order', 'refund']);
  const book = json.tables[1];
  assert.equal(book.estimatedRows, 7);
  assert.deepEqual(book.primaryKey, ['id']);
  assert.deepEqual(book.foreignKeys, [{ columns: ['author_id'], schema: 'public', table: 'author', refColumns: ['id'] }]);
  assert.deepEqual(book.columns.find((c: { name: string }) => c.name === 'added'), { name: 'added', type: 'timestamp with time zone', nullable: true, comment: null });
  assert.deepEqual(present(json.tables[3].columns.find((c: { name: string }) => c.name === 'reason')).enumValues, ['damaged', "it's late"]);
  for (const hidden of [admin.host + ':', String(admin.port), admin.user + '@']) assert.ok(!r.stdout.includes(hidden), hidden);
  // --table: 이름만, 또는 스키마를 붙여.
  const one = JSON.parse((await axioth(['schema', '--json', '--table', 'crm.contact', '--table', 'author'], asAdmin)).stdout);
  assert.deepEqual(one.tables.map((t: { schema: string, name: string }) => t.schema + '.' + t.name), ['crm.contact', 'public.author']);
});

test('enum types become value lists, and tables of extensions and partitions are left out', { skip }, async () => {
  await sql(`CREATE SCHEMA extra; CREATE TYPE extra.mood AS ENUM ('ok', 'it''s sad');
    CREATE TABLE extra.diary (day date NOT NULL, mood extra.mood, blob bytea) PARTITION BY RANGE (day);
    CREATE TABLE extra.diary_2026 PARTITION OF extra.diary FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');`);
  try {
    const r = await axioth(['schema', '--schema', 'extra'], asAdmin);
    assert.equal(r.status, 0, r.stderr);
    const read = parseDdl(r.stdout);
    assert.deepEqual(read.tables.map((t) => t.name), ['diary']);
    assert.deepEqual(present(read.tables[0].columns.find((c: { name: string }) => c.name === 'mood')).enumValues, ['ok', "it's sad"]);
    assert.match(r.stdout, /^CREATE TYPE extra\.mood AS ENUM \('ok', 'it''s sad'\);$/m);
    // 타입과 스키마까지 들어 있어 빈 DB에서 그대로 실행된다.
    const copy = DB + '_enum';
    await sql(`CREATE DATABASE ${copy}`, admin.database);
    try { await sql(r.stdout, copy); } finally { await sql(`DROP DATABASE ${copy} WITH (FORCE)`, admin.database); }
  } finally {
    await sql('DROP SCHEMA extra CASCADE');
  }
});

test('writes fail inside the session even for a superuser, and only one statement is accepted at a time', { skip }, async () => {
  const attempts = [
    ["INSERT INTO author (name) VALUES ('x')", '25006'],
    ["UPDATE book SET title = 'x'", '25006'],
    ['DELETE FROM book', '25006'],
    ['TRUNCATE "order"', '25006'],
    ['CREATE TABLE sneaky (id int)', '25006'],
    ['DROP TABLE refund', '25006'],
    // 스냅샷을 잡은 뒤에는 트랜잭션을 읽기·쓰기로 바꿀 수 없다.
    ['SET TRANSACTION READ WRITE', '25001'],
    // 확장 프로토콜은 한 번에 한 문장만 받는다.
    ["SELECT 1; INSERT INTO author (name) VALUES ('x')", '42601'],
    ["COMMIT; INSERT INTO author (name) VALUES ('x')", '42601'],
  ];
  for (const [text, code] of attempts) {
    const session = await openReadOnly(adminDb);
    try {
      await assert.rejects(session.query(text), (e) => e instanceof Error && 'code' in e && e.code === code, text);
    } finally {
      await session.close();
    }
  }
  // 트랜잭션을 끝내고 나와도 세션 기본값이 읽기 전용이다.
  const session = await openReadOnly(adminDb);
  try {
    await session.query('COMMIT');
    await assert.rejects(session.query("INSERT INTO author (name) VALUES ('x')"), (e) => e instanceof Error && 'code' in e && e.code === '25006');
    assert.match(session.asOf, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  } finally {
    await session.close();
  }
  // 아무것도 바뀌지 않았다.
  const { rows: [counts] } = await sql(`SELECT (SELECT count(*) FROM author)::int AS authors, (SELECT count(*) FROM book)::int AS books, to_regclass('sneaky') AS sneaky, to_regclass('refund')::text AS refund`);
  assert.deepEqual(counts, { authors: 3, books: 7, sneaky: null, refund: 'refund' });
});

test('time limits stop a slow statement, a wait for a lock and an idle transaction', { skip }, async () => {
  const within = async (seconds: number, work: () => Promise<unknown>) => { const start = Date.now(); await work(); const took = (Date.now() - start) / 1000; assert.ok(took < seconds, `${took}초 걸림`); };
  // 문장 시간 제한.
  let session = await openReadOnly(adminDb, { timeouts: { statement: 1 } });
  try {
    await within(4, () => assert.rejects(session.query('SELECT pg_sleep(20)'), (e) => e instanceof Error && 'code' in e && e.code === '57014'));
  } finally { await session.close(); }

  // 잠금 대기 제한: 다른 연결이 테이블을 잠근 동안.
  const locker = new pg.Client({ host: admin.host, port: admin.port, database: DB, user: admin.user, password: admin.password });
  await locker.connect();
  await locker.query('BEGIN; LOCK TABLE book IN ACCESS EXCLUSIVE MODE');
  try {
    session = await openReadOnly(adminDb, { timeouts: { lock: 1 } });
    try {
      await within(4, () => assert.rejects(session.query('SELECT count(*) FROM book'), (e) => e instanceof Error && 'code' in e && e.code === '55P03'));
    } finally { await session.close(); }
    // 명령줄에서도 기다리다 멈추고 이유를 말한다. --timeout은 문장 시간 제한이다.
    const r = await axioth(['sample', 'book', '--timeout', '1'], asAdmin);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /시간 제한\(1초\)을 넘어 멈췄습니다|잠근 테이블/);
  } finally {
    await locker.query('ROLLBACK');
    await locker.end();
  }

  // 트랜잭션을 연 채 쉬면 서버가 세션을 끊는다.
  session = await openReadOnly(adminDb, { timeouts: { idle: 1 } });
  try {
    await new Promise((r) => setTimeout(r, 2200));
    await assert.rejects(session.query('SELECT 1'));
  } finally { await session.close(); }
});

test('a role that can write is reported with the SQL for a read-only role; that role then connects without a warning and cannot write', { skip }, async () => {
  const warned = await axioth(['test'], asAdmin);
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stdout, /읽기 전용 예\. 기준 시각/);
  assert.match(warned.stdout, /주의: 이 역할은 슈퍼유저입니다/);
  assert.match(warned.stdout, /주의: 이 역할은 테이블 5개에 쓸 수 있습니다/);
  assert.match(warned.stdout, /읽기 복제본/);
  assert.equal((await axioth(['test', '--strict'], asAdmin)).status, 1);

  // 출력된 SQL을 관리자가 그대로 실행한다(역할 이름과 비밀번호만 바꿔서).
  const printedSql = warned.stdout.split('\n').filter((l) => /^  (CREATE|GRANT|ALTER) /.test(l)).map((l) => l.trim());
  assert.equal(printedSql.length, 1 + 1 + 3 * 2 + 1);
  assert.ok(printedSql.every((l) => l.includes('axioth_reader')));
  await sql(printedSql.join('\n').replaceAll('axioth_reader', READER).replace(/PASSWORD '[^']*'/, `PASSWORD '${READER_PW}'`));

  // 그 역할로 연결을 저장한다. 비밀번호는 표준 입력으로 준다.
  const added = await axioth(['add', 'reader', '--host', admin.host, '--port', String(admin.port), '--database', DB, '--user', READER, '--password-stdin'], { input: READER_PW + '\n' });
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /권한      이 역할은 읽기만 할 수 있습니다\./);
  assert.doesNotMatch(added.stdout, /주의:/);
  const file = join(work, 'cfg', 'connections.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).reader.password, READER_PW);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const tested = await axioth(['test', 'reader', '--strict']);
  assert.equal(tested.status, 0, tested.stderr);
  assert.match(tested.stdout, /연결      reader \(비밀번호: connections\.json\)/);

  // 읽기는 된다: 스키마가 관리자로 읽은 것과 같다.
  const asReader = await openReadOnly({ ...adminDb, user: READER, password: READER_PW });
  try {
    assert.deepEqual((await inspect(asReader)).warnings, []);
    assert.equal((await readSchema(asReader)).tables.length, 5);
  } finally { await asReader.close(); }
  // 쓰기는 우리 세션 밖에서 직접 붙어도 안 된다: 권한이 없고, 역할의 기본값도 읽기 전용이다.
  await assert.rejects(sql("INSERT INTO author (name) VALUES ('x')", DB, READER, READER_PW), (e) => e instanceof Error && 'code' in e && (e.code === '25006' || e.code === '42501'));
  // 세션 기본값을 스스로 풀어도 권한이 없어 막힌다.
  const direct = new pg.Client({ host: admin.host, port: admin.port, database: DB, user: READER, password: READER_PW });
  await direct.connect();
  try {
    await direct.query('SET default_transaction_read_only = off');
    for (const text of ["INSERT INTO author (name) VALUES ('x')", 'DELETE FROM book', 'CREATE TABLE crm.sneaky (id int)', 'CREATE TABLE public.sneaky (id int)']) await assert.rejects(direct.query(text), (e) => e instanceof Error && 'code' in e && e.code === '42501', text);
  } finally { await direct.end(); }
});

test('sample shows five rows by default, as many as asked up to the limit, and never fetches a masked column', { skip }, async () => {
  const five = await axioth(['sample', 'book'], asAdmin);
  assert.equal(five.status, 0, five.stderr);
  assert.equal(five.stdout.trim().split('\n').length, 1 + 5);
  assert.match(five.stderr, /public\.book: 5행/);
  assert.equal((await axioth(['sample', 'book', '-n', '3'], asAdmin)).stdout.trim().split('\n').length, 1 + 3);
  assert.equal((await axioth(['sample', 'book', '-n', '2000'], asAdmin)).stdout.trim().split('\n').length, 1 + 7);
  const over = await axioth(['sample', 'book', '-n', '2001'], asAdmin);
  assert.equal(over.status, 1);
  assert.match(over.stderr, /1에서 2000 사이/);

  const masked = await axioth(['sample', 'author', '--mask', 'email', '--mask', 'name', '--json'], asAdmin);
  assert.equal(masked.status, 0, masked.stderr);
  const json = JSON.parse(masked.stdout);
  assert.deepEqual(json.rows.map((r: Record<string, string | null>) => [r.id, r.name, r.email, r.born]), [['1', '***', '***', '1970-01-02'], ['2', '***', '***', null], ['3', '***', '***', null]]);
  assert.deepEqual(json.columns.filter((c: { hidden: boolean }) => c.hidden).map((c: { name: string }) => c.name), ['name', 'email']);
  for (const value of ['Kim', 'kim@example.org', "O'Neil"]) assert.ok(!(masked.stdout + masked.stderr).includes(value), value);
  const unknown = await axioth(['sample', 'author', '--mask', 'nope'], asAdmin);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /가릴 열을 찾지 못했습니다: nope/);
  assert.match((await axioth(['sample', 'nope'], asAdmin)).stderr, /테이블 nope을 찾지 못했습니다/);
  assert.equal((await axioth(['sample', 'crm.contact'], asAdmin)).status, 0);
  // 테이블 이름은 값으로만 쓰인다: 이름에 SQL을 넣어도 실행되지 않는다.
  assert.match((await axioth(['sample', 'book; DROP TABLE refund'], asAdmin)).stderr, /찾지 못했습니다/);
  assert.equal((await sql("SELECT to_regclass('refund')::text AS t")).rows[0].t, 'refund');

  // --insert로 낸 행은 읽어 낸 DDL과 함께 파서가 다시 읽는다.
  const insert = await axioth(['sample', 'book', '--insert', '-n', '2', '--mask', 'group'], asAdmin);
  assert.equal(insert.status, 0, insert.stderr);
  assert.match(insert.stdout, /^-- 뺀 열: group\(가림\)$/m);
  const ddl = (await axioth(['schema', '--table', 'book'], asAdmin)).stdout;
  const [book] = parseDdl(ddl + insert.stdout).tables;
  assert.deepEqual(book.rows.map((r) => [r.id, r.title, r.author_id, r.status, r.price, r.pages, r.rating]), [[1, 'One', 1, 'in', 9.5, 100, 4.5], [2, 'Two, again', 1, 'out', null, 200, null]]);
  assert.equal('group' in book.rows[0], false);
});

test('past the limits the command stops and says which schema holds how much; a narrower choice goes through', { skip }, async () => {
  // 열 1,600개(한도 1,500)와, public에 이미 있는 이름의 테이블.
  const columns = Array.from({ length: 100 }, (_, i) => `c${i} integer`).join(', ');
  await sql('CREATE SCHEMA wide; ' + Array.from({ length: 16 }, (_, i) => `CREATE TABLE wide.t${i} (${columns});`).join(' '));
  await sql('CREATE SCHEMA twin; CREATE TABLE twin.book (id integer PRIMARY KEY);');
  try {
    const all = await axioth(['schema'], asAdmin);
    assert.equal(all.status, 1);
    assert.equal(all.stdout, '');
    assert.match(all.stderr, /열과 외래 키가 1,629개입니다\(한도 1,500개\)/);
    assert.match(all.stderr, /이름이 같은 테이블이 여러 스키마에 있습니다: public\.book = twin\.book/);
    assert.match(all.stderr, /^  wide  테이블 16개, 열과 외래 키 1600개$/m);
    assert.match(all.stderr, /^  public  테이블 4개, 열과 외래 키 24개$/m);
    assert.match(all.stderr, /--schema <이름>이나 --table <이름>/);
    const twins = await axioth(['schema', '--schema', 'public', '--schema', 'twin'], asAdmin);
    assert.equal(twins.status, 1);
    assert.match(twins.stderr, /이름이 같은 테이블/);
    const narrow = await axioth(['schema', '--schema', 'public', '--schema', 'crm'], asAdmin);
    assert.equal(narrow.status, 0, narrow.stderr);
    assert.equal(parseDdl(narrow.stdout).tables.length, 5);
    const forced = await axioth(['schema', '--no-limit', '--json'], asAdmin);
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(JSON.parse(forced.stdout).tables.length, 22);
    // 표본에서는 스키마를 붙여야 한다.
    assert.match((await axioth(['sample', 'book'], asAdmin)).stderr, /여러 스키마에 있습니다.*public\.book, twin\.book/);
  } finally {
    await sql('DROP SCHEMA wide CASCADE; DROP SCHEMA twin CASCADE;');
  }
});

test('a failed connection says why without repeating the password', { skip }, async () => {
  const wrong = await axioth(['test'], { env: { AXIOTH_PG_URL: url(admin.user, WRONG_PW) } });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /접속하지 못했습니다: 비밀번호가 맞지 않습니다/);
  const none = await axioth(['add', 'nopw', '--host', admin.host, '--port', String(admin.port), '--database', DB, '--user', admin.user]);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /비밀번호가 없습니다/);
  assert.match((await axioth(['test'], { env: { AXIOTH_PG_URL: url(admin.user, admin.password, 'no_such_db_' + id) } })).stderr, /DB no_such_db_\w+가 없습니다/);
  assert.match((await axioth(['test'], { env: { AXIOTH_PG_URL: `postgres://${admin.user}:${WRONG_PW}@127.0.0.1:1/${DB}` } })).stderr, /서버가 연결을 받지 않습니다/);
  // 실패한 add는 아무것도 저장하지 않는다.
  const file = join(work, 'cfg', 'connections.json');
  assert.equal(existsSync(file) && 'nopw' in JSON.parse(readFileSync(file, 'utf8')), false);
});

// 맨 끝에 돈다: 위의 모든 명령이 화면에 낸 것과 만든 파일을 훑는다.
test('no password reached the screen or the project folder; the saved one is in connections.json alone', { skip }, async () => {
  // PGPASSWORD로 준 비밀번호는 저장되지 않는다.
  const env = await axioth(['add', 'envpw', '--host', admin.host, '--port', String(admin.port), '--database', DB, '--user', READER], { env: { PGPASSWORD: READER_PW } });
  assert.equal(env.status, 0, env.stderr);
  assert.match(env.stdout, /비밀번호는 저장하지 않았습니다/);
  assert.equal((await axioth(['schema', '--db', 'envpw', '--out', 'schema.sql'], { env: { PGPASSWORD: READER_PW } })).status, 0);
  assert.equal((await axioth(['sample', 'book', '--db', 'envpw'], { env: { PGPASSWORD: READER_PW } })).status, 0);

  assert.ok(printed.length > 40);
  const screen = printed.join('\n');
  for (const [label, secret] of [['관리자', admin.password], ['읽기 역할', READER_PW], ['틀린 비밀번호', WRONG_PW]]) {
    assert.ok(!screen.includes(secret), `${label} 비밀번호가 출력에 나왔다`);
    assert.ok(!screen.includes(encodeURIComponent(secret)), `${label} 비밀번호가 출력에 나왔다`);
  }
  // 프로젝트 폴더: 연결 파일에는 처음 저장한 연결의 이름만 더해졌고, 새로 생긴 것은 schema.sql뿐이며, 어디에도 비밀번호가 없다.
  assert.deepEqual(JSON.parse(readFileSync(join(project, '.axioth', 'project.json'), 'utf8')), { ...JSON.parse(LINK), db: 'reader' });
  const files = readdirSync(project, { recursive: true, encoding: 'utf8' }).filter((f) => statSync(join(project, f)).isFile()).sort();
  assert.deepEqual(files, [join('.axioth', 'project.json'), 'schema.sql']);
  for (const f of files) for (const secret of [admin.password, READER_PW]) assert.ok(!readFileSync(join(project, f), 'utf8').includes(secret), f);
  // 설정 폴더: connections.json 하나. 저장하기로 한 연결에만 비밀번호가 있다.
  assert.deepEqual(readdirSync(join(work, 'cfg')), ['connections.json']);
  const saved = JSON.parse(readFileSync(join(work, 'cfg', 'connections.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['envpw', 'reader']);
  assert.equal(saved.reader.password, READER_PW);
  assert.equal('password' in saved.envpw, false);
  assert.ok(!JSON.stringify(saved).includes(admin.password));
  // 서버 쪽 기록: 우리가 보낸 문장에 비밀번호가 실리지 않는다(연결할 때의 인증 교환에만 쓰인다).
  const { rows } = await sql(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE '%${READER_PW}%' AND pid <> pg_backend_pid()`);
  assert.equal(rows[0].n, 0);
});
