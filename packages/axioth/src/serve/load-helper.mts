import { LoadProgress } from '../r2rml/progress.mjs';
import { IncompleteLoad } from '../r2rml/coverage.mjs';
import { storageError } from '../storage-error.mjs';
import type { ReadOnlySession } from '../db/session.mjs';
import type { HelperOptions } from './db-helper.mjs';
import type { DatabaseVault, Connection } from './db-vault.mjs';
import type { Gate, LocalLoad } from './security.mjs';

interface Plan {
  key: string; projectId: string; prepared: ReturnType<typeof prepareLoad>;
  labels: (string | undefined)[]; conn: Connection; emptyAsNull: boolean; until: number;
}
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { materialize, prepareLoad } from '../r2rml/materialize.mjs';
import { inferenceSettings } from '@axioth/core/inference';
import { resolveConnection, describe } from '../db/connections.mjs';
import { inspect, openReadOnly } from '../db/session.mjs';
import { modelQuads } from '../inference.mjs';
import { dataDir } from '../loads.mjs';
import { checkPlan } from '../r2rml/execute.mjs';
import { graphHost } from './graph-host.mjs';
import { checkStatements, qualifyTables } from './load-policy.mjs';
import { loadPage } from './load-page.mjs';

const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const fail = (error: string, status = 400) => reply({ error }, status);
const allowed = (gate: Gate, origin: unknown, projectId: unknown) => typeof origin === 'string' && gate.originAllowed(origin) &&
  typeof projectId === 'string' && /^[\w.:-]{1,200}$/.test(projectId);

async function checkRole(session: ReadOnlySession) {
  if ((await inspect(session)).warnings.length) throw new Error('role');
  if (!session.adapter) await session.query('SET LOCAL standard_conforming_strings = on');
}

