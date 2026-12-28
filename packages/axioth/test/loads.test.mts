// 적재본 보관, 내장 저장소, 프로젝트 설정, loads와 query 명령. 데이터베이스 없이 돈다(적재본 파일을 손으로 만들어 쓴다).
import './helpers/guard.mjs';
import { KINDS } from './helpers/native.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FORMAT, candidate, checkId, cleanCandidates, listLoads, lock, newId, prune, readCurrent, removeLoad, rollback, setCurrent, storeDir } from '../src/loads.mjs';
import { findRoot, modelFiles, readSettings, writeSettings } from '../src/project.mjs';
import { dataGraph, modelGraph, openStore } from '../src/store/graph-store.mjs';
import { wasmStore } from '../src/store/wasm.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));

/** 빈 프로젝트 폴더와 자료 폴더. AXIOTH_DATA_DIR을 이 테스트 동안 그리로 돌린다. */
function sandbox(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-loads-'));
  const before = process.env.AXIOTH_DATA_DIR;
  process.env.AXIOTH_DATA_DIR = join(dir, 'data');
  mkdirSync(join(dir, 'project', '.axioth'), { recursive: true });
  t.after(() => {
    if (before === undefined) delete process.env.AXIOTH_DATA_DIR; else process.env.AXIOTH_DATA_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, project: join(dir, 'project'), env: { PATH: process.env.PATH, HOME: dir, AXIOTH_DATA_DIR: join(dir, 'data'), AXIOTH_CONFIG_DIR: join(dir, 'cfg') } };
}

/** 적재본 하나를 손으로 만든다: 사실 n개(+ 빈 노드 하나를 두 번 쓰는 사실 둘)와 모델 사실 하나. */
async function makeLoad(store: string, id: string, n: number, { model = true } = {}) {
  const made = await candidate(store, id);
  const g = dataGraph(id);
  let data = '';
  for (let i = 0; i < n; i++) data += `<http://e/s${i}> <http://e/value> "${i}"^^<http://www.w3.org/2001/XMLSchema#integer> <${g}> .\n`;
  data += `<http://e/s0> <http://e/note> _:${id.replace(/-/g, '')}_n <${g}> .\n<http://e/s1> <http://e/note> _:${id.replace(/-/g, '')}_n <${g}> .\n`;
  writeFileSync(made.data, data);
  if (model) writeFileSync(made.model, `<http://e/value> <http://www.w3.org/2000/01/rdf-schema#label> "value"@en <${modelGraph('abc')}> .\n`);
  await made.commit({ format: FORMAT, id, asOf: '2026-12-23T00:00:00.000Z', createdAt: new Date().toISOString(), graph: g, model: { graph: model ? modelGraph('abc') : null, triples: model ? 1 : 0 }, maps: [], triples: { emitted: n + 2, distinct: n + 2 }, warnings: [] });
  return id;
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => `L-20261223-0000${String(i).padStart(2, '0')}000-aaaa`);

test('load ids sort by time, a new one always sorts after the newest there is, and ids are checked before they touch a path', () => {
  const a = newId(new Date('2026-12-23T11:58:24.123Z')), b = newId(new Date('2026-12-23T11:58:24.124Z'));
  assert.match(a, /^L-20261223-115824123-[0-9a-f]{4}$/);
  assert.ok(a < b);
  // 같은 밀리초에 만들어도, 시계가 뒤로 가도 뒤에 온다. 자정과 해를 넘겨도.
  const at = new Date('2026-12-23T11:58:24.123Z');
  for (let i = 0, last = a; i < 200; i++) { const next = newId(at, last); assert.ok(next > last, `${next} > ${last}`); last = next; }
  assert.match(newId(new Date('2020-01-01T00:00:00Z'), 'L-20261231-235959999-ffff'), /^L-20270101-000000000-/);
  assert.match(newId(new Date('2026-12-23T11:58:25.000Z'), a), /^L-20261223-115825000-/);
  for (const bad of ['', '../x', 'L-1', 'L-20261223-115824123-zzzz', 'L-20261223-115824-aaaa', '.tmp-L-20261223-115824123-aaaa', undefined]) assert.throws(() => checkId(bad), /적재본 ID가 아닙니다/, String(bad));
});

test('the pointer moves only to a finished load, rollback returns to the one before, and a load in the making is not listed', async (t) => {
  const { project } = sandbox(t);
  const store = await storeDir(project);
  assert.ok(process.env.AXIOTH_DATA_DIR);
  assert.ok(store.startsWith(process.env.AXIOTH_DATA_DIR));
  assert.equal(JSON.parse(readFileSync(join(store, 'root.json'), 'utf8')).root, project);
  assert.equal(await readCurrent(store), null);
  await assert.rejects(rollback(store), /적재본이 없습니다/);
  const [a, b, c] = ids(3);

  // 만들고 있는 것은 목록에 없고 포인터가 가리킬 수 없다.
  const making = await candidate(store, a);
  writeFileSync(making.data, '');
  assert.deepEqual(await listLoads(store), []);
  await assert.rejects(setCurrent(store, a), /없습니다/);
  await making.abort();
  assert.deepEqual(readdirSync(join(store, 'loads')), []);

  await makeLoad(store, a, 3);
  assert.deepEqual(await setCurrent(store, a).then((p) => [p.id, p.previous]), [a, null]);
  await assert.rejects(rollback(store), /되돌릴 이전 적재본이 없습니다/);
  await makeLoad(store, b, 5);
  await makeLoad(store, c, 7);
  await setCurrent(store, b);
  await setCurrent(store, c);
  assert.deepEqual((await listLoads(store)).map((m) => m.id), [a, b, c]);
  const current = await readCurrent(store);
  assert.ok(current);
  assert.deepEqual([current.id, current.previous], [c, b]);
  // 되돌리면 바로 전 것으로, 다시 되돌리면 원래 것으로.
  assert.equal((await rollback(store)).id, b);
  assert.equal((await rollback(store)).id, c);
  // 같은 것으로 바꾸면 아무것도 달라지지 않는다(이전 적재본을 잃지 않는다).
  assert.equal((await setCurrent(store, c)).previous, b);
  // 포인터 파일 옆에 쓰다 만 파일이 남지 않는다.
  assert.deepEqual(readdirSync(store).sort(), ['current.json', 'loads', 'root.json']);

  await assert.rejects(removeLoad(store, c), /지금 쓰는 적재본입니다/);
  await removeLoad(store, b);
  assert.deepEqual((await listLoads(store)).map((m) => m.id), [a, c]);
  await assert.rejects(rollback(store), /지워졌습니다/);
  const restored = await readCurrent(store);
  assert.ok(restored);
  assert.equal(restored.id, c);
});

test('pruning keeps the current load, the one before it and the newest others', async (t) => {
  const { project } = sandbox(t);
  const store = await storeDir(project);
  const all = ids(6);
  for (const id of all) await makeLoad(store, id, 1);
  // 지금 쓰는 것은 가장 오래된 것, 바로 전에 쓰던 것은 둘째로 오래된 것.
  await setCurrent(store, all[1]);
  await setCurrent(store, all[0]);
  assert.deepEqual(await prune(store, 2), [all[2], all[3], all[4]]);
  assert.deepEqual((await listLoads(store)).map((m) => m.id), [all[0], all[1], all[5]].sort());
  assert.deepEqual(await prune(store, 2), []);
  // 남길 수가 0이면 지금 쓰는 것만 남는다.
  assert.deepEqual(await prune(store, 0), [all[1], all[5]]);
  assert.deepEqual((await listLoads(store)).map((m) => m.id), [all[0]]);
});

test('one load at a time: a live lock refuses, a dead one is taken over, and leftovers are cleared', async (t) => {
  const { project } = sandbox(t);
  const store = await storeDir(project);
  const unlock = await lock(store);
  await assert.rejects(lock(store), /다른 적재가 돌고 있습니다/);
  await unlock();
  // 죽은 프로세스의 잠금.
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(join(store, 'loads', '.lock'), String(dead));
  const again = await lock(store);
  await candidate(store, ids(1)[0]);
  await candidate(store, ids(2)[1]);
  assert.equal(await cleanCandidates(store), 2);
  assert.deepEqual(readdirSync(join(store, 'loads')), ['.lock']);
  await again();
  assert.deepEqual(readdirSync(join(store, 'loads')), []);
});

test('the built-in store loads a file in pieces without splitting blank nodes, counts distinct triples and answers every query form', async (t) => {
  const { project } = sandbox(t);
  const dir = await storeDir(project);
  const [id] = ids(1);
  const made = await candidate(dir, id);
  const g = dataGraph(id);
  // 같은 사실을 두 번, 빈 노드 하나를 파일의 처음과 끝에서.
  let data = `_:x <http://e/p> "first" <${g}> .\n`;
  for (let i = 0; i < 2000; i++) data += `<http://e/s${i % 1000}> <http://e/value> "${i % 1000}" <${g}> .\n`;
  data += `_:x <http://e/p> "last" <${g}> .\n<http://e/s0> <http://e/text> "a _:b \\"quoted\\"\\nline" <${g}> .\n`;
  writeFileSync(made.data, data);
  writeFileSync(made.model, `<http://e/value> <http://www.w3.org/2000/01/rdf-schema#label> "value"@en <${modelGraph('m')}> .\n_:r <http://e/on> <http://e/value> <${modelGraph('m')}> .\n`);
  for (const store of [wasmStore({ chunk: 4096 }), ...await Promise.all(KINDS.map((kind) => openStore(kind)))]) {
    assert.equal(store.has(id), false);
    await store.put(id, { data: made.data, model: made.model });
    assert.equal(store.has(id), true);
    assert.equal(await store.count(id, g), 1003);
    assert.equal(await store.count(id, modelGraph('m')), 2);
    // 처음과 끝의 _:x는 한 노드다.
    const one = await store.query(id, 'SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { ?s <http://e/p> ?o }');
    assert.deepEqual(one, { form: 'SELECT', variables: ['n'], rows: [{ n: { type: 'literal', value: '1', datatype: 'http://www.w3.org/2001/XMLSchema#integer' } }] });
    // 기본 그래프는 원본 사실과 모델 사실의 합이다.
    const joined = await store.query(id, 'SELECT ?label ?text WHERE { <http://e/s0> ?p ?v ; <http://e/text> ?text . ?p <http://www.w3.org/2000/01/rdf-schema#label> ?label }');
    assert.equal(joined.form, 'SELECT');
    assert.deepEqual(joined.rows, [{ label: { type: 'literal', value: 'value', 'xml:lang': 'en' }, text: { type: 'literal', value: 'a _:b "quoted"\nline' } }]);
    assert.deepEqual(await store.query(id, 'SELECT ?nothing WHERE { <http://e/none> ?p ?nothing }'), { form: 'SELECT', variables: ['nothing'], rows: [] });
    assert.deepEqual(await store.query(id, 'ASK { <http://e/s999> <http://e/value> "999" }'), { form: 'ASK', value: true });
    assert.deepEqual(await store.query(id, 'ASK { <http://e/s1000> ?p ?o }'), { form: 'ASK', value: false });
    const built = await store.query(id, 'CONSTRUCT { ?s <http://e/is> ?o } WHERE { ?s <http://e/value> ?o . FILTER(?o = "7") }');
    assert.deepEqual(built, { form: 'CONSTRUCT', ntriples: '<http://e/s7> <http://e/is> "7" .\n' });
    const described = await store.query(id, 'DESCRIBE <http://e/s7>');
    assert.equal(described.form, 'DESCRIBE');
    assert.match(described.ntriples, /<http:\/\/e\/s7> <http:\/\/e\/value> "7" \./);
    // 저장소에는 바꾸는 길이 없다: 갱신 문장은 질의로 읽히지 않는다.
    for (const update of ['INSERT DATA { <a:b> <a:c> <a:d> }', 'DELETE WHERE { ?s ?p ?o }', 'DROP ALL', `CLEAR GRAPH <${g}>`]) await assert.rejects(store.query(id, update), /질의가 아닙니다/, update);
    assert.equal(await store.count(id, g), 1003);
    await store.remove(id);
    assert.equal(store.has(id), false);
    await assert.rejects(store.query(id, 'ASK { ?s ?p ?o }'), /저장소에 없습니다/);
    await store.close();
  }
  // 깨진 파일은 들어가지 않는다.
  writeFileSync(made.data, `<http://e/s> <http://e/p> "unterminated <${g}> .\n`);
  await assert.rejects(wasmStore().put(id, { data: made.data }));
  await assert.rejects(openStore('other'), /저장소의 종류/);
});

test('project settings live in .axioth/project.json beside the Workspace link, and neither side drops the other\'s keys', async (t) => {
  const { project, env } = sandbox(t);
  mkdirSync(join(project, 'a', 'b'), { recursive: true });
  assert.equal(await findRoot(join(project, 'a', 'b')), project);
  assert.deepEqual(await readSettings(project), {});
  const file = await writeSettings(project, { base: 'https://example.org/data/', db: 'main' });
  assert.equal(file, join(project, '.axioth', 'project.json'));
  assert.deepEqual(await readSettings(project), { base: 'https://example.org/data/', db: 'main' });

  // 설정만 든 파일은 Workspace 연결이 아니다.
  const mock = join(project, '..', 'mock.mjs');
  writeFileSync(mock, `globalThis.fetch = async (url, options) => Response.json({ projects: [{ id: 'p1', name: 'Library' }], files: [] });`);
  const ws = (...args: string[]) => spawnSync(process.execPath, ['--import', mock, bin, ...args], { cwd: project, encoding: 'utf8', input: '', env: { ...env, AXIOTH_TOKEN: 'axw_' + 'a'.repeat(64) } });
  assert.match(ws('status').stdout, /Project    not linked/);
  // Workspace 연결을 쓰고 다시 써도 설정이 남는다.
  mkdirSync(join(project, 'ontology'));
  assert.equal(ws('link', 'p1', '--dir', 'ontology').status, 0);
  const linked = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(linked, { url: 'https://workspace.axioth.com', project: 'p1', name: 'Library', dir: 'ontology', base: 'https://example.org/data/', db: 'main' });
  assert.equal(ws('link', 'p1', '--dir', '.', '--as', 'lib').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { url: 'https://workspace.axioth.com', project: 'p1', name: 'Library', dir: '.', as: 'lib', base: 'https://example.org/data/', db: 'main' });
  assert.match(ws('status').stdout, /Project    Library/);
  // 설정을 고쳐 써도 연결이 남고, 연결된 폴더를 설정이 알려 준다.
  await writeSettings(project, { keep: 5 });
  assert.deepEqual(await readSettings(project), { base: 'https://example.org/data/', db: 'main', keep: 5, dir: '.', link: { as: 'lib' } });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).project, 'p1');
  // 연결을 끊으면 연결 항목만 사라진다.
  assert.equal(ws('unlink').status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { base: 'https://example.org/data/', db: 'main', keep: 5 });
  // 설정이 없는 연결 파일은 전처럼 지워진다.
  rmSync(file);
  assert.equal(ws('link', 'p1').status, 0);
  assert.equal(ws('unlink').status, 0);
  assert.equal(existsSync(file), false);
});

