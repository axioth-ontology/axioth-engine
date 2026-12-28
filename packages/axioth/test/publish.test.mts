// axioth publish: 데이터베이스 없이, 적재본 파일에서 시험용 Workspace까지. 진짜 PostgreSQL에서 시작하는 것은 publish.pg.test.mjs에 있다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Parser } from 'n3';
import { SNAPSHOT_LIMITS, checkManifest, checkParts } from '@axioth/core/snapshot';
import { storeDir } from '../src/loads.mjs';
import { buildSnapshot, survey as surveyWith } from '../src/publish/build.mjs';
import { sendSnapshot } from '../src/publish/send.mjs';
import { Workspace } from '../src/workspace/sdk.mjs';
import { makeLoad, sandbox } from './helpers/loads.mjs';
import { PROJECT, TOKEN, fakeWorkspace } from './helpers/workspace.mjs';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const e = (name: string) => 'http://e/' + name;
const MANIFEST = 'data/snapshot.manifest.json';

const MODEL = `:Person a owl:Class ; rdfs:subClassOf :Agent . :Agent a owl:Class . :Book a owl:Class . :Empty a owl:Class . :Reachable a owl:Class .
  :email rdfs:subPropertyOf :contact ; rdfs:domain :Reachable . :writtenBy owl:inverseOf :wrote .`;
const DATA = String.raw`:p1 a :Person ; :name "Kim \"따옴표\" \\ 한글 日本語 العربية 🎉\n둘째 줄\t탭" ; :email "secret@example.com" .
  :p2 a :Person ; :name "Lee"@en-GB ; :phone "010" ; :contact "desk 3" .
  :b1 a :Book ; :title "하나" ; :writtenBy :p1, :s1 ; :country <http://iso.example/KR> ; :at [ a :Shelf ; :code "hidden shelf" ] .
  :b2 a :Book ; :title "둘" ; :writtenBy :p2 ; :price 12.50 . :s1 a :Secret ; :name "hidden person" .`;

/** 연결된 프로젝트 폴더, 적재본, 시험용 Workspace. */
async function setup(t: import('node:test').TestContext, { workspace, load = {} }: { workspace?: Parameters<typeof fakeWorkspace>[1]; load?: Partial<Parameters<typeof makeLoad>[1]> } = {}) {
  const box = sandbox(t);
  const ws = await fakeWorkspace(t, workspace);
  writeFileSync(join(box.project, '.axioth', 'project.json'), JSON.stringify({ url: ws.url, project: PROJECT, name: 'x', dir: '.' }));
  const made = await makeLoad(box.project, { model: MODEL, data: DATA, ...load });
  // 토큰은 사람이 정한 주소에만 가고, --yes에는 받을 프로젝트를 적어야 한다. 그것을 시험하는 곳에서는 이 둘을 뺀다.
  const env = { ...box.env, AXIOTH_TOKEN: TOKEN, AXIOTH_URL: ws.url, AXIOTH_PROJECT: PROJECT };
  const run = (args: string[], { cwd = box.project, extra = {} } = {}) => new Promise<{ status: string | number; stdout: string; stderr: string }>((done) => {
    execFile(process.execPath, [bin, ...args], { cwd, env: { ...env, ...extra }, encoding: 'utf8' }, (error, stdout, stderr) => done({ status: error?.code ?? 0, stdout, stderr }));
  });
  return { ...box, ws, load: made, env, run, manifest: (): import('@axioth/core/snapshot').SnapshotManifest => {
    const file = ws.files.get(MANIFEST);
    assert.ok(file);
    return JSON.parse(file.text);
  } };
}
const quads = (ws: Awaited<ReturnType<typeof fakeWorkspace>>) => [...ws.files].filter(([p]) => p.endsWith('.nt')).flatMap(([, f]) => new Parser({ format: 'N-Triples' }).parse(f.text));
const KEY = Buffer.alloc(32, 7);
const survey = (files: Parameters<typeof surveyWith>[0]) => surveyWith(files, KEY);
const everything = (ws: Awaited<ReturnType<typeof fakeWorkspace>>) => ws.requests.map((r) => JSON.stringify(r.body ?? '')).join('\n');

