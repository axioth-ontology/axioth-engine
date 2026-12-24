// axioth publish: 지금 쓰는 적재본에서 고른 클래스의 객체를 데이터 스냅샷으로 만들어 Workspace 프로젝트에 올린다.
// 데이터베이스에서 읽은 자료가 이 프로그램을 거쳐 컴퓨터 밖으로 나가는 유일한 명령이다(axioth mcp의 행 값은 에이전트가 가져가는 것이라 따로 켠다).
// 그래서 무엇이 어디로 나가는지 먼저 보이고, 사람이 답해야 보낸다. axioth serve와 axioth mcp는 이 코드를 부르지 않는다.
import { hash } from 'node:crypto';
import { chmod, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { SNAPSHOT_DIR, SNAPSHOT_FORMAT, SNAPSHOT_LIMITS, SNAPSHOT_MANIFEST, checkManifest, isSnapshotPath } from '@axioth/core/snapshot';
import { version } from '../cli.mjs';
import { modelPartsOf } from '../inference.mjs';
import { filesOf, readCurrent, readManifest, storeDir } from '../loads.mjs';
import { findRoot, modelFiles, readSettings, uploadPrefix } from '../project.mjs';
import { ask, tty } from '../prompt.mjs';
import { buildSnapshot, survey } from '../publish/build.mjs';
import { derivedFacts, resolveName, short } from '../publish/select.mjs';
import { readsManifest, sendSnapshot, takeDown } from '../publish/send.mjs';
import { resolveContext } from '../workspace/cli.mjs';
import { Workspace } from '../workspace/sdk.mjs';

const MB = 1_000_000;
export const HELP = `axioth publish --class <클래스> [옵션]

  지금 쓰는 적재본에서 고른 클래스의 객체를 데이터 스냅샷으로 만들어, 연결한 Workspace 프로젝트에 올린다.
  프로젝트를 볼 수 있는 사람은 모두 그 자료를 본다. 보내기 전에 보낼 곳, 건수, 나가는 속성, 크기를 보이고 묻는다.
  클래스를 고르지 않으면 고를 수 있는 클래스만 보이고 아무것도 보내지 않는다.

  --class <이름>       담을 클래스. 여러 번 쓸 수 있다. 끝 이름이나 IRI 전체
  --exclude <속성>     이 속성을 뺀다. 여러 번 쓸 수 있다. 그 속성에서 추론으로 얻은 사실도 함께 빠진다
  --property <속성>    적은 속성만 담는다. 여러 번 쓸 수 있다. 새 열이 생겨도 나가지 않으므로 자동 발행에 맞다
  --budget <MB>        자료의 크기 한도. 기본이자 최대 ${SNAPSHOT_LIMITS.bytes / MB}. 넘치면 객체를 골라 담고 얼마나 빠졌는지 보인다
  --dry-run            보내지 않고 파일만 만든다. 네트워크를 쓰지 않는다
  --out <폴더>         --dry-run이 파일을 쓸 곳(프로젝트 폴더 밖). 없으면 자료 폴더 안
  --yes                묻지 않고 보낸다. 터미널이 아닌 곳(CI)에서는 이것이 있어야 보낸다
  --allow-unlabelled   범위와 기준 시각을 표시하지 못하는 Workspace에도, 전체가 아닌 자료를 보낸다
  --no-version         발행한 뒤 프로젝트의 버전을 남기지 않는다
  --remove             프로젝트에 올린 스냅샷을 내린다(지난 버전에 남은 것은 지우지 못한다)
  --env <dev|prod>, --url <주소>   Workspace 명령과 같다

올라가는 파일은 ${SNAPSHOT_MANIFEST}과 ${SNAPSHOT_DIR} 아래의 N-Triples이고, 다시 발행하면 통째로 바뀐다.`;

const n = (v) => v.toLocaleString('en');
/** 자료나 서버에서 온 글을 화면에 낼 때: 확인 화면을 고쳐 보일 수 있는 제어 글자와 방향 글자를 뺀다. */
const safe = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?');
const size = (bytes) => (bytes >= MB ? `${(bytes / MB).toFixed(2)}MB` : `${(bytes / 1000).toFixed(1)}KB`);
const table = (rows) => { const wide = (s) => [...s].reduce((w, ch) => w + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]/.test(ch) ? 2 : 1), 0); const w = rows[0]?.map((_, i) => Math.max(...rows.map((r) => wide(r[i])))) ?? []; return rows.map((r) => '  ' + r.map((c, i) => c + ' '.repeat(w[i] - wide(c))).join('  ').trimEnd()); };
const REASON = {
  budget: () => '크기 한도로 골라 담음', excluded: () => '뺀 속성으로만 이 클래스인 객체는 빠짐',
  limitRows: (m) => `적재본이 테이블마다 앞의 ${n(m.limitRows)}행만 읽음`, only: () => '적재본이 매핑의 일부만 실행함', inferenceCapped: () => '적재본의 추론이 일부만 됨',
};

