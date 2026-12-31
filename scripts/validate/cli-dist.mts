// axioth CLI의 배포물을 사용자가 받은 것처럼 돌려 본다: 저장소 밖의 새 폴더, 빈 HOME, 저장소의 것이 하나도 없는 환경.
//   node scripts/validate/cli-dist.mjs dist/cli/axioth-cli.tar.gz [--compare] [--native[=<파일>]] [--keep]
//
//   놓기      docs/cli-distribution.md의 계약대로: sha256을 확인하고, versions/<판>/에 풀고, 실행 파일(sh 또는 .cmd)을 만든다. 경로에 빈칸과 한글을 넣는다
//   DB 없이   판, 도움말, 모르는 옵션, 질문 보드, SDK, 홈 폴더의 옛 설정, MCP(stdio)
//   DB까지    AXIOTH_TEST_PG_URL(DB를 만들 수 있는 주소)이 있으면: db add --project → schema → load → loads → query → explain → cq run → serve(짝짓기, 워커의 질의, /mcp의 질문 실행, LLM 드라이버 echo).
//             AXIOTH_TEST_PG_REQUIRED가 있는데 주소가 없으면 실패한다
//   --compare 같은 일을 저장소의 소스로도 하고, 답과 적재본과 보고서가 같은지 본다
//   --native  디스크 저장소로도 같은 일을 한다: `axioth store install`로 Oxigraph의 공식 릴리스에서 실제로 받아(파일을 주면 그것으로) 설치하고, 내장 저장소와 결과가 같은지 본다
// Windows에서도 돈다. 임시 폴더와 임시 DB는 끝나면 지운다(--keep이면 폴더를 남긴다).
import { STARTED_IN } from '../../packages/axioth/test/helpers/guard.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WIN = process.platform === 'win32';
const tarball = path.resolve(STARTED_IN, process.argv[2] ?? path.join(ROOT, 'dist/cli/axioth-cli.tar.gz'));
const COMPARE = process.argv.includes('--compare'), KEEP = process.argv.includes('--keep');
const NATIVE = process.argv.find((a) => a === '--native' || a.startsWith('--native='));
const PG = process.env.AXIOTH_TEST_PG_URL;
if (process.env.AXIOTH_TEST_PG_REQUIRED && !PG) throw new Error('AXIOTH_TEST_PG_REQUIRED인데 AXIOTH_TEST_PG_URL이 없습니다.');

const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'axioth 시험 ')));
type Distribution = { version: string; sha256: string; bytes: number };
type Cli = ReturnType<typeof runner>;
type RunOptions = { input?: string; code?: number; extra?: NodeJS.ProcessEnv };
type Load = {
  executor: string;
  store: string;
  triples: { derived: number };
  maps: unknown;
  warnings: unknown[];
  model: { files: unknown[] };
  mappings: unknown;
  inference: Record<string, unknown>;
};
type Verdict = Record<string, unknown> & { ms?: number; seconds?: number };
type ServeResponses = {
  '/v1/status': { version: string };
  '/v1/query': { rows: unknown[] };
  '/v1/db/schema': unknown;
  '/v1/llm': { drivers: { id: string }[] };
  '/v1/llm/run': { data: unknown };
  '/mcp': { result?: { isError?: boolean } };
};
type Observations = {
  schema?: string;
  load?: Omit<Load, 'executor' | 'store'>;
  facts?: string;
  explain?: string;
  r2rml?: string[];
  verdicts?: Record<string, unknown>[];
  published?: Record<string, unknown>;
  tools?: string[];
  served?: unknown[];
  tables?: boolean;
  drivers?: string[];
};

const step = async <T,>(name: string, f: () => T | Promise<T>) => { const at = performance.now(); const r = await f(); console.log(`ok  ${name} (${Math.round(performance.now() - at)}ms)`); return r; };
const write = (file: string, text: string) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
const json = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
/** 빈 환경: 운영체제가 필요로 하는 것과 PATH뿐이다. */
const cleanEnv = (home: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'].filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
  HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming'),
});