test('nothing is made or sent until classes are named, and a name that fits nothing stops everything', async (t) => {
  const { ws, run } = await setup(t);
  const none = await run(['publish', '--yes']);
  assert.equal(none.status, 1);
  assert.match(none.stdout, /고르지 않아 아무것도 만들거나 보내지 않았습니다/);
  assert.match(none.stdout, /Agent\s+2건[^]*Book\s+2건[^]*Empty\s+0건/);
  for (const [args, message] of [
    [['--class', 'Boook'], /클래스 "Boook"가 없습니다/], [['--class', 'Book', '--exclude', 'emial'], /속성 "emial"가 없습니다/], [['--class', 'Book', '--property', 'nope'], /속성 "nope"가 없습니다/],
    [['--class', 'Empty'], /담을 객체가 없습니다\(Empty 0건\)/], [['--class', 'Book', '--budget', '4'], /--budget은/], [['--class', 'Book', '--out', '/tmp/x'], /--dry-run과 함께/],
  ] as const) {
    const r = await run(['publish', '--yes', ...args]);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, message);
  }
  assert.deepEqual(ws.writes(), []);
});

test('without a terminal nothing is sent unless --yes says so, whatever is piped in', async (t) => {
  const { ws, env, project } = await setup(t);
  const r = await new Promise<{ status: string | number; stdout: string; stderr: string }>((done) => { const c = execFile(process.execPath, [bin, 'publish', '--class', 'Book'], { cwd: project, env }, (error, stdout, stderr) => done({ status: error?.code ?? 0, stdout, stderr })); assert.ok(c.stdin); c.stdin.end('yes\n'); });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /터미널이 아니어서 물을 수 없습니다[^]*아무것도 보내지 않았습니다/);
  assert.equal(ws.requests.length, 0);
});

test('in a terminal it shows what leaves and sends only after "yes"', { skip: process.platform !== 'linux' && 'script(1)로 터미널을 만든다' }, async (t) => {
  const { ws, env, project } = await setup(t);
  const type = (answer: string) => new Promise<{ status: string | number; stdout: string }>((done) => {
    let asked = false;
    const c = execFile('script', ['-qec', `'${process.execPath}' '${bin}' publish --class Book --class Person --exclude email`, '/dev/null'], { cwd: project, env, encoding: 'utf8' }, (error, stdout) => done({ status: error?.code ?? 0, stdout }));
    assert.ok(c.stdout && c.stdin);
    const input = c.stdin;
    c.stdout.on('data', (x) => { if (!asked && /입력하세요: $/.test(x)) { asked = true; input.write(answer + '\r'); } });
  });
  for (const answer of ['', 'no', 'y']) {
    const r = await type(answer);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /보내지 않았습니다\./);
  }
  assert.deepEqual(ws.writes(), []);
  const r = await type('yes');
  assert.equal(r.status, 0, r.stdout);
  for (const shown of [`${ws.url}/projects/${PROJECT}`, /"도서관" 프로젝트/, /전체\s+Book\s+2 \/ 2/, /writtenBy\s+관계\s+2개\s+끊긴 관계 1개는 뺌/, /뺀 속성\s+email/, /크기\s+\d/, /지난 버전에 남습니다/]) assert.ok(typeof shown === 'string' ? r.stdout.includes(shown) : shown.test(r.stdout), String(shown));
  assert.ok(ws.files.has(MANIFEST));
});

