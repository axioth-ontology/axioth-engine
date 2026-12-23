// axioth load: R2RML 매핑을 내 PostgreSQL에 실행해 새 적재본을 만들고, 확인한 뒤, 지금 쓰는 적재본으로 올린다.
// 데이터베이스는 읽기만 한다. 만든 자료는 이 컴퓨터의 자료 폴더에만 둔다.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Parser } from 'n3';
import { asTurtle } from '@axioth/core/cq/formats.mjs';
import { graphMapCount, planR2rml, readR2rml } from '@axioth/core/r2rml-plan';
import { quadLine } from '@axioth/core/r2rml-values';
import { version } from '../cli.mjs';
import { describe, resolveConnection, scrub } from '../db/connections.mjs';
import { TIMEOUTS, openReadOnly } from '../db/session.mjs';
import { FORMAT, KEEP, candidate, cleanCandidates, listLoads, lock, newId, prune, setCurrent, storeDir } from '../loads.mjs';
import { findRoot, modelFiles, readSettings, writeSettings } from '../project.mjs';
import { runPlan } from '../r2rml/execute.mjs';
import { dataGraph, modelGraph, openStore } from '../store/graph-store.mjs';

export const HELP = `axioth load [매핑.ttl …] [옵션]

  R2RML 매핑을 실행해 새 적재본을 만든다. 끝까지 만들어 확인한 뒤에만 지금 쓰는 적재본이 바뀐다.
  매핑 파일을 적지 않으면 프로젝트 폴더(Workspace에 연결한 폴더)에서 찾는다. 온톨로지 파일도 거기서 읽는다.

  --only <이름>        이 TriplesMap만 실행한다. 여러 번 쓸 수 있다
  --limit-rows <수>    논리 테이블마다 앞의 몇 행만 읽는다(표본 적재). 조인으로 잇는 관계에서는 자식과 부모 양쪽에 걸리므로
                       짝이 그 행들 밖에 있으면 이어지지 않는다
  --base <IRI>         상대 IRI 앞에 붙일 기준 IRI. 없으면 프로젝트 설정의 base
  --db <이름>          쓸 연결(axioth db add). 없으면 프로젝트 설정의 db, 그다음은 AXIOTH_PG_URL, 하나뿐인 저장 연결
  --save               --base와 --db를 프로젝트 설정(.axioth/project.json)에 적어 둔다
  --keep <수>          지금 쓰는 것 말고 남겨 둘 지난 적재본의 수. 기본 ${KEEP} (프로젝트 설정의 keep)
  --timeout <초>       문장 하나의 시간 제한. 기본 ${TIMEOUTS.statement}

모든 사실은 그 적재본의 그래프 하나(urn:axioth:load:<id>:data)에 넣는다. 매핑의 그래프 맵은 쓰지 않고 그렇다고 알린다.
IRI가 될 수 없는 값 같은 자료 오류를 만나면 전체를 멈추고, 지금 쓰는 적재본은 그대로 둔다.`;

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';

/** 모델 파일(온톨로지, 정렬, vendor)을 한 그래프의 N-Quads로. 읽지 못한 파일은 경고로 남긴다. */
async function modelQuads(files, graph, warnings) {
  const g = { type: 'iri', value: graph };
  const term = (t, scope) => (t.termType === 'NamedNode' ? { type: 'iri', value: t.value }
    : t.termType === 'BlankNode' ? { type: 'blank', value: `m${scope}_${t.value.replace(/[^A-Za-z0-9]/g, '_')}` }
    : { type: 'literal', value: t.value, language: t.language || null, datatype: t.language || t.datatype.value === XSD_STRING ? null : t.datatype.value });
  let text = '', triples = 0;
  for (const [i, f] of files.entries()) {
    try {
      if (/\.jsonld$/i.test(f.path)) throw new Error('JSON-LD는 아직 읽지 않습니다');
      const quads = new Parser({ baseIRI: 'file:///' + f.path }).parse(await asTurtle(f.text, f.path));
      for (const q of quads) text += quadLine({ s: term(q.subject, i), p: term(q.predicate, i), o: term(q.object, i), g });
      triples += quads.length;
    } catch (e) {
      warnings.push(`모델 파일 ${f.path}을 읽지 못해 뺐습니다: ${String(e.message).split('\n')[0]}`);
    }
  }
  return { text, triples };
}

