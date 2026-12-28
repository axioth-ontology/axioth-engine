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
  await assert.rejects(run('confirm', { definition: next, checks: [check], loadId }), e => e.error === 'check_failed');
  assert.equal((await run('calculate', args)).value, 80);
  const candidate = { definition: next, checks: [{ ...check, expected: 70 }], loadId };
  await assert.rejects(run('confirm', { ...candidate, loadId: 'stale' }), e => e.error === 'load_changed');
  const races = await Promise.allSettled([run('confirm', candidate), run('confirm', candidate)]);
  assert.equal(races.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await run('definition', { ...args, version: 1 })).references.length, 2);
  assert.equal((await run('check', args)).passed, true);
  assert.equal((await run('calculate', args)).value, 70);
  const cli = () => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url)), 'cq', 'run', '--metrics', '--json'], { cwd: project, env, encoding: 'utf8' });
  const regression = cli();
  assert.equal(regression.status, 0, regression.stderr);
  assert.deepEqual(JSON.parse(regression.stdout).results.map(r => r.passed), [true, true]);
  assert.doesNotMatch(regression.stdout, /2026-01-01|Available|actual/);
  const mcp = allowRows => createTools({ root: project, dir, graph, allowRows, transport: 'stdio' }).call;
  for (const name of ['axioth_calculate_metric', 'axioth_explain_metric']) assert.equal((await mcp(false)(name, args)).isError, true);
  assert.doesNotMatch(JSON.stringify(await mcp(false)('axioth_list_metrics', {})), /Available\?|2026-01-01|workspace/);
  assert.deepEqual((await mcp(true)('axioth_explain_metric', args)).structuredContent.data, await run('explain', args));
  assert.equal((await mcp(true)('axioth_calculate_metric', { ...args, version: 1 })).structuredContent.data.value, 80);
  for (const [patch, error] of [[{ warehouse: 'W2' }, 'missing_value'], [{ item: 'B' }, 'unit_mismatch'], [{ asOf: '2026-02-30' }, 'invalid_dimensions'], [{ extra: 'A' }, 'invalid_dimensions'], [{ warehouse: 'other' }, 'no_match']]) {
    await assert.rejects(run('calculate', { ...args, dimensions: { ...dimensions, ...patch } }), e => e.error === error);
  }
  await assert.rejects(run('calculate', args, { mask: ['http://e/reserved'] }), e => e.error === 'masked');
  await assert.rejects(run('calculate', args, { maxRows: 1 }), e => e.error === 'row_limit');
  await makeLoad(project, { data: data.replace('safetyStock 6', 'safetyStock 9') });
  const changed = cli();
  assert.equal(changed.status, 1);
  assert.deepEqual(JSON.parse(changed.stdout).results.map(r => r.passed), [true, false]);
});

test('reject executable syntax, ambiguous sources, repeated values and partial sums', async t => {
  const { project } = sandbox(t);
  const { dir } = await makeLoad(project, { data });
  const graph = graphHost(dir, { timeoutSeconds: 10 });
  t.after(() => graph.close());
  const run = metricService(dir, graph);
  const preview = (patch = {}) => run('preview', { definition: { ...definition, ...patch }, dimensions });
  for (const formula of ['', 'process.exit()', '[onHand] * 2', '[reserved][onHand]', '[constructor]', '[item]', '[onHand] -']) {
    await assert.rejects(preview({ formula }), e => e.error === 'invalid_formula');
  }
  await assert.rejects(preview({ type: 'Stock"} SERVICE' }), e => e.error === 'invalid_definition');
  for (const [extra, error] of [[':lot1 :onHand 1 .', 'duplicate_value'], [':lot1 <urn:other:onHand> 1 .', 'ambiguous_source'], [':lot6 a :Stock ; :unit "EA" .', 'missing_dimension']]) {
    await makeLoad(project, { data: data + extra });
    await assert.rejects(preview(), e => e.error === error);
  }
  await makeLoad(project, { data, sample: true });
  await assert.rejects(preview(), e => e.error === 'incomplete_source');
});

test('MCP distinguishes measured zero from no match and cautions against inferring coverage or adequacy', async t => {
  const { project } = sandbox(t);
  const { dir, id: loadId } = await makeLoad(project, { data: data.replace('onHand 60', 'onHand 10').replace('onHand 40', 'onHand 10') });
  const graph = graphHost(dir, { timeoutSeconds: 10 });
  t.after(() => graph.close());
  await metricService(dir, graph)('confirm', { definition, checks: [{ ...check, expected: 0 }], loadId });
  const { call, tools } = createTools({ root: project, dir, graph, allowRows: true, transport: 'stdio' });
  for (const name of ['axioth_calculate_metric', 'axioth_explain_metric', 'axioth_query']) {
    assert.match(tools.find(tool => tool.name === name).description, /date coverage.*denominators and uncertainty/);
    const query = name === 'axioth_query';
    const { data: result, guidance } = (await call(name, query ? { query: 'SELECT ?d WHERE { ?s <http://e/asOf> ?d }', limit: 1 } : args)).structuredContent;
    if (query) {
      assert.equal(result.truncated, true);
      assert.match(guidance[0], /cap/);
    } else {
      assert.deepEqual([result.value, result.source.count], [0, 2]);
      assert.match(guidance[0], /subjects.*not necessarily distinct dates/);
    }
    assert.match(guidance.join(' '), /absent date.*not a measured zero.*work calendar/);
    assert.match(guidance.join(' '), /denominator.*decision criterion.*uncertainty.*undetermined/);
  }
  const missing = await call('axioth_calculate_metric', { ...args, dimensions: { ...dimensions, warehouse: 'other' } });
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent.data, null);
  assert.match(missing.structuredContent.guidance.join(' '), /no_match.*Do not report zero/);
});
