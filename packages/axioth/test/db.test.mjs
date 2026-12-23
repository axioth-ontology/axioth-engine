// axioth db에서 데이터베이스 없이 확인할 수 있는 것: 연결 저장과 고르기, 주소 읽기, CHECK 읽기, 잘못 쓴 명령.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkName, defaultSsl, describe, fromUrl, loadConnections, removeConnection, resolveConnection, saveConnection, scrub } from '../src/db/connections.mjs';
import { checkValues } from '../src/db/schema.mjs';
import { readerRoleSql } from '../src/db/session.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const SECRET = 'p@ss/word:with#marks';

function configDir(t) {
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
  assert.throws(() => fromUrl(`mysql://u:${SECRET}@h/d`), (e) => !e.message.includes(SECRET));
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
  const run = (args, env = {}) => spawnSync(process.execPath, [bin, 'db', ...args], { cwd: dir, encoding: 'utf8', input: '', env: { PATH: process.env.PATH, HOME: dir, AXIOTH_CONFIG_DIR: join(dir, 'cfg'), ...env } });
  const help = run(['--help']);
  assert.equal(help.status, 0);
  for (const word of ['db add', 'db test', 'db schema', 'db sample', '--mask', 'PGPASSWORD', 'AXIOTH_PG_URL']) assert.ok(help.stdout.includes(word), word);
  assert.equal(run([]).status, 1);
  const cases = [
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
