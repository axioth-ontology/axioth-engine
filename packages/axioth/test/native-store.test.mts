// 디스크 저장소를 진짜 엔진으로: 내장 저장소와 같은 답, 도중에 죽었을 때, 함께 쓸 때, 포트를 열지 않는 것.
// AXIOTH_TEST_OXIGRAPH(공식 릴리스에서 받은 파일)이 있을 때만 돈다. CI는 늘 돌린다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pairWithLocal, reconnectLocal } from '@axioth/core/pairing';
import { startServer } from '../src/commands/serve.mjs';
import { graphsOf, loadDir, rollback } from '../src/loads.mjs';
import { localToken } from '../src/mcp/token.mjs';
import { derivedFacts } from '../src/publish/select.mjs';
import { graphHost } from '../src/serve/graph-host.mjs';
import { enginePath } from '../src/store/engine.mjs';
import { openStore } from '../src/store/graph-store.mjs';
import { INDEX } from '../src/store/native.mjs';
import { MEMORY, runEngine } from '../src/store/native-process.mjs';
import { PREFIXES, makeLoad, sandbox, triplesOf } from './helpers/loads.mjs';
import { install, skip } from './helpers/native.mjs';
import { DATA, MODEL, QUERIES as FORMS, REWRITTEN } from './helpers/queries.mjs';
import { NO_CLI, browser, send } from './helpers/remember.mjs';

function selectResult(result: import('../src/store/graph-store.mjs').QueryResult) {
  assert.ok(result.form === 'SELECT');
  return result;
}

const BIN = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const LINUX = process.platform === 'linux' ? false : '/proc가 있는 Linux에서만 본다';
const native = (name: string, options: { skip?: string | boolean }, f: (t: import('node:test').TestContext) => Promise<void>) => test(name, { skip: skip || options.skip }, f);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 이 시험 파일이 놓은 엔진으로 지금 돌고 있는 프로세스들. 다른 시험의 것은 경로가 다르다. */
const engines = (path = enginePath()) => readdirSync('/proc').filter((n) => /^\d+$/.test(n)).filter((n) => { try { return readlinkSync(`/proc/${n}/exe`) === path; } catch { return false; } }).map(Number);
async function until<T>(what: string, f: () => T | Promise<T>, ms = 15_000) { for (const end = Date.now() + ms; Date.now() < end; await wait(5)) { const r = await f(); if (r) return r; } throw new Error(`기다렸지만 되지 않았습니다: ${what}`); }
const installed = (box: ReturnType<typeof sandbox>) => { if (!existsSync(join(box.env.AXIOTH_CONFIG_DIR, 'store'))) install(box.env); return box; };
const cli = (box: ReturnType<typeof sandbox>, args: string[], options: object = {}) => new Promise<{ code: string | number; stdout: string; stderr: string }>((done) => execFile(process.execPath, [BIN, ...args], { cwd: box.project, env: box.env, encoding: 'utf8', ...options }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr })));
/** 끝나지 않는 질의(곱으로 불어난다). */
const ENDLESS = 'SELECT (COUNT(*) AS ?n) WHERE { ?a ?b ?c . ?d ?e ?f . ?g ?h ?i . ?j ?k ?l . ?m ?n1 ?o }';
const MANY = Array.from({ length: 120 }, (_, i) => `:x${i} a :A ; :p :x${(i * 7) % 120} ; :v ${i} .`).join('\n');

/** 질의의 여러 꼴과, 다시 쓰다가 뜻이 바뀌기 쉬운 것들. */
const QUERIES = [...FORMS, ...Object.values(REWRITTEN).flat()];
/** 차례를 정하지 않은 답을 견줄 수 있게. */
const settled = (r: { rows?: object[]; variables?: string[]; ntriples?: string; value?: boolean }, ordered: boolean) => (r.rows ? { variables: r.variables, rows: ordered ? r.rows : r.rows.map((x) => JSON.stringify(Object.entries(x).sort())).sort() } : r.ntriples === undefined ? r : r.ntriples.split('\n').filter(Boolean).sort());
/** 같은 자료를 두 저장소로. 적재본의 ID가 달라 그래프 이름과 빈 노드의 앞머리(ID와, 파서가 세는 수)가 다르다: 그것만 지우고 견준다. */
const sameId = (load: { id: string }) => (text: string) => text.replaceAll(load.id, 'L').replaceAll(load.id.replace(/[^A-Za-z0-9]/g, ''), 'L').replace(/_:L_b\d+_/g, '_:');

