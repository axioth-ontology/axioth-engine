// axioth load를 진짜 PostgreSQL에 대고 확인한다: manifest, 그래프와 빈 노드 이름, 표본 적재, 실패와 강제 종료 뒤에도 그대로인 포인터, 되돌리기, 보존.
// AXIOTH_TEST_PG_URL이 있을 때만 돈다.
import './helpers/guard.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentHash } from '@axioth/core/content-hash';
import { saveConnection } from '../src/db/connections.mjs';
import { BINARY, KINDS, install } from './helpers/native.mjs';
import { admin as configuredAdmin, dataset, mustNotSkip, skip, sql, tempDatabase } from './helpers/pg.mjs';

mustNotSkip(test);

let admin: { host: string, port: number, user: string, password: string };

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const P = '@prefix rr: <http://www.w3.org/ns/r2rml#> .\n@prefix ex: <http://example.com/ns#> .\n';
const work = mkdtempSync(join(tmpdir(), 'axioth-load-'));
const project = join(work, 'project'), data = join(work, 'data');
const printed: string[] = [];
let db: Awaited<ReturnType<typeof tempDatabase>>, env: NodeJS.ProcessEnv & { AXIOTH_CONFIG_DIR: string }, store: string;

const file = (path: string, text: string) => { mkdirSync(join(project, path, '..'), { recursive: true }); writeFileSync(join(project, path), text); };
function axioth(args: string[], { cwd = project, extra = {} } = {}) {
  return new Promise<{ status: number | string, stdout: string, stderr: string }>((done) => {
    execFile(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', timeout: 120000, env: { ...env, ...extra } }, (error, stdout, stderr) => {
      printed.push(stdout, stderr);
      done({ status: error ? error.code ?? 1 : 0, stdout, stderr });
    });
  });
}
const pointer = (): import('../src/loads.mjs').LoadPointer => JSON.parse(readFileSync(join(store, 'current.json'), 'utf8'));
type LoadManifest = import('../src/loads.mjs').LoadManifest;
type DatabaseLoad = LoadManifest & Required<Pick<LoadManifest, 'source' | 'model' | 'data' | 'inference' | 'mappings'>>;
const manifest = (id: string): DatabaseLoad => JSON.parse(readFileSync(join(store, 'loads', id, 'manifest.json'), 'utf8'));
const loadsOnDisk = () => readdirSync(join(store, 'loads')).sort();
const count = async (pattern: string, ...more: string[]) => Number((await axioth(['query', '-e', `SELECT (COUNT(*) AS ?n) WHERE { ${pattern} }`, ...more])).stdout.trim().split('\n')[1]);

before(async () => {
  if (skip) return;
  assert.ok(configuredAdmin?.user && configuredAdmin.password);
  admin = { ...configuredAdmin, user: configuredAdmin.user, password: configuredAdmin.password };
  db = await tempDatabase('load');
  await sql(`
    CREATE TABLE author (id integer PRIMARY KEY, name text NOT NULL, nick text);
    CREATE TABLE book (id integer PRIMARY KEY, title text NOT NULL, author_id integer REFERENCES author (id));
    INSERT INTO author VALUES (1, 'Kim', 'k'), (2, 'Lee', NULL), (3, 'Park', 'k');
    INSERT INTO book VALUES (10, 'One', 1), (11, 'Two', 2), (12, 'Three', 1), (13, 'No author', NULL);
  `, db.name);
  const url = `postgres://${admin.user}:${encodeURIComponent(admin.password)}@${admin.host}:${admin.port}/${db.name}`;
  env = { PATH: process.env.PATH, HOME: work, AXIOTH_DATA_DIR: data, AXIOTH_CONFIG_DIR: join(work, 'cfg'), AXIOTH_PG_URL: url };
  if (BINARY) install(env);
  file('mappings/library.r2rml.ttl', P + `<#Author> rr:logicalTable [ rr:tableName "author" ] ;
      rr:subjectMap [ rr:template "author/{id}" ; rr:class ex:Author ; rr:graph ex:People ] ;
      rr:predicateObjectMap [ rr:predicate ex:name ; rr:objectMap [ rr:column "name" ] ] ;
      rr:predicateObjectMap [ rr:predicate ex:nick ; rr:objectMap [ rr:column "nick" ; rr:termType rr:BlankNode ] ; rr:graphMap [ rr:template "http://example.com/g/{id}" ] ] .
    <#Book> rr:logicalTable [ rr:tableName "book" ] ; rr:subjectMap [ rr:template "book/{id}" ; rr:class ex:Book ] ;
      rr:predicateObjectMap [ rr:predicate ex:title ; rr:objectMap [ rr:column "title" ] ] ;
      rr:predicateObjectMap [ rr:predicate ex:writtenBy ; rr:objectMap [ rr:parentTriplesMap <#Author> ; rr:joinCondition [ rr:child "author_id" ; rr:parent "id" ] ] ] .
    <#Kind> rr:logicalTable [ rr:sqlQuery "SELECT 1 AS k FROM book" ] ; rr:subject ex:Library ; rr:predicateObjectMap [ rr:predicate ex:holds ; rr:object ex:Books ] .`);
  file('ontology/library.ttl', '@prefix ex: <http://example.com/ns#> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\nex:Book a owl:Class ; rdfs:label "Book"@en . ex:Author a owl:Class . ex:writtenBy a owl:ObjectProperty ; rdfs:domain [ a owl:Class ; owl:unionOf ( ex:Book ) ] .');
  file('README.md', 'not a model file');
});
after(async () => {
  rmSync(work, { recursive: true, force: true });
  if (db) await db.drop();
});

