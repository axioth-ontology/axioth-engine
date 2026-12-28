// axioth serve의 DB 주소를 진짜 PostgreSQL에 대고 확인한다: 범위마다 열리는 것, 표본의 한도와 가리기, 응답 크기와 동시 세션의 한도,
// 프로젝트 설정이 가리킨 연결만 여는 것, 오류에 주소와 비밀번호가 없는 것.
// AXIOTH_TEST_PG_URL이 있을 때만 돈다.
import './helpers/guard.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDdl } from '@axioth/core/ddl';
import { type ServerEvent as Event, startServer } from '../src/commands/serve.mjs';
import { removeConnection, saveConnection } from '../src/db/connections.mjs';
import { DB_SESSIONS, MAX_SAMPLE_BYTES } from '../src/serve/app.mjs';
import { admin, mustNotSkip, skip, sql, tempDatabase } from './helpers/pg.mjs';
import { pagePair } from './helpers/pairing.mjs';

mustNotSkip(test);

const APP = 'https://workspace.axioth.com';
const work = mkdtempSync(join(tmpdir(), 'axioth-serve-pg-'));
const project = join(work, 'project');
const saved = { AXIOTH_CONFIG_DIR: process.env.AXIOTH_CONFIG_DIR, AXIOTH_DATA_DIR: process.env.AXIOTH_DATA_DIR, AXIOTH_PG_URL: process.env.AXIOTH_PG_URL, PGPASSWORD: process.env.PGPASSWORD };
let db: Awaited<ReturnType<typeof tempDatabase>>, server: Awaited<ReturnType<typeof startServer>>;
interface DbReply {
  status: number;
  text: string;
  json: {
    schema: { tables: { name: string; columns: unknown[]; primaryKey: string[]; comment: string | null }[] };
    ddl: string; problems: unknown[]; limits: object; table: string; rows: unknown[][];
    columns: { name: string }[]; asOf: string; truncated?: boolean; maxBytes: number;
    error?: string; db: string | null;
  };
}
const logs: string[] = [];

function call(method: string, path: string, { token, body, origin = APP }: { token?: string; body?: unknown; origin?: string } = {}) {
  return new Promise<DbReply>((resolve, reject) => {
    const text = body === undefined ? null : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port: server.port, method, path, headers: { host: `127.0.0.1:${server.port}`, origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(text ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {}) } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(data || 'null'), text: data }));
    });
    req.on('error', reject);
    req.end(text ?? undefined);
  });
}
const events: Event[] = [];
/** 페이지가 하는 짝짓기 그대로(helpers/pairing.mjs). 사람은 터미널에 뜬 코드를 읽어 적는다. */
async function pair(scopes: string[]) {
  const r = await pagePair({ call: (port, method, path, options) => call(method, path, { body: options.body && JSON.parse(options.body) }), origin: APP, port: server.port, scopes, codes: () => events.findLast((e) => e.type === 'code')?.code });
  assert.ok('token' in r && r.token);
  return r.token;
}
const start = () => startServer({ root: project, port: 0, notify: (e) => events.push(e), log: (line) => logs.push(line) });

before(async () => {
  if (skip) return;
  db = await tempDatabase('serve');
  await sql(`CREATE TABLE author (id integer PRIMARY KEY, name text NOT NULL, email text);
    CREATE TABLE book (id integer PRIMARY KEY, title text NOT NULL, author_id integer REFERENCES author (id));
    COMMENT ON TABLE book IS 'A book';
    INSERT INTO author SELECT n, 'Author ' || n, 'a' || n || '@private.example' FROM generate_series(1, 30) AS n;
    INSERT INTO book VALUES (1, 'One', 1), (2, 'Two', 2);
    CREATE TABLE big (id integer PRIMARY KEY, body text);
    INSERT INTO big SELECT n, repeat(chr(64 + n), 900000) FROM generate_series(1, 5) AS n;
    CREATE VIEW slow AS SELECT 1 AS n FROM pg_sleep(1.5);`, db.name);
  mkdirSync(join(project, '.axioth'), { recursive: true });
  // 이 테스트는 서버를 같은 프로세스에서 띄운다: 설정 폴더와 자료 폴더를 임시 폴더로 돌린다.
  Object.assign(process.env, { AXIOTH_CONFIG_DIR: join(work, 'cfg'), AXIOTH_DATA_DIR: join(work, 'data') });
  delete process.env.AXIOTH_PG_URL;
  delete process.env.PGPASSWORD;
  const { user } = db.conn;
  assert.ok(user);
  await saveConnection('library', { ...db.conn, user });
  await saveConnection('broken', { ...db.conn, user, password: 'wrong-' + randomBytes(6).toString('hex') });
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ db: 'library' }));
  server = await start();
});
after(async () => {
  await server?.close();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(work, { recursive: true, force: true });
  if (db) await db.drop();
});