export default async function load(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    only: { type: 'string', multiple: true }, 'limit-rows': { type: 'string' }, base: { type: 'string' }, db: { type: 'string' }, save: { type: 'boolean' },
    keep: { type: 'string' }, timeout: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  const number = (name, min, max) => {
    if (values[name] === undefined) return undefined;
    const n = Number(values[name]);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name}은 ${min}에서 ${max} 사이의 정수입니다.`);
    return n;
  };
  const limitRows = number('limit-rows', 1, 1e9), timeout = number('timeout', 1, 3600), keepOption = number('keep', 0, 1000);

  const root = await findRoot();
  const settings = await readSettings(root);
  const base = values.base ?? settings.base;
  if (!base) throw new Error('기준 IRI가 없습니다. --base <IRI>를 주세요(예: https://example.org/data/). --save를 함께 주면 프로젝트 설정에 적어 둡니다.');
  if (!/^[A-Za-z][A-Za-z0-9+.\-]*:\S*$/.test(base)) throw new Error('기준 IRI는 절대 IRI여야 합니다(예: https://example.org/data/).');
  const keep = keepOption ?? (Number.isInteger(settings.keep) && settings.keep >= 0 ? settings.keep : KEEP);

  // 매핑과 모델 파일: 적어 준 매핑이 먼저고, 없으면 프로젝트 폴더에서 찾는다.
  const folder = resolve(root, settings.dir ?? '.');
  const inFolder = await modelFiles(folder).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
  const mappings = positionals.length
    ? await Promise.all(positionals.map(async (p) => ({ path: basename(p), text: await readFile(resolve(p), 'utf8') })))
    : inFolder.filter((f) => f.kind === 'mapping').map(({ path, text }) => ({ path, text }));
  if (!mappings.length) throw new Error(`매핑 파일(R2RML)을 찾지 못했습니다: ${folder}\n매핑 파일을 적어 주거나 프로젝트 폴더에 두세요. Workspace에만 있는 매핑은 내려받아 두어야 합니다(이 명령은 Workspace에서 파일을 받지 않습니다).`);
  const model = inFolder.filter((f) => ['ontology', 'alignment', 'vendor', 'rules'].includes(f.kind));
  const modelHash = sha256(model.map((f) => `${f.path}\u0000${sha256(f.text)}\n`).join(''));

  const mapping = readR2rml(mappings);
  // 1단계에서는 모든 사실을 적재본의 그래프 하나에 넣는다. 매핑의 그래프 맵은 쓰지 않는다.
  const steps = planR2rml(mapping, { base, only: values.only ?? [], limitRows, graphs: false });
  if (!steps.length) throw new Error('실행할 TriplesMap이 없습니다.');
  const warnings = [];
  const graphMaps = graphMapCount(mapping);
  if (graphMaps) warnings.push(`매핑의 그래프 맵 ${graphMaps}개는 쓰지 않았습니다. 모든 사실을 이 적재본의 그래프 하나에 넣습니다.`);
  if (limitRows) warnings.push(`표본 적재입니다: 논리 테이블마다 앞의 ${limitRows.toLocaleString('en')}행만 읽었습니다. 건수와 관계가 전체와 다릅니다.`);
  if (values.only?.length) warnings.push(`TriplesMap ${values.only.join(', ')}만 실행했습니다.`);
  if (!model.length) warnings.push('온톨로지 파일을 찾지 못했습니다. 모델 그래프 없이 적재했습니다.');

  const conn = await resolveConnection(values.db ?? settings.db);
  if (values.save) console.error(`설정을 적었습니다: ${await writeSettings(root, { base: values.base, db: values.db ?? (conn.name ?? undefined) })}`);
  const dir = await storeDir(root);
  const unlock = await lock(dir);
  let made = null, session = null, id = null;
  try {
    const stale = await cleanCandidates(dir);
    if (stale) console.error(`지난번에 만들다 만 적재본 ${stale}개를 치웠습니다.`);
    // 새 ID는 지금 있는 어느 적재본보다도 뒤에 온다(잠금을 잡은 뒤에 정한다).
    id = newId(new Date(), (await listLoads(dir)).at(-1)?.id ?? null);
    made = await candidate(dir, id);
    try {
      session = await openReadOnly(conn, { timeouts: timeout ? { statement: timeout } : {} });
    } catch (e) {
      throw new Error(scrub(`${describe(conn)}에 접속하지 못했습니다: ${e.message}. \`axioth db test\`로 연결을 확인하세요.`, conn.password));
    }

    // 1. 원본 사실: 실행기가 낸 쿼드를 이 적재본의 그래프로 옮겨 쓴다. 빈 노드 이름에는 적재본 ID를 붙여 다른 적재본과 겹치지 않게 한다.
    const graph = { type: 'iri', value: dataGraph(id) };
    const scope = id.replace(/[^A-Za-z0-9]/g, '') + '_';
    const scoped = (t) => (t.type === 'blank' ? { type: 'blank', value: scope + t.value } : t);
    const hash = createHash('sha256');
    let bytes = 0;
    const stream = createWriteStream(made.data);
    const write = async (text) => { hash.update(text); bytes += Buffer.byteLength(text); if (!stream.write(text)) await once(stream, 'drain'); };
    const started = Date.now();
    let counts;
    try {
      counts = await runPlan(session, steps, write, { line: (q) => quadLine({ s: scoped(q.s), p: q.p, o: scoped(q.o), g: graph }) });
    } catch (e) {
      stream.destroy();
      if (e.code === '57014') throw new Error(`시간 제한(${session.timeouts.statement}초)을 넘어 멈췄습니다. --timeout으로 늘리거나 --only로 나눠 적재하세요.`);
      throw new Error(scrub(e.message, conn.password));
    }
    stream.end();
    await once(stream, 'finish');
    const asOf = session.asOf;
    await session.close();
    session = null;
    const emitted = counts.reduce((n, c) => n + c.quads, 0);
    if (!emitted) throw new Error('매핑이 아무 사실도 만들지 못했습니다(읽은 행이 없거나 모든 값이 비어 있습니다).');

    // 2. 모델 사실.
    const modelPart = await modelQuads(model.filter((f) => f.kind !== 'rules'), modelGraph(modelHash.slice(0, 16)), warnings);
    if (modelPart.triples) await writeFile(made.model, modelPart.text);

    // 3. 확인: 만든 파일을 저장소에 넣어 보고, 들어간 수를 실행기가 낸 수와 견준다.
    const store = await openStore();
    let distinct, modelDistinct = 0;
    try {
      await store.put(id, { data: made.data, ...(modelPart.triples ? { model: made.model } : {}) });
      distinct = await store.count(id, dataGraph(id));
      if (modelPart.triples) modelDistinct = await store.count(id, modelGraph(modelHash.slice(0, 16)));
    } finally {
      await store.close();
    }
    if (!(distinct > 0 && distinct <= emitted)) throw new Error(`적재본을 확인하지 못했습니다: 실행기가 낸 쿼드는 ${emitted}개인데 저장소에는 ${distinct}개가 들어갔습니다.`);

    // TriplesMap마다: 행 수는 그 맵의 논리 테이블에서 읽은 것, 쿼드 수는 조인 단계까지 합친 것.
    const maps = [];
    for (const c of counts) { const m = maps.find((x) => x.map === c.map); if (m) m.quads += c.quads; else maps.push({ ...c }); }
    const manifest = {
      format: FORMAT, id, asOf, createdAt: new Date().toISOString(),
      source: { kind: 'postgres', connection: conn.name ?? conn.source, fingerprint: 'sha256:' + sha256(`postgres://${conn.host}:${conn.port}/${conn.database}`) },
      base, mappings: mappings.map((f) => ({ path: f.path, sha256: sha256(f.text) })),
      model: { hash: 'sha256:' + modelHash, graph: modelPart.triples ? modelGraph(modelHash.slice(0, 16)) : null, files: model.map((f) => ({ path: f.path, sha256: sha256(f.text) })), triples: modelDistinct },
      executor: 'axioth ' + (await version()), store: store.engine,
      ...(values.only?.length ? { only: values.only } : {}), ...(limitRows ? { limitRows } : {}),
      graph: dataGraph(id), maps,
      // emitted: 실행기가 낸 줄 수(같은 사실이 여러 번 나올 수 있다). distinct: 저장소에 들어간 서로 다른 사실의 수.
      triples: { emitted, distinct },
      data: { bytes, sha256: hash.digest('hex') },
      seconds: Math.round((Date.now() - started) / 100) / 10,
      warnings,
    };
    await made.commit(manifest);
    made = null;
    // 4. 여기서 지금 쓰는 적재본이 바뀐다.
    const pointer = await setCurrent(dir, id);
    const gone = await prune(dir, keep);

    for (const m of maps) console.log(`${m.map}: ${m.rows.toLocaleString('en')}행 → 쿼드 ${m.quads.toLocaleString('en')}개`);
    console.log(`적재본 ${id}: 사실 ${distinct.toLocaleString('en')}개(낸 쿼드 ${emitted.toLocaleString('en')}개)${modelDistinct ? `, 모델 ${modelDistinct.toLocaleString('en')}개` : ''}. 기준 시각 ${asOf}`);
    for (const w of warnings) console.log(`주의: ${w}`);
    console.log(`지금 쓰는 적재본을 바꿨습니다${pointer.previous ? ` (이전: ${pointer.previous}. 되돌리려면 axioth loads rollback)` : ''}.`);
    if (gone.length) console.log(`오래된 적재본 ${gone.length}개를 지웠습니다: ${gone.join(', ')}`);
    return 0;
  } catch (e) {
    if (made) await made.abort().catch(() => {});
    throw e;
  } finally {
    if (session) await session.close().catch(() => {});
    await unlock();
  }
}