test('a load preserves mapped graphs and a distinct union, records what it was made from, and becomes current only at the end', { skip }, async () => {
  const none = await axioth(['load']);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /기준 IRI가 없습니다/);
  assert.equal(existsSync(data), false);

  const r = await axioth(['load', '--base', 'https://example.org/data/', '--save']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(project, '.axioth', 'project.json'), 'utf8')), { base: 'https://example.org/data/' });
  store = join(data, 'projects', readdirSync(join(data, 'projects'))[0]);
  const { id, previous } = pointer();
  assert.equal(previous, null);
  assert.deepEqual(loadsOnDisk(), [id]);
  assert.match(r.stdout, new RegExp(`적재본 ${id}: 사실 20개\\(낸 쿼드 25개\\), 모델 \\d+개, 추론 0개\\(rdfs-plus\\)\\. 기준 시각 `));


  const m = manifest(id);
  assert.deepEqual([m.format, m.id, m.base, m.graph, m.store], ['axioth.load/1', id, 'https://example.org/data/', `urn:axioth:load:${id}:data`, 'oxigraph (wasm)']);
  assert.match(m.asOf, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(m.asOf <= m.createdAt);
  assert.ok(m.executor);
  assert.match(m.executor, /^axioth \d+\.\d+\.\d+(\+[0-9a-f]{12}(-dirty)?)?$/);
  // 원천: 어느 DB인지의 지문과 연결의 이름뿐이다. 주소와 비밀번호는 없다.
  assert.deepEqual(m.source, { kind: 'postgres', connection: 'AXIOTH_PG_URL', fingerprint: 'sha256:' + createHash('sha256').update(`postgres://${admin.host}:${admin.port}/${db.name}`).digest('hex') });
  const sha = (path: string) => createHash('sha256').update(readFileSync(join(project, path))).digest('hex');
  const content = (path: string) => contentHash(readFileSync(join(project, path), 'utf8'));
  assert.deepEqual(m.mappings, [{ path: 'mappings/library.r2rml.ttl', sha256: sha('mappings/library.r2rml.ttl'), contentHash: await content('mappings/library.r2rml.ttl') }]);
  assert.deepEqual(m.model.files, [{ path: 'ontology/library.ttl', sha256: sha('ontology/library.ttl'), contentHash: await content('ontology/library.ttl') }]);
  assert.ok(m.model.hash);
  assert.match(m.model.hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(m.model.graph, 'urn:axioth:model:' + m.model.hash.slice(7, 23));
  // TriplesMap마다 읽은 행과 낸 쿼드. Book의 쿼드에는 조인으로 이은 3개가 들어 있다.
  assert.deepEqual(m.maps, [{ map: 'Author', rows: 3, quads: 3 + 3 + 4 }, { map: 'Book', rows: 4, quads: 4 + 4 + 3 }, { map: 'Kind', rows: 4, quads: 4 }]);
  // 낸 수(같은 사실 네 번 포함)와 저장소에 들어간 서로 다른 수.
  assert.deepEqual(m.triples, { emitted: 25, distinct: 20, derived: 0 });
  assert.deepEqual(m.warnings, []);
  const text = readFileSync(join(store, 'loads', id, 'data.nq'), 'utf8');
  assert.deepEqual([m.data.bytes, m.data.sha256], [Buffer.byteLength(text), createHash('sha256').update(text).digest('hex')]);

  assert.deepEqual(m.namedGraphs, ['http://example.com/g/1', 'http://example.com/g/3', 'http://example.com/ns#People']);
  const quads = dataset(text);
  assert.equal(quads.length, 30);
  assert.equal(quads.filter(q => q.graph.value === m.graph).length, 20);
  assert.equal(await count('GRAPH <http://example.com/ns#People> { ?s ?p ?o }'), 8);
  assert.equal(await count('GRAPH <http://example.com/g/1> { ?s ?p ?o }'), 1);
  assert.equal(await count('GRAPH <http://example.com/ns#People> { ?s a <http://example.com/ns#Book> }'), 0);
  assert.ok(text.includes(`<https://example.org/data/book/10> <http://example.com/ns#writtenBy> <https://example.org/data/author/1> <${m.graph}> .\n`));
  const model = dataset(readFileSync(join(store, 'loads', id, 'model.nq'), 'utf8'));
  assert.equal(model.length, m.model.triples);
  assert.ok(model.every((q) => q.graph.value === m.model.graph));

  // 질의는 원본 사실과 모델 사실을 함께 본다.
  assert.equal(await count('?b a ?c . ?c a <http://www.w3.org/2002/07/owl#Class> ; <http://www.w3.org/2000/01/rdf-schema#label> "Book"@en'), 4);
  assert.equal(await count('?s ?p ?o'), 20 + m.model.triples);
});

