// axioth cq run: 프로젝트의 역량 질문(queries/manifest.json)을 지금 쓰는 적재본에 실행하고 판정한다.
// 실행과 판정은 Workspace의 실행 탭과 같은 코드다(@axioth/core/cq/run.mjs). 이 컴퓨터의 파일만 읽고 네트워크를 쓰지 않는다.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { type Run, LOCAL_ENGINE, RUN_WARNINGS, coreShacl, inferenceDependent, outcomeOf, projectNamespace, report, runAll, shapeQueries, withoutValues } from '@axioth/core/cq/run.mjs';
import { dirOf, findManifest, inputBasis, readManifest as readQuestions, withBasis } from '@axioth/core/cq/verdict.mjs';
import { MODEL_KINDS, kindOf } from '@axioth/core/file-kinds';
import { type Rule, LIMITS, defaultMaxDerived, hierarchyRules } from '@axioth/core/inference';
import { metricService } from '../metrics/service.mjs';
import { graphHost } from '../serve/graph-host.mjs';
import { readJson } from '../config.mjs';
import { inputFingerprint, recordRun } from '../cq-record.mjs';
import { modelPartsOf, ruleSecondsFor, sha256 } from '../inference.mjs';
import { filesOf, graphsOf, loadDir, readCurrent, readManifest, storeDir } from '../loads.mjs';
import { projectRoot, projectFiles, readSettings, uploadPrefix } from '../project.mjs';
import { lastReceived, withReceived } from '../received.mjs';
import { kindOf as storeOf, openStore, shaclGraph } from '../store/graph-store.mjs';

export const HELP = `axioth cq run [옵션]

  프로젝트의 역량 질문을 지금 쓰는 적재본에 실행해 판정하고, 판정 보고서를 쓴다.
  질문은 queries/manifest.json에서 읽는다: 질문마다 질의 파일(.rq)을 기본 입력값으로 실행해 기대한 답과 견주거나,
  SHACL 셰이프 코드로 검사한다. 보고서는 Workspace가 읽는 것과 같은 꼴이고, 실행기 이름은 ${LOCAL_ENGINE}이다.

  --metrics              별도 모드. 모든 확정 지표 버전의 질문만 재검증한다. 값 없이 표준 출력으로 내며 --json만 함께 쓴다
  --load <id>            지금 쓰는 것 말고 이 적재본에 실행한다
  --manifest <파일>      질문 목록. 기본: 프로젝트 폴더의 queries/manifest.json
  --compare-inference    추론으로 얻은 사실 없이도 한 번 더 실행해, 두 판정과 추론에 기대는 질문의 목록을 함께 낸다
  --ns <IRI>             프로젝트의 이름공간. 답에서 이것을 떼고 기대한 값과 견준다. 기본: 온톨로지에서 가장 많이 선언된 이름공간
  --out <파일>           보고서를 쓸 곳. 기본: reports/cq-verification.local.json (질문 목록의 queries 폴더 옆)
  --no-save              보고서를 쓰지 않는다
  --include-values       보고서에 질문마다 나온 답의 값을 넣는다. 기본은 넣지 않는다(아래)
  --json                 보고서를 표준 출력에 JSON으로 낸다

질의는 적재본의 원본 사실, 모델 사실, 추론으로 얻은 사실을 한 그래프처럼 본다. 보고서에는 그 적재본의 추론 프로필과
규칙 집합의 해시를 적고, 판정의 기준(basis)에도 넣는다: 추론 설정이 다르면 이전 판정으로 본다.
SHACL 검증은 원본 사실에 계층(하위 클래스, 하위 속성)으로 얻은 사실만 더해서 본다. 정의역·치역으로 얻은 타입은 넣지 않는다.
실패하거나 실행하지 못한 질문이 있으면 종료 코드 1로 끝난다.

보고서에는 기본으로 자료의 값을 넣지 않는다: 질문마다 통과·실패, 나온 답의 수, 기대한 답과 맞은 수·빠진 수·남은 수만 적는다.
보고서는 프로젝트 폴더에 쓰여 저장소에 커밋되거나 axioth push로 Workspace 서버에 올라갈 수 있기 때문이다.
--include-values를 주면 답의 값(데이터베이스에서 읽은 값)과 실행 오류의 글까지 넣는다. 그 파일이 커밋되거나 올라가면 그 값도 함께 나간다.`;

