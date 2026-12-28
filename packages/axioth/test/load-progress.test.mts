import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LoadProgress } from '../src/r2rml/progress.mjs';
import { gatekeeper, PAIRING, TOKEN_HOURS } from '../src/serve/security.mjs';
import { IncompleteLoad } from '../src/r2rml/coverage.mjs';
import { countsByMap, runPlan } from '../src/r2rml/execute.mjs';
import { openReadOnly } from '../src/db/session.mjs';
import { skip, sql, tempDatabase } from './helpers/pg.mjs';

const source = { map: 'books', views: [], columns: [], sql: 'SELECT * FROM books', quads: () => [] };

test('ETA requires a known denominator and sustained recent throughput on the last table', () => {
  let now = 0;
  const p = new LoadProgress(['books'], () => now);
  p.start();
  p.enter(source, 0);
  p.tableCount = 1;
  for (let i = 0; i < 4; i++) {
    now += 1000;
    p.batch(false, 2000, 5000);
  }
  assert.equal(p.snapshot('read').etaMs, undefined);
  p.totalRows = 10000;
  assert.equal(p.snapshot('read').etaMs, 1000);
  assert.equal(p.snapshot('validate').etaMs, undefined);
  now += 5000;
  assert.equal(p.snapshot('read').etaMs, undefined);
  assert.equal(p.snapshot('read').processedRows, 8000);
  p.finish();
  now += 5000;
  assert.equal(p.snapshot('read').elapsedMs, 9000);
});

test('load sessions survive restore churn, remain private and expire without polling', async () => {
  const origin = 'https://workspace.axioth.com';
  let now = 0;
  let closed = false;
  const gate = gatekeeper({ desktop: { database: true }, origins: [origin], port: 4317, now: () => now,
    onEnd: s => { if (s.localLoad?.running) closed = true; } });
  const load = { projectId: 'library', close: async () => {} };
  const { token } = gate.load(origin, { ...load, running: true });
  for (let i = 0; i <= PAIRING.sessions; i++) gate.load(origin, { ...load, restored: true });
  assert.ok(gate.session(origin, 'Bearer ' + token)?.localLoad?.running);
  assert.equal(gate.session('https://other.invalid', 'Bearer ' + token), null);
  assert.equal(closed, false);
  now += TOKEN_HOURS * 3600000;
  await gate.checkMemories();
  assert.ok(closed);
  assert.equal(gate.session(origin, 'Bearer ' + token), null);
});

test('source count honors LIMIT, duplicates and NULL, excluding join fanout', { skip }, async t => {
  const db = await tempDatabase('progress');
  t.after(db.drop);
  await sql('CREATE TABLE books(id integer); INSERT INTO books VALUES (1),(1),(NULL),(2)', db.name);
  const session = await openReadOnly({ ...db.conn, user: db.conn.user!, password: db.conn.password! });
  try {
    const progress = new LoadProgress(['books', 'books']);
    const stages: string[] = [];
    await runPlan(session, [{ ...source, sql: source.sql + ' LIMIT 3' },
      { ...source, joinStep: true, sql: 'SELECT a.id FROM books a CROSS JOIN books b' }], () => {}, {
      progress, stage: name => stages.push(name), batch: 2,
    });
    assert.deepEqual(stages, ['count', 'read', 'join']);
    assert.equal(progress.totalRows, 3);
    assert.equal(progress.processedRows, 3);
    assert.equal(progress.joinRows, 16);
    assert.equal(progress.tableCount, 1);
    const timedOut = new LoadProgress(['books']);
    await runPlan({ ...session, async queryText(text) {
      if (text.startsWith('SELECT count(*)')) throw Object.assign(new Error(), { code: '57014' });
      return session.queryText(text);
    } }, [source], () => {}, { progress: timedOut });
    assert.equal(timedOut.totalRows, undefined);
    assert.equal(timedOut.processedRows, 4);
    const incomplete = new LoadProgress(['books']);
    await assert.rejects(runPlan(session, [{ ...source, classStep: true }], () => {}, {
      progress: incomplete, checkRow: () => { throw new IncompleteLoad(); },
    }), IncompleteLoad);
    assert.equal(incomplete.missingRows, 1);
  } finally { await session.close(); }
});

test('distinct maps sharing a local name keep their own row counts and warnings', () => {
  const first = { map: 'books', rows: 2, quads: 4 };
  const second = { map: 'books', rows: 5, quads: 9, skipped: [
    { column: 'edition', datatype: 'http://www.w3.org/2001/XMLSchema#integer', reason: 'empty' as const, rows: 1 },
  ] };
  assert.deepEqual(countsByMap([source, source, { ...source, joinStep: true }], [first, second, { map: 'books', rows: 3, quads: 3 }]),
    [first, { ...second, quads: 12 }]);
});