test('mappings given on the command line are named by their path in the project, and by the file name alone when they are outside', { skip }, async () => {
  const before = pointer().id;
  const outside = join(work, 'elsewhere.ttl');
  writeFileSync(outside, readFileSync(join(project, 'mappings/library.r2rml.ttl')));
  for (const [given, path] of [['mappings/library.r2rml.ttl', 'mappings/library.r2rml.ttl'], [join(project, 'mappings', 'library.r2rml.ttl'), 'mappings/library.r2rml.ttl'], [outside, 'elsewhere.ttl']]) {
    const r = await axioth(['load', given, '--keep', '10']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(manifest(pointer().id).mappings.map((m) => m.path), [path]);
  }
  // 뒤의 시험이 보는 상태로 되돌린다.
  assert.equal((await axioth(['loads', 'use', before])).status, 0);
  for (const id of loadsOnDisk()) if (id !== before) assert.equal((await axioth(['loads', 'remove', id])).status, 0);
  writeFileSync(join(store, 'current.json'), JSON.stringify({ id: before, previous: null, switchedAt: new Date().toISOString() }));
});

test('settings come from the project file and the command line overrides them; blank nodes of two loads never share a name', { skip }, async () => {
  const first = pointer().id;
  // 저장한 연결의 이름을 설정에 적는다. 이름으로 고르면 AXIOTH_PG_URL보다 먼저다.
  process.env.AXIOTH_CONFIG_DIR = env.AXIOTH_CONFIG_DIR;
  try { await saveConnection('library', { host: admin.host, port: admin.port, database: db.name, user: admin.user, password: admin.password, ssl: 'disable' }); } finally { delete process.env.AXIOTH_CONFIG_DIR; }
  const saved = await axioth(['load', '--db', 'library', '--save'], { extra: { AXIOTH_PG_URL: 'postgres://nobody@127.0.0.1:1/none' } });
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(project, '.axioth', 'project.json'), 'utf8')), { base: 'https://example.org/data/', db: 'library' });
  const second = pointer();
  assert.deepEqual([second.previous, manifest(second.id).source.connection, manifest(second.id).base], [first, 'library', 'https://example.org/data/']);
  assert.ok(second.id > first);
  assert.match(saved.stdout, new RegExp(`이전: ${first}\\. 되돌리려면 axioth loads rollback`));

  // 설정만으로 다시, 그리고 기준 IRI만 바꿔서. 프로젝트 폴더의 하위 폴더에서 실행해도 같다.
  const again = await axioth(['load', '--base', 'https://other.example/x/'], { cwd: join(project, 'mappings'), extra: { AXIOTH_PG_URL: '' } });
  assert.equal(again.status, 0, again.stderr);
  const third = pointer().id;
  assert.equal(manifest(third).base, 'https://other.example/x/');
  assert.ok(readFileSync(join(store, 'loads', third, 'data.nq'), 'utf8').includes('<https://other.example/x/author/1>'));
  assert.equal(JSON.parse(readFileSync(join(project, '.axioth', 'project.json'), 'utf8')).base, 'https://example.org/data/');

  // 빈 노드: 한 적재본 안에서는 같은 값이 같은 노드(k가 둘), 적재본 사이에서는 이름이 겹치지 않는다.
  const blanks = (id: string) => [...readFileSync(join(store, 'loads', id, 'data.nq'), 'utf8').matchAll(/ (_:\S+) </g)].map((m) => m[1]);
  const [a, b] = [blanks(first), blanks(second.id)];
  assert.equal(a.length, 8);
  assert.equal(new Set(a).size, 1);
  assert.ok(a[0].startsWith('_:' + first.replace(/-/g, '') + '_'));
  assert.ok(b.every((label) => !a.includes(label)));
  assert.equal(await count('?s <http://example.com/ns#nick> ?n . FILTER(isBlank(?n))', '--load', first), 2);
});

test('--limit-rows reads the first rows of each logical table, and --only runs the chosen maps; both are written down', { skip }, async () => {
  const r = await axioth(['load', '--limit-rows', '1']);
  assert.equal(r.status, 0, r.stderr);
  const m = manifest(pointer().id);
  assert.equal(m.limitRows, 1);
  assert.deepEqual(m.maps.map((x) => [x.map, x.rows]), [['Author', 1], ['Book', 1], ['Kind', 1]]);
  // 조인은 자식의 한 행과 부모의 한 행 사이에서만 이어진다: 많아야 하나다.
  const joined = m.maps[1].quads - 2;
  assert.ok(joined === 0 || joined === 1);
  assert.ok(m.warnings.some((w) => /표본 적재입니다: 논리 테이블마다 앞의 1행만/.test(w)));
  assert.match((await axioth(['loads', 'list'])).stdout, new RegExp(`\\* ${m.id}  사실 \\d+개.*표본\\(1행\\)`));
  assert.match((await axioth(['query', '-e', 'ASK { ?s ?p ?o }'])).stderr, /표본 적재본입니다/);

  const only = await axioth(['load', '--only', 'Author', '--only', 'Kind']);
  assert.equal(only.status, 0, only.stderr);
  const o = manifest(pointer().id);
  assert.deepEqual([o.only, o.maps.map((x) => x.map)], [['Author', 'Kind'], ['Author', 'Kind']]);
  assert.ok(o.warnings.includes('TriplesMap Author, Kind만 실행했습니다.'));
  assert.equal(await count('?s a <http://example.com/ns#Book>'), 0);
  for (const [args, message] of [[['load', '--only', 'Nope'], /"Nope"이라는 TriplesMap이 없습니다/], [['load', '--limit-rows', '0'], /--limit-rows은 1에서/], [['load', '--keep', '-1'], /--keep/], [['load', '--base', 'relative/'], /절대 IRI/]] satisfies [string[], RegExp][]) {
    const bad = await axioth(args);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, message);
  }
});