test('the parts hold the chosen objects and nothing about the others, and every character survives', async (t) => {
  const { ws, run, manifest } = await setup(t);
  const r = await run(['publish', '--class', 'Book', '--class', 'Person', '--yes']);
  assert.equal(r.status, 0, r.stderr);
  const facts = quads(ws), has = (s: string, p: string, o: string) => facts.some((q) => q.subject.value === e(s) && q.predicate.value === (p === 'a' ? TYPE : e(p)) && q.object.value === o);
  assert.ok(has('p1', 'name', 'Kim "따옴표" \\ 한글 日本語 العربية 🎉\n둘째 줄\t탭'));
  const name = facts.find((q) => q.subject.value === e('p2') && q.predicate.value === e('name'))?.object;
  assert.ok(name?.termType === 'Literal');
  assert.equal(name.language.toLowerCase(), 'en-gb');
  const price = facts.find((q) => q.predicate.value === e('price'))?.object;
  assert.ok(price?.termType === 'Literal');
  assert.equal(price.datatype.value, 'http://www.w3.org/2001/XMLSchema#decimal');
  assert.ok(has('b1', 'country', 'http://iso.example/KR'), '객체가 아닌 주소는 값이다');
  assert.ok(has('p1', 'wrote', e('b1')) && has('p1', 'contact', 'secret@example.com'), '추론으로 얻은 사실');
  // 고르지 않은 객체(Secret, Shelf)는 값도 주소도, 고르지 않은 상위 클래스의 타입도 나가지 않는다.
  for (const word of ['hidden', e('s1'), e('Agent'), e('Reachable'), 'Shelf"', '_:']) assert.ok(!everything(ws).includes(word), word);
  const m = manifest();
  assert.deepEqual(checkManifest(m).problems, []);
  assert.ok(checkParts(m, ws.list()).ok);
  assert.deepEqual(m.coverage.map((c) => [c.class, c.included, c.total, c.complete]), [[e('Book'), 2, 2, true], [e('Person'), 2, 2, true]]);
  assert.deepEqual(m.properties.find((p) => p.property === e('writtenBy')), { property: e('writtenBy'), triples: 2, dropped: 1 });
  assert.deepEqual(m.properties.find((p) => p.property === e('at')), { property: e('at'), triples: 0, dropped: 1 });
  // 파생 사실은 derived.nt에만 있고, 원본 조각에는 없다.
  const derived = ws.files.get('data/snapshot/derived.nt');
  assert.ok(derived);
  assert.match(derived.text, /wrote/);
  assert.ok(![...ws.files].some(([p, f]) => p.includes('part-') && /wrote>/.test(f.text)));
  assert.deepEqual(m.parts.map((p) => ws.files.get(p.path)?.kind), ['data', 'data', 'data']);
  const note = ws.versions[0].note;
  assert.ok(note);
  assert.match(note, new RegExp(m.loadId));
  // 접속 정보, 컴퓨터 이름, 폴더 이름은 싣지 않는다.
  assert.ok(m.publisher);
  assert.deepEqual(Object.keys(m.publisher), ['client']);
});

test('a class reached only by inference is counted with its type, also under a selected superclass', async (t) => {
  const { ws, run, manifest } = await setup(t);
  assert.equal((await run(['publish', '--class', 'Agent', '--class', 'Reachable', '--yes'])).status, 0);
  assert.deepEqual(manifest().coverage.map((c) => [c.included, c.total]), [[2, 2], [1, 1]]);
  const typed = new Set(quads(ws).filter((q) => q.predicate.value === TYPE && q.object.value === e('Agent')).map((q) => q.subject.value));
  assert.deepEqual([...typed].sort(), [e('p1'), e('p2')]);
});

test('an excluded property does not come back under another name through inference', async (t) => {
  const { ws, run, manifest } = await setup(t);
  const r = await run(['publish', '--class', 'Person', '--class', 'Reachable', '--class', 'Book', '--exclude', 'email', '--allow-unlabelled', '--yes']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!everything(ws).includes('secret@'));
  const m = manifest();
  // 상위 속성에 원래 적힌 값은 남는다. 이메일이 있어서 Reachable이던 객체는 세지 않고, 전체가 아니라고 적는다.
  assert.ok(quads(ws).some((q) => q.predicate.value === e('contact') && q.object.value === 'desk 3'));
  assert.deepEqual(m.coverage[1], { class: e('Reachable'), total: 1, included: 0, complete: false, reasons: ['excluded'] });
  assert.deepEqual([m.excludedProperties, m.inference.without], [[e('email')], [e('email')]]);
  assert.ok(quads(ws).some((q) => q.predicate.value === e('wrote')), '상관없는 추론은 그대로다');
  // 적은 속성만 담기.
  const few = await run(['publish', '--class', 'Person', '--property', 'phone', '--yes']);
  assert.equal(few.status, 0, few.stderr);
  assert.deepEqual([...new Set(quads(ws).map((q) => q.predicate.value))].sort(), [e('phone'), TYPE].sort());
  assert.ok(!ws.files.has('data/snapshot/part-2.nt'), '줄어든 조각은 남지 않는다');
  assert.ok(!ws.files.has('data/snapshot/derived.nt'));
});

