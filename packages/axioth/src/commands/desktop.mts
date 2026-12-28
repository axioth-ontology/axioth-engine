import { confirmDesktop } from '../serve/confirm.mjs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { checkOrigin, DEFAULT_ORIGINS } from '../serve/security.mjs';
import type { LlmOptions } from '../serve/llm/runner.mjs';
import { startServer } from './serve.mjs';

const execute = promisify(execFile);
const DEFAULT = 'https://workspace.axioth.com';
const invalid = () => new Error('Invalid Axioth launch request.');

export async function openDesktop(raw: unknown, { origin = DEFAULT, approveLogin, approve = confirmDesktop }: { origin?: string; approveLogin?: LlmOptions['approve']; approve?: (message: string) => boolean | Promise<boolean> } = {}) {
  if (typeof raw !== 'string' || raw.length > 1024 || !/^axioth:\/\/(connect|db)\/?\?/.test(raw)) throw invalid();
  let url;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (url.host === 'db') {
    if (url.hash || url.searchParams.size !== 1 || url.searchParams.get('origin') !== checkOrigin(origin)) throw invalid();
    return startServer({ root: homedir(), desktop: { origin, database: true } });
  }
  const { client, secret, remember } = Object.fromEntries(url.searchParams);
  if (url.hash || url.searchParams.size !== 4 || url.searchParams.get('origin') !== checkOrigin(origin) ||
    !/^[\w-]{43}$/.test(client) || !/^[2-9A-HJ-NP-Z]{32}$/.test(secret) || !/^[01]$/.test(remember)) throw invalid();
  const until = Date.now() + 90000;
  const approved = await approve(`Allow ${origin} to use Codex and Claude Code on this computer?
Requests can use your subscription quota for 12 hours.${remember === '1' ? '\nRemember this browser for 30 days.' : ''}
Only allow if Workspace shows this request: ${client.slice(0, 8)}`);
  if (Date.now() >= until) throw invalid();
  return startServer({ root: homedir(), desktop: { origin, client, secret, until, remember: remember === '1', cancelled: !approved }, llm: { approveLogin } });
}

export default async function desktop(args: string[]) {
  const [action, option, value] = args;
  if (action === 'background' && process.platform === 'win32' && args.length === 3) {
    return runBackground(checkOrigin(option), value);
  }
  if (action === 'startup' && process.platform === 'win32') {
    if (option === 'off' && args.length === 2) {
      await rm(startupLink(), { force: true });
      await rm(backgroundFile(), { force: true });
      return 0;
    }
    if (option !== 'on' || !(args.length === 2 || (value === '--origin' && args.length === 4))) throw invalid();
    const origin = checkOrigin(args[3] ?? DEFAULT);
    await verifyInstaller();
    return configureBackground(origin, true);
  }
  if (action === 'open' && args.length === 3) {
    const server = await openDesktop(value, { origin: option });
    const idle = value.startsWith('axioth://db') ? 660000 : 120000;
    let started = Date.now();
    const timer = setInterval(() => {
      if (server.sessions()) started = Date.now();
      if (Date.now() - started >= idle) {
        clearInterval(timer);
        void server.close();
      }
    }, 5000);
    return 0;
  }
  if (!['install', 'setup'].includes(action) || !(args.length === 1 || (option === '--origin' && args.length === 3))) throw new Error('axioth desktop install [--origin https://workspace.axioth.com]');
  const origin = checkOrigin(value ?? DEFAULT);
  if (action === 'setup' && !DEFAULT_ORIGINS.includes(origin) && !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) throw new Error('Untrusted Workspace installer origin.');
  if (process.platform === 'win32') {
    if (action === 'setup') await verifyInstaller();
    await registerWindows(origin, action);
    if (action !== 'setup') return 0;
    const enabled = await confirmDesktop(`Start the local PostgreSQL helper for ${origin} whenever you sign in?
Each connection requires approval. AI is disabled.
Choose No to run only until sign-out and disable future starts.
To disable later, remove Axioth Database from shell:startup.`);
    return configureBackground(origin, enabled);
  }
  if (process.platform !== 'linux' || !process.env.DISPLAY) throw new Error('Linux desktop with X11 or XWayland required. Use axioth serve --llm and manual pairing.');
  await access('/usr/bin/xmessage').catch(() => { throw new Error('Install x11-utils (xmessage) or use axioth serve --llm.'); });
  const id = 'axioth-workspace.desktop';
  const path = join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'applications', id);
  const launch = action === 'setup' ? await installedLauncher() : [process.execPath, process.argv[1]];
  const command = [...launch, 'desktop', 'open', origin].map(part => {
    if (!/^[a-zA-Z0-9가-힣_./:@+ =~-]+$/.test(part)) throw new Error('Unsupported install path. Use axioth serve --llm.');
    return '"' + part + '"';
  }).join(' ');
  const entry = `[Desktop Entry]
Type=Application
Name=Axioth Workspace
NoDisplay=true
Exec=${command} %u
MimeType=x-scheme-handler/axioth;
`;
  const mime = 'x-scheme-handler/axioth';
  const xdg = await access('/usr/bin/xdg-mime').then(() => true, () => false);
  const isDefault = async () => xdg
    ? (await execute('/usr/bin/xdg-mime', ['query', 'default', mime])).stdout.trim() === id
    : (await execute('/usr/bin/gio', ['mime', mime])).stdout.split('\n')[0].endsWith(id);
  if (action === 'setup') {
    const existing = await readFile(path, 'utf8').catch(() => null);
    if (existing === entry && await isDefault().catch(() => false)) return 0;
    const allowed = await confirmDesktop(`Register Axioth Workspace as the default handler for axioth: links?\nSite: ${origin}\nThis changes your desktop settings. Connecting a browser requires separate approval.`);
    if (!allowed) {
      console.log('Desktop registration skipped. Run the installer again to enable app links.');
      return 0;
    }
  }
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID();
  try {
    await writeFile(tmp, entry, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
  try {
    if (xdg) await execute('/usr/bin/xdg-mime', ['default', id, mime]);
    else await execute('/usr/bin/gio', ['mime', mime, id]);
    if (!await isDefault()) throw new Error();
  } catch { throw new Error('Set Axioth Workspace as the axioth: handler or use axioth serve --llm.'); }
  console.log('Axioth Workspace installed for ' + origin);
  return 0;
}

// The installer atomically updates this path. Never register a version directory
// that will be deleted after an update, or an unrelated executable from PATH.
export async function installedLauncher(home = homedir(), script = process.argv[1], dir = process.env.AXIOTH_INSTALL_DIR) {
  const bin = resolve(dir || join(home, '.local/bin'), 'axioth');
  const version = basename(dirname(dirname(script)));
  const entry = join(home, '.local/lib/axioth/versions', version, 'bin/axioth.mjs');
  const expected = `#!/bin/sh\n# axioth launcher ${version}\nexec node '${entry}' "$@"\n`;
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version) || script !== entry || await readFile(bin, 'utf8') !== expected) throw new Error('Unexpected Axioth launcher. Reinstall from Workspace.');
  const paths = [dirname(process.execPath), join(home, '.local/bin'), '/usr/local/bin', '/usr/bin', '/bin'];
  if (paths.some(dir => dir.includes(':'))) throw new Error('Unsupported desktop PATH.');
  return ['/usr/bin/env', 'PATH=' + paths.join(':'), bin];
}

