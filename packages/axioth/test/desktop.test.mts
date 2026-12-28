import './helpers/guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browser } from './helpers/remember.mjs';
import { createMemories } from '../src/serve/remember.mjs';
import { pairWithLocal, reconnectLocal, REMEMBER_VERSION } from '@axioth/core/pairing';
import desktop, { installedLauncher, openDesktop } from '../src/commands/desktop.mjs';
import { gatekeeper } from '../src/serve/security.mjs';
import { claudeCodeDriver } from '../src/serve/llm/drivers/claude-code.mjs';
import { createLlm } from '../src/serve/llm/runner.mjs';

const origin = 'http://localhost:3317';
const scopes = ['llm:run'];
const send: typeof fetch = (url, init = {}) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), origin } });
const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('desktop binds launch to approved origin, client, scope and remember choice exactly once', async () => {
  const client = 'a'.repeat(43), secret = 'A'.repeat(32);
  const desktop = { client, secret, until: Date.now() + 5000 };
  const gate = gatekeeper({ desktop, origins: [origin], port: 17899, scopes });
  const req = { client, launch: true, scopes };
  for (const change of [{ launch: false }, { client: 'b'.repeat(43) }, { scopes: ['graph:read'] }, { remember: {} }]) {
    assert.ok((await gate.request(origin, { ...req, ...change })).status >= 400);
  }
  const result = await gate.request(origin, req);
  assert.equal(result.status, 202);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.equal((await gate.request(origin, req)).status, 403);
  const url = 'axioth://connect?' + new URLSearchParams({ origin, client, secret, remember: '0' });
  for (const raw of [url + '&args=run', url + '&origin=evil', url.replace('3317', '3318'), url.replace('connect', 'exec')]) {
    await assert.rejects(openDesktop(raw, { origin, approve: () => assert.fail() }), /Invalid/);
  }
});

test('desktop pairs on loopback, handles denial and restarts without an installed project', async t => {
  const saved = { ...process.env };
  const home = mkdtempSync(join(tmpdir(), 'axioth-desktop-'));
  Object.assign(process.env, { HOME: home, AXIOTH_HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, PATH: home });
  t.after(() => { process.env = saved; rmSync(home, { recursive: true, force: true }); });
  for (const allowed of [false, true, true]) {
    const { options, kept } = browser(origin);
    let opening: ReturnType<typeof openDesktop> | undefined;
    const opened = () => { assert.ok(opening); return opening; };
    const paired = pairWithLocal({
      launch: true, scopes, remember: true, ...options, fetch: send, signal: AbortSignal.timeout(12000),
      onLaunch(url: string, client: string) {
        opening = openDesktop(url, { origin, approve(message) { assert.ok(message.includes(client.slice(0, 8))); return allowed; } });
      },
    });
    try {
      if (!allowed) { await assert.rejects(paired, { reason: 'cancelled' }); continue; }
      const s = await paired;
      assert.equal(s.port, (await opened()).port);
      assert.notEqual(s.port, 17880);
      assert.deepEqual(s.scopes, scopes);
      assert.ok(s.remembered);
      assert.equal((await reconnectLocal({ ...options, fetch: send })).port, s.port);
      const normal = gatekeeper({ origins: [origin], port: 17900, memories: createMemories() });
      const hello = { client: 'c'.repeat(43), version: REMEMBER_VERSION, memory: [...kept.values()][0].memory };
      assert.equal((await normal.startReconnect(origin, hello)).status, 404);
      assert.equal((await fetch(s.address + '/v1/status', { headers: { origin: 'https://evil.example' } })).status, 403);
      assert.equal((await send(s.address + '/v1/llm/login', post({ driver: 'codex' }))).status, 401);
      assert.equal((await s.fetch('/v1/llm/login', post({ driver: 'codex', argv: ['logout'] }))).status, 400);
      const list: { drivers: { id: string, account: string }[] } = await (await s.fetch('/v1/llm')).json();
      assert.deepEqual(list.drivers.map(d => [d.id, d.account]), [['codex', 'missing'], ['claude-code', 'missing']]);
    } finally { await (await opened()).close(); }
  }
});

test('official login arguments, session binding, cancellation, fresh status and key rejection', { skip: process.platform !== 'linux' }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'axioth-login-'));
  const file = join(home, 'claude'), mode = join(home, 'mode');
  writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs'), file = ${JSON.stringify(mode)}, mode = fs.readFileSync(file,'utf8');
const args = process.argv.slice(2).join(' ');
if (args === '--version') console.log('2.1');
else if (args === 'auth status') console.log(JSON.stringify({ loggedIn: mode !== 'none', authMethod: mode, email:'SECRET', loginExpiresAt:mode === 'expired' ? '2020-01-01' : null }));
else if (args === 'auth login --claudeai') { console.error('SECRET'); fs.writeFileSync(file, 'claude.ai'); }
else process.exit(1);
`, { mode: 0o700 });
  let approvals = 0;
  const llm = createLlm({ drivers: [claudeCodeDriver({ file })], approve: async () => ++approvals > 1 });
  t.after(async () => { await llm.close(); rmSync(home, { recursive: true, force: true }); });
  const session = { origin, expires: Date.now() + 30000 };
  const login = async () => {
    const { body: started } = llm.login(session, '', { driver: 'claude-code' });
    assert.ok('id' in started);
    const { id } = started;
    assert.equal(llm.login({ ...session }, '/cancel', { id }).status, 404);
    for (let i = 0; i < 200; i++) {
      const { body } = llm.login(session, '/status', { id });
      assert.ok('state' in body);
      if (body.state !== 'pending') return body.state;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('login timed out');
  };
  writeFileSync(mode, 'none');
  assert.equal(await login(), 'cancelled');
  assert.equal(await login(), 'ready');
  assert.equal(await login(), 'ready');
  assert.equal(approvals, 2);
  writeFileSync(mode, 'api_key');
  assert.equal(await login(), 'failed');
  const list = await llm.describe({ origin });
  assert.ok(!JSON.stringify(list).includes('SECRET'));
  assert.equal(list.drivers[0].account, 'api_key');
  assert.equal(list.drivers[0].ready, false);
  writeFileSync(mode, 'expired');
  const detected = await claudeCodeDriver({ file }).detect();
  assert.ok('account' in detected);
  assert.equal(detected.account, 'expired');
});

test('installer refuses untrusted origins before any desktop changes', async () => {
  for (const site of ['https://workspace.axioth.com.evil.example', 'https://evil.example', 'http://localhost.evil.example:3317']) {
    await assert.rejects(desktop(['setup', '--origin', site]), /Untrusted|출처는 https/);
  }
  await assert.rejects(desktop(['setup', '--origin', origin, '--yes']), /desktop install/);
});

test('updates keep the exact same desktop command and reject an unrelated launcher', { skip: process.platform !== 'linux' }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'axioth-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'axioth');
  const commands = [];
  for (const v of ['0.1.0+first', '0.1.0+next']) {
    const entry = join(home, '.local/lib/axioth/versions', v, 'bin/axioth.mjs');
    writeFileSync(bin, `#!/bin/sh\n# axioth launcher ${v}\nexec node '${entry}' "$@"\n`);
    commands.push(await installedLauncher(home, entry, home));
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    await assert.rejects(installedLauncher(home, entry, home), /Unexpected/);
  }
  assert.deepEqual(commands[0], commands[1]);
  assert.equal(commands[0].at(-1), bin);
});
