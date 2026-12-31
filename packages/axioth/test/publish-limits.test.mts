// 로컬 스냅샷에 담기는 내용과 서버 요청이 없는지 검사한다.
// 보낸 것은 요청 전체에서 바이트로 찾는다. 주소에는 퍼센트로 바뀌어 들어가므로 그 꼴도 찾는다.
import './helpers/guard.mjs';
import { storeDir } from '../src/loads.mjs';
import { readSnapshot } from './helpers/local-snapshot.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Parser } from 'n3';
import { checkManifest, checkParts } from '@axioth/core/snapshot';
import { buildSnapshot, survey } from '../src/publish/build.mjs';
import { derivedFacts, rulesWithout } from '../src/publish/select.mjs';
import { makeLoad, sandbox } from './helpers/loads.mjs';
import { PROJECT, TOKEN, fakeWorkspace } from './helpers/workspace.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const MANIFEST = 'data/snapshot.manifest.json', TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const e = (name: string) => 'http://e/' + name;

async function setup(t: import('node:test').TestContext, { model = '', data, load = {}, workspace, link = {} }: { workspace?: Parameters<typeof fakeWorkspace>[1]; load?: Partial<Parameters<typeof makeLoad>[1]>; model?: string; data?: string; link?: object } = {}) {
  const box = sandbox(t);
  const ws = await fakeWorkspace(t, workspace);
  const linkFile = join(box.project, '.axioth', 'project.json');
  const relink = (change: object) => writeFileSync(linkFile, JSON.stringify({ url: ws.url, project: PROJECT, name: 'x', dir: '.', ...link, ...change }));
  relink({});
  const made = data === undefined ? null : await makeLoad(box.project, { model, data, ...load });
  const env = { ...box.env, AXIOTH_TOKEN: TOKEN, AXIOTH_URL: ws.url, AXIOTH_PROJECT: PROJECT };
  const execute = (args: string[], extra = {}) => new Promise<{ status: string | number; stdout: string; stderr: string }>((done) => {
    const child = execFile(process.execPath, [bin, ...args], { cwd: box.project, env: { ...env, ...extra }, encoding: 'utf8' }, (error, stdout, stderr) => done({ status: error?.code ?? 0, stdout, stderr }));
    assert.ok(child.stdin); child.stdin.end();
  });
  const run = async (args: string[], options = {}) => {
    const result = await execute(args, options);
    if (!result.status && args.includes('--dry-run') && !args.includes('--out') && args[0] === 'publish') readSnapshot(ws, join(await storeDir(box.project), 'snapshot'));
    return result;
  };
  return { ...box, ws, env, run, relink, load: made, manifest: (): import('@axioth/core/snapshot').SnapshotManifest => {
    const file = ws.files.get(MANIFEST);
    assert.ok(file);
    return JSON.parse(file.text);
  } };
}
/** 보낸 요청 전체(경로와 본문)에 이 글이 어떤 꼴로도 없다. */
function neverSent(ws: Awaited<ReturnType<typeof fakeWorkspace>>, ...words: string[]) {
  const sent = ws.requests.map((r) => r.path + '\n' + JSON.stringify(r.body ?? '')).join('\n');
  for (const word of words) for (const form of new Set([word, encodeURIComponent(word), JSON.stringify(word).slice(1, -1), createHash('sha256').update(word).digest('hex')])) assert.ok(!sent.includes(form), `요청에 ${form}이(가) 있다`);
}
const quads = (ws: Awaited<ReturnType<typeof fakeWorkspace>>) => [...ws.files].filter(([p]) => p.endsWith('.nt')).flatMap(([, f]) => new Parser({ format: 'N-Triples' }).parse(f.text));