test('a load that fails leaves the current load, the list and the store folder as they were', { skip }, async () => {
  const full = await axioth(['load']);
  assert.equal(full.status, 0, full.stderr);
  const before = pointer(), listed = loadsOnDisk();
  const facts = await count('?s ?p ?o');
  const failing: Record<string, [string, RegExp]> = {
    // 자료 오류: 셋째 행의 값이 IRI가 될 수 없다. 앞의 두 행은 이미 썼다.
    'bad-data.ttl': [P + '<#A> rr:logicalTable [ rr:sqlQuery "SELECT id, CASE WHEN id = 3 THEN \'not an iri\' ELSE name END AS name FROM author ORDER BY id" ] ; rr:subjectMap [ rr:column "name" ] ; rr:predicateObjectMap [ rr:predicate ex:is ; rr:object ex:Author ] .', /^axioth: A, 3번째 행: IRI로 쓸 수 없는 값입니다: not an iri/],
    'bad-column.ttl': [P + '<#A> rr:logicalTable [ rr:tableName "author" ] ; rr:subjectMap [ rr:template "a/{nope}" ] .', /A: column t\.nope does not exist/],
    'bad-write.ttl': [P + '<#A> rr:logicalTable [ rr:sqlQuery "DELETE FROM author RETURNING id" ] ; rr:subjectMap [ rr:template "a/{id}" ] .', /읽기 문장만 받습니다/],
    'empty.ttl': [P + '<#A> rr:logicalTable [ rr:sqlQuery "SELECT id FROM author WHERE false" ] ; rr:subjectMap [ rr:template "a/{id}" ; rr:class ex:A ] .', /아무 사실도 만들지 못했습니다/],
    'not-turtle.ttl': ['this is { not turtle', /not-turtle\.ttl/],
  };
  for (const [name, [text, message]] of Object.entries(failing)) {
    writeFileSync(join(work, name), text);
    const r = await axioth(['load', join(work, name)]);
    assert.equal(r.status, 1, name);
    assert.match(r.stderr, message, name);
    assert.deepEqual(pointer(), before, name);
    assert.deepEqual(loadsOnDisk(), listed, name);
  }
  const down = await axioth(['load'], { extra: { AXIOTH_PG_URL: `postgres://${admin.user}:wrong-password@${admin.host}:${admin.port}/${db.name}` }, cwd: work });
  assert.equal(down.status, 1);
  assert.equal(await count('?s ?p ?o'), facts);
  assert.equal((await sql('SELECT count(*)::int AS n FROM author', db.name)).rows[0].n, 3);
  // 매핑을 찾지 못하면 어디를 봤는지와, Workspace에서 받지 않는다는 것을 말한다.
  const empty = mkdtempSync(join(work, 'empty-'));
  const lost = await axioth(['load', '--base', 'https://e/'], { cwd: empty });
  assert.match(lost.stderr, /매핑 파일\(R2RML\)을 찾지 못했습니다: .*empty-.*axioth connect <프로젝트 주소>/);
});

