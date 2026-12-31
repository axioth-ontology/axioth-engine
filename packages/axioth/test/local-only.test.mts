import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sync, Workspace } from '../src/index.mjs';
import { PROJECT, TOKEN } from './helpers/workspace.mjs';

const marker = 'SYNTHETIC_ROW_732';
const model = { path: 'model.ttl', text: '<urn:Book> a <http://www.w3.org/2002/07/owl#Class> .' };
const query = { path: 'book.rq', text: 'SELECT ?book WHERE { ?book a <urn:Book> }' };
const row = '<urn:book> <urn:name> "' + marker + '" .';
const cq = { things: [], questions: [{ id: 'CQ1', text: 'Which books?', sparql: query.text }] };
function client(answer: (path: string, method: string) => Response = () => Response.json({ files: [], localOnly: true })) {
  const calls: { path: string; method: string; body?: BodyInit | null }[] = [];
  const ws = new Workspace({ token: TOKEN, fetch: async (url, { method = 'GET', body } = {}) => {
    calls.push({ path: String(url), method, body });
    return answer(String(url), method);
  } });
  return { ws, calls };
}

test('SDK blocks the entire mixed write before any request, including raw and serialized bodies', async () => {
  const { ws, calls } = client();
  for (const file of [
    { path: 'one.nt', text: row }, { path: 'tiny.csv', text: marker },
    { path: 'DaTa/book.ttl', text: model.text }, { path: 'data/snapshot.manifest.json', text: '{}' },
    { ...model, kind: 'data' }, { ...model, kind: 'ontology', text: model.text + '\n' + row },
    { ...model, text: '<urn:x> a <urn:' + marker + '> .' },
    { ...model, text: '<urn:x> a <http://www.w3.org/2002/07/owl#NamedIndividual> .' },
    { ...query, text: query.text + ' VALUES ?book { "' + marker + '" }' },
    { ...query, text: 'INSERT DATA { ' + row + ' }' },
    { path: 'manifest.json', text: JSON.stringify([{ id: 'CQ1', expected: { values: [marker] } }]) },
    { path: 'rules.json', text: JSON.stringify({ chains: [], sample: [marker] }) },
    { path: 'report.json', text: JSON.stringify({ checkedAt: 1, values: 'omitted', results: [{ error: marker }] }) },
    { ...model, toJSON: () => ({ ...model, text: row }) },
  ]) await assert.rejects(ws.putFiles(PROJECT, { files: [query, file] }), /Local-only/);
  for (const changes of [{ remove: ['data/x.ttl'] }, { adopt: ['data/snapshot/part.nt'] }])
    await assert.rejects(ws.putFiles(PROJECT, changes), /Local-only/);
  for (const body of [{ ...cq, things: [marker] }, { ...cq, extraData: marker }, { ...cq, questions: [{ actual: marker }] }])
    await assert.rejects(ws.saveModel(PROJECT, body, 1), /Local-only/);
  await assert.rejects(ws.request('/projects/p/files', { method: 'PUT', body: { files: [model], sample: marker } }), /Local-only/);
  await assert.rejects(ws.reportSync(PROJECT, { kind: 'cli', client: 'cli', error: marker }), /Local-only/);
  assert.deepEqual(calls, []);
});

test('push and startup sync never send a partial batch or a failure report', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'local-only-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { ws, calls } = client();
  writeFileSync(join(dir, 'a.ttl'), model.text);
  writeFileSync(join(dir, 'z.ttl'), row);
  await assert.rejects(ws.push(PROJECT, dir, { prune: true }), /Local-only/);
  t.mock.method(globalThis, 'fetch', ws.fetch);
  const warnings: string[] = [];
  const options = { dsn: 'https://axp_' + 'a'.repeat(64) + '@workspace.example/' + PROJECT, warn: (s: string) => warnings.push(s) };
  await sync(dir, options);
  await sync(join(dir, marker), options);
  assert.equal(warnings.length, 2);
  assert.ok(!warnings.join('').includes(marker));
  assert.deepEqual(calls, []);
});

test('legacy servers and data path collisions allow discovery only', async () => {
  for (const localOnly of [undefined, false, true]) {
    const { ws, calls } = client(() => Response.json({ localOnly, files: [{ path: model.path, kind: 'data' }] }));
    await assert.rejects(ws.putFiles(PROJECT, { files: [model] }));
    await assert.rejects(ws.putFiles(PROJECT, { remove: [model.path] }));
    if (!localOnly) await assert.rejects(ws.saveModel(PROJECT, cq, 1));
    assert.ok(calls.length && calls.every(c => c.method === 'GET' && !c.body));
  }
});

test('definition writes survive, including a stale model retry that becomes unsafe', async () => {
  let revision = 0;
  const { ws, calls } = client((url, method) => {
    if (method === 'GET' && !url.endsWith('/files')) return Response.json({ revision: ++revision, model: cq });
    if (url.endsWith('/model')) return Response.json({ error: marker }, { status: 412 });
    return Response.json({ localOnly: true, files: [] });
  });
  await ws.putFiles(PROJECT, { files: [model, query, { path: 'manifest.json', text: '[{"id":"CQ1","question":"Books?","file":"book.rq"}]' }] });
  await assert.rejects(ws.updateModel(PROJECT, m => revision === 1 ? m : { ...m, extraData: marker }), /Local-only/);
  assert.equal(revision, 2);
  assert.equal(calls.filter(c => c.method === 'PUT').length, 2);
  assert.ok(!JSON.stringify(calls).includes(marker));
});

test('pruning a definition folder leaves legacy data alone and omits commit text', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'definitions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, model.path), model.text);
  const files = [
    { path: 'old.rq', kind: 'query' },
    { path: 'data/snapshot/part-1.nt', kind: 'ontology' },
    { path: 'legacy.ttl', kind: 'data' },
    { path: 'report.json', kind: 'verification' },
  ].map(f => ({ ...f, origin: 'source' }));
  const { ws, calls } = client(() => Response.json({ localOnly: true, files }));
  const result = await ws.push(PROJECT, dir, {
    as: '', prune: true, report: { kind: 'sdk', client: 'node' },
    commit: { sha: 'b'.repeat(40), message: marker },
  });
  assert.equal(result.removed, 1);
  const writes = calls.filter(c => c.method !== 'GET');
  assert.equal(writes.length, 2);
  assert.deepEqual(JSON.parse(String(writes[0].body)), { files: [model], remove: ['old.rq'] });
  assert.ok(!JSON.stringify(writes).includes(marker));
});

test('a server error is neither displayed verbatim nor forwarded to syncs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'definitions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, query.path), query.text);
  const { ws, calls } = client((url, method) => method === 'GET'
    ? Response.json({ localOnly: true, files: [] })
    : Response.json({ error: marker }, { status: 400 }));
  t.mock.method(globalThis, 'fetch', ws.fetch);
  const warnings: string[] = [];
  const result = await sync(dir, { dsn: 'https://axp_' + 'a'.repeat(64) + '@workspace.example/' + PROJECT, warn: s => warnings.push(s) });
  assert.equal(calls.filter(c => c.method === 'PUT').length, 1);
  assert.ok(!calls.some(c => c.path.endsWith('/syncs')));
  assert.ok(!JSON.stringify({ result, warnings, calls }).includes(marker));
});