test('db:schema opens the tables, keys and comments as JSON and as DDL the parser reads; db:sample opens rows within the limits', { skip }, async () => {
  assert.ok(admin && db.conn.password);
  const schemaToken = await pair(['db:schema']), sampleToken = await pair(['db:sample']), graphToken = await pair(['graph:read']);
  const schema = await call('GET', '/v1/db/schema', { token: schemaToken });
  assert.equal(schema.status, 200);
  assert.deepEqual(schema.json.schema.tables.filter((t) => ['author', 'book'].includes(t.name)).map((t) => [t.name, t.columns.length, t.primaryKey, t.comment]), [['author', 3, ['id'], null], ['book', 3, ['id'], 'A book']]);
  assert.deepEqual(parseDdl(schema.json.ddl).tables.filter((t) => ['author', 'book'].includes(t.name)).map((t) => [t.name, t.fks]), [['author', []], ['book', [{ columns: ['author_id'], table: 'author', refColumns: ['id'] }]]]);
  assert.deepEqual([schema.json.problems, schema.json.limits], [[], { chars: 100000, items: 1500 }]);
  // 구조에는 행의 값이 없고, 어디에 붙었는지도 없다.
  for (const hidden of ['private.example', 'Author 1', db.conn.password, `${admin.host}:${admin.port}`]) assert.ok(!schema.text.includes(hidden), hidden);
  assert.deepEqual((await call('GET', '/v1/db/schema?table=book', { token: schemaToken })).json.schema.tables.map((t) => t.name), ['book']);
  assert.deepEqual((await call('GET', '/v1/db/schema?schema=nope', { token: schemaToken })).json.schema.tables, []);

  // 표본: 기본 5행, 달라고 한 만큼(최대 2,000행), 가린 열은 값이 오지 않는다.
  const five = await call('POST', '/v1/db/sample', { token: sampleToken, body: { table: 'author' } });
  assert.deepEqual([five.status, five.json.table, five.json.rows.length, five.json.columns.map((c) => c.name)], [200, 'public.author', 5, ['id', 'name', 'email']]);
  assert.match(five.json.asOf, /^\d{4}-\d\d-\d\dT/);
  assert.equal((await call('POST', '/v1/db/sample', { token: sampleToken, body: { table: 'public.author', rows: 2000 } })).json.rows.length, 30);
  const masked = await call('POST', '/v1/db/sample', { token: sampleToken, body: { table: 'author', rows: 3, mask: ['email'] } });
  assert.deepEqual([masked.json.columns[2], masked.json.rows.map((r) => r[2])], [{ name: 'email', type: 'text', hidden: 'masked' }, [null, null, null]]);
  assert.ok(!masked.text.includes('private.example'));
  for (const [body, error] of [[{ table: 'author', rows: 2001 }, 'rows'], [{ table: 'author', rows: 0 }, 'rows'], [{ rows: 5 }, 'table'], [{ table: 'author', mask: 'email' }, 'mask']]) assert.equal((await call('POST', '/v1/db/sample', { token: sampleToken, body })).json.error, error, JSON.stringify(body));
  // 없는 테이블, 없는 열, 이름에 넣은 SQL: 읽을 수 있는 말로 거절하고 아무것도 실행하지 않는다.
  for (const body of [{ table: 'nope' }, { table: 'author', mask: ['nope'] }, { table: 'author; DROP TABLE book' }, { table: 'author" WHERE true --' }]) {
    const r = await call('POST', '/v1/db/sample', { token: sampleToken, body });
    assert.deepEqual([r.status, r.json.error], [400, 'db'], JSON.stringify(body));
  }
  assert.equal((await sql("SELECT to_regclass('book')::text AS t", db.name)).rows[0].t, 'book');

  // 응답의 크기 상한: 큰 셀이 든 표는 들어가는 행까지만 오고, 잘렸다고 알린다.
  const big = await call('POST', '/v1/db/sample', { token: sampleToken, body: { table: 'big', rows: 5 } });
  assert.deepEqual([big.status, big.json.rows.length, big.json.truncated, big.json.maxBytes], [200, 2, true, MAX_SAMPLE_BYTES]);
  assert.ok(big.text.length < MAX_SAMPLE_BYTES + 4096);
  assert.equal(five.json.truncated, undefined);
  // DB 세션은 한 번에 정해진 수까지만 연다: 느린 요청을 여럿 보내면 넘치는 것은 429를 받고, DB에는 그 수만큼만 붙는다.
  const burst = Array.from({ length: 8 }, () => call('POST', '/v1/db/sample', { token: sampleToken, body: { table: 'slow' } }));
  await new Promise((r) => setTimeout(r, 600));
  const open = Number((await sql("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'axioth' AND datname = current_database()", db.name)).rows[0].n);
  const answers = await Promise.all(burst);
  assert.deepEqual(answers.map((r) => r.status).sort(), [200, 200, 429, 429, 429, 429, 429, 429]);
  assert.equal(answers.find((r) => r.status === 429)?.json.error, 'db_busy');
  assert.ok(open >= 1 && open <= DB_SESSIONS, `열린 세션 ${open}개`);
  assert.equal((await call('POST', '/v1/db/sample', { token: sampleToken, body: { table: 'author' } })).status, 200);

  // 범위는 섞이지 않는다.
  assert.deepEqual((await call('POST', '/v1/db/sample', { token: schemaToken, body: { table: 'author' } })).json, { error: 'scope', needs: 'db:sample' });
  assert.deepEqual((await call('GET', '/v1/db/schema', { token: sampleToken })).json, { error: 'scope', needs: 'db:schema' });
  assert.equal((await call('GET', '/v1/db/schema', { token: graphToken })).status, 403);
  assert.equal((await call('GET', '/v1/db/schema')).status, 401);
  // 기록에는 행의 값도 비밀번호도 없다.
  const text = logs.join('\n');
  for (const hidden of ['private.example', 'Author 1', db.conn.password, schemaToken, sampleToken]) assert.ok(!text.includes(hidden), hidden);
  assert.match(text, /POST \/v1\/db\/sample 200 https:\/\/workspace\.axioth\.com \d+ms/);
});

