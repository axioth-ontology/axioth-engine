// axioth serve의 DB 주소를 진짜 PostgreSQL에 대고 확인한다: 범위마다 열리는 것, 표본의 한도와 가리기, 오류에 주소와 비밀번호가 없는 것.
// AXIOTH_TEST_PG_URL이 있을 때만 돈다.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDdl } from '@axioth/core/ddl';
import { startServer } from '../src/commands/serve.mjs';
import { saveConnection } from '../src/db/connections.mjs';
import { admin, mustNotSkip, skip, sql, tempDatabase } from './helpers/pg.mjs';

mustNotSkip(test);

const APP = 'https://workspace.axioth.com';
const work = mkdtempSync(join(tmpdir(), 'axioth-serve-pg-'));
const project = join(work, 'project');
const saved = { AXIOTH_CONFIG_DIR: process.env.AXIOTH_CONFIG_DIR, AXIOTH_DATA_DIR: process.env.AXIOTH_DATA_DIR, AXIOTH_PG_URL: process.env.AXIOTH_PG_URL, PGPASSWORD: process.env.PGPASSWORD };
let db, server;
const logs = [];

function call(method, path, { token, body, origin = APP } = {}) {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? null : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port: server.port, method, path, headers: { host: `127.0.0.1:${server.port}`, origin, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(text ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {}) } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || 'null'), text: data }));
    });
    req.on('error', reject);
    req.end(text ?? undefined);
  });
}
async function pair(scopes) {
  const verifier = randomBytes(24).toString('hex');
  const asked = await call('POST', '/v1/pair', { body: { challenge: createHash('sha256').update(verifier).digest('hex'), scopes } });
  for (;;) { const r = await call('POST', '/v1/pair/token', { body: { request: asked.json.request, verifier } }); if (r.status !== 202) return r.json.token; await new Promise((x) => setTimeout(x, 20)); }
}

before(async () => {
  if (skip) return;
  db = await tempDatabase('serve');
  await sql(`CREATE TABLE author (id integer PRIMARY KEY, name text NOT NULL, email text);
    CREATE TABLE book (id integer PRIMARY KEY, title text NOT NULL, author_id integer REFERENCES author (id));
    COMMENT ON TABLE book IS 'A book';
    INSERT INTO author SELECT n, 'Author ' || n, 'a' || n || '@private.example' FROM generate_series(1, 30) AS n;
    INSERT INTO book VALUES (1, 'One', 1), (2, 'Two', 2);`, db.name);
  mkdirSync(join(project, '.axioth'), { recursive: true });
  // 이 테스트는 서버를 같은 프로세스에서 띄운다: 설정 폴더와 자료 폴더를 임시 폴더로 돌린다.
  Object.assign(process.env, { AXIOTH_CONFIG_DIR: join(work, 'cfg'), AXIOTH_DATA_DIR: join(work, 'data') });
  delete process.env.AXIOTH_PG_URL;
  delete process.env.PGPASSWORD;
  await saveConnection('library', { ...db.conn });
  await saveConnection('broken', { ...db.conn, password: 'wrong-' + randomBytes(6).toString('hex') });
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ db: 'library' }));
  server = await startServer({ root: project, port: 0, approve: async () => true, log: (line) => logs.push(line) });
});
after(async () => {
  await server?.close();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(work, { recursive: true, force: true });
  if (db) await db.drop();
});

test('db:schema opens the tables, keys and comments as JSON and as DDL the parser reads; db:sample opens rows within the limits', { skip }, async () => {
  const schemaToken = await pair(['db:schema']), sampleToken = await pair(['db:sample']), graphToken = await pair(['graph:read']);
  const schema = await call('GET', '/v1/db/schema', { token: schemaToken });
  assert.equal(schema.status, 200);
  assert.deepEqual(schema.json.schema.tables.map((t) => [t.name, t.columns.length, t.primaryKey, t.comment]), [['author', 3, ['id'], null], ['book', 3, ['id'], 'A book']]);
  assert.deepEqual(parseDdl(schema.json.ddl).tables.map((t) => [t.name, t.fks]), [['author', []], ['book', [{ columns: ['author_id'], table: 'author', refColumns: ['id'] }]]]);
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
  server = await startServer({ root: project, port: 0, approve: async () => true, log: (line) => logs.push(line) });
  const again = await pair(['db:schema', 'db:sample']);
  for (const [method, path, body] of [['GET', '/v1/db/schema'], ['POST', '/v1/db/sample', { table: 'author' }]]) {
    const r = await call(method, path, { token: again, body });
    assert.deepEqual([r.status, r.json], [502, { error: 'db_unreachable' }]);
  }
  // 이전 서버의 토큰은 새 서버에서 통하지 않는다(토큰은 떠 있는 동안만 산다).
  assert.equal((await call('GET', '/v1/db/schema', { token })).status, 401);
  await server.close();
  // 설정에 적힌 이름의 연결이 없다.
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ db: 'missing' }));
  server = await startServer({ root: project, port: 0, approve: async () => true, log: (line) => logs.push(line) });
  const third = await pair(['db:schema']);
  const none = await call('GET', '/v1/db/schema', { token: third });
  assert.deepEqual([none.status, none.json.error], [409, 'no_db']);
  assert.ok(!logs.join('\n').includes('wrong-'));
});