/** 계약의 "놓기"를 그대로 한다. */
function install() {
  const about: Distribution = JSON.parse(readFileSync(path.join(path.dirname(tarball), 'axioth-cli.json'), 'utf8'));
  const bytes = readFileSync(tarball), sha = createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha, about.sha256);
  assert.equal(readFileSync(tarball + '.sha256', 'utf8'), `${sha}  axioth-cli.tar.gz\n`);
  assert.equal(bytes.length, about.bytes);
  const home = path.join(work, 'home');
  const data = WIN ? path.join(home, 'AppData', 'Local', 'axioth') : path.join(home, '.local', 'lib', 'axioth');
  const bin = WIN ? data : path.join(home, '.local', 'bin');
  const place = path.join(data, 'versions', about.version);
  mkdirSync(place, { recursive: true }); mkdirSync(bin, { recursive: true });
  // Windows 10부터 있는 System32의 tar.exe. PATH의 tar(Git Bash의 GNU tar)는 C:를 원격 주소로 읽는다.
  // tar.exe는 시스템 코드 페이지에 없는 글자가 든 경로를 인자로 받지 못한다. 받은 파일을 풀 폴더에 두고 그 안에서 상대 이름으로 부른다.
  if (WIN) writeFileSync(path.join(place, 'axioth-cli.tar.gz'), bytes);
  let tar = 'tar';
  if (WIN) {
    assert.ok(process.env.SystemRoot);
    tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  }
  const r = WIN ? spawnSync(tar, ['-xzf', 'axioth-cli.tar.gz', '--strip-components', '1'], { cwd: place, encoding: 'utf8' })
    : spawnSync(tar, ['-xzf', tarball, '-C', place, '--strip-components', '1'], { encoding: 'utf8' });
  if (WIN) rmSync(path.join(place, 'axioth-cli.tar.gz'));
  assert.equal(r.status, 0, r.stderr);
  const entry = path.join(place, 'bin', 'axioth.mjs');
  const launcher = path.join(bin, WIN ? 'axioth.cmd' : 'axioth');
  if (WIN) writeFileSync(launcher, `@node "%~dp0versions\\${about.version}\\bin\\axioth.mjs" %*\r\n`);
  else { writeFileSync(launcher, `#!/bin/sh\n# axioth launcher ${about.version}\nexec node '${entry.replaceAll("'", "'\\''")}' "$@"\n`); chmodSync(launcher, 0o755); }
  return { launcher, entry, about, home };
}

/** 한 벌의 CLI(배포물이나 소스)를 자기 HOME에서 돌리는 것. */
function runner(entry: string, home: string) {
  const env = cleanEnv(home);
  mkdirSync(home, { recursive: true });
  const run = (cwd: string, args: readonly string[], { input = '', code = 0, extra = {} }: RunOptions = {}) => {
    const r = spawnSync(process.execPath, [entry, ...args], { cwd, input, encoding: 'utf8', env: { ...env, ...extra }, timeout: 120_000 });
    assert.equal(r.status, code, `axioth ${args.join(' ')}\n${r.error ?? ''}${r.stdout}${r.stderr}`);
    return r;
  };
  return { entry, home, env, run };
}

const freePort = () => new Promise<number>((done, fail) => {
  const s = createServer();
  s.once('error', fail);
  s.listen(0, '127.0.0.1', () => {
    const address = s.address();
    s.close(() => {
      if (address && typeof address !== 'string') done(address.port);
      else fail(new Error('No TCP address'));
    });
  });
});

/** 오래 도는 명령(serve, mcp). 우리가 띄운 이 프로세스만 끝낸다. */
function start(cli: Cli, cwd: string, args: string[]) {
  const child = spawn(process.execPath, [cli.entry, ...args], { cwd, env: cli.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = { text: '', errors: '' };
  child.stdout.setEncoding('utf8').on('data', (t) => { out.text += t; });
  child.stderr.setEncoding('utf8').on('data', (t) => { out.errors += t; });
  const gone = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  const until = async (pattern: RegExp, seconds = 30) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) { const m = pattern.exec(out.text); if (m) return m; if (child.exitCode !== null) break; }
    throw new Error(`기다린 출력이 없습니다: ${pattern}\n${out.text}${out.errors}`);
  };
  return { child, out, until, gone, stop: async () => { child.kill(); return gone; } };
}

