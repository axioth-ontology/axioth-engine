import './helpers/guard.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createTools } from '../src/mcp/tools.mjs';
import { graphHost } from '../src/serve/graph-host.mjs';
import { metricService } from '../src/metrics/service.mjs';
import { makeLoad, sandbox } from './helpers/loads.mjs';

const definition = { id: 'available_stock', version: 1, title: 'Available stock', type: 'Stock', dimensions: ['item','warehouse','asOf'], unit: 'EA', formula: '[onHand] - [reserved]' };
const dimensions = { item: 'A', warehouse: 'W', asOf: '2026-01-01' };
const args = { id: definition.id, dimensions };
const check = { question: 'Available?', dimensions, expected: 80 };
const data = `
  :lot1 a :Stock ; :item "A" ; :warehouse "W" ; :asOf "2026-01-01" ; :unit "EA" ; :onHand 60 ; :reserved 10 ; :safetyStock 6 .
  :lot2 a :Stock ; :item "A" ; :warehouse "W" ; :asOf "2026-01-01" ; :unit "EA" ; :onHand 40 ; :reserved 10 ; :safetyStock 4 .
  :lot3 a :Stock ; :item "A" ; :warehouse "W2" ; :asOf "2026-01-01" ; :unit "EA" ; :onHand 400 .
  :lot4 a :Stock ; :item "B" ; :warehouse "W" ; :asOf "2026-01-01" ; :unit "kg" ; :onHand 400 .
  :lot5 a :Stock ; :item "A" ; :warehouse "W" ; :asOf "2026-01-02" ; :unit "EA" ; :onHand 40 ; :reserved 1 .
`;

test('one snapshot, pinned consumers, candidate CQ gate and private MCP evidence', async t => {
  const { project, env } = sandbox(t);
  const { dir, id: loadId } = await makeLoad(project, { data });
  const graph = graphHost(dir, { timeoutSeconds: 10 });
  t.after(() => graph.close());
  const run = metricService(dir, graph);
  const first = await run('preview', { definition, dimensions });
  assert.equal(first.value, 80);
  assert.deepEqual(first.inputs, { onHand: 100, reserved: 20 });
  assert.equal(first.source.count, 2);
  await run('confirm', { definition, checks: [check], loadId });
  for (const consumer of ['workspace', 'studio']) await run('reference', { id: args.id, version: 1, consumer, key: 'project' });
  const next = { ...definition, version: 2, formula: definition.formula + ' - [safetyStock]' };
  await assert.rejects(run('confirm', { definition: next, checks: [check], loadId }), e => !!e && typeof e === 'object' && 'error' in e && e.error === 'check_failed');
  assert.equal((await run('calculate', args)).value, 80);
  const candidate = { definition: next, checks: [{ ...check, expected: 70 }], loadId };
  await assert.rejects(run('confirm', { ...candidate, loadId: 'stale' }), e => !!e && typeof e === 'object' && 'error' in e && e.error === 'load_changed');
  const races = await Promise.allSettled([run('confirm', candidate), run('confirm', candidate)]);
  assert.equal(races.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await run('definition', { ...args, version: 1 })).references.length, 2);
  assert.equal((await run('check', args)).passed, true);
  assert.equal((await run('calculate', args)).value, 70);
  const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url)), 'cq', 'run', '--metrics', '--json'], { cwd: project, env, encoding: 'utf8' });
  const regression = cli();
  assert.equal(regression.status, 0, regression.stderr);
  assert.deepEqual(JSON.parse(regression.stdout).results.map((r: { passed: boolean }) => r.passed), [true, true]);
  assert.doesNotMatch(regression.stdout, /2026-01-01|Available|actual/);
  const mcp = (allowRows: boolean) => createTools({ root: project, dir, graph, allowRows, transport: 'stdio' }).call;
  for (const name of ['axioth_calculate_metric', 'axioth_explain_metric']) { const denied = await mcp(false)(name, args); assert.ok('isError' in denied); assert.equal(denied.isError, true); }
  assert.doesNotMatch(JSON.stringify(await mcp(false)('axioth_list_metrics', {})), /Available\?|2026-01-01|workspace/);
  assert.deepEqual((await mcp(true)('axioth_explain_metric', args)).structuredContent.data, await run('explain', args));
  const calculated = (await mcp(true)('axioth_calculate_metric', { ...args, version: 1 })).structuredContent.data;
  assert.ok(calculated && typeof calculated === 'object' && 'value' in calculated);
  assert.equal(calculated.value, 80);
  for (const [patch, error] of [[{ warehouse: 'W2' }, 'missing_value'], [{ item: 'B' }, 'unit_mismatch'], [{ asOf: '2026-02-30' }, 'invalid_dimensions'], [{ extra: 'A' }, 'invalid_dimensions'], [{ warehouse: 'other' }, 'no_match']] as const) {
    await assert.rejects(run('calculate', { ...args, dimensions: { ...dimensions, ...patch } }), e => !!e && typeof e === 'object' && 'error' in e && e.error === error);
  }
  await assert.rejects(run('calculate', args, { mask: ['http://e/reserved'] }), e => !!e && typeof e === 'object' && 'error' in e && e.error === 'masked');
  await assert.rejects(run('calculate', args, { maxRows: 1 }), e => !!e && typeof e === 'object' && 'error' in e && e.error === 'row_limit');
  await makeLoad(project, { data: data.replace('safetyStock 6', 'safetyStock 9') });
  const changed = cli();
  assert.equal(changed.status, 1);
  assert.deepEqual(JSON.parse(changed.stdout).results.map((r: { passed: boolean }) => r.passed), [true, false]);
});

