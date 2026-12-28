import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../src/commands/serve.mjs';
import { checkStatements } from '../src/serve/load-policy.mjs';
import { skip, sql, tempDatabase } from './helpers/pg.mjs';

test('only restricted relational statements can reach load preflight', async () => {
  const check = (sql: string) => checkStatements([{ sql, views: [] }]);
  await check('SELECT id, lower(name) FROM books');
  assert.deepEqual(await check('SELECT *, ROW_NUMBER() OVER () AS __axioth_row, rtrim(code) AS trimmed FROM "public"."books"'), ['public.books']);
  await assert.rejects(check('SELECT ROW_NUMBER() OVER (ORDER BY pg_sleep(1)) FROM books'));
  for (const text of ['SELECT pg_sleep(1)', 'SELECT * FROM pg_catalog.pg_authid', 'SELECT 1; SELECT 2',
    "SELECT set_config('x','y',true)", 'SELECT * INTO other FROM books', 'SELECT public.lower(name) FROM books',
    'WITH x AS (DELETE FROM books RETURNING id) SELECT * FROM x', 'SELECT id::regproc FROM books']) await assert.rejects(check(text));
});

test('inline DB approval and one-use local load coexist, pin graph and preserve prior results on cancellation and bad dates', { skip }, async t => {
  const work = await mkdtemp(join(tmpdir(), 'axioth-approval-'));
  Object.assign(process.env, { AXIOTH_DATA_DIR: join(work, 'data'), AXIOTH_CONFIG_DIR: join(work, 'cfg') });
  const db = await tempDatabase('approval');
  const user = 'reader_' + randomBytes(6).toString('hex'), password = randomBytes(18).toString('hex');
  let server: import('../src/commands/serve.mjs').DesktopServer;
  t.after(async () => {
    await server?.close();
    await db.drop();
    await sql('DROP ROLE IF EXISTS ' + user);
    await rm(work, { recursive: true, force: true });
  });
  await sql(`CREATE ROLE ${user} LOGIN PASSWORD '${password}';
    CREATE SCHEMA catalog;
    CREATE SCHEMA archive;
    CREATE TABLE catalog.items (id int);
    CREATE TABLE archive.items (id int);
    GRANT USAGE ON SCHEMA catalog, archive TO ${user};
    GRANT SELECT ON catalog.items TO ${user};
    CREATE TABLE books (id integer, released text);
    INSERT INTO books VALUES(1, ''), (2, '2025-01-01');
    GRANT SELECT ON books TO ${user};`, db.name);
  const origin = 'https://workspace.axioth.com', projectId = 'library';
  server = await startServer({ root: work, desktop: { origin, database: true, background: true } });
  const local = 'http://127.0.0.1:' + server.port;
  async function request(path: string, body?: unknown, token?: string | null, project = projectId, site = origin) {
    const response = await fetch(local + path, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { origin: site, 'x-axioth-project': project, authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
    return response.json();
  }
  const helper = (path: string, args: object) => request(path, { origin, projectId, ...args }, null, projectId, local);
  const info = await request('/v1/status');
  assert.ok(info.dbInline && info.localLoad);
  const tested = await helper('/db-helper', { action: 'test', ...db.conn, user, password });
  const schema = await helper('/db-helper', { action: 'approve', ticket: tested.ticket, save: true });
  assert.equal((await request('/v1/load/start', {}, schema.token)).error, 'scope');
  const files = [{ path: 'books.ttl', kind: 'mapping', text: `@prefix rr: <http://www.w3.org/ns/r2rml#>.
    <urn:book> rr:logicalTable [rr:tableName "books"];
    rr:subjectMap [rr:template "urn:book:{id}"; rr:class <urn:Book>];
    rr:predicateObjectMap [rr:predicate <urn:released>; rr:objectMap [rr:column "released"; rr:datatype <http://www.w3.org/2001/XMLSchema#date>]].` }];
  const check = { action: 'check', base: 'https://example.org/', files };
  assert.equal((await request('/load-helper', { origin, projectId, ...check })).error, 'origin');
  assert.equal((await helper('/load-helper', { ...check, files: [{ ...files[0], path: '../outside.ttl' }] })).error, 'mapping');
  assert.equal((await helper('/load-helper', { ...check, files: [{ ...files[0], text: files[0].text.replace('books', 'missing') }] })).error, 'schema');
  const outside = { ...check, files: [{ ...files[0], text: files[0].text.replace('rr:tableName "books"', 'rr:sqlQuery "SELECT /* 도서 */ id, id::text AS released FROM items"') }] };
  assert.deepEqual((await helper('/load-helper', outside)).tables, ['catalog.items']);
  await sql(`GRANT SELECT ON archive.items TO ${user}`, db.name);
  assert.equal((await helper('/load-helper', outside)).error, 'schema');
  async function run(emptyAsNull: boolean, cancel = false, revokeRead = false) {
    const { ticket } = await helper('/load-helper', { ...check, emptyAsNull });
    assert.ok(ticket);
    const approve = { action: 'approve', ticket };
    assert.equal((await helper('/load-helper', { ...approve, projectId: 'other' })).error, 'expired');
    const { token } = await helper('/load-helper', approve);
    assert.equal((await helper('/load-helper', approve)).error, 'expired');
    const start = '/v1/load/start';
    assert.equal((await request(start, {}, token, 'other')).error, 'project');
    assert.equal((await request(start, { sql: 'SELECT 1' }, token)).error, 'input');
    if (revokeRead) await sql(`REVOKE SELECT ON books FROM ${user}`, db.name);
    let job = await request(start, {}, token);
    if (cancel) await request('/v1/load/cancel', {}, token);
    assert.equal((await request(start, {}, token)).error, 'duplicate');
    for (let n = 0; job.status === 'running' && n < 200; n++) {
      await delay(20);
      job = await request('/v1/load/status', undefined, token);
    }
    assert.deepEqual(await request('/v1/load/status', undefined, token), job);
    assert.equal((await request('/v1/load/status', undefined, token, 'other')).error, 'project');
    assert.equal((await request('/v1/load/status', undefined, token, projectId, 'https://other.invalid')).status, undefined);
    return { token, ...job };
  }
  const first = await run(true);
  assert.equal(first.status, 'succeeded');
  assert.equal(first.triples, 3);
  assert.equal(first.totalRows, 2);
  assert.equal(first.processedRows, 2);
  assert.equal(first.quads, 3);
  assert.equal(first.missingRows, 0);
  assert.equal(first.skippedValues, 1);
  assert.equal(first.stage, 'done');
  assert.ok(first.elapsedMs > 0);
  assert.equal((await run(false)).status, 'failed');
  await sql("UPDATE books SET released='invalid'", db.name);
  assert.equal((await run(true)).status, 'failed');
  assert.equal((await run(true, true)).status, 'cancelled');
  assert.equal((await run(true, false, true)).error, 'permission');
  await sql(`GRANT SELECT ON books TO ${user}`, db.name);
  assert.equal((await request('/v1/status', undefined, first.token)).load.id, first.id);
  assert.ok((await request('/v1/db/schema', undefined, schema.token)).schema);
  assert.equal((await request('/v1/query', { query: 'ASK { <urn:book:1> a <urn:Book> }' }, first.token)).load.id, first.id);
});