native('both stores answer every form of query alike, down to datatypes, languages and the names of blank nodes', {}, async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA, store: 'native' });
  const graphs = graphsOf(load.manifest);
  const [wasm, disk] = await Promise.all(['wasm', 'native'].map((k) => openStore(k)));
  t.after(() => Promise.all([wasm.close(), disk.close()]));
  await Promise.all([wasm, disk].map((s) => s.put(load.id, load.files)));
  let rows = 0;
  await Promise.all(QUERIES.flatMap((sparql) => [{}, { graphs: graphs.asserted }].map(async (options) => {
    const [a, b] = await Promise.all([wasm, disk].map((s) => s.query(load.id, sparql, options)));
    assert.deepEqual(settled(b, /ORDER BY DESC/.test(sparql)), settled(a, /ORDER BY DESC/.test(sparql)), sparql);
    rows += a.form === 'SELECT' ? a.rows.length : 1;
  })));
  assert.ok(rows > 200, String(rows));
  // 질문 실행이 쓰는 창도 같다.
  for (const scope of [undefined, graphs.asserted]) {
    const [a, b] = await Promise.all([wasm, disk].map((s) => s.view(load.id, { graphs: scope })));
    const plain = (r: unknown) => (Array.isArray(r) ? r.map((m) => JSON.stringify([...m].map(([k, v]) => [k, v.termType, v.value]).sort())).sort() : typeof r === 'string' ? r.split('\n').filter(Boolean).sort() : r);
    for (const sparql of QUERIES.filter((q) => !/CONSTRUCT|DESCRIBE/.test(q))) assert.deepEqual(plain(b.query(sparql)), plain(a.query(sparql)), sparql);
    assert.deepEqual(plain(b.dump()), plain(a.dump()));
  }
  // 문법 오류도 같은 자리를 가리킨다.
  for (const bad of ['SELECT * WHERE { ?s ?p }', 'SELECT ?x WHERE { ?x ex:p ?y }']) {
    const [a, b] = await Promise.all([wasm, disk].map((s) => s.query(load.id, bad).then(() => null, (e) => e.message)));
    assert.equal(b, a);
  }
});

native('both stores derive the same facts, with the same counts per rule, where a limit stops them too', {}, async (t) => {
  let seed = 20261224;
  const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
  const P = ['p0', 'p1', 'p2', 'p3'], C = ['A', 'B', 'D'], pick = <T,>(l: T[]) => l[next(l.length)];
  const node = () => (next(4) ? `:x${next(7)}` : `_:b${next(3)}`);
  const random = (blank: boolean) => ({
    model: Array.from({ length: 5 }, () => pick([
      () => `:${pick(P)} rdfs:subPropertyOf :${pick(P)} .`, () => `:${pick(P)} owl:inverseOf :${pick(P)} .`, () => `:${pick(P)} a owl:SymmetricProperty .`, () => `:${pick(P)} a owl:TransitiveProperty .`,
      () => `:${pick(P)} rdfs:domain :${pick(C)} .`, () => `:${pick(P)} rdfs:range :${pick(C)} .`, () => `:${pick(C)} rdfs:subClassOf :${pick(C)} .`, () => `:${pick(P)} owl:propertyChainAxiom ( :${pick(P)} :${pick(P)} ) .`,
      // 타입이 다시 속성의 전제가 되는 모델: 전체를 되풀이한다.
      () => `rdf:type rdfs:subPropertyOf :${pick(P)} .`,
    ])()).join(' '),
    data: Array.from({ length: 16 }, () => `${blank ? node() : `:x${next(7)}`} ${next(4) ? `:${pick(P)} ${next(5) ? (blank ? node() : `:x${next(7)}`) : `"v${next(4)}"`}` : `a :${pick(C)}`} .`).join('\n'),
  });
  const cases = [{ model: MODEL, data: DATA }, { model: MODEL, data: DATA, inference: { maxDerived: 9 } }, { model: MODEL, data: DATA, limits: { rounds: 1 } }, ...Array.from({ length: 8 }, (_, i) => random(i % 2 === 1))];
  let derived = 0, stopped = 0;
  for (const input of cases) {
    const { project } = sandbox(t);
    const [a, b] = [await makeLoad(project, { ...input, store: 'wasm' }), await makeLoad(project, { ...input, store: 'native' })];
    const { seconds: _a, graph: _g, ...ia } = a.manifest.inference, { seconds: _b, graph: _h, ...ib } = b.manifest.inference;
    assert.deepEqual(ib, ia, JSON.stringify(input));
    const facts = (l: Awaited<ReturnType<typeof makeLoad>>) => (l.files.derived ? triplesOf(sameId(l)(readFileSync(l.files.derived, 'utf8'))) : []);
    // 총량의 상한에 걸리면 수는 같지만 어느 것이 들어갔는지는 엔진이 읽는 차례를 따른다.
    if (ia.capped?.by === 'maxDerived') { stopped++; assert.equal(facts(b).length, facts(a).length); } else assert.deepEqual(facts(b), facts(a), JSON.stringify(input));
    derived += ia.derived;
  }
  assert.ok(derived > 150 && stopped > 0, `${derived} ${stopped}`);
});