test('when the database cannot be reached or none is set, the answer says so without the address or the password', { skip }, async () => {
  const token = await pair(['db:schema', 'db:sample']);
  await server.close();
  // 틀린 비밀번호로 저장된 연결.
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ db: 'broken' }));
  server = await start();
  const again = await pair(['db:schema', 'db:sample']);
  for (const [method, path, body] of [['GET', '/v1/db/schema'], ['POST', '/v1/db/sample', { table: 'author' }]] as const) {
    const r = await call(method, path, { token: again, body });
    assert.deepEqual([r.status, r.json], [502, { error: 'db_unreachable' }]);
  }
  // 이전 서버의 토큰은 새 서버에서 통하지 않는다(토큰은 떠 있는 동안만 산다).
  assert.equal((await call('GET', '/v1/db/schema', { token })).status, 401);
  await server.close();
  // 설정에 적힌 이름의 연결이 없다.
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ db: 'missing' }));
  server = await start();
  const third = await pair(['db:schema']);
  const none = await call('GET', '/v1/db/schema', { token: third });
  assert.deepEqual([none.status, none.json.error], [409, 'no_db']);
  await server.close();

  // 프로젝트 설정에 db가 없으면 DB를 열지 않는다. 저장해 둔 연결이 하나뿐이어도, 환경 변수에 주소가 있어도 그렇다.
  // (검토에서는 설정이 없는데도 하나뿐인 저장 연결의 행이 읽혔다.) status가 말하는 것과 실제가 같다.
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({}));
  await removeConnection('broken');
  assert.ok(db.conn.password);
  process.env.AXIOTH_PG_URL = `postgres://${db.conn.user}:${encodeURIComponent(db.conn.password)}@${db.conn.host}:${db.conn.port}/${db.conn.database}`;
  try {
    server = await start();
    assert.equal(server.db, null);
    // DB를 열지 않는 서버는 db 범위의 연결 요청부터 거절한다: 터미널에 "DB의 표본 행"을 허락해 달라고 띄우지 않는다.
    const shown = events.length;
    const refused = await call('POST', '/v1/pair', { body: { scopes: ['db:schema', 'db:sample'], client: randomBytes(32).toString('base64url') } });
    assert.deepEqual([refused.status, refused.json, events.length], [400, { error: 'scopes', allowed: ['graph:read', 'metrics:write'] }, shown]);
    const unset = await pair(['graph:read']);
    assert.equal((await call('GET', '/v1/status', { token: unset })).json.db, null);
    for (const [method, path, body] of [['GET', '/v1/db/schema'], ['POST', '/v1/db/sample', { table: 'author' }]] as const) {
      const r = await call(method, path, { token: unset, body });
      assert.deepEqual([r.status, r.json.error, r.text.includes('Author 1')], [403, 'scope', false], path);
    }
    await server.close();
    // 설정에 이름을 적으면 그 연결을 열고, status도 그 이름을 말한다.
    writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ db: 'library' }));
    server = await start();
    assert.equal(server.db, 'library');
    const set = await pair(['db:schema']);
    assert.equal((await call('GET', '/v1/status', { token: set })).json.db, 'library');
    assert.equal((await call('GET', '/v1/db/schema?table=book', { token: set })).status, 200);
  } finally {
    delete process.env.AXIOTH_PG_URL;
  }
  assert.ok(!logs.join('\n').includes('wrong-'));
});
