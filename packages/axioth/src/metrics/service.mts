import { calculate, checkList, compile, requireMetric, snapshot, verify, type MetricGraph, type Plan } from './calculate.mjs';

type Entry = Plan['definition'] & { checks: Record<string, unknown>[], loadId: string };
type Reference = { id: string, version: number, consumer: string, key: string };
type Metric = Entry & { active: boolean, references: Pick<Reference, 'consumer' | 'key'>[] };
type View = Plan['definition'] & { active: boolean };
type Response = View | Metric | { metrics: View[] } | Reference | ReturnType<typeof calculate> | ReturnType<typeof verify>;
type Policy = { mcp?: boolean, mask?: string[], maxRows?: number };
type Args = Record<string, unknown>;

import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Publish complete files only. A hard link fails atomically if another process
// already confirmed this version. References may move independently.
async function publish(folder: string, name: string, data: unknown, replace = false) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const tmp = join(folder, randomUUID());
  await writeFile(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  try {
    await (replace ? rename : link)(tmp, join(folder, name));
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'EEXIST') throw { status: 409, error: 'version_conflict' };
    throw e;
  } finally {
    await rm(tmp, { force: true });
  }
}

async function catalog(folder: string) {
  const names = await readdir(folder).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  const metrics: Entry[] = [], refs: Reference[] = [], latest = new Map<string, number>();
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const text = await readFile(join(folder, name), 'utf8');
    if (name.startsWith('ref-')) refs.push(JSON.parse(text));
    else {
      const entry: Entry = JSON.parse(text);
      metrics.push(entry);
      latest.set(entry.id, Math.max(entry.version, latest.get(entry.id) ?? 0));
    }
  }
  return metrics.map(m => ({
    ...m, active: latest.get(m.id) === m.version,
    references: refs.filter(r => r.id === m.id && r.version === m.version).map(({ consumer, key }) => ({ consumer, key })),
  }));
}

export function metricService(dir: string, graph: MetricGraph) {
  const folder = join(dir, 'metrics');
  async function run(action: 'preview' | 'calculate' | 'explain', args?: Args, policy?: Policy): Promise<ReturnType<typeof calculate>>;
  async function run(action: 'check', args?: Args, policy?: Policy): Promise<ReturnType<typeof verify>>;
  async function run(action: 'definition', args?: Args, policy?: Policy & { mcp?: false }): Promise<Metric>;
  async function run(action: 'list', args?: Args, policy?: Policy & { mcp?: false }): Promise<{ metrics: Metric[] }>;
  async function run(action: string, args?: Args, policy?: Policy): Promise<Response>;
  async function run(action: string, args: Args = {}, policy: Policy = {}): Promise<Response> {
    const metrics = await catalog(folder);
    const view = (m: Metric) => policy.mcp ? { ...compile(m).definition, active: m.active } : m;
    if (action === 'list') return { metrics: metrics.map(view) };
    if (action === 'preview' || action === 'confirm') {
      const plan = compile(args.definition);
      const data = await snapshot(graph, plan);
      if (action === 'preview') return calculate(plan, args.dimensions, data, { explain: true, period: args.period });
      const { id, version } = plan.definition;
      const current = metrics.find(m => m.id === id && m.active);
      requireMetric(version === (current?.version ?? 0) + 1, 'version_conflict', 409);
      requireMetric(args.loadId === data.loadId, 'load_changed', 409);
      const report = verify(plan, args.checks, data);
      if (!report.passed) throw { status: 409, error: 'check_failed', ...report };
      requireMetric(checkList(args.checks), 'invalid_checks');
      const checks = args.checks.map(({ question, dimensions, expected, period, expectedNumerator, expectedDenominator }) => ({
        question, dimensions, expected, ...(period ? { period } : {}),
        ...(expectedNumerator !== undefined ? { expectedNumerator, expectedDenominator } : {}),
      }));
      const entry = { ...plan.definition, checks, loadId: data.loadId };
      await publish(folder, `v-${id}-${version}.json`, entry);
      return { ...entry, active: true, references: [] };
    }
    const { id, version, consumer, key } = args;
    const metric = metrics.find(m => m.id === id && (version === undefined ? m.active : m.version === version));
    requireMetric(metric, 'metric_not_found', 404);
    if (action === 'definition') return view(metric);
    if (action === 'reference') {
      const valid = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(s);
      requireMetric(version && valid(consumer) && valid(key), 'invalid_reference');
      const ref = { id: metric.id, version: metric.version, consumer, key };
      const hash = createHash('sha256').update(JSON.stringify([consumer, key])).digest('hex');
      await publish(folder, `ref-${hash}.json`, ref, true);
      return ref;
    }
    const plan = compile(metric);
    const data = await snapshot(graph, plan, policy.mask);
    if (action === 'check') return verify(plan, metric.checks, data);
    return calculate(plan, args.dimensions, data, { explain: action === 'explain', maxRows: policy.maxRows, period: args.period });
  }
  return run;
}