native('what publish infers again without a left-out property is the same from either store, and leaves nothing behind', {}, async (t) => {
  const { project } = sandbox(t);
  const [a, b] = [await makeLoad(project, { model: MODEL, data: DATA, store: 'wasm' }), await makeLoad(project, { model: MODEL, data: DATA, store: 'native' })];
  const [x, y] = await Promise.all([a, b].map((l) => derivedFacts(l.dir, l.manifest, l.files, (p) => p === 'http://e/email')));
  assert.deepEqual([y.without, x.without], [['http://e/email'], ['http://e/email']]);
  assert.ok(Array.isArray(x.derived) && Array.isArray(y.derived));
  assert.deepEqual(triplesOf(sameId(b)(y.derived.join(''))), triplesOf(sameId(a)(x.derived.join(''))));
  assert.deepEqual(readdirSync(join(b.dir, 'loads')).sort(), [a.id, b.id].sort());
});

native('axioth on the disk store: move a load over, query it, go back, and prune takes the index along', {}, async (t) => {
  const box = installed(sandbox(t));
  writeFileSync(join(box.project, 'model.ttl'), '@prefix : <http://e/> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix owl: <http://www.w3.org/2002/07/owl#> .\n<http://e/> a owl:Ontology . :Author rdfs:subClassOf :Person .\n');
  const first = await makeLoad(box.project, { data: ':a1 a :Author . :a2 a :Author .', store: 'wasm' });
  assert.equal((await cli(box, ['store', 'use', 'native'])).code, 0);
  const moved = await cli(box, ['infer']);
  assert.equal(moved.code, 0, moved.stderr);
  const now = () => JSON.parse(readFileSync(join(first.dir, 'current.json'), 'utf8')).id;
  const second = now();
  assert.notEqual(second, first.id);
  assert.match(JSON.parse(readFileSync(join(loadDir(first.dir, second), 'manifest.json'), 'utf8')).store, /\(native\)$/);
  assert.ok(existsSync(join(loadDir(first.dir, second), INDEX, 'index.json')));
  const ask = async () => JSON.parse((await cli(box, ['query', '--json', '-e', 'PREFIX : <http://e/> SELECT ?a WHERE { ?a a :Person } ORDER BY ?a'])).stdout).results.bindings.map((r: { a: { value: string } }) => r.a.value);
  assert.deepEqual(await ask(), ['http://e/a1', 'http://e/a2']);
  assert.match((await cli(box, ['store'])).stdout, /설치됨[\s\S]*native \(axioth store use\)[\s\S]*2개 \(native 1개\)/);
  await rollback(first.dir);
  assert.equal(now(), first.id);
  // 내장 저장소의 것으로 되돌린 채로 새로 만들면서 하나만 남긴다: 디스크 저장소의 적재본이 색인까지 사라진다.
  assert.equal((await cli(box, ['infer', '--store', 'wasm', '--keep', '1'])).code, 0);
  assert.ok(!existsSync(loadDir(first.dir, second)));
});

