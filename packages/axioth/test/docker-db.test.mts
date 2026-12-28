import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dockerVault } from '../src/serve/docker-vault.mjs';
import { createApp } from '../src/serve/app.mjs';
import { gatekeeper } from '../src/serve/security.mjs';

test('Docker vault binds encrypted connections and snapshots to one project across restarts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'docker-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keys = join(root, 'keys'), vault = join(root, 'vault'), source = join(root, 'loads', 'first');
  for (const dir of [keys, vault, source]) await mkdir(dir, { recursive: true });
  const store = await dockerVault(keys, vault, 'host.docker.internal');
  const conn = { password: 'local-example-only' };
  await store.save('a', conn);
  const encrypted = await readFile(join(vault, 'a'));
  assert.ok(!encrypted.includes(conn.password));
  await writeFile(join(vault, 'b'), encrypted);
  await assert.rejects(store.load('b'));
  await writeFile(join(source, 'data.nq'), 'private data');
  await store.snapshot('a', root, 'first');
  const file = join(vault, 'a-first', 'data.nq');
  assert.ok(!(await readFile(file)).includes('private data'));
  const next = await dockerVault(keys, vault, 'host.docker.internal');
  assert.deepEqual(await next.load('a'), conn);
  await next.forget('a');
  assert.equal(await store.load('a'), null);
  await assert.rejects(next.restore('b', join(root, 'other')));
  assert.equal(await next.restore('a', join(root, 'restored')), 'first');
  assert.equal(await readFile(join(root, 'restored/loads/first/data.nq'), 'utf8'), 'private data');
  await writeFile(file, 'corrupt');
  await assert.rejects(next.restore('a', join(root, 'broken')));
  await rm(join(keys, 'master'));
  await assert.rejects(dockerVault(keys, vault, 'host.docker.internal'));
});

test('Docker only advertises DB and load to the configured origin and enforces local approval', async () => {
  const origin = 'https://workspace.example', port = 17894, host = '127.0.0.1:' + port;
  const unexpected = async (): Promise<never> => assert.fail('Unexpected vault access');
  const vault = { localHost: 'host.docker.internal', secure: true, load: unexpected, save: unexpected, forget: unexpected };
  const desktop = { origin, vault, database: true, background: true };
  const gate = gatekeeper({ origins: [origin], port, desktop, scopes: [] });
  const app = createApp({ desktop, port, gate, dir: '/tmp', root: '/tmp', version: 'test' });
  const request = (path: string, extra: Record<string, string> = {}, method = 'GET') => app(new Request('http://' + host + path, {
    method, headers: { host, origin, ...extra },
  }));
  assert.equal((await request('/v1/status', { host: 'localhost:17894' })).status, 421);
  assert.equal((await request('/v1/status', { origin: 'https://wrong.example' })).status, 403);
  const status: { dbPlatform: string } = await (await request('/v1/status')).json();
  assert.equal(status.dbPlatform, 'docker');
  for (const path of ['/mcp', '/v1/pair', '/v1/remember', '/v1/llm/run']) {
    assert.equal((await request(path, {}, 'POST')).status, 404);
  }
  for (const path of ['/db-helper', '/load-helper']) assert.equal((await request(path, {}, 'POST')).status, 403);
  const { token, scopes } = gate.load(origin, { restored: true, projectId: 'project', close: async () => {} });
  assert.deepEqual(scopes, ['graph:read']);
  const headers = { authorization: 'Bearer ' + token, 'x-axioth-project': 'project' };
  assert.equal((await request('/v1/load/start', headers, 'POST')).status, 403);
  assert.equal((await request('/v1/model', { ...headers, 'x-axioth-project': 'other' })).status, 403);
});
