// axioth publish를 처음부터 끝까지: 진짜 PostgreSQL → axioth load → axioth publish → 로컬 스냅샷. 건수는 데이터베이스와 axioth query에 따로 물어 견준다.
// AXIOTH_TEST_PG_URL이 있을 때만 돈다.
import './helpers/guard.mjs';
import { readSnapshot } from './helpers/local-snapshot.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Parser } from 'n3';
import { checkManifest, checkParts } from '@axioth/core/snapshot';
import { admin, mustNotSkip, skip, sql, tempDatabase } from './helpers/pg.mjs';
import { PROJECT, TOKEN, fakeWorkspace } from './helpers/workspace.mjs';

mustNotSkip(test);

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', X = 'http://example.com/ns#';
const work = mkdtempSync(join(tmpdir(), 'axioth-publish-'));
const project = join(work, 'project');
let db: Awaited<ReturnType<typeof tempDatabase>>, env: NodeJS.ProcessEnv, ws: Awaited<ReturnType<typeof fakeWorkspace>>;
const execute = (...args: string[]) => new Promise<{ status: string | number; stdout: string; stderr: string }>((done) => {
  execFile(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', env, maxBuffer: 1e8 }, (error, stdout, stderr) => done({ status: error?.code ?? 0, stdout, stderr }));
});
const axioth = async (...args: string[]) => {
  const before = ws.requests.length;
  const result = await execute(...args, ...(args[0] === 'publish' ? ['--out', join(work, 'snapshot')] : []));
  if (args[0] === 'publish') assert.equal(ws.requests.length, before);
  if (!result.status && args[0] === 'publish') readSnapshot(ws, join(work, 'snapshot'));
  return result;
};
const rows = async (text: string) => Number((await sql(text, db.name)).rows[0].n);
const asked = async (pattern: string) => Number((await axioth('query', '-e', `PREFIX ex: <${X}> SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { ${pattern} }`)).stdout.trim().split('\n')[1]);
const manifest = () => {
  const file = ws.files.get('data/snapshot.manifest.json');
  assert.ok(file);
  const result = checkManifest(file.text);
  assert.ok('manifest' in result && result.manifest);
  return result.manifest;
};
const published = () => [...ws.files].filter(([p]) => p.startsWith('data/snapshot/')).flatMap(([, f]) => new Parser({ format: 'N-Triples' }).parse(f.text));

before(async () => {
  if (skip) return;
  db = await tempDatabase('publish');
  await sql(`
    CREATE TABLE customer (id integer PRIMARY KEY, name text NOT NULL, email text);
    CREATE TABLE orders (id integer PRIMARY KEY, customer_id integer REFERENCES customer (id), amount numeric(12,2), placed date, memo text);
    CREATE TABLE staff (id integer PRIMARY KEY, name text);
    INSERT INTO customer SELECT i, '고객 "' || i || '" \\ é日本🎉', 'person' || i || '@private.example' FROM generate_series(1, 300) i;
    INSERT INTO orders SELECT i, CASE WHEN i % 50 = 0 THEN NULL ELSE i % 300 + 1 END, i * 1.25, DATE '2026-01-01' + i % 300, E'첫 줄\\n둘째 줄 ' || i FROM generate_series(1, 20000) i;
    INSERT INTO staff VALUES (1, 'STAFF-ONLY');
  `, db.name);
  ws = await fakeWorkspace(null);
  mkdirSync(join(project, '.axioth'), { recursive: true });
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ base: 'https://shop.example/', url: ws.url, project: PROJECT, name: 'shop', dir: '.', as: 'shop' }));
  writeFileSync(join(project, 'shop.r2rml.ttl'), `@prefix rr: <http://www.w3.org/ns/r2rml#> .\n@prefix ex: <${X}> .
    <#C> rr:logicalTable [ rr:tableName "customer" ] ; rr:subjectMap [ rr:template "customer/{id}" ; rr:class ex:Customer ] ;
      rr:predicateObjectMap [ rr:predicate ex:name ; rr:objectMap [ rr:column "name" ] ] ; rr:predicateObjectMap [ rr:predicate ex:email ; rr:objectMap [ rr:column "email" ] ] .
    <#O> rr:logicalTable [ rr:tableName "orders" ] ; rr:subjectMap [ rr:template "order/{id}" ; rr:class ex:Order ] ;
      rr:predicateObjectMap [ rr:predicate ex:amount ; rr:objectMap [ rr:column "amount" ] ] ; rr:predicateObjectMap [ rr:predicate ex:placed ; rr:objectMap [ rr:column "placed" ] ] ;
      rr:predicateObjectMap [ rr:predicate ex:memo ; rr:objectMap [ rr:column "memo" ] ] ;
      rr:predicateObjectMap [ rr:predicate ex:orderedBy ; rr:objectMap [ rr:parentTriplesMap <#C> ; rr:joinCondition [ rr:child "customer_id" ; rr:parent "id" ] ] ] .
    <#S> rr:logicalTable [ rr:tableName "staff" ] ; rr:subjectMap [ rr:template "staff/{id}" ; rr:class ex:Staff ] ; rr:predicateObjectMap [ rr:predicate ex:name ; rr:objectMap [ rr:column "name" ] ] .`);
  writeFileSync(join(project, 'shop.ttl'), `@prefix ex: <${X}> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
    ex:Customer a owl:Class ; rdfs:subClassOf ex:Party . ex:Staff a owl:Class ; rdfs:subClassOf ex:Party . ex:Order a owl:Class . ex:Party a owl:Class . ex:Refund a owl:Class . ex:orderedBy owl:inverseOf ex:ordered .`);
  assert.ok(admin && admin.password !== undefined);
  env = { AXIOTH_URL: ws.url, AXIOTH_PROJECT: PROJECT, PATH: process.env.PATH, HOME: work, AXIOTH_DATA_DIR: join(work, 'data'), AXIOTH_CONFIG_DIR: join(work, 'cfg'), AXIOTH_TOKEN: TOKEN,
    AXIOTH_PG_URL: `postgres://${admin.user}:${encodeURIComponent(admin.password)}@${admin.host}:${admin.port}/${db.name}` };
  const r = await axioth('load');
  assert.equal(r.status, 0, r.stderr);
});
after(async () => {
  rmSync(work, { recursive: true, force: true });
  await ws?.close();
  await db?.drop();
});

