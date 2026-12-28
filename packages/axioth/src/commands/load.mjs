// axioth load: R2RML 매핑을 내 PostgreSQL에 실행해 새 적재본을 만들고, 확인한 뒤, 지금 쓰는 적재본으로 올린다.
// 데이터베이스는 읽기만 한다. 만든 자료는 이 컴퓨터의 자료 폴더에만 둔다.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { inferenceSettings } from '@axioth/core/inference';
import { graphMapCount, planR2rml, readR2rml } from '@axioth/core/r2rml-plan';
import { quadLine } from '@axioth/core/r2rml-values';
import { version } from '../cli.mjs';
import { describe, resolveConnection, scrub } from '../db/connections.mjs';
import { TIMEOUTS, openReadOnly } from '../db/session.mjs';
import { FORMAT, KEEP, candidate, cleanCandidates, listLoads, lock, newId, prune, setCurrent, storeDir } from '../loads.mjs';
import { projectRoot, modelFiles, readSettings, writeSettings } from '../project.mjs';
import { fileHashes, modelPartsOf, modelQuads, runInference, sha256 } from '../inference.mjs';
import { writeOut } from '../out-file.mjs';
import { withReceived } from '../received.mjs';
import { screen } from '../screen.mjs';
import { runPlan, skippedWarnings } from '../r2rml/execute.mjs';
import { chooseStore, dataGraph, largeHint, modelGraph, openStore } from '../store/graph-store.mjs';
import { compareWithProject, receive } from '../workspace/receive.mjs';

export const HELP = `axioth load [매핑.ttl …] [옵션]

  R2RML 매핑을 실행해 새 적재본을 만든다. 끝까지 만들어 확인한 뒤에만 지금 쓰는 적재본이 바뀐다.
  매핑 파일을 적지 않으면 프로젝트 폴더(Workspace에 연결한 폴더)에서 찾는다. 온톨로지 파일도 거기서 읽는다.
  폴더에 매핑이 없으면 연결한 프로젝트의 매핑과 모델을 받아 쓴다. 폴더에는 아무것도 쓰지 않는다. 받은 매핑의 SQL은
  내 데이터베이스에서 실행되므로, 고칠 수 있는 사람을 믿는 프로젝트에만 연결한다.

  --only <이름>        이 TriplesMap만 실행한다. 여러 번 쓸 수 있다
  --limit-rows <수>    논리 테이블마다 앞의 몇 행만 읽는다(표본 적재). 조인으로 잇는 관계에서는 자식과 부모 양쪽에 걸리므로
                       짝이 그 행들 밖에 있으면 이어지지 않는다
  --base <IRI>         상대 IRI 앞에 붙일 기준 IRI. 없으면 프로젝트 설정의 base
  --db <이름>          쓸 연결(axioth db add). 없으면 프로젝트 설정의 db, 그다음은 AXIOTH_PG_URL, 하나뿐인 저장 연결
  --env <dev|prod>     어느 연결에서 받을지(연결이 여럿일 때). Workspace 명령과 같다
  --save               --base와 --db를 프로젝트 설정(.axioth/project.json)에 적어 둔다
  --inference <프로필> 적재한 뒤 돌릴 추론: none | rdfs | rdfs-plus. 기본은 프로젝트 설정의 inference.profile, 없으면 rdfs-plus
  --allow-partial      추론이 상한에 걸려 일부만 되어도 지금 쓰는 적재본으로 올린다
  --keep <수>          지금 쓰는 것 말고 남겨 둘 지난 적재본의 수. 기본 ${KEEP} (프로젝트 설정의 keep)
  --store <저장소>     wasm(내장, 기본) | native(디스크 저장소. axioth store install로 설치한다). 없으면 axioth store use로 정한 것
  --timeout <초>       문장 하나의 시간 제한. 기본 ${TIMEOUTS.statement}

모든 사실은 그 적재본의 그래프 하나(urn:axioth:load:<id>:data)에 넣는다. 매핑의 그래프 맵은 쓰지 않고 그렇다고 알린다.
IRI가 될 수 없는 값 같은 자료 오류를 만나면 전체를 멈추고, 지금 쓰는 적재본은 그대로 둔다. 다만 유한하지 않은 수(NaN, Infinity)를
데이터타입이 담지 못하거나(xsd:decimal, xsd:integer) 날짜가 무한대(infinity)나 기원전이면 그 값만 빼고, 열과 건수를 경고로 알린다. xsd:double은 NaN, INF, -INF로 싣는다.
추론으로 얻은 사실은 따로 둔다(urn:axioth:load:<id>:derived). 원본은 바뀌지 않는다. 추론이 상한에 걸리면 적재본은 남지만
--allow-partial 없이는 지금 쓰는 것이 되지 않는다.`;

