// axioth db에서 데이터베이스 없이 확인할 수 있는 것: 연결 저장과 고르기, 주소 읽기, CHECK 읽기, 잘못 쓴 명령.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkName, defaultSsl, describe, fromUrl, loadConnections, removeConnection, resolveConnection, saveConnection, scrub } from '../src/db/connections.mjs';
import { checkValues } from '../src/db/schema.mjs';
import { readerRoleSql } from '../src/db/session.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const SECRET = 'p@ss/word:with#marks';

function configDir(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-db-'));
  const before = process.env.AXIOTH_CONFIG_DIR;
  process.env.AXIOTH_CONFIG_DIR = join(dir, 'cfg');
  t.after(() => {
    if (before === undefined) delete process.env.AXIOTH_CONFIG_DIR; else process.env.AXIOTH_CONFIG_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('fromUrl reads a postgres address, decoding the user and password', () => {
  assert.deepEqual(fromUrl(`postgres://re%40der:${encodeURIComponent(SECRET)}@db.example.com:6543/shop?sslmode=require`), { host: 'db.example.com', port: 6543, database: 'shop', user: 're@der', password: SECRET, ssl: 'require' });
  assert.deepEqual(fromUrl('postgresql://reader@localhost/shop'), { host: 'localhost', port: 5432, database: 'shop', user: 'reader', password: undefined, ssl: undefined });
  assert.equal(fromUrl('postgres://u@h/d?sslmode=verify-full').ssl, 'verify');
  assert.equal(fromUrl('postgres://u@h/d?sslmode=disable').ssl, 'disable');
  for (const bad of ['', 'localhost:5432/shop', 'mysql://u@h/d', 'https://u@h/d']) assert.throws(() => fromUrl(bad), /postgres:\/\//, bad);
  // 잘못된 주소를 알릴 때 주소(비밀번호가 들었을 수 있다)를 되풀이하지 않는다.
  assert.throws(() => fromUrl(`mysql://u:${SECRET}@h/d`), (e) => e instanceof Error && !e.message.includes(SECRET));
});

test('encryption defaults to off on this computer and to a verified certificate elsewhere', () => {
  for (const host of ['localhost', '127.0.0.1', '::1']) assert.equal(defaultSsl(host), 'disable');
  assert.equal(defaultSsl('db.example.com'), 'verify');
  assert.equal(defaultSsl('10.0.0.5'), 'verify');
});

test('connections are saved in a file only the user can read, and picked by name, by AXIOTH_PG_URL or because there is one', async (t) => {
  const dir = configDir(t);
  await assert.rejects(resolveConnection(undefined, {}), /저장한 연결이 없습니다/);
  const main = { host: 'localhost', port: 5432, database: 'shop', user: 'reader', ssl: 'disable' };
  const file = await saveConnection('main', { ...main, password: SECRET });
  assert.equal(file, join(dir, 'cfg', 'connections.json'));
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'cfg')).mode & 0o777, 0o700);
  }
  // 하나뿐이면 그것을 쓴다. 저장한 비밀번호가 환경 변수보다 먼저다.
  const only = await resolveConnection(undefined, { PGPASSWORD: 'other' });
  assert.deepEqual([only.name, only.password, only.passwordFrom, describe(only)], ['main', SECRET, 'connections.json', 'reader@localhost:5432/shop']);
  assert.ok(!describe(only).includes(SECRET));

  await saveConnection('replica', { ...main, host: 'replica.example.com', ssl: 'verify' });
  await assert.rejects(resolveConnection(undefined, {}), /--db <이름>.*main, replica/);
  await assert.rejects(resolveConnection('nope', {}), /"nope"이라는 연결이 없습니다.*main, replica/);
  const replica = await resolveConnection('replica', { PGPASSWORD: 'from-env' });
  assert.deepEqual([replica.host, replica.password, replica.passwordFrom], ['replica.example.com', 'from-env', 'PGPASSWORD']);
  assert.equal((await resolveConnection('replica', {})).password, undefined);
  assert.equal('password' in JSON.parse(readFileSync(file, 'utf8')).replica, false);

  // 이름을 주지 않으면 AXIOTH_PG_URL이 저장한 연결보다 먼저고, 이름을 주면 그 연결이다.
  const url = await resolveConnection(undefined, { AXIOTH_PG_URL: `postgres://ci:${encodeURIComponent(SECRET)}@127.0.0.1:5433/ci` });
  assert.deepEqual([url.name, url.source, url.user, url.port, url.ssl, url.password], [null, 'AXIOTH_PG_URL', 'ci', 5433, 'disable', SECRET]);
  assert.equal((await resolveConnection('main', { AXIOTH_PG_URL: 'postgres://ci@127.0.0.1/ci' })).user, 'reader');
  await assert.rejects(resolveConnection(undefined, { AXIOTH_PG_URL: 'postgres://127.0.0.1' }), /사용자와 DB 이름/);

  assert.equal(await removeConnection('main'), true);
  assert.equal(await removeConnection('main'), false);
  assert.deepEqual(Object.keys(await loadConnections()), ['replica']);
  for (const bad of ['', 'a b', '../x', 'x'.repeat(41), '-x']) assert.throws(() => checkName(bad), /연결 이름/, bad);
});