const MARK: Record<string, string> = { pass: '통과', fail: '실패', error: '오류', todo: '보류', none: '없음' };
const countsOf = (run: Run) => {
  const n = { pass: 0, fail: 0, error: 0, todo: 0 };
  for (const r of run.results) {
    const outcome = outcomeOf(r);
    if (outcome !== 'none') n[outcome]++;
  }
  return n;
};
const summary = (n: ReturnType<typeof countsOf>) => `통과 ${n.pass}, 실패 ${n.fail}, 오류 ${n.error}, 보류 ${n.todo}`;

/**
 * 사람이 터미널에서 치는 명령. "사람이 이 입력으로 실행했다"는 기록은 여기서만 남긴다(프로젝트 폴더 밖에):
 * MCP의 axioth_run_cqs는 행 값이 꺼져 있으면 이 기록과 같은 입력일 때만 실행한다.
 * MCP가 띄우는 실행은 이 함수를 지나지 않으므로(mcp/run-questions.mjs), 행 값이 켜져 있든 꺼져 있든 기록을 남길 수 없다.
 */
export default async function cqRun(argv: string[]) {
  if (argv.includes('--metrics') && !argv.includes('--help') && !argv.includes('-h')) {
    const { values } = parseArgs({ args: argv, options: { metrics: { type: 'boolean' }, json: { type: 'boolean' } } });
    const dir = await storeDir(await projectRoot());
    const graph = graphHost(dir, { timeoutSeconds: 30 });
    try {
      const run = metricService(dir, graph);
      const { metrics } = await run('list');
      if (!metrics.length) throw new Error('확정된 지표가 없습니다.');
      const results = [];
      for (const { id, version } of metrics) {
        try {
          const report = await run('check', { id, version });
          results.push({ id, version, loadId: report.loadId, passed: report.passed, checks: report.results.map(r => r.passed) });
        } catch {
          results.push({ id, version, passed: false, error: 'metric_check' });
        }
      }
      if (values.json) console.log(JSON.stringify({ results }));
      else for (const r of results) console.log(`${r.id}@${r.version} ${r.passed ? MARK.pass : r.error ? MARK.error : MARK.fail}`);
      return results.every(r => r.passed) ? 0 : 1;
    } finally {
      await graph.close();
    }
  }
  const { code, ran } = await runQuestions(argv);
  if (ran) await recordRun(ran.dir, ran);
  return code;
}

/**
 * 질문을 실행하고 판정한다. 누가 실행했는지는 모르고, 실행 기록을 남기지 않는다.
 * @param {string[]} argv @param {{ onlyInputs?: string }} [options] onlyInputs: 읽은 파일의 지문이 이것일 때만 실행한다
 * @returns {Promise<{ code: number, ran?: { dir: string, fingerprint: string, manifest: string, questions: number } }>}
 */
