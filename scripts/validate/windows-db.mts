// Exercise the packaged launcher in a disposable per-user installation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.platform, 'win32');
const home = mkdtempSync(join(tmpdir(), 'Axioth QA '));
const dir = join(home, 'axioth');
const config = join(home, 'config');
const env = { ...process.env, LOCALAPPDATA: home, APPDATA: home, AXIOTH_CONFIG_DIR: config };
const entry = join(dir, 'versions/qa/bin/axioth.mjs');
const file = join(dir, 'database.cjs');
const link = join(home, 'Microsoft/Windows/Start Menu/Programs/Startup/Axioth Database.lnk');
const origin = 'http://127.0.0.1:27483';
const projectId = 'ci-project';
const start = (...args: string[]) => execFileSync(process.execPath, [entry, 'desktop', 'startup', ...args], { env });
const options: RequestInit = { headers: { origin }, redirect: 'error' };
function waitForHelper(expected: true): Promise<string>;
function waitForHelper(expected: false): Promise<undefined>;
async function waitForHelper(expected: boolean) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const results = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
      const address = 'http://127.0.0.1:' + (17881 + i);
      try {
        const status: { dbBackground?: boolean; dbInline?: boolean; dbPlatform?: string } = await (await fetch(address + '/v1/status', { ...options, signal: AbortSignal.timeout(300) })).json();
        if (status.dbBackground && status.dbInline && status.dbPlatform === 'windows') return address;
      } catch { /* unused port */ }
    }));
    const found = results.find(Boolean);
    if (Boolean(found) === expected) return found;
    await delay(300);
  }
  assert.fail('Windows helper state did not change');
}

try {
  const cwd = join(dir, 'versions/qa');
  mkdirSync(cwd, { recursive: true });
  // Git Bash's tar interprets the drive letter as a remote host. Keep paths
  // out of tar arguments so the system code page cannot corrupt user names.
  assert.ok(process.env.SystemRoot);
  execFileSync(join(process.env.SystemRoot, 'System32/tar.exe'), ['-xzf', '-', '--strip-components', '1'], {
    cwd, input: readFileSync(process.argv[2]),
  });
  writeFileSync(join(dir, 'axioth.cmd'), '@node "%~dp0versions\\qa\\bin\\axioth.mjs" %*\r\n');
  start('on', '--origin', origin);
  let address = await waitForHelper(true);
  const page = await fetch(address + '/db-helper?' + new URLSearchParams({ origin, projectId }));
  assert.equal(page.headers.get('content-security-policy')?.split('frame-ancestors ')[1].split(';')[0], origin);
  type HelperResult = { secure?: boolean; error?: string; ticket?: string; token?: string; saved?: boolean };
  const local = async (action: 'options' | 'test' | 'approve', fields: Record<string, unknown> = {}): Promise<HelperResult> => {
    const res = await fetch(address + '/db-helper', {
      method: 'POST', headers: { origin: address, 'content-type': 'application/json' },
      body: JSON.stringify({ origin, projectId, action, ...fields }),
    });
    return res.json();
  };
  const conn = { host: '127.0.0.1', port: Number(process.argv[3]), database: 'postgres', ssl: 'disable', user: 'reader', password: 'eng181-reader' };
  assert.equal((await local('options')).secure, true);
  assert.equal((await local('test', { ...conn, user: 'postgres', password: process.env.PGPASSWORD })).error, 'role');
  const { ticket } = await local('test', conn);
  assert.ok(ticket);
  const { token } = await local('approve', { ticket, save: true });
  assert.ok(token);
  const saved = readdirSync(config).find(f => f.endsWith('.dpapi'));
  assert.ok(saved);
  assert.ok(!readFileSync(join(config, saved), 'utf8').includes(conn.password));
  const launcher = readFileSync(file);
  rmSync(file);
  await waitForHelper(false);
  writeFileSync(file, launcher);
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:AX_LINK); Start-Process -FilePath $s.TargetPath -ArgumentList $s.Arguments -WindowStyle Hidden'],
  { env: { ...env, AX_LINK: link } });
  address = await waitForHelper(true);
  assert.ok(!(await local('options', { projectId: 'other' })).saved);
  assert.ok((await local('test', { source: 'saved' })).ticket);
  const headers = { origin, authorization: 'Bearer ' + token, 'x-axioth-project': projectId };
  assert.equal((await fetch(address + '/v1/db/schema', { headers })).status, 401);
  assert.equal((await fetch(address + '/v1/llm', options)).status, 404);
  start('off');
  await waitForHelper(false);
  assert.throws(() => readFileSync(link), { code: 'ENOENT' });
  console.log('Windows startup, restart, DPAPI reuse, session isolation and disable passed');
} finally {
  rmSync(file, { force: true });
  await delay(2500);
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
