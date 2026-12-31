import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkOrigin } from '../serve/security.mjs';

const help = `axioth init [--origin https://workspace.example.org [--dir axioth-db] [--port 17894] [--project axioth-db] [--start]]
Check Docker Engine and Compose. Supply the exact Workspace origin to create a NEW
directory with the Workspace Compose kit. Only --start builds and starts the service.
For an existing installation use docker compose ps in its original directory.`;

export default async function init(args: string[]) {
  const { values } = parseArgs({ args, options: {
    help: { type: 'boolean', short: 'h' }, origin: { type: 'string' },
    project: { type: 'string' }, dir: { type: 'string' }, port: { type: 'string' }, start: { type: 'boolean' },
  } });
  if (values.help) { console.log(help); return 0; }
  if (!values.origin && args.length) throw Error(help);
  const origin = values.origin && checkOrigin(values.origin);
  const port = values.port ?? '17894';
  if (!/^\d{5}$/.test(port) || +port < 17880 || +port > 17900 || origin === 'http://127.0.0.1:' + port)
    throw Error('Choose a separate DB port in 17880–17900.');
  const project = values.project ?? 'axioth-db';
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(project)) throw Error('Invalid Compose project name.');
  const dir = resolve(values.dir ?? 'axioth-db');
  const kit = fileURLToPath(new URL('../docker/', import.meta.url));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(COMPOSE_|AXIOTH_)/i.test(key)) delete env[key];
  function docker(argv: string[], start = false) {
    return execFileSync('docker', argv, {
      cwd: start ? dir : undefined, env, encoding: 'utf8', stdio: start ? 'inherit' : 'pipe',
      timeout: start ? undefined : 15000,
    });
  }
  try {
    docker(['version', '--format', '{{.Server.Version}}']);
    docker(['compose', 'version']);
  } catch {
    throw Error('Install Docker Desktop (Linux containers) or start Docker Engine with the Compose plugin. Then retry axioth init.');
  }
  console.log('Docker Engine and Compose available.');
  if (!origin) { console.log(help); return 0; }
  if (!existsSync(resolve(kit, 'axioth-cli.tar.gz'))) throw Error('Install the npm bundle or use the Workspace ZIP.');
  const filter = 'label=com.docker.compose.project=' + project;
  if (docker(['ps', '-aq', '--filter', filter]).trim() || docker(['volume', 'ls', '-q', '--filter', filter]).trim())
    throw Error('Existing Compose project or volumes. Use the original Compose directory to preserve settings and data.');
  mkdirSync(dir, { mode: 0o700 });
  for (const file of ['compose.yaml', 'Dockerfile', '.dockerignore', 'axioth-cli.tar.gz'])
    copyFileSync(resolve(kit, file), resolve(dir, file));
  writeFileSync(resolve(dir, '.env'), `AXIOTH_WORKSPACE_ORIGIN=${origin}\nCOMPOSE_PROJECT_NAME=${project}\nAXIOTH_DB_PORT=${port}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`In ${dir} run docker compose up -d --build then docker compose ps. Connect from ${origin} (127.0.0.1:${port}).`);
  if (values.start) docker(['compose', '-f', 'compose.yaml', 'up', '-d', '--build'], true);
  return 0;
}