test('scrub removes the password from a message', () => {
  assert.equal(scrub(`cannot connect with ${SECRET} to host`, SECRET), 'cannot connect with *** to host');
  assert.equal(scrub('nothing to hide', undefined), 'nothing to hide');
});

test('checkValues reads a value list from the CHECK forms PostgreSQL prints, and nothing else', () => {
  assert.deepEqual(checkValues("CHECK ((status = ANY (ARRAY['in'::text, 'out'::text])))"), ['status', ['in', 'out']]);
  assert.deepEqual(checkValues("CHECK (((kind)::text = ANY ((ARRAY['a'::character varying, 'it''s'::character varying])::text[])))"), ['kind', ['a', "it's"]]);
  assert.deepEqual(checkValues(`CHECK (("Group" = ANY (ARRAY['x'::text])))`), ['Group', ['x']]);
  for (const other of ['CHECK ((price > (0)::numeric))', "CHECK (((status = 'in'::text) OR (price IS NULL)))", "CHECK ((lower(status) = ANY (ARRAY['in'::text])))"]) assert.equal(checkValues(other), null, other);
});

test('readerRoleSql grants SELECT only and leaves the password to the administrator', () => {
  const sql = readerRoleSql({ database: 'Shop', schemas: ['public', 'sales'] });
  assert.match(sql, /^CREATE ROLE axioth_reader LOGIN PASSWORD '<[^']+>';$/m);
  assert.match(sql, /GRANT CONNECT ON DATABASE "Shop" TO axioth_reader;/);
  assert.match(sql, /GRANT SELECT ON ALL TABLES IN SCHEMA sales TO axioth_reader;/);
  assert.match(sql, /ALTER ROLE axioth_reader SET default_transaction_read_only = on;/);
  assert.doesNotMatch(sql, /INSERT|UPDATE|DELETE|ALL PRIVILEGES|CREATE ON/);
});

test('the command line explains itself and fails with exit code 1 before touching the network', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-db-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [bin, 'db', ...args], { cwd: dir, encoding: 'utf8', input: '', env: { PATH: process.env.PATH, HOME: dir, AXIOTH_CONFIG_DIR: join(dir, 'cfg'), ...env } });
  const help = run(['--help']);
  assert.equal(help.status, 0);
  for (const word of ['db add', 'db test', 'db schema', 'db sample', '--mask', 'PGPASSWORD', 'AXIOTH_PG_URL']) assert.ok(help.stdout.includes(word), word);
  assert.equal(run([]).status, 1);
  const cases: [string[], RegExp][] = [
    [['frobnicate'], /모르는 명령/], [['schema'], /저장한 연결이 없습니다/], [['sample'], /쓰는 법/], [['sample', 'book', '-n', '2001'], /1에서 2000 사이/],
    [['sample', 'book', '-n', '0'], /1에서 2000 사이/], [['add'], /쓰는 법/], [['add', 'bad name'], /연결 이름/], [['add', 'main', '--host', 'localhost'], /--database가 필요합니다/],
    [['add', 'main', '--url', 'postgres://u@h/d', '--ssl', 'maybe', '--no-test'], /--ssl은/], [['schema', '--timeout', '0'], /--timeout/], [['schema', '--bogus'], /--bogus/],
  ];
  for (const [args, message] of cases) {
    const r = run(args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, message, args.join(' '));
    assert.match(r.stderr, /^axioth: /);
  }
  // --no-test: 접속하지 않고 저장한다. 주소에 든 비밀번호는 파일에만 남고 화면에는 나오지 않는다.
  const saved = run(['add', 'main', '--url', `postgres://reader:${encodeURIComponent(SECRET)}@db.example.com/shop`, '--no-test']);
  assert.equal(saved.status, 0, saved.stderr);
  assert.ok(!(saved.stdout + saved.stderr).includes(SECRET));
  assert.match(saved.stderr, /셸 기록/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'cfg', 'connections.json'), 'utf8')).main.password, SECRET);
  const list = run(['list']);
  assert.match(list.stdout, /^main  reader@db\.example\.com:5432\/shop  ssl=verify  비밀번호 저장함$/m);
  assert.ok(!list.stdout.includes(SECRET));
  // --no-save-password와 PGPASSWORD: 파일에 비밀번호가 없다.
  assert.equal(run(['add', 'nopw', '--url', `postgres://reader:${encodeURIComponent(SECRET)}@db.example.com/shop`, '--no-test', '--no-save-password']).status, 0);
  assert.equal(run(['add', 'envpw', '--url', 'postgres://reader@db.example.com/shop', '--no-test'], { PGPASSWORD: SECRET }).status, 0);
  const all = JSON.parse(readFileSync(join(dir, 'cfg', 'connections.json'), 'utf8'));
  assert.equal('password' in all.nopw, false);
  assert.equal('password' in all.envpw, false);
  assert.equal(run(['remove', 'main']).status, 0);
  assert.doesNotMatch(run(['list']).stdout, /^main /m);
});