const SERVER = {
  unauthorized: '로그인이 통하지 않습니다. `axioth login`을 다시 하세요.', forbidden: '이 프로젝트에 쓸 권한이 없습니다(보기 권한이거나 읽기 전용 키).',
  missing: '이 계정으로 프로젝트를 열 수 없습니다. `axioth link`로 다시 고르세요.', tooMany: '프로젝트의 파일 수 한도를 넘습니다. 프로젝트의 파일을 줄이세요.',
  tooLarge: '프로젝트의 크기 한도를 넘습니다. --budget을 줄이거나 프로젝트의 파일을 줄이세요.', storage_off: 'Workspace의 파일 저장소가 꺼져 있습니다.',
};
const FOLLOWS_REPO = `이 프로젝트는 저장소(Git)를 따라가므로 여기서 파일을 올릴 수 없습니다. 아무것도 보내지 않았습니다.
할 수 있는 일:
  - 발행할 프로젝트를 따로 만들어 연결한다: axioth link <프로젝트>
  - 프로젝트 설정에서 저장소 연결을 끊고, 모델은 axioth push로 올린다
  - 보내지 않고 파일만 만든다: axioth publish … --dry-run
데이터 파일을 저장소에 커밋해 올리는 것은 권하지 않습니다. 저장소의 기록에 자료가 남습니다.`;
const explain = (e) => (e?.code === 'repoConnected' ? FOLLOWS_REPO : Object.hasOwn(SERVER, e?.code ?? '') ? SERVER[e.code] : safe(e?.message ?? e));

/** 보낼 곳: 로그인, 연결한 프로젝트, 그 프로젝트가 올린 파일을 받는지, 지금 있는 파일. */
async function destination(flags) {
  const ctx = await resolveContext(flags);
  const link = ctx.link;
  if (!link?.project) throw new Error('이 폴더에 연결한 프로젝트가 없습니다. `axioth link`로 연결하세요. 보내지 않고 파일만 만들려면 --dry-run을 주세요.');
  if (!ctx.token) throw new Error(`${ctx.url}에 로그인하지 않았습니다. \`axioth login\`으로 로그인하세요.`);
  const at = new URL(ctx.url);
  if (at.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(at.hostname)) throw new Error(`암호화하지 않는 주소로는 자료를 보내지 않습니다: ${ctx.url}`);
  const ws = new Workspace({ token: ctx.token, url: ctx.url });
  try {
    const project = (await ws.projects()).find((p) => p.id === link.project);
    if (!project) throw new Error(SERVER.missing);
    if ((await ws.connection(link.project))?.kind === 'repo') throw new Error(FOLLOWS_REPO);
    return { ws, id: link.project, name: project.name, page: `${ctx.url}/projects/${link.project}`, files: await ws.listFiles(link.project) };
  } catch (e) {
    throw new Error(explain(e));
  }
}

