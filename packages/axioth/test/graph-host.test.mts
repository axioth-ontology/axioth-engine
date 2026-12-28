// 그래프 일꾼을 띄우고 내리는 일: 닫은 뒤에는 일꾼이 남지 않아야 한다(남으면 Ctrl+C 뒤에도 프로세스가 끝나지 않는다).
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NoHierarchy, graphHost } from '../src/serve/graph-host.mjs';
import { makeLoad, sandbox } from './helpers/loads.mjs';

test('closing right after a refresh leaves no worker behind: the process ends by itself', async (t) => {
  const box = sandbox(t);
  const { dir, id } = await makeLoad(box.project, { data: ':a a :B .' });
  // refresh가 포인터를 읽는 사이에 close가 지나간다. 프로세스를 억지로 끝내지 않고, 스스로 끝나는지 본다.
  const code = `import { graphHost } from ${JSON.stringify(new URL('../src/serve/graph-host.mjs', import.meta.url).href)};
    // 먼저 보통으로 한 번: 이 환경에서 일꾼이 뜨고, 닫으면 끝난다(뜨지 못하면 아래 시험이 헛되이 통과한다).
    const first = graphHost(process.argv[2], { timeoutSeconds: 5 });
    console.log((await first.current()).id);
    await first.close();
    const graph = graphHost(process.argv[2], { timeoutSeconds: 5 });
    graph.refresh();
    await graph.close();
    await graph.ask('model').then(() => process.exit(3), () => {});
    console.log('closed');`;
  // 파일로 돌린다: -e와 --input-type은 일꾼 스레드에도 넘어가 일꾼이 아예 뜨지 못한다.
  const script = join(box.dir, 'close.mjs');
  writeFileSync(script, code);
  const r = spawnSync(process.execPath, [script, dir], { env: box.env, encoding: 'utf8', timeout: 10_000 });
  assert.deepEqual([r.stdout, r.signal, r.status], [`${id}\nclosed\n`, null, 0]);
});

test('a hierarchy that cannot be made in time is refused from then on, leaves nothing behind, and the other scopes go on answering', async (t) => {
  const box = sandbox(t);
  const data = Array.from({ length: 3000 }, (_, i) => `:x${i} a :A .`).join('\n');
  const { dir } = await makeLoad(box.project, { model: ':A rdfs:subClassOf :B .', data });
  const host = graphHost(dir, { timeoutSeconds: 20, hierarchySeconds: 0.001 });
  t.after(() => host.close());
  const ask = (scope: 'all' | 'asserted' | 'hierarchy') => host.ask('query', { sparql: 'SELECT ?s WHERE { ?s a <http://e/B> }', scope, limit: 1 });
  await assert.rejects(ask('hierarchy'), (e) => e instanceof NoHierarchy && /0\.001초 안에/.test(e.message));
  const all = (await ask('all')).result;
  assert.equal(all.form, 'SELECT');
  assert.equal(all.rows.length, 1);
  await assert.rejects(ask('hierarchy'), NoHierarchy);
  const asserted = (await ask('asserted')).result;
  assert.equal(asserted.form, 'SELECT');
  assert.equal(asserted.rows.length, 0);
  await host.close();
  assert.deepEqual(readdirSync(join(dir, 'loads')).filter((n) => n.startsWith('.scratch')), []);
});