test('db add names the connection as the default DB of the project, once, without touching the other settings or writing any address', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-db-project-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const add = (cwd: string, name: string, ...more: string[]) => spawnSync(process.execPath, [bin, 'db', 'add', name, '--url', `postgres://reader:${encodeURIComponent(SECRET)}@db.example.com/shop`, '--no-test', ...more], { cwd, encoding: 'utf8', input: '', env: { PATH: process.env.PATH, HOME: dir, AXIOTH_CONFIG_DIR: join(dir, 'cfg') } });
  const project = join(dir, 'project'), file = join(project, '.axioth', 'project.json');
  mkdirSync(join(project, 'models', 'deep'), { recursive: true });

  // 프로젝트 폴더가 아니면: 연결만 저장하고, 폴더에 아무것도 만들지 않고, 어떻게 하는지 알린다.
  const none = add(project, 'main');
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /프로젝트 폴더가 아니어서 기본 DB는 적지 않았습니다\. .*axioth db add main --project /);
  assert.equal(existsSync(join(project, '.axioth')), false);
  assert.ok('main' in JSON.parse(readFileSync(join(dir, 'cfg', 'connections.json'), 'utf8')));

  // --project: 지금 폴더를 프로젝트 폴더로 만들고 이름만 적는다.
  const made = add(project, 'main', '--project');
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /이 프로젝트의 기본 DB를 "main"으로 적었습니다: .*project\.json/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { db: 'main' });
  assert.match(add(project, 'main').stdout, /기본 DB는 이미 "main"입니다/);

  // 다른 이름이 이미 있으면 글자 하나 바꾸지 않고 알린다. --project를 줘도 같다.
  const before = readFileSync(file, 'utf8');
  for (const more of [[], ['--project']]) assert.match(add(project, 'other', ...more).stdout, /기본 DB는 "main"입니다\. 바꾸지 않았습니다\. "other"을 쓰려면/);
  assert.equal(readFileSync(file, 'utf8'), before);

  // 비어 있으면 다른 설정과 Workspace 연결을 두고 이름만 더한다. 아래 폴더에서 돌려도(--project 없이) 그 프로젝트의 것이고, 어느 폴더에 적었는지 말한다.
  const rest = { url: 'https://workspace.axioth.com', project: 'p1', name: 'Shop', dir: 'models', base: 'https://example.org/data/', keep: 5, inference: { profile: 'rdfs' }, mcp: { maxRows: 10 }, later: { unknown: true } };
  for (const [empty, cwd, more] of [[{}, project, []], [{ db: '' }, join(project, 'models', 'deep'), []], [{ db: null }, project, ['--project']]] as const) {
    writeFileSync(file, JSON.stringify({ ...rest, ...empty }));
    const r = add(cwd, 'main', ...more);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.includes(`지금 폴더가 아니라 윗폴더입니다: ${project}\n`), cwd !== project, r.stdout);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...rest, db: 'main' });
    for (const hidden of [SECRET, encodeURIComponent(SECRET), 'db.example.com', 'reader']) assert.ok(!readFileSync(file, 'utf8').includes(hidden), hidden);
  }
  assert.equal(existsSync(join(project, 'models', 'deep', '.axioth')), false);

  // 설정 파일이 깨져 있으면 고치지 않고, 연결은 저장했다고 알리며 실패로 끝낸다.
  for (const broken of ['{ "db": ', '[]']) {
    writeFileSync(file, broken);
    const r = add(project, 'third');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /연결은 저장했지만 프로젝트 설정을 고치지 못했습니다: /);
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
});