/** 사람의 답. 터미널이 아니면 여기까지 오지 않는다(--yes가 없으면 앞에서 멈춘다). */
const agreed = async (question) => (await ask(question)).toLowerCase() === 'yes';

/** --dry-run이 쓸 폴더. 프로젝트 폴더 안이면 거절한다: 자료가 저장소에 커밋되거나 axioth push로 묻지 않고 나갈 수 있다. */
async function outFolder(out, root, dir) {
  if (!out) return join(dir, 'snapshot');
  const full = resolve(out);
  let there = full, rest = '';
  for (;;) {
    const real = await realpath(there).catch(() => null);
    if (real) { there = join(real, rest); break; }
    rest = join(basename(there), rest);
    there = dirname(there);
  }
  const path = relative(await realpath(root), there);
  if (path === '' || (!path.startsWith('..') && !isAbsolute(path))) throw new Error(`--out은 프로젝트 폴더 밖이어야 합니다(${root}). 안에 두면 자료가 저장소에 커밋되거나 axioth push로 나갈 수 있습니다.`);
  return full;
}

async function writeOut(folder, files) {
  await mkdir(join(folder, SNAPSHOT_DIR), { recursive: true, mode: 0o700 });
  // 지난번에 만든 조각을 치운다. 이 명령이 짓는 이름만 지운다.
  for (const name of await readdir(join(folder, SNAPSHOT_DIR))) if (/^(part-\d+|derived)\.nt$/.test(name)) await rm(join(folder, SNAPSHOT_DIR, name));
  for (const f of files) { const file = join(folder, f.path); await writeFile(file, f.text, { mode: 0o600 }); await chmod(file, 0o600); }
}

async function remove(values, flags) {
  if (!values.yes && !tty()) throw new Error('터미널이 아니어서 물을 수 없습니다. 내리려면 --yes를 주세요. 아무것도 바꾸지 않았습니다.');
  const to = await destination(flags);
  const there = to.files.filter((f) => isSnapshotPath(f.path));
  if (!there.length) { console.log(`"${safe(to.name)}"에는 올린 스냅샷이 없습니다.`); return 0; }
  console.log(`내릴 곳  ${to.page}  "${safe(to.name)}"`);
  for (const f of there) console.log(`  - ${safe(f.path)}`);
  console.log('프로젝트의 지난 버전에 남은 자료는 이 명령으로 지워지지 않습니다.');
  if (!values.yes && !(await agreed('내리려면 yes를 입력하세요: '))) { console.log('내리지 않았습니다.'); return 1; }
  if (!(await takeDown(to.ws, to.id))) { console.error('axioth: 내렸는지 확인하지 못했습니다. 다시 실행하세요.'); return 1; }
  console.log('스냅샷을 내렸습니다.');
  return 0;
}

