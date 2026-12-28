import './helpers/guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { connectWithRetry } from '../src/commands/refresh.mjs';

test('only transient connection failures retry with bounded backoff', async () => {
  const delays: number[] = [];
  let calls = 0;
  const open = () => {
    if (++calls < 3) throw Object.assign(Error('private'), { code: 'ECONNREFUSED' });
    return 42;
  };
  assert.equal(await connectWithRetry(open, 2, ms => delays.push(ms)), 42);
  assert.deepEqual(delays, [1000, 2000]);
  calls = 0;
  await assert.rejects(connectWithRetry(open, 1, () => {}));
  assert.equal(calls, 2);
  await assert.rejects(connectWithRetry(() => { throw Object.assign(Error('auth'), { code: '28P01' }); },
    3, () => assert.fail()), /auth/);
});

test('refresh rejects unsafe options and invalid settings with one redacted report', () => {
  for (const args of [['--allow-partial'], ['--retries=4'], ['--db=private-project']]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url)), 'refresh', ...args],
      { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    const { durationMs, ...report }: { durationMs: number, stage: string, ok: boolean, switched: boolean, attempts: number } = JSON.parse(result.stdout);
    assert.ok(durationMs >= 0);
    assert.deepEqual(report, { stage: 'settings', ok: false, switched: false, attempts: 0 });
  }
});