const T0 = performance.now();
async function withoutDatabase(cli: Cli, about: Distribution, launcher: string) {
  const empty = path.join(work, 'empty');
  mkdirSync(empty, { recursive: true });
  await step('실행 파일: --version이 판과 커밋을 말한다', () => {
    const r = WIN ? spawnSync('cmd.exe', ['/d', '/s', '/c', `""${launcher}" --version"`], { cwd: empty, env: cli.env, encoding: 'utf8', windowsVerbatimArguments: true }) : spawnSync(launcher, ['--version'], { cwd: empty, env: cli.env, encoding: 'utf8' });
    assert.equal(r.stdout.trim(), 'axioth ' + about.version, r.stderr);
    console.log('    ' + r.stdout.trim());
  });
  await step('도움말, 모르는 옵션과 명령', () => {
    const help = cli.run(empty, ['--help']).stdout;
    for (const word of ['axioth connect', 'axioth db', 'axioth serve']) assert.ok(help.includes(word), word);
    for (const [args, code] of [[['serve', '--nope'], 1], [['nope'], 2]] as const) assert.match(cli.run(empty, args, { code }).stderr.trim().split('\n').at(-1) ?? '', /workspace\.axioth\.com\/install\.(sh|ps1)/);
    for (const c of ['cq', 'db', 'r2rml', 'load', 'loads', 'query', 'infer', 'explain', 'serve', 'mcp', 'llm', 'store']) assert.match(cli.run(empty, [c, '--help']).stdout, new RegExp('axioth ' + c));
  });
  await step('질문 보드(묶은 스타일과 스크립트)', () => {
    const fixture = path.join(ROOT, 'packages/axioth/test/fixtures/library'), board = path.join(work, 'board.html');
    const r = spawnSync(process.execPath, [cli.entry, 'cq', '--questions', path.join(fixture, 'questions.json'), '--queries', path.join(fixture, 'queries'), '--ontology', path.join(fixture, 'library.ttl'), '--shapes', path.join(fixture, 'shapes.ttl'), '--out', board], { cwd: empty, env: cli.env, encoding: 'utf8' });
    assert.ok(existsSync(board), r.stderr);
    const css = readFileSync(path.join(ROOT, 'packages/core/src/cq/board-tokens.css'), 'utf8').trim().split('\n').at(-2);
    assert.ok(css !== undefined);
    assert.ok(readFileSync(board, 'utf8').includes(css.trim()));
  });
  await step('SDK로 가져오기', async () => {
    const sdk: typeof import('../../packages/axioth/src/index.mjs') = await import(pathToFileURL(path.join(path.dirname(cli.entry), '..', 'lib', 'index.mjs')).href);
    assert.deepEqual(Object.keys(sdk).sort(), ['DEFAULT_URL', 'Workspace', 'WorkspaceError', 'gitCommit', 'isModelFile', 'parseDsn', 'sync']);
    assert.deepEqual(await sdk.sync(empty, { dsn: '' }), { skipped: 'AXIOTH_DSN is not set' });
  });
  await step('로컬 전용 자료 차단 (publish, push, sync)', async () => {
    const sdk: typeof import('../../packages/axioth/src/index.mjs') = await import(pathToFileURL(path.join(path.dirname(cli.entry), '..', 'lib', 'index.mjs')).href);
    const { PROJECT, TOKEN, fakeWorkspace } = await import('../../packages/axioth/test/helpers/workspace.mjs');
    const ws = await fakeWorkspace(null);
    try {
      const dir = path.join(work, 'local-only');
      write(path.join(dir, 'model.ttl'), '<urn:Book> a <http://www.w3.org/2002/07/owl#Class> .\n<urn:b> <urn:name> "SYNTHETIC_ROW" .');
      const env = { ...cli.env, AXIOTH_TOKEN: TOKEN, AXIOTH_URL: ws.url, AXIOTH_PROJECT: PROJECT };
      for (const args of [['publish', '--class', 'Book', '--yes'], ['push', PROJECT, '.']]) {
        const run = start({ ...cli, env }, dir, args);
        assert.equal(await run.gone, args[0] === 'publish' ? 1 : 2);
        assert.match(run.out.errors, /로컬 전용|Local-only/);
        assert.doesNotMatch(run.out.errors, /SYNTHETIC_ROW/);
      }
      const dsn = ws.url.replace('://', '://axp_' + 'a'.repeat(64) + '@') + '/' + PROJECT;
      assert.deepEqual(await sdk.sync(dir, { dsn, warn: () => {} }), { error: 'sync_failed' });
      assert.deepEqual(ws.requests, []);
    } finally { await ws.close(); }
  });
  await step('홈에 옛 연결이 있을 때: --project는 지금 폴더에 적고, 가려진 연결을 말한다', () => {
    const own = runner(cli.entry, path.join(work, 'home with link')), fresh = path.join(own.home, 'new');
    const linked = { url: 'https://workspace.axioth.com', project: 'p1', name: 'Shop', dir: '.' };
    write(path.join(own.home, '.axioth', 'project.json'), JSON.stringify(linked));
    mkdirSync(fresh);
    const r = own.run(fresh, ['db', 'add', 'main', '--project', '--no-test', '--url', 'postgres://reader@db.example.com/shop']);
    assert.deepEqual([json(path.join(fresh, '.axioth', 'project.json')), json(path.join(own.home, '.axioth', 'project.json'))], [{ db: 'main' }, linked]);
    assert.match(r.stdout, /axioth connect https:\/\/workspace\.axioth\.com\/projects\/p1/);
  });
  await step('저장된 옛 로그인을 읽는다', () => {
    const own = runner(cli.entry, path.join(work, 'home signed in'));
    write(path.join(own.home, '.config', 'axioth', 'credentials.json'), JSON.stringify({ 'http://127.0.0.1:9': { token: 'axw_' + 'ab'.repeat(32), savedAt: '2026-01-01T00:00:00.000Z' } }));
    assert.match(own.run(empty, ['status', '--url', 'http://127.0.0.1:9']).stdout, /Sign-in {4}saved login \(axw_…abab\)/);
  });
}

