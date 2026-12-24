// 그래프 일꾼을 띄우고 내리는 일: 닫은 뒤에는 일꾼이 남지 않아야 한다(남으면 Ctrl+C 뒤에도 프로세스가 끝나지 않는다).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { makeLoad, sandbox } from './helpers/loads.mjs';

test('closing right after a refresh leaves no worker behind: the process ends by itself', async (t) => {
  const box = sandbox(t);
  const { dir } = await makeLoad(box.project, { data: ':a a :B .' });
  // refresh가 포인터를 읽는 사이에 close가 지나간다. 프로세스를 억지로 끝내지 않고, 스스로 끝나는지 본다.
  const code = `import { graphHost } from ${JSON.stringify(new URL('../src/serve/graph-host.mjs', import.meta.url).href)};
    const graph = graphHost(process.argv[1], { timeoutSeconds: 5 });
    graph.refresh();
    await graph.close();
    await graph.ask('model').then(() => process.exit(3), () => {});
    console.log('closed');`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, dir], { env: box.env, encoding: 'utf8', timeout: 10_000 });
  assert.deepEqual([r.stdout, r.signal, r.status], ['closed\n', null, 0]);
});