test('reject executable syntax, ambiguous sources, repeated values and partial sums', async t => {
  const { project } = sandbox(t);
  const { dir } = await makeLoad(project, { data });
  const graph = graphHost(dir, { timeoutSeconds: 10 });
  t.after(() => graph.close());
  const run = metricService(dir, graph);
  const preview = (patch = {}) => run('preview', { definition: { ...definition, ...patch }, dimensions });
  for (const formula of ['', 'process.exit()', '[onHand] * 2', '[reserved][onHand]', '[constructor]', '[item]', '[onHand] -']) {
    await assert.rejects(preview({ formula }), e => !!e && typeof e === 'object' && 'error' in e && e.error === 'invalid_formula');
  }
  await assert.rejects(preview({ type: 'Stock"} SERVICE' }), e => !!e && typeof e === 'object' && 'error' in e && e.error === 'invalid_definition');
  for (const [extra, error] of [[':lot1 :onHand 1 .', 'duplicate_value'], [':lot1 <urn:other:onHand> 1 .', 'ambiguous_source'], [':lot6 a :Stock ; :unit "EA" .', 'missing_dimension']]) {
    await makeLoad(project, { data: data + extra });
    await assert.rejects(preview(), e => !!e && typeof e === 'object' && 'error' in e && e.error === error);
  }
  await makeLoad(project, { data, sample: true });
  await assert.rejects(preview(), e => !!e && typeof e === 'object' && 'error' in e && e.error === 'incomplete_source');
});

test('MCP distinguishes measured zero from no match and cautions against inferring coverage or adequacy', async t => {
  const { project } = sandbox(t);
  const { dir, id: loadId } = await makeLoad(project, { data: data.replace('onHand 60', 'onHand 10').replace('onHand 40', 'onHand 10') });
  const graph = graphHost(dir, { timeoutSeconds: 10 });
  t.after(() => graph.close());
  await metricService(dir, graph)('confirm', { definition, checks: [{ ...check, expected: 0 }], loadId });
  const { call, tools } = createTools({ root: project, dir, graph, allowRows: true, transport: 'stdio' });
  for (const name of ['axioth_calculate_metric', 'axioth_explain_metric', 'axioth_query']) {
    const tool = tools.find(tool => tool.name === name);
    assert.ok(tool);
    assert.match(tool.description, /date coverage.*denominators and uncertainty/);
    const query = name === 'axioth_query';
    const { data: result, guidance } = (await call(name, query ? { query: 'SELECT ?d WHERE { ?s <http://e/asOf> ?d }', limit: 1 } : args)).structuredContent;
    assert.ok(result && typeof result === 'object');
    if (query) {
      assert.ok('truncated' in result);
      assert.equal(result.truncated, true);
      assert.match(guidance[0], /cap/);
    } else {
      assert.ok('value' in result && 'source' in result && result.source && typeof result.source === 'object' && 'count' in result.source);
      assert.deepEqual([result.value, result.source.count], [0, 2]);
      assert.match(guidance[0], /subjects.*not necessarily distinct dates/);
    }
    assert.match(guidance.join(' '), /absent date.*not a measured zero.*work calendar/);
    assert.match(guidance.join(' '), /denominator.*decision criterion.*uncertainty.*undetermined/);
  }
  const missing = await call('axioth_calculate_metric', { ...args, dimensions: { ...dimensions, warehouse: 'other' } });
  assert.ok('isError' in missing);
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent.data, null);
  assert.match(missing.structuredContent.guidance.join(' '), /no_match.*Do not report zero/);
});

const ratio = {
  id: 'return_rate', version: 1, title: 'Returns', type: 'Orders', dimensions: ['shop'], unit: '%',
  formula: { kind: 'ratio', date: 'day', numerator: 'returned', denominator: 'sold', inputUnit: 'EA', precision: 2 },
};
const period = { start: '2024-02-28', end: '2024-03-02' };
const request = { id: ratio.id, dimensions: { shop: 'A' }, period };
const orders = `
  :a a :Orders ; :shop "A" ; :day "2024-02-28" ; :unit "EA" ; :returned 1 ; :sold 1 .
  :b a :Orders ; :shop "A" ; :day "2024-02-29" ; :unit "EA" ; :returned 0 ; :sold 0 .
  :c a :Orders ; :shop "A" ; :day "2024-03-02" ; :unit "EA" ; :returned 0 ; :sold 20 .
  :d a :Orders ; :shop "A" ; :day "2024-03-02" ; :unit "EA" ; :returned 0 ; :sold 11 .
  :e a :Orders ; :shop "B" ; :day "2024-03-02" .
  :f a :Orders ; :shop "A" ; :day "2024-03-03" .
  :g a :Orders ; :shop "A" ; :day "2024-02-27" .
`;