const FILES = {
  'mappings/library.r2rml.ttl': `@prefix rr: <http://www.w3.org/ns/r2rml#> . @prefix ex: <http://example.com/ns#> .
<#Author> rr:logicalTable [ rr:tableName "author" ] ; rr:subjectMap [ rr:template "author/{id}" ; rr:class ex:Author ] ;
  rr:predicateObjectMap [ rr:predicate ex:name ; rr:objectMap [ rr:column "name" ] ] .
<#Book> rr:logicalTable [ rr:tableName "book" ] ; rr:subjectMap [ rr:template "book/{id}" ; rr:class ex:Novel ] ;
  rr:predicateObjectMap [ rr:predicate ex:title ; rr:objectMap [ rr:column "title" ] ] ;
  rr:predicateObjectMap [ rr:predicate ex:writtenBy ; rr:objectMap [ rr:parentTriplesMap <#Author> ; rr:joinCondition [ rr:child "author_id" ; rr:parent "id" ] ] ] .\n`,
  'ontology/library.ttl': `@prefix ex: <http://example.com/ns#> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
ex:Book a owl:Class . ex:Novel a owl:Class ; rdfs:subClassOf ex:Book . ex:Author a owl:Class .
ex:writtenBy a owl:ObjectProperty ; rdfs:domain ex:Book ; rdfs:range ex:Author ; owl:inverseOf ex:wrote . ex:wrote a owl:ObjectProperty .
ex:title a owl:DatatypeProperty . ex:name a owl:DatatypeProperty .\n`,
  'ontology/shapes.ttl': `@prefix ex: <http://example.com/ns#> . @prefix sh: <http://www.w3.org/ns/shacl#> .
ex:BookAuthor a sh:NodeShape ; sh:targetClass ex:Book ; ex:code "S-01" ; sh:property [ sh:path ex:writtenBy ; sh:minCount 1 ] .\n`,
  // RDF/XML은 필요할 때만 부르는 파서가 읽는다.
  'ontology/more.rdf': `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:owl="http://www.w3.org/2002/07/owl#" xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#">
  <owl:Class rdf:about="http://example.com/ns#Author"><rdfs:subClassOf rdf:resource="http://example.com/ns#Person"/></owl:Class>
</rdf:RDF>\n`,
  'queries/books.rq': 'PREFIX ex: <http://example.com/ns#>\nSELECT ?b WHERE { ?b a ex:Book }\n',
  'queries/wrote.rq': 'PREFIX ex: <http://example.com/ns#>\nSELECT ?t WHERE { ?a ex:name "김" ; ex:wrote ?b . ?b ex:title ?t }\n',
  'queries/manifest.json': JSON.stringify([
    { id: 'CQ-01', question: '책은 무엇인가', file: 'books.rq', expected: { var: 'b', values: ['10', '11', '12', '13'].map((n) => 'https://example.org/data/book/' + n) } },
    { id: 'CQ-02', question: '김이 쓴 책', file: 'wrote.rq', expected: { var: 't', values: ['하나', '셋'] } },
    { id: 'CQ-03', question: '저자가 없는 책', shape: 'S-01', expected: { var: 'focus', values: ['https://example.org/data/book/12'] } },
  ], null, 2) + '\n',
};