export async function runQuestions(argv: string[], { onlyInputs }: { onlyInputs?: string } = {}) {
  const { values } = parseArgs({ args: argv, options: {
    load: { type: 'string' }, manifest: { type: 'string' }, 'compare-inference': { type: 'boolean' }, ns: { type: 'string' },
    out: { type: 'string' }, 'no-save': { type: 'boolean' }, 'include-values': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return { code: 0 }; }
  const say = values.json ? console.error : console.log;
  const root = await projectRoot();
  const settings = await readSettings(root);
  const folder = resolve(root, settings.dir ?? '.');
  const files = (await projectFiles(folder, MODEL_KINDS).catch((e) => { if (e.code === 'ENOENT') return []; throw e; })).map((f) => ({ ...f, sha256: sha256(f.text) }));

  const wanted = values.manifest === undefined ? null : relative(folder, resolve(values.manifest)).split(sep).join('/');
  const manifestFile = wanted === null ? findManifest(files) : files.find((f) => f.path === wanted);
  if (!manifestFile) throw new Error(wanted === null ? `질문 목록(queries/manifest.json)을 ${folder}에서 찾지 못했습니다.` : `질문 목록 ${values.manifest}이 프로젝트 폴더(${folder}) 안에 없습니다.`);
  let list: ReturnType<typeof readQuestions>;
  try { list = readQuestions(manifestFile.text); } catch (e) { throw new Error(`질문 목록 ${manifestFile.path}을 읽지 못했습니다: ${e instanceof Error ? e.message : String(e)}`); }
  if (!list.length) throw new Error(`질문 목록 ${manifestFile.path}에 질문이 없습니다.`);
  // 행 값이 꺼진 MCP가 띄운 실행: 지금 읽은 파일이 사람이 마지막으로 실행한 것과 같을 때만 돈다.
  // 견주는 것은 이 프로세스가 실제로 읽은 내용이다(확인한 뒤에 파일이 바뀌는 틈이 없다).
  const fingerprint = inputFingerprint(files);
  if (onlyInputs !== undefined && onlyInputs !== fingerprint) throw new Error('질문 목록이나 질의 파일이 사람이 마지막으로 실행한 뒤에 바뀌었습니다. 실행하지 않았습니다.');
  const shapeFiles = files.filter((f) => f.kind === 'shapes');
  const shapes = shapeQueries(shapeFiles);
  // 폴더에 모델이 없으면 적재가 받아 둔 프로젝트의 것으로 본다. 판정의 기준(inputs)에는 폴더의 파일만 적는다.
  const withModel = withReceived(files, await lastReceived(root));
  const ownNs = values.ns ?? projectNamespace(withModel);
  // SPARQL 제약이 없는 셰이프로 검사하는 질문이 있을 때만 SHACL Core 검증기를 돌린다(그래프 전체를 넘겨야 해서 무겁다).
  const needsCore = list.some((e) => !e.file && e.shape && shapes[e.shape] && !shapes[e.shape].query && !shapes[e.shape].sparql);

  const dir = await storeDir(root);
  const id = values.load ?? (await readCurrent(dir))?.id;
  if (!id) throw new Error('적재본이 없습니다. `axioth load`로 만드세요.');
  const load = await readManifest(dir, id);
  const graphs = graphsOf(load);
  const inferred = Boolean(graphs.derived);
  if (values['compare-inference'] && (load.inference?.profile ?? 'none') === 'none') throw new Error(`적재본 ${id}는 추론 없이 만든 것이라 견줄 것이 없습니다. \`axioth infer\`로 추론한 적재본을 만든 뒤 실행하세요.`);

  const warnings: string[] = [];
  if (load.limitRows) warnings.push(RUN_WARNINGS.sample);
  if (load.inference?.capped) warnings.push(RUN_WARNINGS.capped);
  const modelNow = 'sha256:' + modelPartsOf(withModel).hash;
  const modelCurrent = !load.model?.hash || load.model.hash === modelNow;
  if (!modelCurrent) warnings.push(RUN_WARNINGS.model);

  const store = await openStore(storeOf(load));
  let withInference, without = null;
  let shacl: { scope: 'asserted' | 'hierarchy'; derived: number; partial?: boolean };
  try {
    await store.put(id, filesOf(dir, id, load));
    // SHACL이 볼 사실: 원본과 모델, 그리고 이 적재본의 규칙 가운데 계층 규칙만으로 얻은 사실. 임시 그래프에 만들고 파일로 남기지 않는다.
    shacl = { scope: 'asserted', derived: 0 };
    if (inferred && Object.keys(shapes).length) {
      const { rules, loop } = hierarchyRules((await readJson<{ rules: Rule[] }>(join(loadDir(dir, id), 'rules.json')))?.rules ?? []);
      if (rules.length) {
        const maxDerived = load.inference && 'maxDerived' in load.inference ? load.inference.maxDerived : undefined;
        const made = await store.derive(id, { rules, loop, graphs: { data: load.graph, model: load.model?.graph ?? null, derived: shaclGraph(id) },
          limits: { rounds: LIMITS.rounds, ruleSeconds: ruleSecondsFor(store, load.triples.distinct), maxDerived: maxDerived ?? defaultMaxDerived(load.triples.distinct) } });
        shacl = { scope: 'hierarchy', derived: made.derived, ...(made.capped ? { partial: true } : {}) };
        if (made.capped) warnings.push(RUN_WARNINGS.shaclCapped);
      }
    }
    // 지문에 들지 않는 판정 보고서는 질의로도 쓰지 못하게 뺀다(질문이 가리켜도 "없는 파일"이다).
    const readable = files.filter((f) => f.kind !== 'verification');
    const once = async (useInference: boolean) => {
      const view = await store.view(id, { graphs: useInference ? [...graphs.asserted, graphs.derived].filter((g): g is string => Boolean(g)) : graphs.asserted });
      const shaclView = await store.view(id, { graphs: useInference && shacl.scope === 'hierarchy' ? [...graphs.asserted, shaclGraph(id)] : graphs.asserted });
      let core = null;
      if (needsCore) core = await coreShacl(shaclView, shapeFiles).catch((e) => { warnings.push(`${RUN_WARNINGS.shaclFailed.slice(0, -1)}: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`); return null; });
      return runAll({ list, manifestPath: manifestFile.path, files: readable, store: view, ownNs, shapes, core, shaclStore: shaclView });
    };
    withInference = await once(true);
    if (values['compare-inference']) without = await once(false);
  } finally {
    await store.close();
  }

  const inference = {
    profile: load.inference?.profile ?? 'none', ruleSetHash: load.inference?.ruleSetHash ?? null,
    ...(load.inference?.rules ? { rules: load.inference.rules } : {}), ...(load.inference?.exclude?.length ? { exclude: load.inference.exclude } : {}),
    derived: load.inference?.derived ?? 0, ...(load.inference?.capped ? { partial: true } : {}),
  };
  const loaded = {
    files: (load.model?.files ?? []).map((f) => f.path), triples: load.triples.distinct + (load.model?.triples ?? 0), inferred: inference.derived,
    load: { id, asOf: load.asOf, ...(load.dataFrom ? { dataFrom: load.dataFrom } : {}), model: load.model?.hash ?? null, modelCurrent, ...(load.limitRows ? { sample: true } : {}) },
  };
  const baseReport = { ...report(withInference, loaded, { engine: LOCAL_ENGINE, inference }), values: 'included', shacl };
  // 판정의 기준(basis, inputs)에 적는 경로와 종류는 Workspace가 올라온 파일로 계산하는 것과 같게 한다:
  // 경로에는 axioth push가 붙이는 말을 붙이고, 종류는 올리기의 판단(kindOf) 그대로 적는다.
  const prefix = uploadPrefix(settings.link, folder);
  const named = files.map((f) => ({ ...f, path: prefix + f.path, kind: kindOf(f.path, f.text) }));
  const inputs = inputBasis(named);
  // 검증기가 낸 오류 글은 엔진의 것이라 자료의 값이 섞일 수 있다: withoutValues가 떼어 낸다(화면에는 그대로 보인다).
  const depends = without ? inferenceDependent(without, withInference) : [];
  const body = {
    ...baseReport, inputs,
    ...(warnings.length ? { warnings } : {}),
    ...(without ? { inferenceCompare: { without: { durationMs: without.ms, results: report(without, null).results }, dependsOnInference: depends } } : {}),
  };
  // 기본은 자료의 값을 뺀 보고서다. 답의 값과 실행 오류의 글은 달라고 했을 때만 넣는다.
  const text = withBasis(JSON.stringify(values['include-values'] ? body : withoutValues(body)), named, { inference });

  const question = new Map(list.map((e) => [e.id, e.question ?? '']));
  const before = without && new Map(without.results.map((r) => [r.id, r]));
  for (const r of withInference.results) {
    const o = outcomeOf(r);
    say(`${MARK[o]}  ${before ? `(추론 없이 ${MARK[outcomeOf(before.get(r.id))]})  ` : ''}${r.id}  ${String(question.get(r.id)).replace(/\s+/g, ' ').slice(0, 80)}${r.error ? `\n      ${r.error}` : ''}`);
  }
  const n = countsOf(withInference);
  say(`\n질문 ${list.length}개: ${summary(n)}. 적재본 ${id}, 기준 시각 ${load.asOf}, 추론 ${inference.profile}${inference.derived ? `(얻은 사실 ${inference.derived.toLocaleString('en')}개)` : ''}`);
  if (without) {
    say(`추론 없이: ${summary(countsOf(without))}`);
    say(depends.length ? `추론에 기대는 질문 ${depends.length}개: ${depends.map((d) => `${d.id}(${MARK[d.without]} → ${MARK[d.with]}${d.verdictChanged ? '' : ', 답이나 검사 대상이 달라짐'})`).join(', ')}` : '추론에 기대는 질문이 없습니다.');
  }
  for (const w of warnings) say(`주의: ${w}`);

  if (!values['no-save']) {
    const out = values.out ? resolve(values.out) : join(folder, dirOf(manifestFile.path).replace(/queries\/$/, ''), 'reports', 'cq-verification.local.json');
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, text);
    say(`→ ${out}`);
    if (!values['include-values']) say('  자료의 값은 넣지 않았습니다(판정과 건수만). 답의 값까지 넣으려면 --include-values.');
  }
  // 값을 넣은 보고서는 그 파일이 가는 곳으로 자료의 값도 함께 간다.
  if (values['include-values']) console.error('주의: 이 보고서에는 질문의 답(데이터베이스에서 읽은 값)이 들어 있습니다. 이 파일을 커밋하거나 axioth push로 Workspace 서버에 올리면 그 값도 함께 나갑니다.');
  if (values.json) process.stdout.write(text);
  return { code: n.fail || n.error ? 1 : 0, ran: { dir, fingerprint, manifest: manifestFile.path, questions: list.length } };
}
