// 연결한 빈 폴더에서 끝까지: 진짜 PostgreSQL과 시험용 Workspace로 적재, 다시 추론, 질문 실행, 발행. 파일을 손으로 옮기지 않는다.
// AXIOTH_TEST_PG_URL이 있을 때만 돈다.
import './helpers/guard.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkManifest } from '@axioth/core/snapshot';
import { admin as configuredAdmin, mustNotSkip, skip, sql, tempDatabase } from './helpers/pg.mjs';
import { PROJECT, TOKEN, fakeWorkspace } from './helpers/workspace.mjs';

mustNotSkip(test);

let admin: { host: string, port: number, user: string, password: string };

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'axioth-received-pg-')), project = join(work, 'project');
const X = 'http://example.com/ns#';
let db: Awaited<ReturnType<typeof tempDatabase>>, env: NodeJS.ProcessEnv, ws: Awaited<ReturnType<typeof fakeWorkspace>>;
const axioth = (...args: string[]) => new Promise<{ status: number | string, stdout: string, stderr: string }>((done) => {
  execFile(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', env, timeout: 120000 }, (error, stdout, stderr) => done({ status: error?.code ?? 0, stdout, stderr }));
});
const count = async (type: string) => Number((await axioth('query', '-e', `SELECT (COUNT(*) AS ?n) WHERE { ?s a <${X}${type}> }`)).stdout.trim().split('\n')[1]);
const current = () => {
  const store = join(work, 'data', 'projects', readdirSync(join(work, 'data', 'projects'))[0]);
  return JSON.parse(readFileSync(join(store, 'loads', JSON.parse(readFileSync(join(store, 'current.json'), 'utf8')).id, 'manifest.json'), 'utf8'));
};
const onto = (parent: string) => `@prefix ex: <${X}> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\nex:Book a owl:Class ; rdfs:subClassOf ex:${parent} . ex:${parent} a owl:Class .\n`;

before(async () => {
  if (skip) return;
  assert.ok(configuredAdmin?.user && configuredAdmin.password);
  admin = { ...configuredAdmin, user: configuredAdmin.user, password: configuredAdmin.password };
  db = await tempDatabase('received');
  await sql(`CREATE TABLE book (id integer PRIMARY KEY, title text); INSERT INTO book VALUES (1, 'One'), (2, 'Two');`, db.name);
  ws = await fakeWorkspace(null);
  ws.put('repo/map/book.ttl', `@prefix rr: <http://www.w3.org/ns/r2rml#> .\n<#Book> rr:logicalTable [ rr:tableName "book" ] ; rr:subjectMap [ rr:template "book/{id}" ; rr:class <${X}Book> ] ; rr:predicateObjectMap [ rr:predicate <${X}title> ; rr:objectMap [ rr:column "title" ] ] .\n`, 'mapping');
  ws.put('repo/onto.ttl', onto('Work'), 'ontology');
  mkdirSync(join(project, '.axioth'), { recursive: true });
  writeFileSync(join(project, '.axioth', 'project.json'), JSON.stringify({ base: 'https://e.example/', url: ws.url, project: PROJECT, name: 'library', dir: '.' }));
  env = { AXIOTH_URL: ws.url, AXIOTH_TOKEN: TOKEN, AXIOTH_PROJECT: PROJECT, PATH: process.env.PATH, HOME: work, AXIOTH_DATA_DIR: join(work, 'data'), AXIOTH_CONFIG_DIR: join(work, 'cfg'),
    AXIOTH_PG_URL: `postgres://${admin.user}:${encodeURIComponent(admin.password)}@${admin.host}:${admin.port}/${db.name}` };
});
after(async () => {
  rmSync(work, { recursive: true, force: true });
  await ws?.close();
  if (db) await db.drop();
});

test('one command loads the mapping and the model of the project, and says in the load where they came from', { skip }, async () => {
  const r = await axioth('load');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([await count('Book'), await count('Work')], [2, 2]);
  const m = current();
  assert.deepEqual([...m.mappings, ...m.model.files].map((f) => [f.path, f.from]), [['repo/map/book.ttl', 'project'], ['repo/onto.ttl', 'project']]);
  assert.deepEqual(readdirSync(project), ['.axioth']);
});

test('the commands after it go by the same files: infer takes the model of now, publish names them as the project does', { skip }, async () => {
  ws.put('repo/onto.ttl', onto('Item'), 'ontology');
  const inferred = await axioth('infer');
  assert.equal(inferred.status, 0, inferred.stderr);
  assert.match(inferred.stderr, /지난번에 받은 것과 다른 파일 1개: repo\/onto\.ttl/);
  assert.deepEqual([await count('Work'), await count('Item')], [0, 2]);

  // 질문은 폴더에 둔 것으로 실행한다. 적재한 뒤에 모델이 바뀌었다고 잘못 말하지 않는다.
  mkdirSync(join(project, 'queries'));
  writeFileSync(join(project, 'queries', 'manifest.json'), JSON.stringify([{ id: 'CQ-1', question: '항목은 몇 권인가?', file: 'q.rq', implemented: true, expected: { boolean: true } }]));
  writeFileSync(join(project, 'queries', 'q.rq'), `ASK { ?x a <${X}Item> }`);
  const ran = await axioth('cq', 'run');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.doesNotMatch(ran.stdout, /주의/);
  const report = JSON.parse(readFileSync(join(project, 'reports', 'cq-verification.local.json'), 'utf8'));
  assert.equal(report.loaded.load.modelCurrent, true);
  assert.deepEqual(report.inputs.map(([path]: string[]) => path), ['project/queries/manifest.json', 'project/queries/q.rq']);

  const sent = await axioth('publish', '--class', 'Book', '--dry-run', '--out', join(work, 'snapshot'));
  assert.equal(sent.status, 0, sent.stderr);
  assert.doesNotMatch(sent.stdout, /모델 파일이 바뀌었습니다/);
  const text = readFileSync(join(work, 'snapshot/data/snapshot.manifest.json'), 'utf8');
  const { manifest } = checkManifest(text);
  assert.ok(manifest);
  const { basis } = manifest;
  assert.deepEqual([...basis.mappings, ...basis.modelFiles].map((f) => f.path), ['repo/map/book.ttl', 'repo/onto.ttl']);
});

test('infer goes on with the last copy when the project cannot be reached', { skip }, async () => {
  ws.answer = (res) => { res.writeHead(503); res.end('{}'); };
  const r = await axioth('infer');
  ws.answer = null;
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /받아 둔 프로젝트의 파일을 씁니다/);
  assert.equal(await count('Item'), 2);
});