// Only the local page can create a ticket. No paths or SQL are accepted by the
// bearer routes. Keep the checked bytes and connection fixed across approval.
export function loadHelper({ gate, port, db, vault }: HelperOptions & { vault: DatabaseVault }) {
  const local = 'http://127.0.0.1:' + port;
  const tickets = new Map<string, Plan>();
  let checking = false;
  async function grant(origin: string, job: LocalLoad) {
    try { return reply(gate.load(origin, job)); }
    catch {
      await job.close();
      return fail('busy', 429);
    }
  }
  return async (request: Request) => {
    if (request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      return allowed(gate, params.get('origin'), params.get('projectId')) ? loadPage(vault.localHost && params.get('inline') === '1' ? params.get('origin') : null) : fail('origin', 403);
    }
    if (request.method !== 'POST' || request.headers.get('origin') !== local ||
        request.headers.get('content-type') !== 'application/json') return fail('origin', 403);
    const input: Record<string, unknown> = await request.json().catch(() => null) ?? {};
    const { origin, projectId, graphSlot, rowNumber, action, ticket, files, base, sample, emptyAsNull } = input;
    if (typeof origin !== "string" || typeof projectId !== "string" || !allowed(gate, origin, projectId)) return fail('origin', 403);
    if (graphSlot !== undefined && (!vault.snapshot || typeof graphSlot !== 'string' || !/^[\w-]{1,80}$/.test(graphSlot) || sample)) return fail('input');
    if (rowNumber !== undefined && (!graphSlot || rowNumber !== true || action !== 'check')) return fail('input');
    const fields = action === 'approve' ? ['ticket'] : ['files', 'base', 'sample', 'emptyAsNull'];
    if (Object.keys(input).some(k => !['origin', 'projectId', 'action', 'graphSlot', 'rowNumber', ...fields].includes(k))) return fail('input');
    const connectionKey = createHash('sha256').update(JSON.stringify([origin, projectId])).digest('hex');
    const key = graphSlot ? createHash('sha256').update(JSON.stringify([origin, projectId, graphSlot])).digest('hex') : connectionKey;
    if (action === 'restore' && vault.restore) {
      const dir = join(dataDir(), 'workspace', randomBytes(16).toString('hex'));
      try {
        const pinned = await vault.restore(key, dir);
        const graph = graphHost(dir, { timeoutSeconds: 10, modelSeconds: vault.snapshot ? 300 : 10, pinned });
        return grant(origin, {
          projectId, graph, restored: true,
          async close() { await graph.close(); await rm(dir, { recursive: true, force: true }); },
        });
      } catch (e) {
        await rm(dir, { recursive: true, force: true });
        return fail(storageError(e) ? 'storage' : e instanceof Error && e.message === 'no_load' ? 'no_load' : 'incomplete', 409);
      }
    }
    if (action === 'approve') {
      if (typeof ticket !== 'string') return fail('expired', 403);
      const plan = tickets.get(ticket);
      if (plan?.key !== key || plan.until <= Date.now()) return fail('expired', 403);
      tickets.delete(ticket);
      return grant(origin, newJob(plan, vault));
    }
    if (action !== 'check' || !Array.isArray(files) || !files.length || files.length > 256 ||
        typeof base !== 'string' || !/^(https?:\/\/|urn:)[^\s<>"]{1,2048}$/.test(base)) return fail('input');
    if (checking) return fail('busy', 429);
    checking = true;
    let error = 'mapping';
    try {
      const snapshot = files.map(({ path, kind, text }: Record<string, unknown>) => {
        if (typeof path === 'string' && /^(?:[\w.-]+\/)*rules\.json$/.test(path) && !path.includes('..') && typeof text === 'string' && kind === 'ontology') {
          JSON.parse(text);
          return { path, text, kind: 'rules' };
        }
        if (typeof kind !== 'string' || !['mapping', 'ontology', 'alignment', 'vendor'].includes(kind) || typeof text !== 'string' ||
            typeof path !== 'string' || !/^[\w.가-힣 /-]{1,512}\.(ttl|owl|rdf|nt)$/i.test(path) ||
            path.startsWith('/') || path.split('/').includes('..')) throw Error();
        return { path, kind, text };
      });
      const mappings = snapshot.filter(f => f.kind === 'mapping');
      const model = snapshot.filter(f => !['rules', 'mapping'].includes(f.kind));
      const warnings: string[] = [];
      await modelQuads(model, 'urn:axioth:check', warnings);
      if (warnings.length || !mappings.length) return fail('mapping');
      const prepared = prepareLoad({ found: snapshot, mappings, base, rowNumber: rowNumber === true, limitRows: sample === true ? 100 : undefined });
      const { steps } = prepared;
      if (!steps.length || steps.length > 1000) return fail('mapping');
      error = 'unsafe';
      if (graphSlot && (prepared.queries || (rowNumber && steps.length !== 1))) return fail('unsafe');
      const references = new Map<string, { name: string; offset: number }[]>();
      const labels = await checkStatements(steps, references);
      error = 'missing';
      const conn = await vault.load(connectionKey) ?? (db && await resolveConnection(db));
      if (!conn) return fail('missing');
      error = 'connection';
      const session = await openReadOnly(conn);
      try {
        error = 'role';
        await checkRole(session);
        error = 'schema';
        if (session.adapter && prepared.queries) return fail('unsafe');
        const resolved = session.adapter ? [] : await qualifyTables(session, steps, references);
        if (resolved.length) prepared.tables = [...new Set([...prepared.tables.filter(t => t.includes('.')), ...resolved])];
        await checkPlan(session, steps);
        if (session.adapter) prepared.tables = [...new Set(steps.flatMap(s => s.relation?.parent ?
          [s.relation.table, s.relation.parent] : [s.relation!.table]))];
      } finally { await session.close(); }
      const id = randomBytes(32).toString('base64url');
      if (tickets.size >= 8) tickets.delete(tickets.keys().next().value!);
      tickets.set(id, { labels, key, projectId, prepared, conn, emptyAsNull: emptyAsNull === true, until: Date.now() + 120000 });
      setTimeout(() => tickets.delete(id), 120000).unref();
      return reply({ ticket: id, target: describe(conn), steps: steps.length, tables: prepared.tables, queries: prepared.queries });
    } catch { return fail(error); }
    finally { checking = false; }
  };
}

function newJob(plan: Plan | null, vault: DatabaseVault): LocalLoad {
  if (!plan) throw Error('missing');
  const { projectId, key } = plan;
  const dir = join(dataDir(), 'workspace', vault.snapshot ? randomBytes(16).toString('hex') : key);
  const controller = new AbortController();
  const progress = new LoadProgress(plan.labels);
  const report: { progress: LoadProgress; stage: string; switched?: boolean; id?: string; rows?: number; triples?: unknown } = { progress, stage: 'ready' };
  const until = Date.now() + 120000;
  let status = 'ready', error: string | undefined, graph: ReturnType<typeof graphHost> | undefined, running: Promise<void> | undefined;
  async function execute() {
    try {
      report.stage = 'lock';
      await mkdir(join(dir, 'loads'), { recursive: true, mode: 0o700 });
      await materialize({
        dir, conn: plan!.conn, prepared: plan!.prepared, inferring: inferenceSettings(), values: { store: vault.snapshot ? 'native' : 'wasm' },
        job: {
          report, local: { snapshot: vault.snapshot && (id => vault.snapshot!(key, dir, id)), emptyAsNull: plan!.emptyAsNull, signal: controller.signal },
          async connect(open) {
            const session = await open();
            try { await checkRole(session); return session; }
            catch (e) { error = 'role'; await session.close(); throw e; }
          },
        },
      });
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === '42501') error = 'permission';
      if (storageError(e)) error = 'storage';
      if (e instanceof IncompleteLoad) error = 'incomplete';
      if (!report.switched && !controller.signal.aborted) error ??= report.stage === 'lock' ? 'busy' : report.stage === 'connect' ? 'connection' : report.stage;
    } finally {
      progress.finish();
      plan = null;
      if (report.switched) {
        graph = graphHost(dir, { timeoutSeconds: 10, modelSeconds: vault.snapshot ? 300 : 10, pinned: report.id });
        status = 'succeeded';
      } else {
        if (vault.snapshot) await rm(dir, { recursive: true, force: true }).catch(() => { error = 'storage'; });
        status = controller.signal.aborted ? 'cancelled' : 'failed';
      }
    }
  }
  function cancel() {
    if (status === 'ready') { status = 'cancelled'; plan = null; }
    if (status === 'running' && report.stage !== 'switch' && !report.switched) controller.abort();
  }
  return {
    projectId,
    get running() { return status === 'running'; },
    get graph() { return graph; },
    async close() { cancel(); await running; await graph?.close(); if (vault.snapshot) await rm(dir, { recursive: true, force: true }); },
    run(action, input) {
      if (Object.keys(input).length) throw { status: 400, error: 'input' };
      if (action === 'start') {
        if (status !== 'ready') throw { status: 409, error: 'duplicate' };
        if (Date.now() >= until) throw { status: 403, error: 'expired' };
        status = 'running';
        progress.start();
        running = execute();
      }
      if (action === 'cancel') cancel();
      return { ...progress.snapshot(report.stage), status, stage: report.stage, error, id: report.id, rows: report.rows, triples: report.triples };
    },
  };
}
