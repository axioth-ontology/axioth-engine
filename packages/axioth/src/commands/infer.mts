// axioth infer: 데이터베이스를 다시 읽지 않고, 있는 적재본의 원본 사실에 지금의 모델과 추론 설정으로 추론을 다시 돌려 새 적재본을 만든다.
// 모델이나 규칙 설정만 바뀌었을 때 쓴다. 원래 적재본은 그대로 남는다.
import { copyFile, link, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { inferenceSettings } from '@axioth/core/inference';
import { version } from '../cli.mjs';
import { fileHashes, modelPartsOf, modelQuads, runInference } from '../inference.mjs';
import { FORMAT, KEEP, candidate, cleanCandidates, filesOf, listLoads, lock, newId, prune, readCurrent, readManifest, setCurrent, storeDir } from '../loads.mjs';
import { projectRoot, modelFiles, readSettings } from '../project.mjs';
import { lastReceived, withReceived } from '../received.mjs';
import { screen } from '../screen.mjs';
import { receive } from '../workspace/receive.mjs';
import { chooseStore, kindOf, largeHint, modelGraph, openStore } from '../store/graph-store.mjs';

export const HELP = `axioth infer [옵션]

  있는 적재본의 원본 사실을 그대로 쓰고, 지금의 모델 파일과 추론 설정으로 추론만 다시 돌려 새 적재본을 만든다.
  데이터베이스에 접속하지 않는다. 기준 시각은 원래 적재본의 것이다.

  --from <id>          원본을 가져올 적재본. 없으면 지금 쓰는 적재본
  --inference <프로필> none | rdfs | rdfs-plus. 기본은 프로젝트 설정의 inference.profile, 없으면 rdfs-plus
  --store <저장소>     새 적재본을 만들 저장소: wasm | native. 없으면 axioth store use로 정한 것, 그것도 없으면 원래 적재본의 것.
                       DB를 다시 읽지 않고 적재본을 다른 저장소로 옮길 때도 쓴다
  --env <dev|prod>     모델을 받을 연결(연결이 여럿이고 폴더에 모델이 없을 때)
  --allow-partial      추론이 상한에 걸려 일부만 되어도 지금 쓰는 적재본으로 올린다
  --keep <수>          지금 쓰는 것 말고 남겨 둘 지난 적재본의 수. 기본 ${KEEP}`;

export default async function infer(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    from: { type: 'string' }, inference: { type: 'string' }, 'allow-partial': { type: 'boolean' }, keep: { type: 'string' }, store: { type: 'string' }, env: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  const keepOption = values.keep === undefined ? undefined : Number(values.keep);
  if (keepOption !== undefined && !(Number.isInteger(keepOption) && keepOption >= 0 && keepOption <= 1000)) throw new Error('--keep은 0에서 1000 사이의 정수입니다.');
  const root = await projectRoot();
  const settings = await readSettings(root);
  const inferring = inferenceSettings(settings.inference, values.inference);
  const keep = keepOption ?? (settings.keep !== undefined && Number.isInteger(settings.keep) && settings.keep >= 0 ? settings.keep : KEEP);
  const dir = await storeDir(root);
  const fromId = values.from ?? (await readCurrent(dir))?.id;
  if (!fromId) throw new Error('적재본이 없습니다. `axioth load`로 먼저 만드세요.');
  const from = await readManifest(dir, fromId);
  const kind = await chooseStore(dir, values.store, kindOf(from));
  const store = await openStore(kind);

  const inFolder = await modelFiles(resolve(root, settings.dir ?? '.')).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
  // 폴더에 매핑도 모델도 없으면 연결한 프로젝트의 지금 모델로 추론한다. 받지 못하면 까닭을 말하고 지난번에 받은 것을 쓴다.
  const ours = inFolder.some((f) => ['mapping', 'ontology', 'alignment', 'vendor', 'rules'].includes(f.kind));
  const got = ours ? await lastReceived(root) : await receive(root, { env: values.env }).catch(async (e) => { screen.error(e.message); return lastReceived(root); });
  const { files, hash: modelHash } = modelPartsOf(withReceived(inFolder, got));
  const warnings = (from.warnings ?? []).filter((w) => !/^추론|^표본 적재본에서 추론|^모델 파일|^온톨로지 파일/.test(w));
  if (!files.length) warnings.push('온톨로지 파일을 찾지 못했습니다. 모델 그래프 없이 추론했습니다(만들 규칙이 없습니다).');

  const unlock = await lock(dir);
  let made: Awaited<ReturnType<typeof candidate>> | null = null;
  try {
    await cleanCandidates(dir);
    const id = newId(new Date(), (await listLoads(dir)).at(-1)?.id ?? null);
    made = await candidate(dir, id);
    // 원본 사실은 같은 파일이다: 고쳐 쓰지 않는 파일이라 이름 하나를 더 붙이면 된다(안 되는 파일 시스템에서는 복사한다).
    const source = filesOf(dir, fromId, from).data;
    const destination = made.data;
    await link(source, destination).catch(() => copyFile(source, destination));
    const model = modelGraph(modelHash.slice(0, 16));
    const modelPart = await modelQuads(files.filter((f) => f.kind !== 'rules'), model, warnings);
    if (modelPart.triples) await writeFile(made.model, modelPart.text);

    let distinct, modelDistinct = 0, inferred;
    try {
      await store.put(id, { data: made.data, ...(modelPart.triples ? { model: made.model } : {}) }, { index: made.dir });
      distinct = await store.count(id, from.graph);
      if (distinct !== from.triples.distinct) throw new Error(`적재본 ${fromId}의 원본 파일이 manifest와 다릅니다(${distinct}개, 적힌 수 ${from.triples.distinct}개).`);
      if (modelPart.triples) modelDistinct = await store.count(id, model);
      inferred = await runInference(store, id, { files, settings: inferring, graphs: { data: from.graph, model: modelPart.triples ? model : null }, source: distinct, out: made, sample: Boolean(from.limitRows) });
      if (await store.count(id, from.graph) !== distinct) throw new Error('추론이 원본 그래프를 건드렸습니다. 적재본을 버립니다.');
      await store.seal(id);
    } finally {
      await store.close();
    }
    warnings.push(...inferred.warnings);
    const { inference: _old, warnings: _w, model: _m, triples, ...kept } = from;
    const manifest = {
      ...kept, format: FORMAT, id, createdAt: new Date().toISOString(),
      // 원본 사실은 이 적재본에서 왔다. 그래프 이름(graph)도 그쪽 것이다.
      dataFrom: from.dataFrom ?? fromId,
      model: { hash: 'sha256:' + modelHash, graph: modelPart.triples ? model : null, files: await fileHashes(files), triples: modelDistinct },
      executor: 'axioth ' + (await version()), store: store.engine,
      triples: { emitted: triples.emitted, distinct, derived: inferred.inference.derived },
      inference: inferred.inference, warnings,
    };
    await made.commit(manifest);
    made = null;
    const partial = Boolean(inferred.inference.capped);
    console.log(`적재본 ${id}: ${manifest.dataFrom}의 사실 ${distinct.toLocaleString('en')}개에서 추론 ${inferred.inference.derived.toLocaleString('en')}개(${inferring.profile})${modelDistinct ? `, 모델 ${modelDistinct.toLocaleString('en')}개` : ''}. 기준 시각 ${manifest.asOf}`);
    for (const w of warnings) console.log(`주의: ${w}`);
    const hint = await largeHint(kind, distinct + inferred.inference.derived, 'axioth infer --store native');
    if (hint) console.log(hint);
    if (partial && !values['allow-partial']) {
      console.error(`axioth: 추론이 상한에 걸려 적재본 ${id}를 지금 쓰는 것으로 올리지 않았습니다. 지금 쓰는 적재본은 그대로입니다.\n이대로 쓰려면 --allow-partial 또는 \`axioth loads use ${id} --allow-partial\`.`);
      return 1;
    }
    const pointer = await setCurrent(dir, id, { allowPartial: true });
    const gone = await prune(dir, keep);
    console.log(`지금 쓰는 적재본을 바꿨습니다${pointer.previous ? ` (이전: ${pointer.previous}. 되돌리려면 axioth loads rollback)` : ''}.`);
    if (gone.length) console.log(`오래된 적재본 ${gone.length}개를 지웠습니다: ${gone.join(', ')}`);
    return 0;
  } catch (e) {
    if (made) await made.abort().catch(() => {});
    throw e;
  } finally {
    await unlock();
  }
}