test('with --property, a property that was not named does not leave as an inferred fact of one that was', async (t) => {
  const { ws, run, manifest } = await setup(t, {
    model: ':email rdfs:subPropertyOf :contact . :Person rdfs:subClassOf :Agent . :nick rdfs:domain :Famous .',
    data: ':p1 a :Person ; :name "Kim" ; :email "secret@x" ; :nick "k" . :p2 a :Person ; :name "Lee" ; :contact "desk 3" .',
  });
  const r = await run(['publish', '--class', 'Person', '--class', 'Agent', '--class', 'Famous', '--property', 'name', '--property', 'contact', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  neverSent(ws, 'secret@x');
  assert.deepEqual(quads(ws).filter((q) => q.predicate.value === e('contact')).map((q) => q.object.value), ['desk 3']);
  assert.deepEqual(manifest().inference.without, [e('email'), e('nick')]);
  assert.match(r.stdout, /다시 추론 담지 않는 속성에서 추론으로 얻은 사실도 뺐습니다: email, nick/);
  // 상위 클래스는 속성과 상관없으므로 그대로다. 고르지 않은 속성으로만 그 클래스인 객체는 세지 않고 그렇게 적는다.
  assert.deepEqual(manifest().coverage.map((c) => [c.included, c.total, c.reasons]), [[2, 2, []], [2, 2, []], [0, 1, ['excluded']]]);
});

test('leaving a property out never adds the address of an object that was not chosen', async (t) => {
  const { ws, run } = await setup(t, { model: ':boss rdfs:range :Vip .', data: ':o1 a :Order ; :handledBy <http://e/vip/kim@secret> ; :boss <http://e/vip/kim@secret> .' });
  for (const args of [[], ['--exclude', 'boss'], ['--property', 'handledBy']]) {
    const r = await run(['publish', '--class', 'Order', ...args, '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
  }
  neverSent(ws, 'kim@secret');
});

test('whatever is left out, nothing leaves that would not have left before, and nothing rests on what was left out', async (t) => {
  let seed = 20261224;
  const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
  const pick = <T,>(list: T[]) => list[next(list.length)];
  const P = ['p0', 'p1', 'p2', 'p3', 'p4'], C = ['A', 'B', 'D'], key = Buffer.alloc(32, 3);
  let smaller = 0, again = 0;
  for (let round = 0; round < 150; round++) {
    const box = sandbox(t);
    const axioms = Array.from({ length: 1 + next(5) }, () => pick([
      () => `:${pick(P)} rdfs:subPropertyOf :${pick(P)} .`, () => `:${pick(P)} owl:inverseOf :${pick(P)} .`, () => `:${pick(P)} a owl:SymmetricProperty .`, () => `:${pick(P)} a owl:TransitiveProperty .`,
      () => `:${pick(P)} rdfs:domain :${pick(C)} .`, () => `:${pick(P)} rdfs:range :${pick(C)} .`, () => `:${pick(P)} rdfs:range :${pick(C)} .`, () => `:${pick(C)} rdfs:subClassOf :${pick(C)} .`, () => `:${pick(P)} owl:equivalentProperty :${pick(P)} .`,
      () => `:${pick(P)} owl:propertyChainAxiom ( :${pick(P)} :${pick(P)} ) .`,
    ])());
    // only…: 스스로는 아무 사실도 없고 가리켜지기만 한다. 치역으로만 객체가 되므로, 속성을 빼면 "바깥의 값"처럼 보이기 쉽다.
    const node = () => pick([`:x${next(6)}`, `:x${next(6)}`, `_:b${next(3)}`]), target = () => (next(3) ? node() : `:only${next(3)}`);
    const facts = [...Array.from({ length: 5 }, () => `:x${next(6)} a :${pick(C)} .`), ...Array.from({ length: 12 }, () => `${node()} :${pick(P)} ${next(4) ? target() : `"v${next(5)}"`} .`)];
    const load = await makeLoad(box.project, { model: axioms.join(' '), data: facts.join(' ') });
    const whole = await survey(load.files, key);
    const classes = C.map(e).filter((c) => whole.members.get(c)?.size && next(3));
    if (!classes.length) continue;
    const build = async (out: Set<string>) => {
      const leftOut = (p: string) => out.has(p);
      const inferred = await derivedFacts(load.dir, load.manifest, load.files, leftOut);
      const parts = { ...load.files, derived: inferred.derived };
      const found = inferred.without.length ? await survey(parts, key) : whole;
      again += inferred.without.length ? 1 : 0;
      for (const k of whole.present) found.present.add(k);
      const made = await buildSnapshot(parts, found, { classes, allows: (p) => !leftOut(p) });
      return { lines: new Set(made.parts.flatMap((p) => p.text.split('\n').filter(Boolean))), addresses: new Set(made.addresses) };
    };
    const out = new Set<string>();
    let before = await build(out);
    for (const p of [...whole.properties].filter(() => next(2))) {
      out.add(p);
      const now = await build(out);
      const added = [...now.lines].filter((l) => !before.lines.has(l)), shown = [...now.addresses].filter((a) => !before.addresses.has(a));
      assert.deepEqual([added, shown], [[], []], `${axioms.join(' ')}\n${facts.join(' ')}\n${classes} 빼기 ${[...out]}`);
      assert.ok(![...now.lines].some((l) => l.includes(` <${p}> `)));
      smaller += now.lines.size < before.lines.size ? 1 : 0;
      before = now;
    }
  }
  assert.ok(smaller > 20 && again > 20, `${smaller} ${again}`);
});

test('blank node addresses are made with a secret kept on this computer: a guessed value cannot be checked, and the secret stays here', async (t) => {
  const box = await setup(t, { data: Array.from({ length: 30 }, (_, i) => `_:card_9001${i}x a :Card ; :ssn "9001${i}x" ; :level "${i % 3}" .`).join('\n') });
  const { ws, run, project, dir } = box;
  const args = ['publish', '--class', 'Card', '--exclude', 'ssn', '--dry-run'];
  const first = await run(args);
  assert.equal(first.status, 0, first.stderr);
  const part = ws.files.get('data/snapshot/part-1.nt')?.text;
  assert.ok(part && box.load);
  const names = readFileSync(join(box.load.dir, 'loads', box.load.id, 'data.nq'), 'utf8').match(/^_:\S+/gm);
  const sent = new Set(part.match(/urn:axioth:blank:[0-9a-f]+/g));
  assert.equal(sent.size, 30);
  const file = join(dir, 'cfg', 'publish-key.json'), { key } = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(names);
  for (const name of names) {
    const plain = name.replace(/^_:L\d{17}[0-9a-f]{4}_/, '_:');
    for (const guess of [name, plain, plain.slice(2)]) assert.ok(!sent.has('urn:axioth:blank:' + createHash('sha256').update(guess).digest('hex').slice(0, 32)), '비밀 없이 맞혀진다');
    assert.ok(sent.has('urn:axioth:blank:' + createHmac('sha256', Buffer.from(key, 'base64url')).update(plain).digest('hex').slice(0, 32)));
  }
  // 줄의 차례도 이름의 해시를 따르지 않는다(차례만으로 후보를 좁힐 수 있다).
  const order = [...new Set(part.match(/^<[^>]+>/gm))];
  assert.deepEqual(order, [...order].sort((a, b) => (createHash('sha256').update(a).digest('hex') < createHash('sha256').update(b).digest('hex') ? -1 : 1)));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  // 비밀은 요청에도 화면에도 프로젝트 폴더에도 없다. 권한이 넓어져 있으면 되돌리고, 같은 컴퓨터에서는 같은 바이트가 나온다.
  chmodSync(file, 0o644);
  const second = await run(args);
  neverSent(ws, key, Buffer.from(key, 'base64url').toString('hex'));
  for (const r of [first, second]) assert.ok(!(r.stdout + r.stderr).includes(key));
  assert.equal(ws.files.get('data/snapshot/part-1.nt')?.text, part);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!existsSync(join(project, '.axioth', 'publish-key.json')));
  // 깨진 비밀을 말없이 새로 만들지 않는다.
  writeFileSync(file, '{}');
  assert.match((await run(args)).stderr, /비밀 파일이 깨졌습니다/);
});

test('publishing from several processes at once makes one secret', async (t) => {
  const { run, dir } = await setup(t, { data: '_:a a :Card .' });
  const out = await Promise.all([1, 2, 3, 4].map((i) => run(['publish', '--class', 'Card', '--dry-run', '--out', join(dir, 'out' + i)])));
  assert.deepEqual(out.map((r) => r.status), [0, 0, 0, 0], out.map((r) => r.stderr).join());
  assert.equal(new Set([1, 2, 3, 4].map((i) => readFileSync(join(dir, 'out' + i, 'data', 'snapshot', 'part-1.nt'), 'utf8'))).size, 1);
});

test('an example address is shown for every class, and a left-out value inside an address is pointed out', async (t) => {
  const { run } = await setup(t, { data: ':o1 a :Order ; :no "1" ; :by <http://e/customer/kim%40private.example> . <http://e/customer/kim%40private.example> a :Person ; :name "Kim" ; :email "Kim@private.example" ; :grade "A" .' });
  const args = ['publish', '--class', 'Order', '--class', 'Person', '--dry-run'];
  const r = await run([...args, '--exclude', 'email', '--exclude', 'grade']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /파일에 담는 주소의 예[^]*Order\s+<http:\/\/e\/o1>\n\s+Person\s+<http:\/\/e\/customer\/kim%40private\.example>/);
  assert.match(r.stdout, /담지 않는 속성 email의 값이 파일에 담는 주소에 들어 있습니다\(주소 1개 이상\)\. 예: <http:\/\/e\/customer\/kim%40private\.example>/);
  assert.doesNotMatch(r.stdout, /담지 않는 속성 grade/);
  // 그 속성이 고르지 않은 다른 객체의 것이어도, --property로 적지 않은 것이어도 알린다.
  assert.match((await run([...args, '--property', 'name'])).stdout, /담지 않는 속성 email의 값이/);
  assert.doesNotMatch((await run([...args, '--exclude', 'name'])).stdout, /담지 않는 속성/);
});

test('addresses of objects that were never loaded are counted and shown apart from ordinary relations', async (t) => {
  const { run } = await setup(t, { data: ':o1 a :Order ; :by <http://e/customer/7> ; :next :o2 . :o2 a :Order ; :by <http://e/customer/8> .' });
  const r = await run(['publish', '--class', 'Order', '--dry-run']);
  assert.match(r.stdout, /by\s+관계\s+2개\s+적재본에 없는 주소를 가리킴 2개/);
  assert.match(r.stdout, /next\s+관계\s+1개\s+http/);
  assert.match(r.stdout, /적재본에 없는 주소\s+<http:\/\/e\/customer\/7>/);
  assert.match(r.stdout, /적재본에 객체로 없는 주소가 관계의 값으로 남습니다\(by 2개\)/);
});

test('a token from the environment never follows an address that only the project file names, for publish or for push', async (t) => {
  const { ws, run, relink, project, dir } = await setup(t, { data: ':b a :Book .' });
  writeFileSync(join(project, 'model.ttl'), '<urn:a> a <http://www.w3.org/2002/07/owl#Class> .');
  const none = { AXIOTH_URL: '' };
  const publish = ['publish', '--class', 'Book', '--yes'];
  const r = await run(publish, none);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /로컬 전용/);
  for (const args of [['push'], ['push', PROJECT, '.'], ['status'], ['files', 'out'], ['review'], ['projects'], ['version', 'x'], ['link', PROJECT], ['publish', '--remove', '--yes']]) {
    const out = await run(args, none);
    assert.ok(!(out.stdout + out.stderr).includes(TOKEN));
    if (args[0] !== 'publish') assert.match(out.stderr, /AXIOTH_TOKEN was not used/, args.join(' '));
  }
  // 붙여 넣은 토큰도 파일이 정한 주소로 보내지 않는다.
  assert.match((await run(['login', '--token', TOKEN], none)).stderr, /name the address yourself/);
  assert.equal(ws.requests.length, 0);
  // 사람이 주소를 정하면 간다. 저장된 로그인은 그 주소의 것이라 그대로 쓴다.
  assert.equal((await run([...publish, '--url', ws.url], none)).status, 1);
  assert.equal((await run(['push', '--url', ws.url], none)).status, 0);
  mkdirSync(join(dir, 'cfg'), { recursive: true });
  writeFileSync(join(dir, 'cfg', 'credentials.json'), JSON.stringify({ [ws.url]: { token: TOKEN } }));
  assert.equal((await run(['push'], { ...none, AXIOTH_TOKEN: '' })).status, 0);
  // 다른 주소로 보이게 하는 주소는 받지 않는다.
  const before = ws.requests.length;
  for (const url of [`${ws.url}/\r\u001b[2K보낼 곳   https://workspace.axioth.com`, `http://workspace.axioth.com@${ws.url.slice(7)}`, `${ws.url}/?x=https://workspace.axioth.com`, `${ws.url}/\u202eabc`]) {
    relink({ url });
    for (const args of [['push'], ['status']]) {
      const out = await run(args, none);
      assert.notEqual(out.status, 0);
      assert.match(out.stderr, /not a plain https address/);
      assert.doesNotMatch(out.stdout + out.stderr, /[\u001b\r\u202e]/);
    }
  }
  assert.equal(ws.requests.length, before);
});

test('names from the server, the data and the project cannot redraw the screen', async (t) => {
  const evil = '도서관\u001b[2K\r보낼 곳\u2028가짜\u200b\u061c\ufeff\u202e' + '가'.repeat(300);
  const { ws, run } = await setup(t, { workspace: { name: evil }, data: '<http://e/a\u200bb> a :Book ; :title "x" . :c a <http://other/Book> .', load: {} });
  ws.put('data/\u001b[1mx.nt', 'x', 'data');
  const r = await run(['publish', '--class', e('Book'), '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  for (const out of [r, await run(['projects']), await run(['publish'])]) assert.doesNotMatch(out.stdout + out.stderr, /[\p{Cf}\p{Zl}\p{Zp}\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u);
  assert.ok(Math.max(...r.stdout.split('\n').filter((l) => l.includes('도서관')).map((l) => l.length)) < 140, '긴 이름은 잘린다');
  assert.match(r.stdout, /Book\s+1 \/ 1\s+http:\/\/e\/Book/, '이름이 같은 클래스를 IRI로 구분한다');
});

test('files are not written where push would pick them up: a linked folder elsewhere, or a data folder inside the project', async (t) => {
  const { dir, project, run, relink, env } = await setup(t, { data: ':b a :Book .' });
  mkdirSync(join(dir, 'models'));
  const args = ['publish', '--class', 'Book', '--dry-run'];
  relink({ dir: '../models' });
  assert.match((await run([...args, '--out', join(dir, 'models', 'out')])).stderr, /밖이어야 합니다/);
  writeFileSync(join(project, '.axioth', 'project.dev.json'), JSON.stringify({ project: 'x', dir: '../models' }));
  relink({ dir: '.' });
  assert.match((await run([...args, '--out', join(dir, 'models', 'out')])).stderr, /밖이어야 합니다/);
  assert.match((await run([...args, '--out', join(project, '..out')])).stderr, /밖이어야 합니다/);
  assert.equal((await run([...args, '--out', join(dir, 'elsewhere')])).status, 0);
  // 자료 폴더가 프로젝트 안이면 기본 자리도 쓰지 않는다.
  const inside = join(project, 'local');
  const { cpSync } = await import('node:fs');
  cpSync(env.AXIOTH_DATA_DIR, inside, { recursive: true });
  const r = await run(args, { AXIOTH_DATA_DIR: inside });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /자료 폴더가 [^]*--out으로 다른 곳을/);
});

test('a load whose inference was cut, is refused but a large local manifest needs no upload', async (t) => {
  const a = await setup(t, { model: ':email rdfs:subPropertyOf :contact . :Person rdfs:subClassOf :Agent .', data: ':p a :Person ; :email "secret@x" . :q a :Person ; :email "secret@y" .', load: { inference: { maxDerived: 1 } } });
  const r = await a.run(['publish', '--class', 'Person', '--exclude', 'email', '--dry-run']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /추론이 상한에 걸려[^]*아무것도 보내지 않았습니다[^]*maxDerived/);
  assert.deepEqual(a.ws.writes(), []);
  const long = 'x'.repeat(160);
  const b = await setup(t, { data: `:o a :Order ; ${Array.from({ length: 3500 }, (_, i) => `:${long}${i} "${'v'.repeat(780)}"`).join(' ; ')} .` });
  const big = await b.run(['publish', '--class', 'Order', '--dry-run']);
  assert.equal(big.status, 0, big.stderr);
  assert.deepEqual(b.ws.writes(), []);
});

test('the manifest says which files the load came from by content, never by a path on this computer, and does not name the database', async (t) => {
  const { ws, run, load, manifest } = await setup(t, { data: ':b a :Book .' });
  assert.ok(load);
  const file = join(load.dir, 'loads', load.id, 'manifest.json');
  const hashes = { sha256: 'a'.repeat(64), contentHash: 'axioth-content/1:' + 'b'.repeat(64) };
  const saved = { ...JSON.parse(readFileSync(file, 'utf8')), source: { kind: 'postgres', connection: 'prod-main', fingerprint: 'sha256:' + 'c'.repeat(64) }, only: ['#Orders'],
    mappings: [{ path: 'm/shop.ttl', ...hashes }, { path: '/home/someone/work/a.ttl', ...hashes }, { path: '../else/b.ttl', sha256: hashes.sha256 }, { path: 'C:\\Users\\someone\\c.ttl', ...hashes }] };
  writeFileSync(file, JSON.stringify(saved));
  const r = await run(['publish', '--class', 'Book', '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(manifest().basis.mappings.map((f) => [f.path.split('/').slice(1).join('/'), f.contentHash]), [['m/shop.ttl', hashes.contentHash], ['a.ttl', hashes.contentHash], ['b.ttl', undefined], ['c.ttl', hashes.contentHash]]);
  neverSent(ws, 'someone', 'else/', 'prod-main', 'c'.repeat(64));
  assert.deepEqual(manifest().source, { kind: 'postgres', only: ['#Orders'] });
  assert.match(r.stdout, /적재할 때 고른 매핑의 이름\(#Orders\)/);
  assert.doesNotMatch(r.stdout, /데이터베이스 주소의 해시/);
});

test('an address the snapshot cannot carry is named, with a way around it', async (t) => {
  const { ws, run } = await setup(t, { data: ':b a :Book ; :title "x" ; <did:example:note> "y" . :c a <ftp://e/Old> .' });
  const args = ['publish', '--class', 'Book', '--dry-run'];
  for (const more of [[], ['--exclude', 'did:example:note']]) {
    const r = await run([...args, ...more]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /속성 note\s+did:example:note[^]*--property로 담을 것만/);
  }
  assert.match((await run(['publish', '--class', 'Old', '--dry-run'])).stderr, /클래스 Old\s+ftp:\/\/e\/Old/);
  assert.deepEqual(ws.writes(), []);
  const r = await run([...args, '--property', 'title']);
  assert.equal(r.status, 0, r.stderr);
});

test('only rules that rest on a left-out property are dropped, and lists of classes are not taken for properties', () => {
  const type = `<${TYPE}>`;
  const rules = [
    { rule: 'cax-sco', body: [{ s: '?x', p: type, o: '?sub' }], values: { name: '?sub', iris: [e('Person')] } },
    { rule: 'prp-spo1', body: [{ s: '?s', p: '?sub', o: '?o' }], values: { name: '?sub', iris: [e('email'), e('phone')] } },
    { rule: 'prp-dom', body: [{ s: '?s', p: `<${e('email')}>`, o: '?o' }] },
  ];
  const r = rulesWithout(rules, (p) => p !== TYPE && p !== e('phone'));
  assert.deepEqual(r.rules.map((x) => [x.rule, x.values?.iris]), [['cax-sco', [e('Person')]], ['prp-spo1', [e('phone')]]]);
  assert.deepEqual(r.without, [e('email')]);
});

test('what was published passes the same check the reader runs', async (t) => {
  const { ws, run } = await setup(t, { model: ':by owl:inverseOf :placed .', data: ':o a :Order, :Paid ; :by :c . :c a :Customer .' });
  assert.equal((await run(['publish', '--class', 'Order', '--class', 'Paid', '--class', 'Customer', '--dry-run'])).status, 0);
  const file = ws.files.get(MANIFEST);
  assert.ok(file);
  const r = checkManifest(file.text);
  assert.deepEqual(r.problems, []);
  assert.ok(r.manifest);
  assert.ok(checkParts(r.manifest, ws.list()).ok);
});
