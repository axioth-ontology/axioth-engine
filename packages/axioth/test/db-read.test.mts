import './helpers/guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { gatekeeper } from '../src/serve/security.mjs';
import { databaseReads } from '../src/serve/db-read.mjs';

const origin = 'http://localhost:3179';
const conn = { host: '127.0.0.1', user: 'reader', database: 'fixture', port: 3306, ssl: 'disable' };
const start = { table: 'orders', columns: ['id'] };
const signal = new AbortController().signal;

function fixture(values: string[], idle?: number) {
  let active = 0, closed = 0, queries = 0;
  const gate = gatekeeper({ origins: [origin], port: 17890 });
  function grant(read = true) {
    const { token } = gate.database(origin,'project',conn,!read,read);
    const authorization = 'Bearer ' + token;
    return { authorization, auth: gate.session(origin,authorization)! };
  }
  const read = databaseReads(240, () => { active++; return () => active--; }, async () => {
    const unsupported = async (): Promise<never> => { throw Error('unexpected'); };
    return {
      asOf: 'now', database: 'fixture', user: 'reader', version: '8', timeouts: { connect: 1, statement: 1, lock: 1, idle: 1 },
      query: unsupported, queryText: unsupported, reassert: unsupported, async close() { closed++; },
      adapter: {
        my: true, version: '8', label: 'MySQL', close() {},
        async read(sql: string) {
          return sql.includes('COLUMNS') ? ['id','omit'].map(name => ['fixture','orders',name,'varchar','NO']) : [];
        },
        async *stream(sql: string) {
          queries++;
          assert.doesNotMatch(sql,/omit|\*|OFFSET|LIMIT/);
          for (const value of values) {
            if (value === 'fail') throw Error('driver details');
            yield [value];
          }
        },
      },
    };
  }, idle);
  return { read, grant, gate, counts: () => [active,closed,queries] };
}

test('full reads bind one snapshot and single-use cursors to a distinct approval', async () => {
  const values = Array.from({ length: 51 }, (_,i) => '한글' + i % 5);
  const { read, grant, counts } = fixture(values);
  const { auth } = grant();
  await assert.rejects(read(grant(false).auth,start,signal), { error: 'scope' });
  await assert.rejects(read(auth,{ ...start, sql: 'SELECT 1' },signal), { error: 'columns' });
  let chunk = await read(auth,start,signal);
  assert.ok('cursor' in chunk && chunk.cursor);
  await assert.rejects(read(grant().auth,{ cursor: chunk.cursor },signal), { error: 'cursor' });
  await assert.rejects(read(auth,start,signal), { error: 'db_busy' });
  const collected = [];
  for (;;) {
    assert.ok('rows' in chunk);
    assert.ok(Buffer.byteLength(JSON.stringify(chunk)) <= 240);
    collected.push(...chunk.rows.flat());
    if (!chunk.cursor) break;
    const cursor = chunk.cursor;
    const next = read(auth,{ cursor },signal);
    await assert.rejects(read(auth,{ cursor },signal), { error: 'db_busy' });
    chunk = await next;
    await assert.rejects(read(auth,{ cursor },signal), { error: 'cursor' });
  }
  assert.deepEqual(collected,values);
  assert.deepEqual(counts(),[0,1,1]);
});

test('cancel, revoke, shutdown, idle expiry and failed streams release reservations', async () => {
  for (const action of ['cancel','revoke','shutdown','idle']) {
    const { read, grant, gate, counts } = fixture(Array(30).fill('data'),10);
    const { auth, authorization } = grant();
    const result = await read(auth,start,signal);
    assert.ok('cursor' in result && result.cursor);
    const { cursor } = result;
    if (action === 'cancel') await read(auth,{ cursor, cancel: true },signal);
    if (action === 'revoke') gate.revoke(origin,authorization);
    if (action === 'shutdown') await gate.closeLoads();
    await delay(25);
    assert.deepEqual(counts(),[0,1,1]);
    await assert.rejects(read(auth,{ cursor },signal), { error: 'cursor' });
  }
  for (const [value,error] of [['fail','db'],['x'.repeat(300),'row_too_large']]) {
    const { read, grant, counts } = fixture([value]);
    await assert.rejects(read(grant().auth,start,signal), { error });
    assert.deepEqual(counts(),[0,1,1]);
  }
});