test('ratio of sums rounds once, keeps daily coverage and checks pinned totals across loads', async t => {
  const { project, env } = sandbox(t);
  const { dir, id: loadId } = await makeLoad(project, { data: orders });
  const graph = graphHost(dir, { timeoutSeconds: 10 });
  t.after(() => graph.close());
  const run = metricService(dir, graph);
  const preview = await run('preview', { definition: ratio, ...request });
  assert.deepEqual([preview.numerator, preview.denominator, preview.value], [1, 32, 3.13]);
  assert.deepEqual(preview.daily, [
    { date: '2024-02-28', count: 1, numerator: 1, denominator: 1 },
    { date: '2024-02-29', count: 1, numerator: 0, denominator: 0 },
    { date: '2024-03-01', count: 0, numerator: null, denominator: null },
    { date: '2024-03-02', count: 2, numerator: 0, denominator: 31 },
  ]);
  const cq = { question: 'Returns?', dimensions: request.dimensions, period, expected: 3.13, expectedNumerator: 1, expectedDenominator: 32 };
  const confirm = (definition: object, checks: object[], load = loadId) => run('confirm', { definition, checks, loadId: load });
  await assert.rejects(confirm(ratio, [{ ...cq, expected: 50 }]), { error: 'check_failed' });
  await assert.rejects(confirm(ratio, [{ ...cq, expected: 3.125 }]), { error: 'invalid_checks' });
  await confirm(ratio, [cq]);
  await assert.rejects(confirm(ratio, [cq]), { error: 'version_conflict' });
  const v2 = { ...ratio, version: 2, unit: '1', formula: { ...ratio.formula, precision: 5 } };
  await confirm(v2, [{ question: cq.question, dimensions: cq.dimensions, period, expected: 0.03125 }]);
  assert.equal((await run('calculate', request)).value, 0.03125);
  const pinned = { ...request, version: 1 };
  assert.deepEqual(await run('explain', pinned), preview);
  for (const field of ['day', 'sold', 'returned']) {
    await assert.rejects(run('calculate', pinned, { mask: [field] }), { error: 'masked' });
  }
  await assert.rejects(run('calculate', pinned, { maxRows: 3 }), { error: 'row_limit' });
  const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url)), 'cq', 'run', '--metrics', '--json'], { cwd: project, env, encoding: 'utf8' });
  assert.equal(cli().status, 0);
  const changed = await makeLoad(project, { data: orders.replace('returned 1 ; :sold 1', 'returned 2 ; :sold 33') });
  await assert.rejects(confirm({ ...v2, version: 3 }, [cq]), { error: 'load_changed' });
  assert.equal((await run('calculate', pinned)).source.loadId, changed.id);
  const report = cli();
  assert.equal(report.status, 1);
  assert.deepEqual(JSON.parse(report.stdout).results.map((r: { passed: boolean }) => r.passed), [false, true]);
  assert.doesNotMatch(report.stdout, /2024-02|numerator|denominator|actual/i);
});

test('invalid ratio inputs and unknown dates fail closed', async t => {
  const { project } = sandbox(t);
  const { dir } = await makeLoad(project, { data: orders });
  const graph = graphHost(dir, { timeoutSeconds: 10 });
  t.after(() => graph.close());
  const run = metricService(dir, graph);
  const preview = (patch = {}, formula = {}) => run('preview', { ...request, definition: { ...ratio, formula: { ...ratio.formula, ...formula } }, ...patch });
  for (const patch of [{ precision: -1 }, { precision: 7 }, { precision: 1.5 }, { date: 'shop' }, { denominator: 'returned' }, { numerator: 'x] }' }, { inputUnit: '' }]) {
    await assert.rejects(preview({}, patch), { error: 'invalid_formula' });
  }
  for (const invalid of [undefined, { ...period, start: '2024-02-30' }, { ...period, end: '2024-01-01' }, { ...period, end: '2026-01-01' }]) {
    await assert.rejects(preview({ period: invalid }), { error: 'invalid_period' });
  }
  const day = (date: string) => preview({ period: { start: date, end: date } });
  await assert.rejects(day('2024-02-29'), { error: 'zero_denominator' });
  await assert.rejects(day('2024-03-01'), { error: 'no_match' });
  assert.equal((await day('2024-03-02')).value, 0);
  await assert.rejects(preview({}, { inputUnit: 'kg' }), { error: 'unit_mismatch' });
  for (const [field, replacement, error] of [
    [':sold 1 .', '.', 'missing_value'], [':returned 1 ;', '', 'missing_value'],
    [':sold 1 .', ':sold -1 .', 'invalid_number'], ['2024-02-28', 'invalid', 'missing_dimension'],
    [':sold 1 .', ':sold 9007199254740991 .', 'overflow'],
  ]) {
    await makeLoad(project, { data: orders.replace(field, replacement) });
    await assert.rejects(preview(), { error });
  }
});