test('modelFiles finds mappings and ontology files the way an upload would, and a mapping that names no rr:TriplesMap', async (t) => {
  const { project } = sandbox(t);
  const write = (path: string, text: string) => { mkdirSync(join(project, path, '..'), { recursive: true }); writeFileSync(join(project, path), text); };
  write('ontology/lib.ttl', '<http://e/A> a <http://www.w3.org/2002/07/owl#Class> .');
  write('mappings/typed.ttl', '@prefix rr: <http://www.w3.org/ns/r2rml#> . <#A> a rr:TriplesMap .');
  write('mappings/untyped.ttl', '@prefix rr: <http://www.w3.org/ns/r2rml#> . <#A> rr:logicalTable [ rr:tableName "a" ] .');
  write('ontology/hub-alignment.ttl', '<http://e/A> <http://www.w3.org/2002/07/owl#equivalentClass> <http://x/A> .');
  write('vendor/schema.ttl', '<http://schema.org/Thing> a <http://www.w3.org/2000/01/rdf-schema#Class> .');
  write('rules.json', '{}');
  write('data/snapshot.nt', '<http://e/a> <http://e/p> <http://e/b> .');
  write('queries/q1.rq', 'SELECT * { ?s ?p ?o }');
  write('node_modules/x/o.ttl', '<http://e/A> a <http://e/B> .');
  write('.axioth/cache.ttl', '<http://e/A> a <http://e/B> .');
  write('README.md', 'x');
  assert.deepEqual((await modelFiles(project)).map((f) => `${f.kind} ${f.path}`), ['mapping mappings/typed.ttl', 'mapping mappings/untyped.ttl', 'alignment ontology/hub-alignment.ttl', 'ontology ontology/lib.ttl', 'rules rules.json', 'vendor vendor/schema.ttl']);
});