test('a load that fails before its data file has even opened still leaves nothing behind', { skip }, async () => {
  const before = loadsOnDisk();
  writeFileSync(join(work, 'late.ttl'), P + '<#Late> rr:logicalTable [ rr:sqlQuery "SELECT 1 / 0 AS k" ] ; rr:subject ex:Late ; rr:predicateObjectMap [ rr:predicate ex:p ; rr:objectMap [ rr:column "k" ] ] .');
  const slowOpen = new URL('./helpers/slow-open.mjs', import.meta.url).href;
  const r = await axioth(['load', join(work, 'late.ttl')], { extra: { NODE_OPTIONS: `--import=${slowOpen}` } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^axioth: .*(0으로|division by zero)/m);
  assert.doesNotMatch(r.stderr, /REMOVED_WHILE_OPENING/);
  assert.deepEqual(loadsOnDisk(), before);
});

test('a load killed half way changes nothing; the next load clears what it left and goes through', { skip }, async () => {
  const before = pointer(), listed = loadsOnDisk();
  const facts = await count('?s ?p ?o');
  // 행마다 조금씩 쉬는 질의: 다 읽는 데 십여 초가 걸린다.
  writeFileSync(join(work, 'slow.ttl'), P + '<#Slow> rr:logicalTable [ rr:sqlQuery "SELECT n, pg_sleep(0.005) FROM generate_series(1, 3000) AS n" ] ; rr:subjectMap [ rr:template "n/{n}" ; rr:class ex:N ] .');
  const child = spawn(process.execPath, [bin, 'load', join(work, 'slow.ttl')], { cwd: project, env, stdio: 'ignore' });
  const exited = new Promise((done) => child.on('exit', (code, signal) => done(signal)));
  // 만들고 있는 적재본의 폴더가 생기고 읽기가 시작된 뒤에 끊는다.
  for (let i = 0; i < 100 && !readdirSync(join(store, 'loads')).some((n) => n.startsWith('.tmp-')); i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 700));
  child.kill('SIGKILL');
  assert.equal(await exited, 'SIGKILL');

  const left = readdirSync(join(store, 'loads'));
  assert.ok(left.some((n) => n.startsWith('.tmp-')) && left.includes('.lock'));
  // 포인터와 목록과 답이 그대로다.
  assert.deepEqual(pointer(), before);
  assert.deepEqual(loadsOnDisk().filter((n) => n.startsWith('L-')), listed);
  assert.equal(await count('?s ?p ?o'), facts);
  assert.doesNotMatch((await axioth(['loads', 'list'])).stdout, /tmp/);

  // 다음 적재: 죽은 프로세스의 잠금을 넘겨받고 남은 것을 치운다.
  const next = await axioth(['load']);
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stderr, /만들다 만 적재본 1개를 치웠습니다/);
  assert.deepEqual(readdirSync(join(store, 'loads')).filter((n) => n.startsWith('.')), []);
  assert.equal(pointer().previous, before.id);
});

test('rolling back returns the counts of the load before; old loads are pruned to the number kept', { skip }, async () => {
  const a = pointer().id;
  const inA = await count('?s a <http://example.com/ns#Author>');
  assert.equal(inA, 3);
  await sql("INSERT INTO author VALUES (4, 'Choi', NULL), (5, 'Jung', NULL)", db.name);
  try {
    const r = await axioth(['load', '--keep', '1']);
    assert.equal(r.status, 0, r.stderr);
    const b = pointer().id;
    // 남긴 것: 지금 쓰는 것과 바로 전 것.
    assert.deepEqual(loadsOnDisk(), [a, b]);
    assert.match(r.stdout, /오래된 적재본 \d+개를 지웠습니다/);
    assert.equal(await count('?s a <http://example.com/ns#Author>'), 5);
    assert.equal(manifest(b).triples.distinct, manifest(a).triples.distinct + 4);

    const back = await axioth(['loads', 'rollback']);
    assert.match(back.stdout, new RegExp(`되돌렸습니다\\. 지금 쓰는 적재본: ${a} \\(사실 ${manifest(a).triples.distinct}개`));
    assert.equal(await count('?s a <http://example.com/ns#Author>'), inA);
    // 저장소가 센 수가 manifest에 적은 수와 같다.
    assert.equal(await count(`GRAPH <${manifest(a).graph}> { ?s ?p ?o }`), manifest(a).triples.distinct);
    assert.equal((await axioth(['loads', 'use', b])).status, 0);
    assert.equal(await count(`GRAPH <${manifest(b).graph}> { ?s ?p ?o }`), manifest(b).triples.distinct);
  } finally {
    await sql('DELETE FROM author WHERE id > 3', db.name);
  }
});