native('an index that is missing, unfinished or from another version is rebuilt from the files, and the answer is the same', {}, async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA, store: 'native' });
  const place = join(loadDir(load.dir, load.id), INDEX);
  const count = async () => { const s = await openStore('native'); try { await s.put(load.id, load.files); return selectResult(await s.query(load.id, 'SELECT * WHERE { ?s ?p ?o }')).rows.length; } finally { await s.close(); } };
  const whole = await count();
  const quiet = console.error, said: string[] = [];
  console.error = (m) => said.push(m);
  try {
    for (const spoil of [() => rmSync(place, { recursive: true }), () => rmSync(join(place, 'index.json')), () => writeFileSync(join(place, 'index.json'), '{ "engine": "older"')]) { spoil(); assert.equal(await count(), whole); assert.ok(existsSync(join(place, 'index.json'))); }
    // 여럿이 함께 다시 만들어도 하나만 남고 모두 답한다: 늦은 쪽이 먼저 놓인 색인을 지우지 않는다. 만들다 만 것이 놓여 있을 때도 같다.
    for (let round = 0; round < 6; round++) {
      if (round % 2) rmSync(join(place, 'index.json')); else rmSync(place, { recursive: true });
      assert.deepEqual(await Promise.all(Array.from({ length: 8 }, count)), Array(8).fill(whole));
    }
  } finally { console.error = quiet; }
  assert.ok(said.every((m) => /다시 만듭니다/.test(m)) && said.length >= 4);
  assert.deepEqual(readdirSync(join(load.dir, 'loads')), [load.id]);
});