test('axioth loads and axioth query work on the loads on disk, and query refuses whatever is not a read', async (t) => {
  const { project, env } = sandbox(t);
  const store = await storeDir(project);
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', input: '', env });
  assert.match(run('loads').stdout, /적재본이 없습니다/);
  assert.match(run('query', '-e', 'ASK { ?s ?p ?o }').stderr, /^axioth: 적재본이 없습니다/);
  const [a, b] = ids(2);
  await makeLoad(store, a, 3);
  await makeLoad(store, b, 5, { model: false });
  await setCurrent(store, a);

  const count = 'SELECT (COUNT(*) AS ?n) WHERE { ?s <http://e/value> ?o }';
  const n = (r: ReturnType<typeof run>) => { assert.equal(r.status, 0, r.stderr); return r.stdout.trim().split('\n')[1]; };
  assert.equal(n(run('query', '-e', count)), '3');
  assert.match(run('loads', 'list').stdout, new RegExp(`^  ${b}  사실 7개, 기준 시각 2026-12-23T00:00:00.000Z\\n\\* ${a}  사실 5개`));
  assert.match(run('loads', 'use', b).stdout, new RegExp(`지금 쓰는 적재본: ${b} \\(이전: ${a}\\)`));
  assert.equal(n(run('query', '-e', count)), '5');
  // 되돌리면 건수가 처음과 같다. 지금 쓰는 것이 아닌 적재본에도 물을 수 있다.
  assert.match(run('loads', 'rollback').stdout, new RegExp(`되돌렸습니다. 지금 쓰는 적재본: ${a} \\(사실 5개`));
  assert.equal(n(run('query', '-e', count)), '3');
  assert.equal(n(run('query', '-e', count, '--load', b)), '5');
  const listed = JSON.parse(run('loads', 'list', '--json').stdout);
  assert.deepEqual([listed.current, listed.previous, listed.loads.map((m: { id: string }) => m.id)], [a, b, [a, b]]);

  // 출력 꼴.
  writeFileSync(join(project, 'q.rq'), 'SELECT ?s ?label ?note WHERE { ?s <http://e/value> 0 ; <http://e/note> ?note . <http://e/value> <http://www.w3.org/2000/01/rdf-schema#label> ?label }');
  const table = run('query', 'q.rq');
  assert.match(table.stdout, /^\?s\t\?label\t\?note\n<http:\/\/e\/s0>\tvalue\t_:\w+\n$/);
  assert.match(table.stderr, new RegExp(`적재본 ${a}, 기준 시각 2026-12-23T00:00:00.000Z\\. 1행`));
  assert.deepEqual(JSON.parse(run('query', 'q.rq', '--json').stdout).head, { vars: ['s', 'label', 'note'] });
  assert.equal(run('query', '-e', 'ASK { <http://e/s2> ?p ?o }').stdout, 'true\n');
  assert.equal(run('query', '-e', 'ASK { <http://e/s3> ?p ?o }').stdout, 'false\n');
  assert.equal(run('query', '-e', 'CONSTRUCT { ?s <http://e/v> ?o } WHERE { ?s <http://e/value> ?o } ORDER BY ?o LIMIT 1').stdout, '<http://e/s0> <http://e/v> "0"^^<http://www.w3.org/2001/XMLSchema#integer> .\n');

  // 바꾸는 질의와 바깥을 읽는 질의는 실행하지 않는다. 그 뒤에도 건수는 그대로다.
  const refused: [string, RegExp][] = [
    ['INSERT DATA { <http://e/new> <http://e/value> 99 }', /바꾸는 질의/], [`DELETE WHERE { GRAPH <${dataGraph(a)}> { ?s ?p ?o } }`, /바꾸는 질의/], ['DROP ALL', /바꾸는 질의/], ['CLEAR DEFAULT', /바꾸는 질의/],
    ['LOAD <http://example.com/x.ttl>', /바꾸는 질의/], [`${count} ; DROP ALL`, /바꾸는 질의/], ['SELECT * { SERVICE <http://example.com/sparql> { ?s ?p ?o } }', /SERVICE와 FROM/],
    ['SELECT * FROM <urn:other> { ?s ?p ?o }', /SERVICE와 FROM/], ['hello', /질의가 아닙니다/], ['', /비어 있습니다/], ['SELECT * WHERE { ?s ?p', /질의를 실행하지 못했습니다/],
  ];
  for (const [sparql, message] of refused) {
    const r = run('query', '-e', sparql);
    assert.equal(r.status, 1, sparql);
    assert.match(r.stderr, message, sparql);
    assert.equal(r.stdout, '', sparql);
  }
  assert.equal(n(run('query', '-e', count)), '3');
  assert.equal(readFileSync(join(store, 'loads', a, 'data.nq'), 'utf8').split('\n').length - 1, 5);

  // 지우기.
  assert.match(run('loads', 'rm', a).stderr, /지금 쓰는 적재본입니다/);
  assert.equal(run('loads', 'rm', b).status, 0);
  assert.match(run('loads', 'use', b).stderr, /적재본 L-\S+가 없습니다/);
  assert.match(run('loads', 'rm', '../../x').stderr, /적재본 ID가 아닙니다/);
  assert.match(run('loads', 'frobnicate').stderr, /모르는 명령/);
  for (const c of [['loads', '--help'], ['query', '--help'], ['load', '--help']]) assert.equal(run(...c).status, 0);
  // 프로젝트 폴더에는 아무것도 생기지 않았다.
  assert.deepEqual(readdirSync(project).sort(), ['.axioth', 'q.rq']);
  assert.deepEqual(readdirSync(join(project, '.axioth')), []);
});