test('load runs inference after the facts are in: derived facts go to their own graph and file, and the manifest says how they were made', { skip }, async () => {
  // 모델에 규칙이 될 공리를 더한다: 하위 클래스, 역관계, 연쇄(rules.json).
  file('ontology/rules.ttl', '@prefix ex: <http://example.com/ns#> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\nex:Author a owl:Class ; rdfs:subClassOf ex:Agent . ex:writtenBy a owl:ObjectProperty ; owl:inverseOf ex:wrote .');
  file('rules.json', JSON.stringify({ chains: [{ left: 'writtenBy', right: 'name', result: 'authorName' }] }));
  try {
    const r = await axioth(['load']);
    assert.equal(r.status, 0, r.stderr);
    const id = pointer().id, m = manifest(id);
    // 저자 3명의 상위 타입 3, 책 3권의 역관계 3, 연쇄로 얻은 저자 이름 3, 계층은 모델에 적힌 그대로라 0.
    assert.match(r.stdout, new RegExp(`적재본 ${id}: 사실 20개\\(낸 쿼드 25개\\), 모델 \\d+개, 추론 9개\\(rdfs-plus\\)`));
    assert.deepEqual([m.triples, m.inference.profile, m.inference.derived, m.inference.graph, m.inference.capped], [{ emitted: 25, distinct: 20, derived: 9 }, 'rdfs-plus', 9, `urn:axioth:load:${id}:derived`, null]);
    assert.deepEqual(m.inference.perRule.map((x) => [x.rule, x.axiom, x.derived]).sort(), [['cax-sco', 'Author ⊑ Agent', 3], ['prp-inv1', 'writtenBy ≡ wrote⁻', 3], ['prp-spo2', 'writtenBy ∘ name ⊑ authorName', 3]]);
    assert.ok(m.inference.ruleSetHash);
    assert.match(m.inference.ruleSetHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(m.inference.maxDerived, 100000);
    // 파일: 원본은 그대로 20개, 파생은 따로 9개, 모두 파생 그래프에.
    const derived = dataset(readFileSync(join(store, 'loads', id, 'derived.nq'), 'utf8'));
    assert.equal(derived.length, 9);
    assert.ok(derived.every((q) => q.graph.value === m.inference.graph));
    assert.equal(dataset(readFileSync(join(store, 'loads', id, 'data.nq'), 'utf8')).length, 30);
    // 질의: 기본은 함께, --scope asserted는 원본만.
    assert.equal(await count('?a <http://example.com/ns#wrote> ?b'), 3);
    assert.equal(await count('?a <http://example.com/ns#wrote> ?b', '--scope', 'asserted'), 0);
    assert.equal(await count('?b <http://example.com/ns#authorName> "Kim"'), 2);
    // 근거: 연쇄의 전제 둘은 원본 사실이다.
    const why = JSON.parse((await axioth(['explain', '<https://example.org/data/book/10>', '<http://example.com/ns#authorName>', '"Kim"', '--json'])).stdout);
    assert.deepEqual([why.asserted, why.derived, why.derivations.map((d: { rule: string, axiom: { file: string }, premises: { derived: boolean }[] }) => [d.rule, d.axiom.file, d.premises.map((x) => x.derived)])], [false, true, [['prp-spo2', 'rules.json', [false, false]]]]);

    // 프로필을 명령줄에서: 끄면 파생이 없고 파일도 없다.
    const off = await axioth(['load', '--inference', 'none']);
    assert.equal(off.status, 0, off.stderr);
    assert.doesNotMatch(off.stdout, /추론 \d+개/);
    assert.deepEqual([manifest(pointer().id).inference.profile, manifest(pointer().id).triples.derived, existsSync(join(store, 'loads', pointer().id, 'derived.nq'))], ['none', 0, false]);
    // 표본 적재본의 추론 결과에는 전체와 다르다고 적힌다.
    const sample = await axioth(['load', '--limit-rows', '2']);
    assert.equal(sample.status, 0, sample.stderr);
    assert.match(sample.stdout, /주의: 표본 적재본에서 추론한 결과입니다\. 전체에서 추론한 것과 다릅니다/);
    assert.equal(manifest(pointer().id).inference.sample, true);
    // 상한에 걸리면 적재본은 남지만 지금 쓰는 것은 그대로다. 허락하면 올린다.
    writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(project, '.axioth', 'project.json'), 'utf8')), inference: { maxDerived: 4 } }));
    const before = pointer();
    const capped = await axioth(['load']);
    assert.equal(capped.status, 1);
    assert.match(capped.stderr, /추론이 상한에 걸려 적재본 L-\S+를 지금 쓰는 것으로 올리지 않았습니다/);
    assert.deepEqual(pointer(), before);
    const kept = loadsOnDisk().at(-1);
    assert.ok(kept);
    const { inference } = manifest(kept);
    assert.ok(inference.capped);
    assert.deepEqual([inference.capped.by, inference.derived], ['maxDerived', 4]);
    const allowed = await axioth(['load', '--allow-partial']);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(manifest(pointer().id).inference.derived, 4);
    assert.match((await axioth(['load', '--inference', 'owl-dl'])).stderr, /프로필은 none, rdfs, rdfs-plus/);
  } finally {
    rmSync(join(project, 'ontology', 'rules.ttl'), { force: true });
    rmSync(join(project, 'rules.json'), { force: true });
    writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ base: 'https://example.org/data/', db: 'library' }));
  }
});