// 옛 CLI로 홈에서 link를 하면 홈에 .axioth/project.json이 생기고, 홈 아래 모든 폴더의 윗폴더가 프로젝트가 된다.
test('with a project in the home folder, --project makes this folder the project and says what it hides; without it the parent is named', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'axioth-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', input: '', env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, AXIOTH_CONFIG_DIR: join(home, 'cfg'), AXIOTH_DATA_DIR: join(home, 'data') } });
  const add = (cwd: string, ...more: string[]) => run(cwd, 'db', 'add', 'main', '--url', 'postgres://reader@db.example.com/shop', '--no-test', ...more);
  const settings = (dir: string) => JSON.parse(readFileSync(join(dir, '.axioth', 'project.json'), 'utf8'));
  const linked = { url: 'https://workspace.axioth.com', project: 'p1', name: 'Shop', dir: '.', base: 'https://example.org/data/' };
  const fresh = join(home, 'fresh'), other = join(home, 'other');
  for (const d of [join(home, '.axioth'), fresh, other]) mkdirSync(d);
  writeFileSync(join(home, '.axioth', 'project.json'), JSON.stringify(linked));

  // 지금 폴더에 만든다. 홈의 설정은 한 글자도 바뀌지 않고, 가려진 연결과 다시 잇는 명령을 말한다.
  const made = add(fresh, '--project');
  assert.equal(made.status, 0, made.stderr);
  assert.deepEqual([settings(fresh), settings(home)], [{ db: 'main' }, linked]);
  assert.ok(made.stdout.includes(join(fresh, '.axioth', 'project.json')), made.stdout);
  assert.match(made.stdout, /^주의: 이제 이 폴더에서는 윗폴더인 홈 폴더의 프로젝트\(.*: Workspace 연결 "Shop", 설정 base\)를 쓰지 않습니다\. .*axioth connect https:\/\/workspace\.axioth\.com\/projects\/p1$/m);
  assert.match(run(fresh, 'status').stdout, /not linked/);
  // 다시 돌리면 같은 폴더이고, 가린다는 말은 되풀이하지 않는다.
  assert.doesNotMatch(add(fresh, '--project').stdout, /윗폴더/);

  // 홈 폴더 자체에서는 만들지 않는다: 물을 수 없으면 연결도 저장하지 않고 멈춘다.
  const before = readFileSync(join(home, 'cfg', 'connections.json'), 'utf8');
  const inHome = run(home, 'db', 'add', 'second', '--url', 'postgres://reader@db.example.com/shop', '--no-test', '--project');
  assert.equal(inHome.status, 1);
  assert.match(inHome.stderr, /여기는 홈 폴더\(.*아무것도 저장하지 않았습니다/);
  assert.deepEqual([settings(home), readFileSync(join(home, 'cfg', 'connections.json'), 'utf8')], [linked, before]);

  // --project 없이는 홈의 설정에 적되, 어느 폴더인지와 따로 쓰는 법을 말한다.
  const above = add(other);
  assert.match(above.stdout, /지금 폴더가 아니라 윗폴더인 홈 폴더입니다: .*\n.*axioth db add main --project/);
  assert.deepEqual([settings(home), existsSync(join(other, '.axioth'))], [{ ...linked, db: 'main' }, false]);

  // 윗폴더의 것을 읽는 명령도 말한다. 표준 출력에는 섞지 않는다. 제 폴더의 것이면 말하지 않는다.
  const said = /^프로젝트 폴더: .* \(지금 폴더가 아니라 윗폴더인 홈 폴더의 \.axioth를 씁니다/m;
  for (const args of [['loads', 'list', '--json'], ['load', '--base', 'x'], ['query', '-e', 'ASK {}'], ['infer'], ['explain', '<urn:a>', '<urn:b>', '<urn:c>'], ['cq', 'run'], ['mcp', 'rows', 'status']]) {
    const [up, own] = [run(other, ...args), run(fresh, ...args)];
    assert.match(up.stderr, said, args.join(' '));
    assert.doesNotMatch(up.stdout + own.stdout + own.stderr, /프로젝트 폴더: /, args.join(' '));
  }
  for (const args of [['status'], ['push', '--dry-run'], ['unlink']]) assert.match(run(other, ...args).stderr, /Using the link of a parent folder: .*project\.json/, args.join(' '));
});