native('an engine that dies in the middle fails that query alone, and the next one is answered', { skip: LINUX }, async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { data: MANY, store: 'native' });
  const store = await openStore('native');
  t.after(() => store.close());
  await store.put(load.id, load.files);
  const before = new Set(engines());
  const running = assert.rejects(store.query(load.id, ENDLESS), /도중에 끝났습니다\(SIGKILL\)/);
  const [pid] = await until('엔진', () => { const l = engines().filter((p) => !before.has(p)); return l.length ? l : null; });
  // 어떤 포트도 열지 않고, 질의의 글은 프로세스 목록에 보이지 않으며, 비밀이 든 환경을 물려받지 않는다.
  const inodes = readdirSync(`/proc/${pid}/fd`).map((n) => { try { return /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${n}`))?.[1]; } catch { return null; } }).filter(Boolean);
  const listening = ['tcp', 'tcp6', 'udp', 'udp6'].flatMap((f) => { try { return readFileSync(`/proc/${pid}/net/${f}`, 'utf8').split('\n').slice(1).map((l) => l.trim().split(/\s+/)[9]); } catch { return []; } });
  assert.deepEqual(inodes.filter((i) => i != null && listening.includes(i)), []);
  assert.ok(!readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('COUNT'));
  assert.ok(!/HOME=|AXIOTH/.test(readFileSync(`/proc/${pid}/environ`, 'utf8')));
  process.kill(pid, 'SIGKILL');
  await running;
  assert.equal(selectResult(await store.query(load.id, 'SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }')).rows[0].n.value, '360');
});

native('a query that takes too much memory is stopped, and CONSTRUCT stops at the row limit', { skip: LINUX }, async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { data: MANY, store: 'native' });
  // 곱의 정렬: 모든 행을 쌓는다. 상한을 작게 주어 본다.
  const sort = { cwd: join(loadDir(load.dir, load.id), INDEX), input: 'SELECT * WHERE { GRAPH ?g { ?a ?b ?c . ?d ?e ?f . ?h ?i ?j } } ORDER BY ?c ?f ?j LIMIT 1' };
  await assert.rejects(runEngine(enginePath(), ['query', '--location', 'db', '--results-format', 'json'], { ...sort, memory: 100 * 1024 ** 2 }), /메모리를 0\.1GB 넘게 써서 멈췄습니다/);
  assert.ok(MEMORY >= 4 * 1024 ** 3);
  const store = await openStore('native');
  t.after(() => store.close());
  await store.put(load.id, load.files);
  const r = await store.query(load.id, 'CONSTRUCT { ?a ?b ?f } WHERE { ?a ?b ?c . ?d ?e ?f . ?g ?h ?i }', { maxRows: 5 });
  assert.ok('ntriples' in r);
  assert.ok(r.ntriples.split('\n').length >= 6);
});

native('serve stops a query at its time limit together with the engine, then answers the next', { skip: LINUX }, async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { data: MANY, store: 'native' });
  const host = graphHost(load.dir, { timeoutSeconds: 2 });
  t.after(() => host.close());
  await host.current();
  const request = (sparql: string) => ({ sparql, scope: 'all', maxRows: 10 });
  const slow = assert.rejects(host.ask('query', request(ENDLESS)), /2초를 넘겨 멈췄습니다/);
  await until('엔진', () => engines().length);
  await slow;
  await until('엔진이 끝나는 것', () => !engines().length, 5000);
  const r = await host.ask('query', request('SELECT ?s WHERE { ?s ?p ?o }'));
  assert.equal(JSON.stringify(r).includes('http://e/x'), true);
});

native('killed while loading, axioth leaves the current load as it was, no engine running, and the next run clears up', { skip: LINUX }, async (t) => {
  const box = installed(sandbox(t));
  writeFileSync(join(box.project, 'model.ttl'), '@prefix : <http://e/> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix owl: <http://www.w3.org/2002/07/owl#> .\n<http://e/> a owl:Ontology . :A rdfs:subClassOf :B . :p owl:inverseOf :q .\n');
  const load = await makeLoad(box.project, { data: MANY, store: 'native' });
  const path = join(box.env.AXIOTH_CONFIG_DIR, 'store', enginePath().split('/').slice(-1)[0]);
  const current = readFileSync(join(load.dir, 'current.json'), 'utf8');
  // 엔진을 서너 번 부르는 동안의 여러 때에 끊는다.
  for (const nth of [1, 3, 6]) {
    const child = spawn(process.execPath, [BIN, 'infer'], { cwd: box.project, env: box.env, stdio: 'ignore' });
    const gone = new Promise((r) => child.once('exit', (_, signal) => r(signal)));
    const seen = new Set();
    await until('엔진', () => { for (const p of engines(path)) seen.add(p); return seen.size >= nth; });
    child.kill('SIGKILL');
    assert.equal(await gone, 'SIGKILL');
    await until('엔진이 끝나는 것', () => !engines(path).length, 5000);
    assert.equal(readFileSync(join(load.dir, 'current.json'), 'utf8'), current);
  }
  assert.ok(readdirSync(join(load.dir, 'loads')).some((n) => n.startsWith('.tmp-')));
  const again = await cli(box, ['infer']);
  assert.equal(again.code, 0, again.stderr);
  assert.ok(readdirSync(join(load.dir, 'loads')).every((n) => n.startsWith('L-')), readdirSync(join(load.dir, 'loads')).join(' '));
});

native('two processes read one load at the same time, and a copy made for one is not seen by the other', {}, async (t) => {
  const box = installed(sandbox(t));
  const load = await makeLoad(box.project, { model: MODEL, data: DATA, store: 'native' });
  const store = await openStore('native');
  await store.put(load.id, load.files);
  const all = 'SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }', one = async () => selectResult(await store.query(load.id, all)).rows[0].n.value;
  const n = await one();
  // 질문 실행이 하는 일: 있는 색인에 사실을 더한다. 사본에 더해지고 원래 색인은 그대로다.
  const rules = JSON.parse(readFileSync(join(loadDir(load.dir, load.id), 'rules.json'), 'utf8')).rules.filter((r: { layer: string }) => r.layer === 'type');
  await store.derive(load.id, { rules, loop: false, graphs: { data: load.manifest.graph, model: load.manifest.model.graph, derived: 'urn:axioth:test:extra' }, limits: { maxDerived: 1000, rounds: 9, ruleSeconds: 99 } });
  assert.ok(await store.count(load.id, 'urn:axioth:test:extra') > 0);
  const others = await Promise.all(Array.from({ length: 4 }, () => cli(box, ['query', '--json', '-e', all])));
  assert.deepEqual(others.map((r) => JSON.parse(r.stdout || '{}').results?.bindings[0].n.value), [n, n, n, n]);
  await store.close();
  assert.deepEqual(readdirSync(join(load.dir, 'loads')), [load.id]);
});

native('on a disk load the gates of serve hold: a remembered browser gets the AI and nothing of the graph, scopes are kept, and row values stay in until switched on', {}, async (t) => {
  const { project } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA, store: 'native' });
  assert.match(load.manifest.store, /\(native\)$/);
  const events: { type: string; code?: string }[] = [];
  const s = await startServer({ root: project, port: 0, notify: (e) => events.push(e), llm: { echo: true, commands: NO_CLI } });
  t.after(() => s.close());
  const b = browser('https://workspace.axioth.com'), at = { ...b.options, port: s.port };
  const readCode = async () => { const code = events.findLast((e) => e.type === 'code')?.code; assert.ok(code); return code; };
  const post = (session: Awaited<ReturnType<typeof pairWithLocal>>, path: string, body: object) => session.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const ask = { query: 'SELECT ?n WHERE { <http://e/kim> <http://e/name> ?n }' };

  // 그래프를 허락받은 연결은 디스크의 적재본을 읽고, 원본만 보는 범위도 지켜진다.
  const reader = await pairWithLocal({ ...at, scopes: ['graph:read'], readCode });
  const read = await post(reader, '/v1/query', ask);
  assert.deepEqual([read.status, (await read.json()).rows.map((r: { n: { value: string } }) => r.n.value)], [200, ['김']]);
  const author = 'SELECT ?x WHERE { <http://e/kim> a ?x }';
  const seen = async (scope: string) => (await (await post(reader, '/v1/query', { query: author, scope })).json()).rows.length;
  assert.deepEqual([await seen('all'), await seen('asserted')], [1, 0]);

  // 기억된 브라우저: 짝지을 때도 다시 연결할 때도 AI만 열린다. 적재본과 프로젝트의 이름도 나가지 않는다.
  const first = await pairWithLocal({ ...at, scopes: ['llm:run'], remember: true, readCode });
  assert.equal(first.rememberProblem, null);
  const back = await reconnectLocal(at);
  for (const session of [first, back]) {
    assert.equal((await session.fetch('/v1/llm')).status, 200);
    for (const denied of [post(session, '/v1/query', ask), session.fetch('/v1/loads'), session.fetch('/v1/model')]) assert.equal((await denied).status, 403);
  }
  const status = await (await back.fetch('/v1/status')).json();
  assert.deepEqual([status.load, status.project, JSON.stringify(status).includes(load.id)], [undefined, undefined, false]);

  // 에이전트의 길: 행 값이 꺼져 있으면 질의 도구가 값을 내주지 않고, 켠 서버에서만 나온다.
  const { token } = await localToken();
  const agent = async (port: number) => (await send(port, 'POST', '/mcp', { headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'axioth_query', arguments: { query: ask.query } } }) })).text;
  assert.ok(!(await agent(s.port)).includes('김'));
  const open = await startServer({ root: project, port: 0, mcpAllowRows: true });
  t.after(() => open.close());
  assert.ok((await agent(open.port)).includes('김'));
});

native('axioth cq run gives the same verdicts on both stores for the queries that rewriting once got wrong', {}, async (t) => {
  // 답이 달라지면 판정이 뒤집히게: 내장 저장소의 답을 기대값으로 적는다.
  const P = 'PREFIX : <http://e/> ', S = 'SELECT ?s WHERE { ?s :size2 ?a ; :paid ?p ';
  const asked: Record<string, [string, object]> = {
    in: [`${P}${S}FILTER((?p || ?a > 50) IN (false)) }`, { var: 's', values: ['o2'] }], notin: [`${P}${S}FILTER((?a > 50 && ?p) NOT IN (true)) }`, { var: 's', values: ['o2', 'o3'] }],
    dots: ['BASE <http://e/x/y> SELECT ?s WHERE { ?s <../size2> ?a }', { var: 's', values: ['o1', 'o2', 'o3'] }], host: ['BASE <http://e> SELECT ?s WHERE { ?s <size2> ?a }', { var: 's', values: ['o1', 'o2', 'o3'] }],
    line: [`${P}SELECT ?s WHERE {\n  ?s :note ?t FILTER(?t = "줄\u2028바꿈") }`, { var: 's', values: ['o1'] }], empty: [`${P}CONSTRUCT { } WHERE { ?s :size2 ?a }`, { boolean: true }],
  };
  const verdicts: Record<string, { id: string; ok: boolean }[]> = {};
  for (const store of ['wasm', 'native']) {
    const box = installed(sandbox(t));
    const write = (path: string, text: string) => { mkdirSync(join(box.project, path, '..'), { recursive: true }); writeFileSync(join(box.project, path), text); };
    write('ontology/model.ttl', PREFIXES + '<http://e/> a owl:Ontology . :Novel a owl:Class .\n');
    for (const [name, [text]] of Object.entries(asked)) write(`queries/${name}.rq`, text);
    write('queries/manifest.json', JSON.stringify(Object.entries(asked).map(([name, [, expected]]) => ({ id: name, question: name, file: `${name}.rq`, expected }))));
    await makeLoad(box.project, { data: DATA, model: [{ path: 'ontology/model.ttl', kind: 'ontology', text: readFileSync(join(box.project, 'ontology/model.ttl'), 'utf8') }], store });
    const r = await cli(box, ['cq', 'run', '--json']);
    assert.ok(r.stdout.startsWith('{'), r.stderr);
    verdicts[store] = JSON.parse(r.stdout).results.map(({ ms: _ms, ...x }: { ms: number; id: string; ok: boolean }) => x);
  }
  assert.deepEqual(verdicts.native, verdicts.wasm);
  assert.deepEqual(verdicts.native.filter((x) => x.id !== 'empty').map((x) => [x.id, x.ok]), Object.keys(asked).filter((id) => id !== 'empty').map((id) => [id, true]));
});

native('no error of the disk store that can reach a paired page names a path of this computer, and each says what to do', {}, async (t) => {
  const { project, dir } = sandbox(t);
  const load = await makeLoad(project, { model: MODEL, data: DATA, store: 'native' });
  const place = join(loadDir(load.dir, load.id), INDEX), engine = enginePath(), cfg = process.env.AXIOTH_CONFIG_DIR;
  const said: string[] = [];
  /** serve가 페이지에 돌려주는 글: 일꾼이 새로 적재본을 넣고 답하는 길 그대로. */
  const page = async () => {
    const host = graphHost(load.dir, { timeoutSeconds: 20 });
    try { await host.ask('query', { sparql: 'SELECT * WHERE { ?s ?p ?o }', scope: 'all', limit: 5 }); return null; } catch (e) { assert.ok(e instanceof Error); said.push(e.message); return e.message; } finally { await host.close(); }
  };
  const pageError = async () => { const message = await page(); assert.ok(message); return message; };
  assert.equal(await page(), null);

  // 서버가 도는 동안 엔진이 없어진다.
  const store = await openStore('native');
  t.after(() => store.close());
  await store.put(load.id, load.files);
  renameSync(engine, engine + '.away');
  try {
    await assert.rejects(store.query(load.id, 'ASK {}'), (e) => { assert.ok(e instanceof Error); said.push(e.message); return /실행하지 못했습니다\(ENOENT\).*axioth store install/.test(e.message); });
    assert.match(await pageError(), /axioth store install/);
    writeFileSync(engine, 'not the engine');
    assert.match(await pageError(), /실행하지 않았습니다.*axioth store install/);
  } finally { rmSync(engine, { force: true }); renameSync(engine + '.away', engine); }

  // 색인이 깨진다: 표시는 있는데 파일이 상했거나 없다. 답하지 않고, 고칠 길을 말한다.
  for (const f of readdirSync(join(place, 'db')).filter((n) => n.endsWith('.sst'))) { rmSync(join(place, 'db', f)); writeFileSync(join(place, 'db', f), 'junk'); }
  assert.match(await pageError(), /색인이 깨졌습니다.*axioth infer/);
  rmSync(join(place, 'db'), { recursive: true });
  assert.match(await pageError(), /색인이 깨졌습니다.*axioth infer/);

  // 다시 만들 파일이 잘못되었다: 어느 파일의 어디인지 말한다. 파일이 없으면 그 이름을.
  rmSync(place, { recursive: true });
  assert.ok(load.files.model);
  const text = readFileSync(load.files.model, 'utf8');
  writeFileSync(load.files.model, '<http://e/a> <http://e/b> bad <http://e/g> .\n' + text);
  assert.match(await pageError(), /error/i);
  const plain = await makeLoad(project, { data: ':a :b :c .', store: 'native' });
  rmSync(join(loadDir(plain.dir, plain.id), INDEX), { recursive: true });
  writeFileSync(plain.files.data, '<http://e/a> <http://e/b> <http://e/c> <http://e/g> .\n<http://e/a> <http://e/b> bad <http://e/g> .\n');
  assert.match(await pageError(), /data\.nq: Parser error at line 2 between columns 27 and 30/);
  rmSync(plain.files.data);
  assert.match(await pageError(), /ENOENT, data\.nq/);
  assert.equal(said.length, 8);
  assert.ok(cfg);
  for (const m of said) for (const path of [dir, cfg, tmpdir(), process.cwd()]) assert.ok(!m.includes(path), m);
});

native('a damaged index is replaced by axioth infer, from the files', {}, async (t) => {
  const box = installed(sandbox(t));
  writeFileSync(join(box.project, 'model.ttl'), PREFIXES + '<http://e/> a owl:Ontology . :Author rdfs:subClassOf :Person .\n');
  const load = await makeLoad(box.project, { data: ':a1 a :Author .', store: 'native' });
  rmSync(join(loadDir(load.dir, load.id), INDEX, 'db'), { recursive: true });
  const ask = () => cli(box, ['query', '--json', '-e', 'ASK { <http://e/a1> a <http://e/Person> }']);
  const broken = await ask();
  assert.notEqual(broken.code, 0);
  assert.match(broken.stderr, /axioth infer/);
  const again = await cli(box, ['infer']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(JSON.parse((await ask()).stdout).boolean, true);
});

native('the two forms the README names as answered differently still are, and the space that was missing is asked for', {}, async (t) => {
  const { project } = sandbox(t);
  const data = ':z :knows :a . :a :near 12 ; :far 12 . :b :far 7 . :c :v 5 . :d :v "x" .';
  const ask = async (kind: 'wasm' | 'native', q: string) => {
    const load = await makeLoad(project, { data, store: kind });
    const store = await openStore(kind);
    try { await store.put(load.id, load.files); return selectResult(await store.query(load.id, 'PREFIX : <http://e/> ' + q)); } finally { await store.close(); }
  };
  const both = async (q: string) => [await ask('wasm', q), await ask('native', q)].map((r) => r.rows);
  // !:near 뒤의 +를 내장은 경로의 반복으로 읽는다.
  const [path, number] = await both('SELECT ?a { ?a !:near +12 }');
  assert.notDeepEqual(path, number);
  const [blank, count] = await both('SELECT (COUNT(IF(?p > 1, ?p, -5)) AS ?n) { ?s :v ?p }');
  assert.equal(blank[0]?.n, undefined);
  assert.equal(count[0].n.value, '1');
  // 고치는 법이 든 오류. 내장은 답한다.
  const joined = 'SELECT ?p { ?s :far ?p FILTER(?p<100&&?p>1) }';
  assert.equal((await ask('wasm', joined)).rows.length, 2);
  await assert.rejects(ask('native', joined), /`<` 뒤에 빈칸을 넣으세요/);
});