// Never interpolate the URI into cmd.exe or PowerShell. Resolve the version
// from the installer's strict launcher format, including after a rollback.
export function windowsLauncher(origin: string, entry: string | null) {
  return `const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const uri = process.argv[2];
if (process.argv.length !== 3 || !/^axioth:\\/\\/(connect|db)\\/?\\?/.test(uri) || uri.length > 1024) process.exit(1);
${resolveWindowsEntry(entry)}spawn(process.execPath, [entry, 'desktop', 'open', ${JSON.stringify(origin)}, uri],
  { cwd: __dirname, windowsHide: true, stdio: 'ignore', detached: true }).unref();
`;
}

function resolveWindowsEntry(entry: string | null) {
  return `let entry = ${JSON.stringify(entry)};
if (!entry) {
  const cmd = readFileSync(join(__dirname, 'axioth.cmd'), 'utf8').trim();
  const version = /^@node "%~dp0versions\\\\([0-9A-Za-z][0-9A-Za-z.+-]*)\\\\bin\\\\axioth\\.mjs" %\\*$/.exec(cmd)?.[1];
  if (!version) process.exit(1);
  entry = join(__dirname, 'versions', version, 'bin', 'axioth.mjs');
}
`;
}

function windowsPath(key: 'APPDATA' | 'LOCALAPPDATA' | 'SystemRoot') {
  const path = process.env[key];
  if (path === undefined) throw invalid();
  return path;
}

async function verifyInstaller() {
  const dir = join(windowsPath('LOCALAPPDATA'), 'axioth');
  const script = process.argv[1];
  const version = basename(dirname(dirname(script)));
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version) ||
      script !== join(dir, 'versions', version, 'bin', 'axioth.mjs') ||
      (await readFile(join(dir, 'axioth.cmd'), 'utf8')).trim() !== `@node "%~dp0versions\\${version}\\bin\\axioth.mjs" %*`) throw invalid();
}

const startupLink = () => join(windowsPath('APPDATA'), 'Microsoft/Windows/Start Menu/Programs/Startup/Axioth Database.lnk');
const backgroundFile = () => join(windowsPath('LOCALAPPDATA'), 'axioth/database.cjs');