export default async function publish(argv) {
  const { values } = parseArgs({ args: argv, options: {
    class: { type: 'string', multiple: true }, exclude: { type: 'string', multiple: true }, property: { type: 'string', multiple: true }, budget: { type: 'string' },
    'dry-run': { type: 'boolean' }, out: { type: 'string' }, yes: { type: 'boolean' }, 'allow-unlabelled': { type: 'boolean' }, 'no-version': { type: 'boolean' }, remove: { type: 'boolean' },
    env: { type: 'string' }, url: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  const flags = { ...(values.env !== undefined ? { env: values.env } : {}), ...(values.url !== undefined ? { url: values.url } : {}) };
  if (values.remove) {
    if (values.class || values['dry-run']) throw new Error('--remove는 --class, --dry-run과 함께 쓰지 않습니다.');
    return remove(values, flags);
  }
  if (values.out !== undefined && !values['dry-run']) throw new Error('--out은 --dry-run과 함께 씁니다.');
  const budget = values.budget === undefined ? SNAPSHOT_LIMITS.bytes : Math.round(Number(values.budget) * MB);
  if (!(budget >= 1000 && budget <= SNAPSHOT_LIMITS.bytes)) throw new Error(`--budget은 0.001에서 ${SNAPSHOT_LIMITS.bytes / MB} 사이의 수(MB)입니다. 요청 하나에 다 담아 보내므로 더 늘릴 수 없습니다.`);

  const root = await findRoot();
  const dir = await storeDir(root);
  const id = (await readCurrent(dir))?.id;
  if (!id) throw new Error('적재본이 없습니다. `axioth load`로 만드세요.');
  const load = await readManifest(dir, id);
  const files = filesOf(dir, id, load);
  const whole = await survey({ data: files.data, model: files.model, derived: files.derived });

  if (!values.class?.length) {
    console.log('담을 클래스를 --class로 고르세요. 고르지 않아 아무것도 만들거나 보내지 않았습니다.\n\n적재본에 있는 클래스:');
    const rows = [...whole.members].map(([iri, s]) => [short(iri), `${n(s.size)}건`, iri].map(safe)).sort((a, b) => (a[2] < b[2] ? -1 : 1));
    for (const line of table(rows)) console.log(line);
    return 1;
  }
  const classes = [...new Set(values.class.map((c) => resolveName(c, whole.members.keys(), '클래스')))];
  const excluded = [...new Set((values.exclude ?? []).map((p) => resolveName(p, whole.properties, '속성')))].sort();
  const only = values.property ? new Set(values.property.map((p) => resolveName(p, whole.properties, '속성'))) : null;
  const out = values['dry-run'] ? await outFolder(values.out, root, dir) : null;
  if (!values['dry-run'] && !values.yes && !tty()) throw new Error('터미널이 아니어서 물을 수 없습니다. 묻지 않고 보내려면 --yes를, 파일만 만들려면 --dry-run을 주세요. 아무것도 보내지 않았습니다.');
  const to = values['dry-run'] ? null : await destination(flags);

  // 만든다. 뺀 속성이 추론에 쓰였으면 그 속성 없이 다시 추론한 사실로 만든다.
  const inferred = await derivedFacts(dir, load, files, excluded);
  const parts = { data: files.data, model: files.model, derived: inferred.derived };
  const found = inferred.without.length ? await survey(parts) : whole;
  const made = await buildSnapshot(parts, found, { classes, budget, allows: (p) => !excluded.includes(p) && (!only || only.has(p)) });
  if (!made.parts.length && classes.some((c) => found.members.get(c)?.size)) throw new Error('--budget이 작아 객체를 하나도 담지 못했습니다. 아무것도 보내지 않았습니다.');
  if (!made.parts.length) throw new Error(`고른 클래스에 담을 객체가 없습니다(${classes.map((c) => `${safe(short(c))} ${n(whole.members.get(c).size)}건`).join(', ')}). 아무것도 보내지 않았습니다.`);

  const fromLoad = [...(load.limitRows ? ['limitRows'] : []), ...(load.only?.length ? ['only'] : []), ...(inferred.capped ? ['inferenceCapped'] : [])];
  const coverage = made.coverage.map((c) => {
    const total = whole.members.get(c.class).size, usable = found.members.get(c.class)?.size ?? 0;
    const reasons = [...(c.included < usable ? ['budget'] : []), ...(usable < total ? ['excluded'] : []), ...fromLoad];
    return { class: c.class, total, included: c.included, complete: c.included === total && !reasons.length, reasons };
  });
  const settings = await readSettings(root);
  const folder = resolve(root, settings.dir ?? '.');
  const prefix = uploadPrefix(settings.link, folder);
  const hashes = (list) => (list ?? []).map((f) => ({ path: prefix + f.path, sha256: f.sha256 }));
  const manifest = {
    format: SNAPSHOT_FORMAT, kind: 'data', loadId: id, asOf: load.asOf, publishedAt: new Date().toISOString(), publisher: { client: 'axioth ' + (await version()) },
    source: { ...(load.source ? { kind: load.source.kind, fingerprint: load.source.fingerprint } : {}), ...(load.limitRows ? { limitRows: load.limitRows } : {}), ...(load.only?.length ? { only: load.only } : {}) },
    basis: { model: load.model?.hash ?? null, modelFiles: hashes(load.model?.files), mappings: hashes(load.mappings) },
    inference: { profile: load.inference?.profile ?? 'none', ruleSetHash: load.inference?.ruleSetHash ?? null, capped: inferred.capped, ...(inferred.without.length ? { without: inferred.without } : {}) },
    coverage, derived: made.derived,
    properties: made.properties.map(({ property, triples, dropped }) => ({ property, triples, dropped })), excludedProperties: excluded,
    parts: made.parts.map(({ path, sha256, bytes, triples, derived, classes: of }) => ({ path, sha256, bytes, triples, derived, ...(of ? { classes: of } : {}) })),
  };
  const checked = checkManifest(manifest);
  if (!checked.manifest) throw new Error(`만든 manifest가 형식에 맞지 않아 보내지 않았습니다: ${checked.problems.map(safe).join('; ')}`);
  const text = JSON.stringify(manifest, null, 2) + '\n';
  const upload = [...made.parts.map((p) => ({ path: p.path, text: p.text, sha256: p.sha256, kind: 'data' })), { path: SNAPSHOT_MANIFEST, text, sha256: hash('sha256', text), kind: 'snapshot' }];

  // 보여 준다.
  const say = (line = '') => console.log(line);
  const bytes = made.parts.reduce((sum, p) => sum + p.bytes, 0);
  const facts = made.parts.reduce((sum, p) => sum + p.triples, 0);
  if (to) { say(`보낼 곳   ${to.page}`); say(`          "${safe(to.name)}" 프로젝트. 이 프로젝트를 볼 수 있는 사람은 모두 아래 자료를 봅니다.`); } else say(`보내지 않습니다(--dry-run). 파일을 쓸 곳: ${out}`);
  say(`적재본    ${id}, 기준 시각 ${load.asOf}`);
  say('\n담는 객체 (담은 수 / 적재본 전체)');
  for (const line of table(coverage.map((c) => [c.complete ? '전체' : c.included < c.total ? '표본' : '일부', safe(short(c.class)), `${n(c.included)} / ${n(c.total)}`, c.reasons.map((r) => REASON[r](load)).join(', ')]))) say(line);
  const sending = made.properties.filter((p) => p.triples);
  say(`\n나가는 속성 ${sending.length}개`);
  for (const line of table(sending.map((p) => [safe(short(p.property)), p.link ? '관계' : '값', `${n(p.triples)}개`, p.dropped ? `끊긴 관계 ${n(p.dropped)}개는 뺌` : '', safe(p.property)]))) say(line);
  const cut = made.properties.filter((p) => !p.triples && p.dropped);
  if (cut.length) say(`  가리키는 객체를 담지 않아 통째로 빠진 관계: ${cut.map((p) => `${safe(short(p.property))} ${n(p.dropped)}개`).join(', ')}`);
  say(`  객체의 주소(IRI)도 나갑니다. 예: ${safe(made.example)}`);
  if (excluded.length) say(`뺀 속성   ${excluded.map((p) => safe(short(p))).join(', ')}${inferred.without.length ? ' (여기서 추론으로 얻은 사실도 뺐습니다)' : ''}`);
  if (load.inference?.derived) say(`추론      ${manifest.inference.profile}. 담은 객체의 파생 사실 ${n(made.derived.included)} / ${n(made.derived.total)}개${made.derived.complete ? '' : '. 크기 한도로 잘렸습니다'}`);
  say('함께 감   모델·매핑 파일의 경로와 해시, 데이터베이스 주소의 해시(주소 자체는 아님), 뺀 속성의 이름');
  say(`크기      ${size(bytes)} / ${size(budget)}, 사실 ${n(facts)}개, 파일 ${made.parts.length}개와 manifest`);
  const notes = [];
  if (coverage.some((c) => c.included < c.total && c.reasons.includes('budget'))) notes.push('표본인 클래스의 건수와 합계는 전체의 것이 아닙니다.');
  const current = await modelFiles(folder).catch(() => []);
  if (load.model?.hash && 'sha256:' + modelPartsOf(current).hash !== load.model.hash) notes.push('적재한 뒤에 모델 파일이 바뀌었습니다. 스냅샷은 적재할 때의 모델 기준입니다.');
  const others = to?.files.filter((f) => f.kind === 'data' && !isSnapshotPath(f.path)) ?? [];
  if (others.length) notes.push(`프로젝트에 다른 자료 파일이 ${others.length}개 있습니다(${others.slice(0, 3).map((f) => safe(f.path)).join(', ')}${others.length > 3 ? ' …' : ''}). Studio가 스냅샷과 합쳐 셀 수 있습니다.`);
  if (to?.files.some((f) => isSnapshotPath(f.path))) notes.push('지금 올라가 있는 스냅샷을 바꿉니다.');
  if (to) notes.push('올린 자료는 다시 발행하거나 내려도 프로젝트의 지난 버전에 남습니다.');
  if (notes.length) { say('\n주의'); for (const x of notes) say(`  - ${x}`); }
  say();

  if (!to) {
    await writeOut(out, upload);
    say(`파일을 만들었습니다. 보내지 않았습니다: ${out}`);
    for (const f of upload) say(`  ${f.path}`);
    return 0;
  }
  if (!values.yes && !(await agreed('이대로 보내려면 yes를 입력하세요: '))) { say('보내지 않았습니다.'); return 1; }

  // 보낸다. 표본을 전체처럼 셀 Workspace에는 따로 허락을 받는다.
  let labelled;
  try { labelled = await readsManifest(to.ws, to.id, to.files); } catch (e) { throw new Error(`${explain(e)}\n자료는 보내지 않았습니다.`); }
  if (!labelled && !values['allow-unlabelled'] && !(coverage.every((c) => c.complete) && made.derived.complete)) {
    throw new Error('이 Workspace는 아직 스냅샷의 범위를 읽지 못해, 표본이나 일부만 담은 자료를 전체처럼 보여 줍니다. 자료는 보내지 않았습니다.\n전체가 들어가는 클래스만 고르거나, 보는 사람에게 따로 알릴 수 있으면 --allow-unlabelled를 주세요.');
  }
  const result = await sendSnapshot(to.ws, to.id, upload).catch((e) => ({ outcome: 'unchanged', error: e }));
  if (result.outcome !== 'published') {
    const state = {
      unchanged: '프로젝트의 스냅샷은 발행하기 전 그대로입니다.',
      removed: `올리다 만 스냅샷을 내렸습니다. 지금 프로젝트에는 스냅샷이 없습니다${result.previous ? '(전에 올린 것도 내렸습니다. 섞인 채로 보이지 않게 하려는 것입니다)' : ''}. 다시 실행하세요.`,
      unknown: '프로젝트의 상태를 확인하지 못했습니다. 옛 자료와 새 자료가 섞여 있을 수 있습니다. 연결을 확인하고 바로 다시 발행하거나 `axioth publish --remove`로 내리세요.',
    }[result.outcome];
    throw new Error(`발행하지 못했습니다: ${explain(result.error)}\n${state}`);
  }
  say(`발행했습니다: ${to.page}`);
  if (!labelled) say('주의: 이 Workspace는 아직 기준 시각과 범위를 화면에 표시하지 않습니다.');
  if (!values['no-version']) {
    try { say(`버전 v${(await to.ws.createVersion(to.id, `스냅샷 발행 ${id}, 기준 시각 ${load.asOf}`)).number}을 남겼습니다.`); } catch (e) { say(`주의: 버전을 남기지 못했습니다(${explain(e)}). 자료는 올라갔습니다.`); }
  }
  return 0;
}
