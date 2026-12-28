import { createHash, randomBytes } from 'node:crypto';
import { resolveConnection, describe } from '../db/connections.mjs';
import { inspect, openReadOnly } from '../db/session.mjs';
import { databaseVault } from './db-vault.mjs';
import { helperPage } from './db-page.mjs';

export const dbPlatform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac'
  : process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP ? 'wsl' : 'linux';

function connection({ host, port, user, database, password, ssl }, localHost) {
  if (typeof host !== 'string' || !/^[a-zA-Z0-9.:-]{1,253}$/.test(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      ![user, database, password].every(v => typeof v === 'string' && v.length && v.length <= 1024 && !v.includes('\0')) ||
      !(ssl === 'verify-full' || (ssl === 'disable' && (localHost ? host === localHost : ['localhost', '127.0.0.1', '::1'].includes(host))))) throw new Error('fields');
  return { host, port, user, database, password, ssl };
}

export function dbHelper({ gate, port, db, vault = databaseVault() }) {
  const local = 'http://127.0.0.1:' + port;
  const tested = new Map();
  let busy = 0;
  const sweep = () => {
    for (const [id, item] of tested) if (item.until <= Date.now()) tested.delete(id);
  };
  const reply = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
  return async request => {
    if (request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      if (!params.size) return helperPage(gate.origins);
      const origin = params.get('origin'), projectId = params.get('projectId');
      if (params.size !== 2 || !gate.originAllowed(origin) || origin === local ||
          !/^https?:\/\/[a-z0-9.-]+(:[0-9]+)?$/.test(origin) ||
          !projectId || !/^[\w.:-]{1,200}$/.test(projectId)) return reply({}, 403);
      return helperPage([origin], projectId);
    }
    if (request.method !== 'POST' || request.headers.get('origin') !== local ||
        request.headers.get('content-type') !== 'application/json') return reply({}, 403);
    const input = await request.json().catch(() => null);
    const { origin, projectId, action, ticket } = input ?? {};
    if (!gate.originAllowed(origin) || typeof projectId !== 'string' || !/^[\w.:-]{1,200}$/.test(projectId)) return reply({}, 403);
    const key = createHash('sha256').update(JSON.stringify([origin, projectId])).digest('hex');
    sweep();
    if (busy >= 2) return reply({ error: 'busy' }, 429);
    busy++;
    try {
      if (action === 'options') {
        let saved, locked = false;
        try { saved = await vault.load(key); } catch { locked = true; }
        return reply({ platform: vault.localHost ? 'docker' : dbPlatform, localHost: vault.localHost, secure: vault.secure, saved: saved && describe(saved), locked, cli: db || null });
      }
      if (action === 'forget') {
        await vault.forget(key);
        return reply({});
      }
      if (action === 'test') {
        const conn = input.source === 'saved' ? await vault.load(key)
          : input.source === 'cli' && db ? await resolveConnection(db) : connection(input, vault.localHost);
        if (!conn) return reply({ error: 'missing' }, 400);
        const session = await openReadOnly(conn);
        try {
          const role = await inspect(session);
          if (role.warnings.length) return reply({ error: 'role' }, 403);
        } finally { await session.close(); }
        if (tested.size >= 20) tested.delete(tested.keys().next().value);
        const id = randomBytes(32).toString('base64url');
        tested.set(id, { conn, key, until: Date.now() + 120000 });
        setTimeout(() => tested.delete(id), 120000).unref();
        return reply({ ticket: id, target: describe(conn) });
      }
      const entry = tested.get(ticket);
      if (action !== 'approve' || entry?.key !== key) return reply({ error: 'expired' }, 403);
      tested.delete(ticket);
      if (input.save === true) await vault.save(key, entry.conn);
      return reply(gate.database(origin, projectId, entry.conn, input.sample === true));
    } catch (e) {
      const error = action !== 'test' ? 'storage' : e.code === '28P01' ? 'password' : e.code === '3D000' ? 'database' : 'connection';
      return reply({ error }, 400);
    } finally { busy--; }
  };
}