/** DB에서 답까지. 돌려주는 것은 실행마다 달라지는 값(적재본 ID, 시각, 걸린 시간, 폴더)을 뺀 결과다. */
async function throughDatabase(label: string, cli: Cli, about: Pick<Distribution, 'version'>, database: string, { native }: { native?: string } = {}) {
  const project = path.join(work, 'work ' + label, 'library');
  for (const [name, text] of Object.entries(FILES)) write(path.join(project, name), text);
  const seen: Observations = {};
  assert.ok(PG);
  const conn = new URL(PG);
  const url = `postgres://${conn.username}@${conn.host}/${database}`;
  await step(`${label}: db add --project, db schema`, () => {
    const r = cli.run(project, ['db', 'add', 'main', '--project', '--url', url, '--ssl', 'disable', '--password-stdin'], { input: decodeURIComponent(conn.password) });
    assert.match(r.stdout, /접속 {6}/);
    assert.deepEqual(json(path.join(project, '.axioth', 'project.json')), { db: 'main' });
    seen.schema = cli.run(project, ['db', 'schema']).stdout;
    assert.match(seen.schema, /CREATE TABLE "?book"?/i);
  });
  if (native) await step(`${label}: store install (${native.includes('=') ? '받아 둔 파일' : '공식 릴리스에서 받는다'}), use, 상태`, () => {
    const file = native.split('=')[1];
    const r = cli.run(project, ['store', 'install', ...(file ? ['--file', path.resolve(STARTED_IN, file)] : [])]);
    console.log('    ' + r.stdout.trim().split('\n').slice(0, 3).join('\n    '));
    cli.run(project, ['store', 'use', 'native']);
    assert.match(cli.run(project, ['store']).stdout, /설치됨 \(Oxigraph [\d.]+, sha256 확인함\)[\s\S]*native \(axioth store use\)/);
  });
  const id = await step(`${label}: load(추론 포함), loads, query, explain`, () => {
    const r = cli.run(project, ['load', '--base', 'https://example.org/data/', '--save']);
    const loadId = /적재본 (L-[0-9a-z-]+):/.exec(r.stdout)?.[1];
    assert.ok(loadId);
    const { loads }: { loads: Load[] } = JSON.parse(cli.run(project, ['loads', 'list', '--json']).stdout);
    assert.equal(loads.length, 1);
    assert.equal(loads[0].executor, 'axioth ' + about.version);
    assert.match(loads[0].store, native ? /\(native\)$/ : /\(wasm\)$/);
    const { triples, maps, warnings, model, mappings, inference } = loads[0];
    seen.load = { triples, maps, warnings, model, mappings, inference: { ...inference, graph: null, seconds: 0 } };
    assert.ok(triples.derived > 0);
    assert.deepEqual(warnings, []);
    assert.equal(model.files.length, 2);
    seen.facts = cli.run(project, ['query', '-e', 'SELECT ?s ?p ?o WHERE { ?s ?p ?o FILTER(!isBlank(?s) && !isBlank(?o)) } ORDER BY ?s ?p ?o']).stdout;
    assert.match(seen.facts, /example\.org\/data\/book\/10/);
    assert.match(seen.facts, /data\/author\/1\b.*ns#Person/);
    seen.explain = cli.run(project, ['explain', '<https://example.org/data/book/10>', 'a', '<http://example.com/ns#Book>'].map((x) => (x === 'a' ? '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>' : x))).stdout;
    assert.match(seen.explain, /타입 상속 \(cax-sco\)/);
    seen.r2rml = cli.run(project, ['r2rml', 'mappings/library.r2rml.ttl', '--base', 'https://example.org/data/']).stdout.split('\n').sort();
    return loadId;
  });
  await step(`${label}: cq run`, () => {
    const r: { results: Verdict[] } = JSON.parse(cli.run(project, ['cq', 'run', '--json']).stdout);
    seen.verdicts = r.results.map(({ ms, seconds, ...x }) => x);
    assert.equal(seen.verdicts.length, 3);
  });
  await step(`${label}: publish (--dry-run, 그리고 서버 전송 차단)`, async () => {
    const list = (dir: string): Record<string, unknown> => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort().map((f) => [path.relative(dir, f), f.endsWith('.json') ? json(f) : readFileSync(f, 'utf8')]));
    const out = path.join(work, 'published ' + label);
    cli.run(project, ['publish', '--class', 'Book', '--exclude', 'title', '--dry-run', '--out', out]);
    seen.published = list(out);
    const text = JSON.stringify(seen.published);
    assert.ok(text.includes('data/book/10') && !text.includes('하나'), text.slice(0, 2000));
    const { PROJECT, TOKEN, fakeWorkspace } = await import('../../packages/axioth/test/helpers/workspace.mjs');
    const ws = await fakeWorkspace(null);
    try {
      // 받는 서버가 이 프로세스에 있으므로 기다리는 동안 막지 않는다.
      const s = start({ ...cli, env: { ...cli.env, AXIOTH_TOKEN: TOKEN, AXIOTH_URL: ws.url, AXIOTH_PROJECT: PROJECT } }, project, ['publish', '--class', 'Book', '--exclude', 'title', '--yes']);
      assert.equal(await s.gone, 1, s.out.text + s.out.errors);
      assert.deepEqual(ws.requests, []);
    } finally { await ws.close(); }
  });
  await step(`${label}: mcp (stdio)`, async () => {
    const s = start(cli, project, ['mcp']);
    try {
      const say = (m: { id?: number; method: string; params?: Record<string, unknown> }) => s.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
      say({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '1' } } });
      say({ method: 'notifications/initialized' });
      say({ id: 2, method: 'tools/list' });
      await s.until(/"id":2[\s\S]*\n/);
      const [firstLine, secondLine] = s.out.text.trim().split('\n');
      const first: { result: { serverInfo: { version: string } } } = JSON.parse(firstLine);
      const second: { result: { tools: { name: string }[] } } = JSON.parse(secondLine);
      assert.equal(first.result.serverInfo.version, about.version);
      seen.tools = second.result.tools.map((t) => t.name);
    } finally { await s.stop(); }
  });
  await step(`${label}: serve (짝짓기, 워커의 질의, /mcp의 질문 실행, LLM 드라이버)`, async () => {
    const { pairWithLocal, reconnectLocal } = await import('../../packages/core/src/pairing.mjs');
    const port = await freePort(), origin = 'https://workspace.axioth.com';
    const s = start(cli, project, ['serve', '--port', String(port), '--llm', '--llm-echo']);
    try {
      await s.until(/끝내려면/);
      const page: typeof fetch = (address, init: RequestInit = {}) => fetch(address, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers ?? {})), origin } });
      const session = await pairWithLocal({ port, origin, scopes: ['graph:read', 'db:schema', 'llm:run'], fetch: page, readCode: async () => (await s.until(/코드 {3}(\S+)/))[1] });
      const ask = async <Path extends keyof ServeResponses>(method: 'GET' | 'POST', at: Path, body?: unknown, headers: Record<string, string> = { authorization: 'Bearer ' + session.token, origin }): Promise<ServeResponses[Path]> => {
        const r = await fetch(`http://127.0.0.1:${port}${at}`, { method, headers: { ...headers, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
        assert.equal(r.status, 200, `${at}: ${r.status} ${await r.clone().text()}`);
        return r.json();
      };
      const status = await ask('GET', '/v1/status');
      assert.equal(status.version, about.version);
      seen.served = (await ask('POST', '/v1/query', { query: FILES['queries/wrote.rq'] })).rows;
      seen.tables = await ask('GET', '/v1/db/schema').then((r) => JSON.stringify(r).includes('author_id'));
      const llm = await ask('GET', '/v1/llm');
      seen.drivers = llm.drivers.map((d) => d.id);
      const answer = await ask('POST', '/v1/llm/run', { driver: 'echo', system: 's', user: 'u', schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false } });
      assert.deepEqual(answer.data, { title: 'echo' });
      // 기억된 브라우저: 코드 없이 다시 연결하고, 명령으로 끊으면 떠 있는 serve에서도 끝난다.
      type Store = NonNullable<NonNullable<Parameters<typeof reconnectLocal>[0]>['store']>;
      const kept = new Map<string, Parameters<Store['put']>[1]>();
      const store: Store = {
        get: async (key) => kept.get(key),
        put: async (key, value) => { kept.set(key, value); },
        remove: async (key) => { kept.delete(key); },
      };
      const browser = { port, origin, fetch: page, store };
      const codes = () => [...s.out.text.matchAll(/코드 {3}(\S+)/g)].map((m) => m[1]);
      const remembered = await pairWithLocal({ ...browser, scopes: ['llm:run'], remember: true, readCode: async () => { await s.until(/코드 {3}\S+[\s\S]*코드 {3}\S+[\s\S]*기억 {3}/); const code = codes().at(-1); assert.ok(code); return code; } });
      assert.equal(remembered.rememberProblem, null);
      const back = await reconnectLocal(browser);
      assert.equal((await back.fetch('/v1/llm')).status, 200);
      assert.match(cli.run(project, ['llm', 'browsers']).stdout, /https:\/\/workspace\.axioth\.com/);
      assert.match(cli.run(project, ['llm', 'browsers', 'forget', '--all']).stdout, /1개를 모두 끊었습니다/);
      assert.equal((await back.fetch('/v1/llm')).status, 401);
      await assert.rejects(reconnectLocal(browser), (e) => typeof e === 'object' && e !== null && 'reason' in e && e.reason === 'forgotten');
      const token = cli.run(project, ['mcp', 'token']).stdout.trim();
      const cqs = await ask('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'axioth_run_cqs', arguments: {} } }, { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' });
      assert.ok(cqs.result && !cqs.result.isError, JSON.stringify(cqs));
      assert.match(JSON.stringify(cqs.result), /CQ-02/);
    } finally {
      const code = await s.stop();
      if (!WIN) assert.equal(code, 0, 'serve가 신호를 받고 차례로 닫히지 않았습니다');
    }
  });
  const plain = (v: Observations): Observations => JSON.parse(JSON.stringify(v).replaceAll(id, '<id>').replaceAll(id.replace(/[^A-Za-z0-9]/g, ''), '<id>').replaceAll(JSON.stringify(project).slice(1, -1), '<project>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<시각>'));
  return plain(seen);
}

