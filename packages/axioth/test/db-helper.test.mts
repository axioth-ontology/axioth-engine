import './helpers/guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDesktop, windowsLauncher } from '../src/commands/desktop.mjs';
import { databaseVault } from '../src/serve/db-vault.mjs';
import { readFile, readdir } from 'node:fs/promises';
import { configDir } from '../src/config.mjs';
import { join } from 'node:path';

const origin = 'http://localhost:3179';
const uri = 'axioth://db?' + new URLSearchParams({ origin });
// Chrome on Windows canonicalizes the authority before dispatching the URI.
const chromeUri = uri.replace('db?', 'db/?');
const projectId = 'project-1';

test('DB app link cannot launch AI, accept another origin, or carry credentials', async t => {
  for (const raw of [uri + '&password=a', uri + '#a', uri.replace('db?', 'db/untrusted?'), uri.replace('3179', '3333')]) await assert.rejects(openDesktop(raw, { origin }), /Invalid/);
  const server = await openDesktop(chromeUri, { origin, approve: () => assert.fail() });
  t.after(() => server.close());
  const address = 'http://127.0.0.1:' + server.port;
  await checkEmbedding(address);
  const status = await fetch(address + '/v1/status', { headers: { origin } });
  const info: { dbDesktop: boolean } = await status.json();
  assert.deepEqual(info.dbDesktop, true);
  assert.equal((await fetch(address + '/v1/llm', { headers: { origin } })).status, 404);
  const page = await fetch(address + '/db-helper');
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.match(page.headers.get('cache-control') ?? '', /no-store/);
  for (const [sender, site] of [[origin, origin], [address, 'https://example.org']]) {
    const response = await fetch(address + '/db-helper', {
      method: 'POST', headers: { origin: sender, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'options', origin: site, projectId }),
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
});

test('Windows app launcher resolves only the current installer command and forwards a single literal argument', () => {
  const launch = new Function('require', 'process', '__dirname', windowsLauncher(origin, null));
  const calls: unknown[][] = [];
  const cmd = '@node "%~dp0versions\\1.2.0+abc\\bin\\axioth.mjs" %*\r\n';
  const fake = { readFileSync: () => cmd, join, spawn(...args: unknown[]) { calls.push(args); return { unref() {} }; } };
  launch(() => fake, { argv: ['node', 'desktop.cjs', chromeUri], execPath: 'node' }, 'app');
  assert.deepEqual(calls[0][1], [join('app', 'versions', '1.2.0+abc', 'bin', 'axioth.mjs'), 'desktop', 'open', origin, chromeUri]);
});

test('saved secrets are isolated and either encrypted or process-only', async () => {
  const vault = databaseVault(), key = 'a'.repeat(64);
  const conn = { host: 'localhost', port: 5432, database: 'example', user: 'tester', ssl: 'disable', password: 'secret-marker-한글' };
  await vault.save(key, conn);
  assert.deepEqual(await vault.load(key), conn);
  assert.ok(!await vault.load('b'.repeat(64)));
  if (vault.secure) {
    for (const file of await readdir(configDir())) assert.ok(!(await readFile(join(configDir(), file), 'utf8')).includes(conn.password));
    assert.deepEqual(await databaseVault().load(key), conn);
  } else assert.ok(!await databaseVault().load(key));
  await vault.forget(key);
  assert.ok(!await vault.load(key));
});

test('PostgreSQL helper grants only the tested project and scopes', { skip: !process.env.AXIOTH_HELPER_TEST_URL }, async t => {
  const server = await openDesktop(uri, { origin });
  t.after(() => server.close());
  const address = 'http://127.0.0.1:' + server.port;
  assert.ok(process.env.AXIOTH_HELPER_TEST_URL);
  const url = new URL(process.env.AXIOTH_HELPER_TEST_URL);
  const conn = { host: url.hostname, port: Number(url.port), user: url.username, password: url.password, database: url.pathname.slice(1), ssl: 'disable' };
  const local = async (action: string, options: object): Promise<{ ticket?: string; error?: string; token?: string }> => {
    const response = await fetch(address + '/db-helper', {
      method: 'POST', headers: { origin: address, 'content-type': 'application/json' },
      body: JSON.stringify({ origin, projectId, action, ...options }),
    });
    const text = await response.text();
    assert.ok(!text.includes(conn.password));
    return JSON.parse(text);
  };
  assert.equal((await local('test', { ...conn, password: 'wrong' })).error, 'password');
  for (const sample of [false, true]) {
    const { ticket } = await local('test', sample ? { source: 'saved' } : conn);
    assert.ok(ticket);
    assert.equal((await local('approve', { projectId: 'another', ticket })).error, 'expired');
    const session = await local('approve', { ticket, save: !sample, sample });
    assert.ok(session.token);
    assert.equal((await local('approve', { ticket })).error, 'expired');
    const headers = { origin, authorization: 'Bearer ' + session.token, 'x-axioth-project': projectId, 'content-type': 'application/json' };
    const schema = address + '/v1/db/schema';
    assert.equal((await fetch(schema, { headers: { ...headers, 'x-axioth-project': 'other' } })).status, 403);
    const data: { schema: { database: string } } = await (await fetch(schema, { headers })).json();
    assert.equal(data.schema.database, 'PostgreSQL');
    assert.ok(!JSON.stringify(data).includes(conn.password));
    const res = await fetch(address + '/v1/db/sample', { headers, method: 'POST', body: JSON.stringify({ table: 'public.example' }) });
    assert.equal(res.status, sample ? 200 : 403);
    assert.equal((await fetch(address + '/v1/pair/revoke', { headers, method: 'POST' })).status, 200);
    assert.equal((await fetch(schema, { headers })).status, 401);
  }
});

async function checkEmbedding(address: string) {
  const get = (params: Record<string, string>) => fetch(address + '/db-helper?' + new URLSearchParams(params));
  const invalid: Record<string, string>[] = [{ origin }, { origin, projectId: 'bad/id' }, { origin: origin + '0', projectId }, { origin, projectId, extra: '' }];
  for (const params of invalid) {
    assert.equal((await get(params)).status, 403);
  }
  const page = await get({ origin, projectId });
  assert.equal(page.headers.get('content-security-policy')?.split('frame-ancestors ')[1].split(';')[0], origin);
  assert.equal(page.headers.get('x-frame-options'), null);
  assert.equal(page.headers.get('access-control-allow-origin'), null);
  const match = (await page.text()).match(/<script[^>]*>([\s\S]+)<\/script>/);
  assert.ok(match);
  const script = match[1];
  type Receive = (event: { source: object; origin: string; data: { type: string; projectId: string; scopes: string[] } }) => Promise<void>;
  let receive: Receive | undefined, requests = 0;
  const parent = { postMessage(data: unknown, target: string) {
    assert.deepEqual(data, { type: 'axioth.db.ready', projectId });
    assert.equal(target, origin);
  } };
  const frame = { parent, top: parent, addEventListener(type: string, fn: Receive) { if (type === 'message') receive = fn; }, removeEventListener() {} };
  new Function('window', 'document', 'fetch', script)(frame, { getElementById: () => ({}) }, () => { requests++; throw new TypeError(); });
  const data = { type: 'axioth.db.open', projectId, scopes: ['db:schema'] };
  assert.ok(receive);
  const event = { source: parent, origin, data };
  for (const changed of [{ source: {} }, { origin: origin + '0' }, { data: { ...data, projectId: 'wrong' } }, { data: { ...data, scopes: ['llm:run'] } }]) {
    await receive({ ...event, ...changed });
  }
  assert.equal(requests, 0);
  await receive(event);
  assert.equal(requests, 1);
}