async function configureBackground(origin: string, enabled: boolean) {
  const file = backgroundFile(), link = startupLink();
  const id = randomUUID();
  const launcher = `// ${id}
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
${resolveWindowsEntry(null)}
require('node:child_process').spawn(process.execPath,
  [entry, 'desktop', 'background', ${JSON.stringify(origin)}, '${id}'],
  { cwd: __dirname, windowsHide: true, stdio: 'ignore', detached: true }).unref();
`;
  if (!enabled) await rm(link, { force: true });
  const tmp = file + '.' + id;
  try {
    await writeFile(tmp, launcher, { flag: 'wx' });
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
  if (enabled) {
    await mkdir(dirname(link), { recursive: true });
    // Fixed arguments only. No workspace URL or user input in shell source.
    await execute(join(windowsPath('SystemRoot'), 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'
$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:AX_LINK)
$s.TargetPath=$env:AX_NODE
$s.Arguments='"'+$env:AX_FILE+'"'
$s.WindowStyle=7
$s.Save()`], {
        windowsHide: true, timeout: 60000,
        env: { ...process.env, AX_LINK: link, AX_NODE: process.execPath, AX_FILE: file },
      }).catch(error => {
        if (error.killed) throw new Error('Timed out creating the Windows startup shortcut.');
        throw error;
      });
  }
  const child = spawn(process.execPath, [file], { cwd: dirname(file), windowsHide: true, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(invalid()));
  });
  console.log(enabled ? 'Database startup enabled. Disable with axioth desktop startup off.' : 'Database startup disabled. Running for this sign-in only.');
  return 0;
}

// Reconfiguration retires only our previous helper, never an AI or WSL server.
async function runBackground(origin: string, id: string) {
  const current = async () => (await readFile(backgroundFile(), 'utf8').catch(() => '')).startsWith('// ' + id + '\n');
  if (!/^[a-f0-9-]{36}$/.test(id) || !await current()) throw invalid();
  // A shortcut opened twice must not consume another discovery port.
  const lock = createServer(socket => socket.destroy());
  lock.unref();
  const acquired = await new Promise<boolean>((resolve, reject) => {
    lock.once('error', (e: NodeJS.ErrnoException) => e.code === 'EADDRINUSE' ? resolve(false) : reject(e));
    lock.listen('\\\\.\\pipe\\axioth-db-' + id, () => resolve(true));
  });
  if (!acquired) return 0;
  const server = await startServer({ root: homedir(), desktop: { origin, database: true, background: true } });
  const timer = setInterval(async () => {
    if (!await current()) {
      clearInterval(timer);
      lock.close();
      await server.close();
    }
  }, 2000);
  return 0;
}

async function registerWindows(origin: string, action: string) {
  const dir = join(windowsPath('LOCALAPPDATA'), 'axioth');
  const file = join(dir, 'desktop.cjs');
  const script = process.argv[1];
  const launcher = windowsLauncher(origin, action === 'setup' ? null : script);
  const command = `"${process.execPath}" "${file}" "%1"`;
  if (await readFile(file, 'utf8').catch(() => null) === launcher) {
    // The script pins the trusted origin. Compare the current user's registration
    // and the active handler. A missing or different association needs consent.
    const probe = String.raw`$ErrorActionPreference='Stop'
$base='HKCU:\Software\Classes\axioth'
if (!(Test-Path $base) -or $null -eq (Get-Item $base).GetValue('URL Protocol')) {exit 1}
$choice='HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\axioth\UserChoice'
if ((Test-Path $choice) -and (Get-Item $choice).GetValue('ProgId') -ne 'axioth') {exit 1}
$value=(Get-Item "$base\shell\open\command").GetValue('')
if ((Get-Item 'Registry::HKEY_CLASSES_ROOT\axioth\shell\open\command').GetValue('') -cne $value) {exit 1}
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value))`;
    const current = await execute(join(windowsPath('SystemRoot'), 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', probe], { timeout: 10000, windowsHide: true }).catch(() => null);
    if (current?.stdout.trim() === Buffer.from(command).toString('base64')) return 0;
  }
  if (!await confirmDesktop(`Register Axioth as the default app for axioth: links from ${origin}?\nDatabase and AI access require separate approval.`)) {
    console.log('Desktop registration skipped.');
    return 0;
  }
  await mkdir(dir, { recursive: true });
  const tmp = file + '.' + randomUUID();
  try {
    await writeFile(tmp, launcher, { flag: 'wx' });
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
  const key = 'HKCU\\Software\\Classes\\axioth';
  const reg = (...args: string[]) => execute(join(windowsPath('SystemRoot'), 'System32/reg.exe'), ['add', ...args, '/f'], { windowsHide: true });
  await reg(key, '/ve', '/d', 'URL:Axioth Workspace');
  await reg(key, '/v', 'URL Protocol', '/d', '');
  await reg(key + '\\shell\\open\\command', '/ve', '/d', command);
  console.log('Axioth Workspace installed for ' + origin);
  return 0;
}