let failed: unknown = null, drop: (() => Promise<unknown>) | null = null;
try {
  const { launcher, entry, about, home } = await step('놓기: sha256, 풀기, 실행 파일', install);
  console.log(`    ${process.platform} ${process.arch}, Node ${process.version}, ${(about.bytes / 1e6).toFixed(2)} MB, 파일 ${readdirSync(path.join(path.dirname(entry), '..', 'lib')).length}개(lib)`);
  const cli = runner(entry, home);
  await withoutDatabase(cli, about, launcher);
  if (PG) {
    const { sql, tempDatabase } = await import('../../packages/axioth/test/helpers/pg.mjs');
    const db = await tempDatabase('dist');
    drop = db.drop;
    await sql(`CREATE TABLE author (id integer PRIMARY KEY, name text NOT NULL);
      CREATE TABLE book (id integer PRIMARY KEY, title text NOT NULL, author_id integer REFERENCES author (id));
      INSERT INTO author VALUES (1, '김'), (2, 'Lee'); INSERT INTO book VALUES (10, '하나', 1), (11, 'Two', 2), (12, '셋', NULL), (13, '셋', 1);`, db.name);
    // 두 벌은 폴더와 HOME이 따로이고 DB는 읽기만 하므로 함께 돌린다.
    const source = runner(path.join(ROOT, 'packages/axioth/bin/axioth.mjs'), path.join(work, 'home source'));
    const [got, want, disk] = await Promise.all([
      throughDatabase('배포물', cli, about, db.name),
      COMPARE ? throughDatabase('소스', source, { version: source.run(work, ['--version']).stdout.trim().slice('axioth '.length) }, db.name) : null,
      NATIVE ? throughDatabase('디스크 저장소', runner(entry, path.join(work, 'home disk')), about, db.name, { native: NATIVE }) : null,
    ]);
    if (NATIVE) await step(`디스크 저장소와 내장 저장소의 결과가 같다: ${Object.keys(got).join(', ')}`, () => assert.deepEqual(disk, got));
    if (COMPARE) await step(`배포물과 소스의 결과가 같다: ${Object.keys(got).join(', ')}`, () => assert.deepEqual(got, want));
  } else console.log('건너뜀  DB까지의 길 (AXIOTH_TEST_PG_URL이 없습니다)');
} catch (e) { failed = e; } finally {
  await drop?.();
  if (KEEP) console.log(`남긴 폴더: ${work}`); else rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
if (failed) { console.error(failed); process.exitCode = 1; } else console.log(`배포물 검사를 모두 통과했습니다. (${Math.round(performance.now() - T0)}ms)`);