test('from the database to the project: a sampled class, a whole class, an empty one, and nothing else', { skip }, async () => {
  const r = await axioth('publish', '--class', 'Order', '--class', 'Customer', '--class', 'Refund', '--exclude', 'email', '--dry-run');
  assert.equal(r.status, 0, r.stderr);
  const m = manifest(), facts = published();
  assert.ok(checkParts(m, ws.list()).ok);
  const [orders, customers, refunds] = m.coverage;
  // 전체의 수는 데이터베이스와 axioth query가 말하는 수다.
  assert.deepEqual([orders.total, customers.total, refunds.total], [await rows('SELECT count(*) n FROM orders'), await rows('SELECT count(*) n FROM customer'), 0]);
  assert.deepEqual([orders.total, customers.total], await Promise.all([asked('?s a ex:Order'), asked('?s a ex:Customer')]));
  // 담은 수는 조각을 따로 읽어 센 수다.
  const count = (c: string) => new Set(facts.filter((q) => q.predicate.value === TYPE && q.object.value === c).map((q) => q.subject.value)).size;
  assert.deepEqual(m.coverage.map((c) => c.included), m.coverage.map((c) => count(c.class)));
  assert.deepEqual([orders.complete, orders.reasons, customers.complete, refunds.complete], [false, ['budget'], true, true]);
  assert.match(r.stdout, /표본\s+Order\s+[\d,]+ \/ 20,000\s+http\S+\s+크기 한도로 골라 담음/);
  assert.match(r.stdout, /전체\s+Customer\s+300 \/ 300/);
  // 담은 주문 하나하나가 데이터베이스의 행과 같다.
  const ids = [...new Set(facts.filter((q) => q.object.value === X + 'Order').map((q) => Number(q.subject.value.split('/').pop())))];
  assert.equal(await rows(`SELECT count(customer_id) n FROM orders WHERE id IN (${ids})`), m.properties.find((p) => p.property === X + 'orderedBy')?.triples);
  assert.equal(facts.filter((q) => q.predicate.value === X + 'amount').reduce((n, q) => n + Math.round(Number(q.object.value) * 100), 0), await rows(`SELECT sum(amount) * 100 n FROM orders WHERE id IN (${ids})`));
  assert.ok(facts.some((q) => q.object.value === '고객 "7" \\ é日本🎉') && facts.some((q) => /^첫 줄\n둘째 줄 \d+$/.test(q.object.value)));
  // 뺀 속성, 고르지 않은 클래스, 접속 정보는 어느 요청에도 없다.
  const sent = ws.requests.map((x) => JSON.stringify(x.body ?? '')).join('\n');
  assert.ok(admin && admin.password !== undefined);
  for (const secret of ['private.example', 'STAFF-ONLY', X + 'Party', db.name, admin.password.length > 3 ? admin.password : '\u0000']) assert.ok(!sent.includes(secret), secret);
  assert.ok(m.parts.reduce((n, p) => n + p.bytes, 0) <= 3_500_000);
  assert.deepEqual(m.basis.mappings.map((f) => [f.path, /^axioth-content\/1:/.test(f.contentHash ?? '')]), [['shop/shop.r2rml.ttl', true]]);
});

test('publishing again after a reload gives the same bytes, and a smaller choice leaves no old part', { skip }, async () => {
  const parts = () => ws.list().filter((f) => f.path.startsWith('data/snapshot/')).map((f) => [f.path, f.sha256]);
  const before = parts();
  assert.equal((await axioth('load')).status, 0);
  assert.equal((await axioth('publish', '--class', 'Order', '--class', 'Customer', '--class', 'Refund', '--exclude', 'email', '--dry-run')).status, 0);
  assert.deepEqual(parts(), before);
  assert.equal((await axioth('publish', '--class', 'Party', '--property', 'name', '--dry-run')).status, 0);
  assert.deepEqual(parts().map(([p]) => p), ['data/snapshot/derived.nt', 'data/snapshot/part-1.nt']);
  assert.deepEqual([manifest().coverage[0].included, manifest().coverage[0].total], [301, await asked('?s a ex:Party')]);
  assert.equal(ws.writes().length, 0);
});
