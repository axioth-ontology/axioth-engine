import './helpers/guard.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { DbTable } from '@axioth/core/db-schema';
import { projection } from '../src/db/projection.mjs';
import { kindOf, quote } from '../src/db/catalog.mjs';
import { readSample, readSchema } from '../src/db/schema.mjs';
import { openReadOnly } from '../src/db/session.mjs';
import { prepareLoad } from '../src/r2rml/materialize.mjs';
import { gatekeeper } from '../src/serve/security.mjs';
import { databaseReads } from '../src/serve/db-read.mjs';
import { runPlan } from '../src/r2rml/execute.mjs';

const mapping = { kind: 'mapping', path: 'orders.ttl', text: `@prefix rr: <http://www.w3.org/ns/r2rml#>.
  <urn:orders> rr:logicalTable [rr:tableName "orders"];
  rr:subjectMap [rr:template "urn:order:{id}"; rr:class <urn:Order>];
  rr:predicateObjectMap [rr:predicate <urn:amount>; rr:objectMap [rr:column "amount"]].` };
const plan = () => prepareLoad({ found: [mapping], mappings: [mapping], base: 'https://example.org/', limitRows: 100 }).steps;
const table: DbTable = {
  schema: 'shop', name: 'orders', comment: null, estimatedRows: null, primaryKey: ['id'], foreignKeys: [], uniques: [],
  columns: ['id','amount','private_note'].map(name => ({ name, type: name === 'amount' ? 'decimal' : 'int', nullable: false, comment: null })),
};

test('dialect projections use only catalog identifiers and reject views, ambiguity and drift', () => {
  assert.equal(quote(true, 'a`b'), '`a``b`');
  assert.equal(quote(false, 'a]b'), '[a]]b]');
  assert.equal(kindOf(false,'timestamp'), 'binary');
  assert.equal(kindOf(true,'timestamp'), 'timestamp');
  for (const my of [true,false]) {
    const [step] = plan();
    const other = { ...table, schema: 'other' };
    assert.throws(() => projection(my,[table,other],step));
    step.sql = 'untrusted';
    const { sql, kinds } = projection(my,[table],step);
    assert.deepEqual(kinds,['integer','decimal']);
    assert.doesNotMatch(sql,/private_note|untrusted|\*/);
    assert.match(sql,my ? /LIMIT 100/ : /TOP \(100\)/);
    assert.throws(() => projection(my,[other],step));
    assert.throws(() => projection(my,[{ ...table, columns: table.columns.slice(0,1) }],step));
    assert.throws(() => projection(my,[table],{ ...step, views: ['SELECT 1'] }));
  }
});

// Opt in only with disposable fixtures. No fallback to a user profile or CLI connection.
for (const driver of ['postgres','mysql','sqlserver'] as const) {
  const port = Number(process.env['AXIOTH_FIXTURE_' + driver.toUpperCase()]);
  test(driver + ' reader projects and materializes the same approved columns', { skip: !port }, async t => {
    const password = process.env.AXIOTH_FIXTURE_PASSWORD;
    assert.ok(password);
    const conn = { driver, host: '127.0.0.1', port, user: 'reader', database: 'fixture', password, ssl: 'disable' };
    if (process.env.AXIOTH_FIXTURE_BULK) {
      const origin = 'http://localhost:3179';
      const gate = gatekeeper({ origins: [origin], port: 17890 });
      const grant = gate.database(origin,'fixture',conn,false,true);
      const session = gate.session(origin,'Bearer ' + grant.token)!;
      const read = databaseReads(2 * 1024 * 1024, () => () => {});
      const signal = new AbortController().signal;
      const ids = new Set<string>();
      let input: Record<string, unknown> = { table: 'bulk_rows', columns: ['label','id'] };
      let count = 0, pages = 0;
      for (;;) {
        const result = await read(session,input,signal);
        assert.ok('rows' in result);
        const json = JSON.stringify(result);
        assert.ok(Buffer.byteLength(json) <= 2 * 1024 * 1024);
        assert.ok(!json.includes('never-read'));
        pages++;
        for (const [,id] of result.rows) {
          assert.ok(id);
          ids.add(id);
          count++;
        }
        if (result.cursor === null) break;
        input = { cursor: result.cursor };
      }
      assert.ok(pages > 1);
      assert.equal(count,12001);
      assert.equal(ids.size,count);
      assert.ok(ids.has('12001'));
    }
    const db = await openReadOnly(conn);
    t.after(() => db.close());
    const orders = (await readSchema(db)).tables.find(t => t.name === 'orders');
    assert.deepEqual(orders?.primaryKey,['id']);
    assert.equal(orders?.foreignKeys[0].table,'places');
    const sample = await readSample(db,'orders',{ select: ['amount','id'] });
    assert.deepEqual(sample.columns.map(c => c.name),['amount','id']);
    assert.ok(sample.rows.some(([amount,id]) => id === '1' && amount === '12.3400'));
    await assert.rejects(readSample(db,'orders',{ select: ['missing'] }), { error: 'columns' });
    const graph: string[] = [];
    await runPlan(db,plan(),text => graph.push(text),{ batch: 1 });
    assert.match(graph.join(''), /urn:order:1/);
    assert.doesNotMatch(graph.join(''), /private_note|never-read|omit/);
  });
}