test('cq run judges the questions on a load read from PostgreSQL and names the ones that lean on inference', { skip }, async () => {
  file('ontology/rules.ttl', '@prefix ex: <http://example.com/ns#> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\nex:Author a owl:Class ; rdfs:subClassOf ex:Agent . ex:writtenBy a owl:ObjectProperty ; owl:inverseOf ex:wrote .');
  const NS = 'PREFIX ex: <http://example.com/ns#>\n';
  file('queries/agents.rq', NS + 'SELECT ?a WHERE { ?a a ex:Agent }');
  file('queries/wrote.rq', NS + 'SELECT ?b WHERE { ?who ex:wrote ?b }');
  file('queries/names.rq', NS + 'SELECT ?n WHERE { ?a ex:name ?n }');
  file('queries/manifest.json', JSON.stringify([
    { id: 'CQ-01', question: '행위자는 누구인가', file: 'agents.rq', expected: { var: 'a', values: ['author/1', 'author/2', 'author/3'] } },
    { id: 'CQ-02', question: '1번 저자가 쓴 책', file: 'wrote.rq', defaults: { who: 'author/1' }, expected: { var: 'b', values: ['book/10', 'book/12'] } },
    { id: 'CQ-03', question: '저자의 이름', file: 'names.rq', expected: { var: 'n', contains: ['Kim'] } },
  ]));
  const out = join(work, 'report.json');
  try {
    const loaded = await axioth(['load']);
    assert.equal(loaded.status, 0, loaded.stderr);
    // 자료의 IRI는 기준 IRI 아래에 있다: 그것을 떼고 기대한 값과 견준다.
    const r = await axioth(['cq', 'run', '--compare-inference', '--include-values', '--ns', 'https://example.org/data/', '--out', out]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /질문 3개: 통과 3, 실패 0, 오류 0, 보류 0\. 적재본 L-\S+, 기준 시각 \S+, 추론 rdfs-plus\(얻은 사실 6개\)/);
    assert.match(r.stdout, /추론 없이: 통과 1, 실패 2, 오류 0, 보류 0\n추론에 기대는 질문 2개: CQ-01\(실패 → 통과\), CQ-02\(실패 → 통과\)/);
    const body = JSON.parse(readFileSync(out, 'utf8')), m = manifest(pointer().id);
    assert.deepEqual([body.engine, body.inference.profile, body.inference.ruleSetHash, body.loaded.load.id, body.loaded.load.asOf], ['axioth-local', 'rdfs-plus', m.inference.ruleSetHash, m.id, m.asOf]);
    assert.deepEqual(body.results.map((x: { id: string, ok: boolean, actual: string[] }) => [x.id, x.ok, x.actual]), [['CQ-01', true, ['author/1', 'author/2', 'author/3']], ['CQ-02', true, ['book/10', 'book/12']], ['CQ-03', true, ['Kim', 'Lee', 'Park']]]);
    assert.equal(body.basis['urn:axioth:inference'], m.inference.ruleSetHash);
    // 추론 없이 만든 적재본의 판정은 추론 없는 쪽과 같고, basis가 다르다.
    assert.equal((await axioth(['load', '--inference', 'none'])).status, 0);
    const plain = await axioth(['cq', 'run', '--include-values', '--ns', 'https://example.org/data/', '--json', '--no-save']);
    assert.equal(plain.status, 1);
    const off = JSON.parse(plain.stdout);
    assert.deepEqual(off.results, body.inferenceCompare.without.results);
    assert.equal(off.basis['urn:axioth:inference'], 'none');
    const { 'urn:axioth:inference': _a, ...filesOn } = body.basis, { 'urn:axioth:inference': _b, ...filesOff } = off.basis;
    assert.deepEqual(filesOff, filesOn);
  } finally {
    rmSync(join(project, 'ontology', 'rules.ttl'), { force: true });
    rmSync(join(project, 'queries'), { recursive: true, force: true });
  }
});

// 맨 끝에 돈다.
test('nothing secret was printed or stored, and the project folder holds no data', { skip }, async () => {
  assert.ok(printed.length > 40);
  const screen = printed.join('\n');
  assert.ok(!screen.includes(admin.password) && !screen.includes(encodeURIComponent(admin.password)));
  // 자료 폴더의 어느 파일에도 비밀번호와 호스트가 없다.
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
  const stored = walk(data);
  assert.ok(stored.length > 4);
  for (const f of stored) { const text = readFileSync(f, 'utf8'); assert.ok(!text.includes(admin.password), f); if (f.endsWith('manifest.json')) assert.ok(!text.includes(`${admin.host}:${admin.port}`), f); }
  if (process.platform !== 'win32') assert.equal(statSync(store).mode & 0o077, 0);
  // 프로젝트 폴더: 처음 둔 파일과 설정 파일뿐이다.
  assert.deepEqual(walk(project).map((f) => f.slice(project.length + 1)).sort(), ['.axioth/project.json', 'README.md', 'mappings/library.r2rml.ttl', 'ontology/library.ttl']);
});

