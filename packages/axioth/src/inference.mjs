// 적재 시점 추론: 모델에서 규칙을 만들고(@axioth/core/inference), 저장소에서 실행하고(GraphStore.derive), 파생 사실을 파일로 내려 쓴다.
// 원본 그래프는 바꾸지 않는다. 파생 사실은 urn:axioth:load:<id>:derived에만 있다.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { Parser } from 'n3';
import { contentHash } from '@axioth/core/content-hash';
import { asTurtle } from '@axioth/core/cq/formats.mjs';
import { LIMITS, compileRules, defaultMaxDerived, readAxioms, ruleSetHash } from '@axioth/core/inference';
import { quadLine } from '@axioth/core/r2rml-values';
import { derivedGraph } from './store/graph-store.mjs';

/**
 * 적재본에 추론을 실행한다. 그 적재본은 이미 저장소에 들어 있어야 한다(원본과 모델).
 * @param {object} store GraphStore @param {string} id
 * @param {{ files: { path: string, kind: string, text: string }[], settings: ReturnType<typeof import('@axioth/core/inference').inferenceSettings>,
 *   graphs: { data: string, model: string | null }, source: number, out: { derived: string, rules: string }, sample?: boolean, limits?: object }} options
 *   files: 모델 파일과 rules.json. source: 원본 사실의 수(파생 상한의 기준). out: 파생 사실과 규칙을 쓸 파일.
 * @returns {Promise<{ inference: object, warnings: string[] }>} manifest의 inference 블록과 경고
 */
export async function runInference(store, id, { files, settings, graphs, source, out, sample = false, limits = {} }) {
  const warnings = [];
  const base = { profile: settings.profile, rules: settings.rules, exclude: settings.exclude };
  if (settings.profile === 'none' || !Object.values(settings.rules).some(Boolean)) return { inference: { ...base, graph: null, derived: 0, ruleSetHash: null, perRule: [], rounds: 0, seconds: 0, capped: null }, warnings };

  const { axioms, warnings: read } = await readAxioms(files);
  warnings.push(...read);
  const { rules, loop, skipped } = compileRules(axioms, settings);
  const maxDerived = settings.maxDerived ?? defaultMaxDerived(source);
  const graph = derivedGraph(id);
  const limit = { rounds: LIMITS.rounds, ruleSeconds: LIMITS.ruleSeconds, ...limits, maxDerived };
  const result = rules.length
    ? await store.derive(id, { rules, loop, graphs: { ...graphs, derived: graph }, limits: limit })
    : { derived: 0, rounds: 0, capped: null, seconds: 0, perRule: [] };

  // 파생 사실을 파일로. 다시 읽을 때 이 파일을 원본과 함께 넣는다.
  let lines = 0;
  if (result.derived) {
    const stream = createWriteStream(out.derived);
    lines = await store.dump(id, graph, async (text) => { if (!stream.write(text)) await once(stream, 'drain'); });
    stream.end();
    await once(stream, 'finish');
    if (lines !== result.derived) throw new Error(`파생 사실을 내려 쓰다 수가 어긋났습니다: 저장소 ${result.derived}개, 파일 ${lines}개.`);
  }
  // 설명(axioth explain)은 이 적재본을 만든 규칙으로만 한다: 규칙을 함께 보관한다.
  await writeFile(out.rules, JSON.stringify({ rules }, null, 1) + '\n');

  if (result.capped) {
    const why = { maxDerived: `파생 사실이 상한 ${maxDerived.toLocaleString('en')}개를 넘었습니다`, rounds: `규칙을 ${limit.rounds}회차 돌려도 끝나지 않았습니다`, ruleSeconds: `규칙 하나가 ${result.capped.seconds}초 걸려 시간 제한(${limit.ruleSeconds}초)을 넘었습니다` }[result.capped.by];
    warnings.push(`추론이 상한에 걸려 일부만 되었습니다: ${why}${result.capped.rule ? ` (규칙: ${result.capped.rule})` : ''}. 이 적재본의 답은 틀릴 수 있습니다.`);
  }
  if (sample && result.derived) warnings.push('표본 적재본에서 추론한 결과입니다. 전체에서 추론한 것과 다릅니다(빠진 행의 사실에서 나올 파생이 없습니다).');
  for (const s of skipped) warnings.push(`추론 규칙을 뺐습니다: ${s}`);
  const byId = new Map(rules.map((r) => [r.id, r]));
  return {
    warnings,
    inference: {
      ...base, graph: result.derived ? graph : null, derived: result.derived, maxDerived,
      ruleSetHash: await ruleSetHash(rules), ruleCount: rules.length,
      // 규칙마다: 어느 공리에서 왔고 몇 개를 만들었나. 아무것도 만들지 않은 규칙은 줄인다.
      perRule: result.perRule.filter((r) => r.derived).map((r) => ({ id: r.rule, rule: byId.get(r.rule).rule, axiom: byId.get(r.rule).axiom.text, derived: r.derived })),
      rounds: result.rounds, seconds: result.seconds, capped: result.capped, ...(sample ? { sample: true } : {}),
    },
  };
}

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
/** manifest에 적을 파일들: 경로, 파일 그대로의 해시, 내용 해시(만든 날짜와 줄바꿈을 뺀 것, @axioth/core/content-hash). */
export const fileHashes = (files) => Promise.all(files.map(async (f) => ({ path: f.path, sha256: sha256(f.text), contentHash: await contentHash(f.text) })));
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';

/** 폴더에서 찾은 파일 가운데 모델을 이루는 것(온톨로지, 정렬, vendor, rules.json)과 그 해시. */
export function modelPartsOf(found) {
  const files = found.filter((f) => ['ontology', 'alignment', 'vendor', 'rules'].includes(f.kind));
  return { files, hash: sha256(files.map((f) => `${f.path}\u0000${sha256(f.text)}\n`).join('')) };
}

/** 모델 파일(온톨로지, 정렬, vendor)을 한 그래프의 N-Quads로. 읽지 못한 파일은 경고로 남긴다. */
export async function modelQuads(files, graph, warnings) {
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