/** 명령에 적은 매핑의 이름: 모델 폴더 안이면 그 폴더 기준 상대 경로, 밖이면 파일 이름만(이 컴퓨터의 폴더 구조를 적지 않는다). */
function inProject(folder, file) {
  const path = relative(folder, file);
  return path.startsWith('..') || isAbsolute(path) ? basename(file) : path.split(sep).join('/');
}

export default async function load(argv, job = null) {
  const console = job ? { log() {}, error() {} } : screen;
  const report = job?.report ?? {};
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    only: { type: 'string', multiple: true }, 'limit-rows': { type: 'string' }, base: { type: 'string' }, db: { type: 'string' }, save: { type: 'boolean' },
    keep: { type: 'string' }, timeout: { type: 'string' }, inference: { type: 'string' }, 'allow-partial': { type: 'boolean' }, store: { type: 'string' }, env: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  const number = (name, min, max) => {
    if (values[name] === undefined) return undefined;
    const n = Number(values[name]);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name}은 ${min}에서 ${max} 사이의 정수입니다.`);
    return n;
  };
  const limitRows = number('limit-rows', 1, 1e9), timeout = number('timeout', 1, 3600), keepOption = number('keep', 0, 1000);

  const root = await projectRoot();
  const settings = await readSettings(root);
  const base = values.base ?? settings.base;
  if (!base) throw new Error('기준 IRI가 없습니다. --base <IRI>를 주세요(예: https://example.org/data/). --save를 함께 주면 프로젝트 설정에 적어 둡니다.');
  if (!/^[A-Za-z][A-Za-z0-9+.\-]*:\S*$/.test(base)) throw new Error('기준 IRI는 절대 IRI여야 합니다(예: https://example.org/data/).');
  // 추론 설정은 접속하기 전에 읽어, 잘못 적은 것을 일찍 알린다.
  const inferring = inferenceSettings(settings.inference, values.inference);
  const keep = keepOption ?? (Number.isInteger(settings.keep) && settings.keep >= 0 ? settings.keep : KEEP);

  // 매핑과 모델 파일: 적어 준 매핑이 먼저고, 없으면 프로젝트 폴더에서, 거기도 없으면 연결한 프로젝트에서 찾는다.
  const folder = resolve(root, settings.dir ?? '.');
  const inFolder = await modelFiles(folder).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
  const own = inFolder.some((f) => f.kind === 'mapping');
  let got = null;
  if (!positionals.length && !job) {
    if (own) await compareWithProject(root, inFolder, { env: values.env });
    else got = await receive(root, { env: values.env });
  }
  const found = positionals.length ? inFolder : withReceived(inFolder, got);
  const mappings = positionals.length
    ? await Promise.all(positionals.map(async (p) => ({ path: inProject(folder, resolve(p)), text: await readFile(resolve(p), 'utf8') })))
    : found.filter((f) => f.kind === 'mapping');
  if (!mappings.length) {
    throw new Error(got ? `이 폴더에도 프로젝트에도 매핑(R2RML)이 없습니다. 프로젝트에서 매핑을 만든 뒤 다시 실행하세요: ${got.url}/projects/${got.project}`
      : `매핑 파일(R2RML)을 찾지 못했습니다: ${folder}. 매핑 파일을 이 폴더에 두거나, \`axioth connect <프로젝트 주소>\`로 연결하면 프로젝트의 것을 받아 옵니다.`);
  }
  const { files: modelFiles_, hash: modelHash } = modelPartsOf(found);

  const mapping = readR2rml(mappings);
  // 1단계에서는 모든 사실을 적재본의 그래프 하나에 넣는다. 매핑의 그래프 맵은 쓰지 않는다.
  const steps = planR2rml(mapping, { base, only: values.only ?? [], limitRows, graphs: false });
  if (!steps.length) throw new Error('실행할 TriplesMap이 없습니다.');
  const warnings = [];
  const graphMaps = graphMapCount(mapping);
  if (graphMaps) warnings.push(`매핑의 그래프 맵 ${graphMaps}개는 쓰지 않았습니다. 모든 사실을 이 적재본의 그래프 하나에 넣습니다.`);
  if (limitRows) warnings.push(`표본 적재입니다: 논리 테이블마다 앞의 ${limitRows.toLocaleString('en')}행만 읽었습니다. 건수와 관계가 전체와 다릅니다.`);
  if (values.only?.length) warnings.push(`TriplesMap ${values.only.join(', ')}만 실행했습니다.`);
  if (!modelFiles_.length) warnings.push('온톨로지 파일을 찾지 못했습니다. 모델 그래프 없이 적재했습니다.');

  if (job && !values.db && !settings.db && !process.env.AXIOTH_PG_URL)
    throw Error('예약 실행은 사용할 연결을 지정해야 합니다.');
  const conn = await resolveConnection(values.db ?? settings.db);
  if (values.save) console.error(`설정을 적었습니다: ${await writeSettings(root, { base: values.base, db: values.db ?? (conn.name ?? undefined) })}`);
  const dir = await storeDir(root);
  // 저장소도 DB를 읽기 전에 연다: 디스크 저장소가 설치되어 있지 않으면 여기서 멈춘다.
  const kind = await chooseStore(dir, values.store);
  const store = await openStore(kind);
  report.stage = 'lock';
  const unlock = await lock(dir);
  let made = null, session = null, id = null;
  try {
    const stale = await cleanCandidates(dir);
    if (stale) console.error(`지난번에 만들다 만 적재본 ${stale}개를 치웠습니다.`);
    // 새 ID는 지금 있는 어느 적재본보다도 뒤에 온다(잠금을 잡은 뒤에 정한다).
    id = newId(new Date(), (await listLoads(dir)).at(-1)?.id ?? null);
    made = await candidate(dir, id);
    try {
      report.stage = 'connect';
      const open = () => {
        report.attempts = (report.attempts ?? 0) + 1;
        return openReadOnly(conn, { timeouts: timeout ? { statement: timeout } : {} });
      };
      session = job ? await job.connect(open) : await open();
      report.stage = 'read';
    } catch (e) {
      throw new Error(scrub(`${describe(conn)}에 접속하지 못했습니다: ${e.message}. \`axioth db test\`로 연결을 확인하세요.`, conn.password));
    }

    // 1. 원본 사실: 실행기가 낸 쿼드를 이 적재본의 그래프로 옮겨 쓴다. 빈 노드 이름에는 적재본 ID를 붙여 다른 적재본과 겹치지 않게 한다.
    const graph = { type: 'iri', value: dataGraph(id) };
    const scope = id.replace(/[^A-Za-z0-9]/g, '') + '_';
    const scoped = (t) => (t.type === 'blank' ? { type: 'blank', value: scope + t.value } : t);
    const hash = createHash('sha256');
    let bytes = 0;
    const started = Date.now();
    let counts;
    try {
      counts = await writeOut(made.data, (write) => runPlan(session, steps, (text) => { hash.update(text); bytes += Buffer.byteLength(text); return write(text); }, { line: (q) => quadLine({ s: scoped(q.s), p: q.p, o: scoped(q.o), g: graph }) }));
    } catch (e) {
      if (e.code === '57014') throw new Error(`시간 제한(${session.timeouts.statement}초)을 넘어 멈췄습니다. --timeout으로 늘리거나 --only로 나눠 적재하세요.`);
      throw new Error(scrub(e.message, conn.password));
    }
    const asOf = session.asOf;
    await session.close();
    session = null;
    const emitted = counts.reduce((n, c) => n + c.quads, 0);
    const skipped = skippedWarnings(counts);
    warnings.push(...skipped);
    if (!emitted) throw new Error(['매핑이 아무 사실도 만들지 못했습니다(읽은 행이 없거나 모든 값이 비어 있습니다).', ...skipped].join('\n'));

    // 2. 모델 사실.
    report.stage = 'validate';
    const modelPart = await modelQuads(modelFiles_.filter((f) => f.kind !== 'rules'), modelGraph(modelHash.slice(0, 16)), warnings);
    if (modelPart.triples) await writeFile(made.model, modelPart.text);

    // 3. 확인: 만든 파일을 저장소에 넣어 보고, 들어간 수를 실행기가 낸 수와 견준다. 맞으면 같은 저장소에서 추론을 돌린다.
    const model = modelPart.triples ? modelGraph(modelHash.slice(0, 16)) : null;
    let distinct, modelDistinct = 0, inferred;
    try {
      await store.put(id, { data: made.data, ...(model ? { model: made.model } : {}) }, { index: made.dir });
      distinct = await store.count(id, dataGraph(id));
      if (model) modelDistinct = await store.count(id, model);
      if (!(distinct > 0 && distinct <= emitted)) throw new Error(`적재본을 확인하지 못했습니다: 실행기가 낸 쿼드는 ${emitted}개인데 저장소에는 ${distinct}개가 들어갔습니다.`);
      // 4. 추론: 파생 사실을 파생 그래프에 만들고 파일로 내려 쓴다. 원본 그래프는 그대로다.
      inferred = await runInference(store, id, { files: modelFiles_, settings: inferring, graphs: { data: dataGraph(id), model }, source: distinct, out: made, sample: Boolean(limitRows) });
      if (await store.count(id, dataGraph(id)) !== distinct) throw new Error('추론이 원본 그래프를 건드렸습니다. 적재본을 버립니다.');
      await store.seal(id);
    } finally {
      await store.close();
    }
    warnings.push(...inferred.warnings);

    // TriplesMap마다: 행 수는 그 맵의 논리 테이블에서 읽은 것, 쿼드 수는 조인 단계까지 합친 것.
    const maps = [];
    for (const c of counts) { const m = maps.find((x) => x.map === c.map); if (m) m.quads += c.quads; else maps.push({ ...c }); }
    const manifest = {
      format: FORMAT, id, asOf, createdAt: new Date().toISOString(),
      source: { kind: 'postgres', connection: conn.name ?? conn.source, fingerprint: 'sha256:' + sha256(`postgres://${conn.host}:${conn.port}/${conn.database}`) },
      base, mappings: await fileHashes(mappings),
      model: { hash: 'sha256:' + modelHash, graph: modelPart.triples ? modelGraph(modelHash.slice(0, 16)) : null, files: await fileHashes(modelFiles_), triples: modelDistinct },
      executor: 'axioth ' + (await version()), store: store.engine,
      ...(values.only?.length ? { only: values.only } : {}), ...(limitRows ? { limitRows } : {}),
      graph: dataGraph(id), maps,
      // emitted: 실행기가 낸 줄 수(같은 사실이 여러 번 나올 수 있다). distinct: 저장소에 들어간 서로 다른 사실의 수.
      // derived: 추론으로 얻은 사실의 수(원본에 없는 것만).
      triples: { emitted, distinct, derived: inferred.inference.derived },
      inference: inferred.inference,
      data: { bytes, sha256: hash.digest('hex') },
      seconds: Math.round((Date.now() - started) / 100) / 10,
      warnings,
    };
    await made.commit(manifest);
    made = null;
    const partial = Boolean(inferred.inference.capped);
    for (const m of maps) console.log(`${m.map}: ${m.rows.toLocaleString('en')}행 → 쿼드 ${m.quads.toLocaleString('en')}개`);
    console.log(`적재본 ${id}: 사실 ${distinct.toLocaleString('en')}개(낸 쿼드 ${emitted.toLocaleString('en')}개)${modelDistinct ? `, 모델 ${modelDistinct.toLocaleString('en')}개` : ''}${inferring.profile === 'none' ? '' : `, 추론 ${inferred.inference.derived.toLocaleString('en')}개(${inferring.profile})`}. 기준 시각 ${asOf}`);
    for (const w of warnings) console.log(`주의: ${w}`);
    // 원본은 이미 이 컴퓨터에 있으므로 DB를 다시 읽지 않는 길을 알려 준다.
    const hint = await largeHint(kind, distinct + inferred.inference.derived, 'axioth infer --store native');
    if (hint) console.log(hint);
    // 5. 여기서 지금 쓰는 적재본이 바뀐다. 추론이 일부만 된 적재본은 허락 없이는 올리지 않는다.
    if (partial && !values['allow-partial']) {
      console.error(`axioth: 추론이 상한에 걸려 적재본 ${id}를 지금 쓰는 것으로 올리지 않았습니다. 지금 쓰는 적재본은 그대로입니다.\n상한을 올리거나(설정의 inference.maxDerived) 폭발하는 속성을 빼고(inference.exclude) 다시 적재하세요. 이대로 쓰려면 --allow-partial 또는 \`axioth loads use ${id} --allow-partial\`.`);
      return 1;
    }
    report.stage = 'switch';
    const pointer = await setCurrent(dir, id, { allowPartial: true });
    Object.assign(report, { stage: 'prune', switched: true, id, asOf, triples: distinct, warnings: warnings.length });
    const gone = await prune(dir, keep);
    console.log(`지금 쓰는 적재본을 바꿨습니다${pointer.previous ? ` (이전: ${pointer.previous}. 되돌리려면 axioth loads rollback)` : ''}.`);
    if (gone.length) console.log(`오래된 적재본 ${gone.length}개를 지웠습니다: ${gone.join(', ')}`);
    report.stage = 'done';
    return 0;
  } catch (e) {
    if (made) await made.abort().catch(() => {});
    throw e;
  } finally {
    if (session) await session.close().catch(() => {});
    await unlock();
  }
}