test('numbers that are not finite do not stop a load: a double keeps them, a decimal leaves out that value and the load says so', { skip }, async () => {
  await sql(`CREATE TABLE reading (id integer PRIMARY KEY, amount numeric, level float8);
    INSERT INTO reading VALUES (1, 1.5, 0.5), (2, 'NaN', 'NaN'), (3, 'Infinity', 'Infinity'), (4, '-Infinity', '-Infinity'), (5, NULL, 2);`, db.name);
  const mapping = join(work, 'reading.ttl');
  writeFileSync(mapping, P + `<#Reading> rr:logicalTable [ rr:tableName "reading" ] ; rr:subjectMap [ rr:template "reading/{id}" ; rr:class ex:Reading ] ;
    rr:predicateObjectMap [ rr:predicate ex:amount , ex:sum ; rr:objectMap [ rr:column "amount" ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:level ; rr:objectMap [ rr:column "level" ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:rounded ; rr:objectMap [ rr:column "level" ; rr:datatype <http://www.w3.org/2001/XMLSchema#integer> ] ] .`);
  // 0.5는 xsd:integer가 아니다: 유한한 값의 잘못된 자료형은 전처럼 멈춘다.
  const wrong = await axioth(['load', mapping]);
  assert.deepEqual([wrong.status, /xsd|integer/.test(wrong.stderr)], [1, true], wrong.stderr);
  writeFileSync(mapping, readFileSync(mapping, 'utf8').replace('rr:column "level" ; rr:datatype <http://www.w3.org/2001/XMLSchema#integer>', 'rr:column "level" ; rr:datatype <http://www.w3.org/2001/XMLSchema#decimal>').replace('rr:tableName "reading"', 'rr:sqlQuery "SELECT id, amount, CASE WHEN level > 0 AND level < 10 THEN NULL ELSE level END AS level FROM reading"'));
  const before = pointer().id;
  for (const kind of KINDS) {
    const r = await axioth(['load', mapping, '--store', kind, '--keep', '10']);
    assert.equal(r.status, 0, r.stderr);
    const m = manifest(pointer().id);
    const said = ['Reading의 열 amount: 유한하지 않은 수(NaN, Infinity, -Infinity) 3개를 xsd:decimal로 적을 수 없어 뺐습니다. 그 행의 다른 사실은 실었습니다.', 'Reading의 열 level: 유한하지 않은 수(NaN, Infinity, -Infinity) 3개를 xsd:decimal로 적을 수 없어 뺐습니다. 그 행의 다른 사실은 실었습니다.'];
    for (const w of said) assert.ok(r.stdout.includes(`주의: ${w}\n`) && m.warnings.includes(w), r.stdout);
    assert.deepEqual(m.maps, [{ map: 'Reading', rows: 5, quads: 5 + 2 + 3, skipped: ['amount', 'level'].map((column) => ({ column, datatype: 'http://www.w3.org/2001/XMLSchema#decimal', rows: 3 })) }]);
    const text = readFileSync(join(store, 'loads', m.id, 'data.nq'), 'utf8');
    assert.deepEqual([...text.matchAll(/reading\/(\d)> <http:\/\/example\.com\/ns#level> "([^"]+)"\^\^<[^>]+#double>/g)].map((x) => [x[1], x[2]]), [['2', 'NaN'], ['3', 'INF'], ['4', '-INF']]);
    assert.equal(await count('?s <http://example.com/ns#level> ?o FILTER(?o > 1e300)'), 1);
  }
  // 파일로만 내는 명령도 말한다.
  const out = await axioth(['r2rml', mapping, '--base', 'http://e/']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /주의: Reading의 열 amount: .* 3개를 xsd:decimal로/);
  assert.equal((await axioth(['loads', 'use', before])).status, 0);
});

test('dates that XSD does not write do not stop a load: only those values are left out, counted by column at the end', { skip }, async () => {
  await sql(`CREATE TABLE contract (id integer PRIMARY KEY, valid_until date, signed timestamp, ended timestamptz);
    INSERT INTO contract VALUES (1, 'infinity', '2026-01-02 03:04:05', 'infinity'), (2, '-infinity', '-infinity', '2026-01-02 03:04:05+09'),
      (3, '12345-01-01', '12345-01-01 00:00:00', '12345-01-01 00:00:00+00'), (4, '0044-03-15 BC', '0044-03-15 12:00:00 BC', NULL), (5, '2026-12-31', NULL, 'infinity');`, db.name);
  const mapping = join(work, 'contract.ttl');
  writeFileSync(mapping, P + `<#Contract> rr:logicalTable [ rr:tableName "contract" ] ; rr:subjectMap [ rr:template "contract/{id}" ; rr:class ex:Contract ] ;
    rr:predicateObjectMap [ rr:predicate ex:until ; rr:objectMap [ rr:column "valid_until" ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:signed ; rr:objectMap [ rr:column "signed" ] ] ;
    rr:predicateObjectMap [ rr:predicate ex:ended ; rr:objectMap [ rr:column "ended" ; rr:datatype <http://www.w3.org/2001/XMLSchema#dateTime> ] ] .`);
  const before = pointer().id;
  for (const kind of KINDS) {
    const r = await axioth(['load', mapping, '--store', kind, '--keep', '10']);
    assert.equal(r.status, 0, r.stderr);
    const m = manifest(pointer().id), D = 'http://www.w3.org/2001/XMLSchema#';
    assert.deepEqual(m.maps, [{ map: 'Contract', rows: 5, quads: 5 + 2 + 2 + 2, skipped: [
      { column: 'valid_until', datatype: D + 'date', reason: 'infinity', rows: 2 }, { column: 'ended', datatype: D + 'dateTime', reason: 'infinity', rows: 2 },
      { column: 'signed', datatype: D + 'dateTime', reason: 'infinity', rows: 1 }, { column: 'valid_until', datatype: D + 'date', reason: 'bc', rows: 1 }, { column: 'signed', datatype: D + 'dateTime', reason: 'bc', rows: 1 }] }]);
    for (const said of ['valid_until: 무한대인 날짜(infinity, -infinity) 2개를 xsd:date로', 'ended: 무한대인 날짜(infinity, -infinity) 2개를 xsd:dateTime로', 'signed: 무한대인 날짜(infinity, -infinity) 1개를', 'valid_until: 기원전 날짜 1개를', 'signed: 기원전 날짜 1개를']) assert.ok(r.stdout.includes(`주의: Contract의 열 ${said}`), r.stdout);
    assert.equal(await count('?s <http://example.com/ns#until> ?d FILTER(?d > "9999-12-31"^^<http://www.w3.org/2001/XMLSchema#date>)'), 1, 'a year of five digits is a date and compares as one');
    assert.equal(await count('?s a <http://example.com/ns#Contract>'), 5);
  }
  assert.equal((await axioth(['loads', 'use', before])).status, 0);
});
