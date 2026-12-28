import { confirmDesktop } from '../serve/confirm.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { checkOrigin } from '../serve/security.mjs';
import { startServer } from './serve.mjs';

const execute = promisify(execFile);
const DEFAULT = 'https://workspace.axioth.com';
const invalid = () => new Error('Invalid Axioth launch request.');

export async function openDesktop(raw, { origin = DEFAULT, approveLogin, approve = confirmDesktop } = {}) {
  if (typeof raw !== 'string' || raw.length > 1024 || !raw.startsWith('axioth://connect?')) throw invalid();
  let url;
  try { url = new URL(raw); } catch { throw invalid(); }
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

export default async function desktop(args) {
  const [action, option, value] = args;
  if (action === 'open' && args.length === 3) {
    const opening = openDesktop(value, { origin: option });
    // Do not leave the launch URI in the process listing for the session.
    process.title = 'axioth desktop';
    const server = await opening;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started >= 120000 && !server.sessions()) {
        clearInterval(timer);
        void server.close();
      }
    }, 5000);
    return 0;
  }
  if (action !== 'install' || !(args.length === 1 || (option === '--origin' && args.length === 3))) throw new Error('axioth desktop install [--origin https://workspace.axioth.com]');
  const origin = checkOrigin(value ?? DEFAULT);
  if (process.platform !== 'linux') throw new Error('Linux desktop required. Use axioth serve --llm and manual pairing.');
  await access('/usr/bin/xmessage').catch(() => { throw new Error('Install x11-utils (xmessage) or use axioth serve --llm.'); });
  const id = 'axioth-workspace.desktop';
  const path = join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'applications', id);
  const command = [process.execPath, process.argv[1], 'desktop', 'open', origin].map(part => {
    if (!/^[a-zA-Z0-9_./:@+ ~-]+$/.test(part)) throw new Error('Unsupported install path. Use axioth serve --llm.');
    return '"' + part + '"';
  }).join(' ');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `[Desktop Entry]
Type=Application
Name=Axioth Workspace
NoDisplay=true
Exec=${command} %u
MimeType=x-scheme-handler/axioth;
`, { mode: 0o600 });
  const mime = 'x-scheme-handler/axioth';
  try {
    if (await access('/usr/bin/xdg-mime').then(() => true, () => false)) {
      await execute('/usr/bin/xdg-mime', ['default', id, mime]);
      if ((await execute('/usr/bin/xdg-mime', ['query', 'default', mime])).stdout.trim() !== id) throw new Error();
    } else {
      await execute('/usr/bin/gio', ['mime', mime, id]);
      if (!(await execute('/usr/bin/gio', ['mime', mime])).stdout.split('\n')[0].endsWith(id)) throw new Error();
    }
  } catch { throw new Error('Set Axioth Workspace as the axioth: handler or use axioth serve --llm.'); }
  console.log('Axioth Workspace installed for ' + origin);
  return 0;
}