test('with inference off there is no derived part and the manifest says so', async (t) => {
  const { ws, run, manifest } = await setup(t, { load: { profile: 'none' } });
  assert.equal((await run(['publish', '--class', 'Person', '--yes'])).status, 0);
  assert.deepEqual(manifest().inference, { profile: 'none', ruleSetHash: null, capped: false });
  assert.deepEqual([manifest().derived, ws.files.has('data/snapshot/derived.nt')], [{ total: 0, included: 0, complete: true }, false]);
});

test('a sample load and capped inference never count as whole', async (t) => {
  const a = await setup(t, { load: { sample: true } });
  const r = await a.run(['publish', '--class', 'Book', '--yes']);
  assert.match(r.stdout, /일부\s+Book\s+2 \/ 2\s+http:\/\/e\/Book\s+적재본이 테이블마다 앞의 1행만 읽음/);
  assert.deepEqual([a.manifest().coverage[0].complete, a.manifest().coverage[0].reasons, a.manifest().source.limitRows], [false, ['limitRows'], 1]);
  const b = await setup(t, { load: { inference: { maxDerived: 1 } } });
  assert.equal((await b.run(['publish', '--class', 'Book', '--yes'])).status, 0);
  assert.deepEqual([b.manifest().coverage[0].reasons, b.manifest().inference.capped], [['inferenceCapped'], true]);
});

test('a dry run writes the files outside the project and never touches the network', async (t) => {
  const { dir, project, ws, run } = await setup(t);
  const out = join(dir, 'out');
  mkdirSync(join(out, 'data', 'snapshot'), { recursive: true });
  writeFileSync(join(out, 'data', 'snapshot', 'part-7.nt'), 'old');
  writeFileSync(join(out, 'data', 'snapshot', 'mine.txt'), 'keep');
  const r = await run(['publish', '--class', 'Book', '--dry-run', '--out', out], { extra: { AXIOTH_TOKEN: '' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /보내지 않습니다\(--dry-run\)/);
  assert.deepEqual(readdirSync(join(out, 'data', 'snapshot')).sort(), ['mine.txt', 'part-1.nt']);
  assert.deepEqual(checkManifest(readFileSync(join(out, MANIFEST), 'utf8')).problems, []);
  assert.equal(statSync(join(out, MANIFEST)).mode & 0o777, 0o600);
  assert.equal((await run(['publish', '--class', 'Book', '--dry-run'])).status, 0);
  assert.ok(existsSync(join(await storeDir(project), 'snapshot', MANIFEST)));
  for (const inside of ['.', 'data', join(project, 'a', 'b')]) assert.match((await run(['publish', '--class', 'Book', '--dry-run', '--out', inside])).stderr, /밖이어야 합니다/);
  assert.equal(ws.requests.length, 0);
});

test('a project that follows a repository, a missing sign-in and a missing link are told apart before anything is sent', async (t) => {
  const { ws, run, project } = await setup(t, { workspace: { connection: 'repo' } });
  const args = ['publish', '--class', 'Book', '--yes'];
  assert.match((await run(args)).stderr, /저장소\(Git\)를 따라가므로[^]*아무것도 보내지 않았습니다[^]*axioth link/);
  assert.match((await run(args, { extra: { AXIOTH_TOKEN: '' } })).stderr, /로그인하지 않았습니다/);
  assert.match((await run(args, { extra: { AXIOTH_TOKEN: 'axw_' + 'b'.repeat(64) } })).stderr, /로그인이 통하지 않습니다/);
  assert.match((await run([...args, '--url', 'http://workspace.example'])).stderr, /암호화하지 않는 주소/);
  writeFileSync(join(project, '.axioth', 'project.json'), '{}');
  assert.match((await run(['publish', '--class', 'Book', '--remove', '--yes'].filter((x) => x !== '--class' && x !== 'Book'), { extra: { AXIOTH_PROJECT: '' } })).stderr, /--project <id>/);
  assert.deepEqual(ws.writes(), []);
});

test('a Workspace that cannot show the coverage gets whole classes only, unless allowed', async (t) => {
  const { ws, run } = await setup(t, { workspace: { snapshotKind: false }, load: { sample: true } });
  const refused = await run(['publish', '--class', 'Book', '--yes']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /전체처럼 보일 수 있습니다\. 자료는 보내지 않았습니다/);
  assert.ok(!everything(ws).includes('e/Book'), '확인용 빈 파일만 오갔다');
  assert.equal(ws.files.size, 0);
  assert.equal((await run(['publish', '--class', 'Book', '--yes', '--allow-unlabelled'])).status, 0);
  const whole = await setup(t, { workspace: { snapshotKind: false } });
  const sent = await whole.run(['publish', '--class', 'Book', '--yes']);
  assert.equal(sent.status, 0, sent.stderr);
  assert.match(sent.stdout, /아직 기준 시각과 범위를 화면에 표시하지 않습니다/);
});

const file = (path: string, text: string) => ({ path, text, sha256: '', kind: path.endsWith('.json') ? 'snapshot' : 'data' });
const withHash = async (files: ReturnType<typeof file>[]) => { const { createHash } = await import('node:crypto'); return files.map((f) => ({ ...f, sha256: createHash('sha256').update(f.text).digest('hex') })); };

test('a failed upload leaves the old snapshot, the new one or none, never a mixture', async (t) => {
  const old = [file('data/snapshot/part-1.nt', 'old 1'), file('data/snapshot/part-2.nt', 'old 2'), file('data/snapshot/part-3.nt', 'old 3'), file(MANIFEST, 'old m')];
  const next = await withHash([file('data/snapshot/part-1.nt', 'new 1'), file('data/snapshot/part-2.nt', 'new 2'), file(MANIFEST, 'new m')]);
  type Fail = NonNullable<Awaited<ReturnType<typeof fakeWorkspace>>['fail']>;
  const attempt = async (fail: Fail | null, options = {}) => {
    const ws = await fakeWorkspace(t);
    ws.put('model.ttl', 'mine', 'ontology');
    for (const f of old) ws.put(f.path, f.text, f.kind);
    ws.fail = fail;
    const r = await sendSnapshot(new Workspace({ token: TOKEN, url: ws.url }), PROJECT, next, { wait: 1, ...options });
    assert.equal(ws.files.get('model.ttl')?.text, 'mine');
    const state = [...ws.files].filter(([p]) => p !== 'model.ttl').map(([, f]) => f.text).sort().join();
    return { outcome: r.outcome, state, puts: ws.requests.filter((x) => x.method === 'PUT').length };
  };
  const OLD = 'old 1,old 2,old 3,old m', NEW = 'new 1,new 2,new m';
  const once = (how: ReturnType<Fail>): Fail => { let done = false; return (r) => (r.method === 'PUT' && !done ? ((done = true), how) : null); };
  const put = (how: ReturnType<Fail>): Fail => (r) => (r.method === 'PUT' && r.body?.files?.length ? how : null);
  assert.deepEqual(await attempt(null), { outcome: 'published', state: NEW, puts: 1 });
  // 서버가 받지 않음: 옛 것 그대로, 다시 보내지 않는다.
  assert.deepEqual(await attempt(put({ status: 400, error: 'tooLarge' })), { outcome: 'unchanged', state: OLD, puts: 1 });
  assert.deepEqual(await attempt(put('drop')), { outcome: 'unchanged', state: OLD, puts: 4 });
  // 어디에서 멈추든: 한 번이면 다시 보내 끝내고, 계속 멈추면 내린다.
  for (const drop of [false, true]) for (let after = 0; after <= 4; after++) {
    assert.deepEqual((await attempt(once({ after, drop }))).state, NEW, `한 번 ${after}`);
    const r = await attempt(put({ after, drop }));
    assert.deepEqual([r.outcome, r.state], after === 0 ? ['unchanged', OLD] : after === 4 ? ['published', NEW] : ['removed', ''], `계속 ${after}`);
  }
  // 섞인 뒤 연결이 아예 끊기면 확인하지 못했다고 말한다. 읽는 쪽은 해시로 안다.
  let gone = false;
  const lost = await attempt((r) => { if (gone) return 'drop'; if (r.method === 'PUT') { gone = true; return { after: 1, drop: true }; } return null; });
  assert.equal(lost.outcome, 'unknown');
});

test('publish reports what a failure left behind', async (t) => {
  const { ws, run } = await setup(t);
  assert.equal((await run(['publish', '--class', 'Book', '--yes'])).status, 0);
  ws.fail = (r) => (r.method === 'PUT' && r.body?.files?.some((f) => f.path === MANIFEST) ? { after: 1 } : null);
  const r = await run(['publish', '--class', 'Person', '--yes']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /발행하지 못했습니다[^]*올리다 만 스냅샷을 내렸습니다/);
  assert.equal(ws.files.size, 0);
});

test('push neither sends nor prunes the snapshot, and --remove takes it down alone', async (t) => {
  const { ws, run, project } = await setup(t);
  assert.equal((await run(['publish', '--class', 'Book', '--yes'])).status, 0);
  const before = JSON.stringify(ws.list().filter((f) => f.path.startsWith('data/')));
  mkdirSync(join(project, 'data', 'snapshot'), { recursive: true });
  writeFileSync(join(project, 'data', 'snapshot', 'part-9.nt'), '<urn:a> <urn:b> "leak" .\n');
  writeFileSync(join(project, 'model.ttl'), '<urn:a> <urn:b> <urn:c> .');
  ws.put('gone.ttl', 'x', 'ontology');
  const r = await run(['push', '--prune', '--as', '.', '--no-version']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /skipped: only axioth publish sends this path/);
  assert.equal(JSON.stringify(ws.list().filter((f) => f.path.startsWith('data/'))), before);
  assert.deepEqual([ws.files.has('gone.ttl'), ws.files.has('model.ttl')], [false, true]);
  assert.equal((await run(['publish', '--remove'])).status, 1);
  assert.ok(ws.files.has(MANIFEST), '묻지 못하면 내리지 않는다');
  assert.equal((await run(['publish', '--remove', '--yes'])).status, 0);
  assert.deepEqual([...ws.files.keys()], ['model.ttl']);
});

const BIG = (orders: number, customers: number) => Array.from({ length: customers }, (_, i) => `:c${i} a :Customer ; :name "고객 ${i}" .`).join('\n') + Array.from({ length: orders }, (_, i) => `:o${i} a :Order ; :by :c${i % customers} ; :memo "\\"\\\\ ${'가'.repeat(i % 40)}" .`).join('\n');

test('over budget it samples by a fixed rule, says how much is missing, and keeps relations together', async (t) => {
  const { load } = await setup(t, { load: { data: BIG(3000, 900), model: ':by owl:inverseOf :placed .' } });
  const found = await survey(load.files);
  const build = (options: { budget: number; classes?: string[] }) => buildSnapshot(load.files, found, { classes: [e('Order'), e('Customer')], allows: () => true, ...options });
  const a = await build({ budget: 120_000 }), b = await build({ budget: 120_000 });
  assert.deepEqual(a, b);
  const bytes = a.parts.reduce((n, p) => n + p.bytes, 0);
  assert.ok(bytes <= 120_000 && bytes > 118_000, String(bytes));
  const [orders, customers] = a.coverage;
  assert.ok(orders.included > 100 && orders.included < orders.total && customers.included > 100 && customers.included < customers.total);
  // 건수는 조각을 따로 읽어 센 것과 같다.
  const facts = a.parts.flatMap((p) => new Parser({ format: 'N-Triples' }).parse(p.text));
  for (const c of a.coverage) assert.equal(new Set(facts.filter((q) => q.predicate.value === TYPE && q.object.value === c.class).map((q) => q.subject.value)).size, c.included);
  // 주문은 고른 표본이고, 고객은 그 주문이 가리키는 것부터 담는다(고객을 따로 뽑았다면 열에 하나쯤만 이어진다). 남은 관계는 모두 담은 객체를 가리킨다.
  const by = a.properties.find((p) => p.property === e('by'));
  assert.ok(by);
  assert.equal(by.triples + by.dropped, orders.included);
  assert.ok(by.triples > orders.included * 0.8, `${by.triples} / ${orders.included}`);
  assert.equal(new Set(facts.filter((q) => q.predicate.value === e('by')).map((q) => q.object.value)).size, customers.included);
  const inside = new Set(facts.map((q) => q.subject.value));
  for (const q of facts) if (q.predicate.value === e('by') || q.predicate.value === e('placed')) assert.ok(inside.has(q.object.value));
  // 예산이 작아도 뽑히는 차례는 같다: 작은 예산의 주문은 큰 예산의 주문에 들어 있다.
  const small = await build({ classes: [e('Order')], budget: 20_000 }), large = await build({ classes: [e('Order')], budget: 40_000 });
  const names = (s: Awaited<ReturnType<typeof build>>) => new Set(s.parts[0].text.split('\n').map((l) => l.split(' ')[0]));
  assert.ok([...names(small)].every((x) => names(large).has(x)));
});

test('when only the asserted facts fit, every object stays and the cut in derived facts is recorded', async (t) => {
  const { load } = await setup(t, { load: { data: BIG(0, 400) + Array.from({ length: 400 }, (_, i) => `:c${i} :p "${'x'.repeat(50)}" .`).join('\n'), model: ':p rdfs:subPropertyOf :q, :r .' } });
  const found = await survey(load.files);
  const all = await buildSnapshot(load.files, found, { classes: [e('Customer')], allows: () => true });
  const raw = all.parts[0].bytes;
  const cut = await buildSnapshot(load.files, found, { classes: [e('Customer')], allows: () => true, budget: raw + 10_000 });
  assert.deepEqual([all.derived.complete, cut.derived.complete, cut.derived.total], [true, false, 800]);
  assert.deepEqual([cut.coverage[0].included, cut.parts[0].sha256], [400, all.parts[0].sha256]);
  assert.ok(cut.derived.included > 0 && cut.derived.included % 2 === 0, '객체 하나의 파생 사실은 통째로 담거나 뺀다');
});

test('the whole snapshot fits in one request even when every character needs escaping', async (t) => {
  const { load } = await setup(t, { load: { data: Array.from({ length: 1500 }, (_, i) => `:n${i} a :Note ; :text "${'\\"\\\\'.repeat(1200)}${i}" .`).join('\n'), model: '' } });
  const made = await buildSnapshot(load.files, await survey(load.files), { classes: [e('Note')], allows: () => true });
  assert.ok(made.coverage[0].included < 1500);
  assert.ok(Buffer.byteLength(JSON.stringify(made.parts.map((p) => ({ path: p.path, text: p.text })))) < 4 * 1024 * 1024 - 100_000);
});

test('a whole class keeps its inferred links to the sampled objects, and the budget is used up', async (t) => {
  const { load } = await setup(t, { load: { data: BIG(6000, 100), model: ':by owl:inverseOf :placed .' } });
  const made = await buildSnapshot(load.files, await survey(load.files), { classes: [e('Order'), e('Customer')], allows: () => true, budget: 200_000 });
  const [orders, customers] = made.coverage;
  assert.deepEqual([customers.included, orders.included < 6000, made.derived.complete], [100, true, true]);
  assert.deepEqual(made.properties.filter((p) => p.link).map((p) => p.triples), [orders.included, orders.included]);
  const bytes = made.parts.reduce((n, p) => n + p.bytes, 0);
  assert.ok(bytes <= 200_000 && bytes > 198_000, String(bytes));
});

test('many classes still make at most eight parts', async (t) => {
  const names = Array.from({ length: 12 }, (_, i) => `K${i}`);
  const { load } = await setup(t, { load: { data: names.map((k) => `:x${k} a :${k} ; :v "1" .`).join('\n'), model: ':v rdfs:subPropertyOf :w .' } });
  const made = await buildSnapshot(load.files, await survey(load.files), { classes: names.map(e), allows: () => true });
  assert.equal(made.parts.length, SNAPSHOT_LIMITS.parts);
  assert.ok(made.coverage.every((c) => c.included === 1 && c.total === 1));
});

test('neither the MCP server nor the local API can reach the code that publishes', async () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const seen = new Set<string>();
  const walk = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    for (const [, spec] of readFileSync(path, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) walk(join(path, '..', spec));
  };
  // commands/*.mjs는 cli.mjs에서 버전 함수를 가져오므로, 명령 표(이름을 쳐야 불리는 것)는 따라가지 않는다.
  seen.add(join(src, 'cli.mjs'));
  for (const start of ['mcp/tools.mjs', 'mcp/protocol.mjs', 'mcp/run-questions.mjs', 'commands/mcp.mjs', 'commands/serve.mjs', 'serve/app.mjs', 'serve/graph-worker.mjs']) walk(join(src, start));
  assert.ok(seen.size > 20);
  assert.deepEqual([...seen].filter((p) => /publish|workspace\//.test(p.slice(src.length))), []);
  // 빈 노드의 주소를 만드는 비밀의 파일도 모른다: 답으로 나갈 길이 없다.
  assert.deepEqual([...seen].filter((p) => p.startsWith(src) && p !== join(src, 'cli.mjs') && readFileSync(p, 'utf8').includes('publish-key')), []);
});
