import type { Term as RdfTerm } from '@rdfjs/types';
import type { Term } from '@axioth/core/r2rml-values';
import type { Rule, InferenceSettings } from '@axioth/core/inference';
import type { GraphStore } from './store/graph-store.mjs';
import type { RulePlan, Derivation } from './store/derive.mjs';

export interface InferenceSummary extends Pick<InferenceSettings, 'profile' | 'rules' | 'exclude'>, Omit<Derivation, 'perRule'> {
  graph: string | null;
  maxDerived?: number;
  ruleSetHash: string | null;
  ruleCount?: number;
  sample?: true;
  perRule: { id: string; rule: Rule['rule']; axiom: string; derived: number }[];
}
interface ModelFile { path: string; kind: string; text: string }
export interface InferenceOptions {
  files: ModelFile[];
  settings: InferenceSettings;
  graphs: { data: string; model: string | null };
  source: number;
  out: { derived: string; rules: string };
  sample?: boolean;
  limits?: Partial<RulePlan['limits']>;
}

// 적재 시점 추론: 모델에서 규칙을 만들고(@axioth/core/inference), 저장소에서 실행하고(GraphStore.derive), 파생 사실을 파일로 내려 쓴다.
// 원본 그래프는 바꾸지 않는다. 파생 사실은 urn:axioth:load:<id>:derived에만 있다.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { Parser } from 'n3';
import { contentHash } from '@axioth/core/content-hash';
import { asTurtle } from '@axioth/core/cq/formats.mjs';
import { LIMITS, compileRules, defaultMaxDerived, readAxioms, ruleSetHash } from '@axioth/core/inference';
import { quadLine } from '@axioth/core/r2rml-values';
import { writeOut } from './out-file.mjs';
import { derivedGraph } from './store/graph-store.mjs';

/** 규칙 하나의 시간 상한. 디스크 저장소는 큰 자료를 맡으므로 원본 사실 100만 개마다 그만큼 늘린다. */
export const ruleSecondsFor = (store: { kind?: string }, source: number) => LIMITS.ruleSeconds * (store.kind === 'native' ? Math.max(1, Math.ceil(source / 1e6)) : 1);
/** 파생 총량의 기본 상한. 내장 저장소의 500만은 메모리 때문이다. 디스크 저장소는 원본의 두 배까지 둔다(5,000만을 넘지 않는다). */
const maxDerivedFor = (store: { kind?: string }, source: number) => (store.kind === 'native' ? Math.max(defaultMaxDerived(source), Math.min(LIMITS.derivedFactor * source, 50_000_000)) : defaultMaxDerived(source));

/**
 * 적재본에 추론을 실행한다. 그 적재본은 이미 저장소에 들어 있어야 한다(원본과 모델).
 *   files: 모델 파일과 rules.json. source: 원본 사실의 수(파생 상한의 기준). out: 파생 사실과 규칙을 쓸 파일.
 * @returns {Promise<{ inference: object, warnings: string[] }>} manifest의 inference 블록과 경고
 */
export async function runInference(store: Pick<GraphStore, 'derive' | 'dump'> & { kind?: string }, id: string, { files, settings, graphs, source, out, sample = false, limits = {} }: InferenceOptions): Promise<{ inference: InferenceSummary; warnings: string[] }> {
  const warnings: string[] = [];
  const base = { profile: settings.profile, rules: settings.rules, exclude: settings.exclude };
  if (settings.profile === 'none' || !Object.values(settings.rules).some(Boolean)) return { inference: { ...base, graph: null, derived: 0, ruleSetHash: null, perRule: [], rounds: 0, seconds: 0, capped: null }, warnings };

  const { axioms, warnings: read } = await readAxioms(files);
  warnings.push(...read);
  const { rules, loop, skipped } = compileRules(axioms, settings);
  const maxDerived = settings.maxDerived ?? maxDerivedFor(store, source);
  const graph = derivedGraph(id);
  const limit = { rounds: LIMITS.rounds, ruleSeconds: ruleSecondsFor(store, source), ...limits, maxDerived };
  const result = rules.length
    ? await store.derive(id, { rules, loop, graphs: { ...graphs, derived: graph }, limits: limit })
    : { derived: 0, rounds: 0, capped: null, seconds: 0, perRule: [] };

  // 파생 사실을 파일로. 다시 읽을 때 이 파일을 원본과 함께 넣는다.
  let lines = 0;
  if (result.derived) {
    lines = await writeOut(out.derived, (write) => store.dump(id, graph, write));
    if (lines !== result.derived) throw new Error(`파생 사실을 내려 쓰다 수가 어긋났습니다: 저장소 ${result.derived}개, 파일 ${lines}개.`);
  }
  // 설명(axioth explain)은 이 적재본을 만든 규칙으로만 한다: 규칙을 함께 보관한다.
  await writeFile(out.rules, JSON.stringify({ rules }, null, 1) + '\n');

  if (result.capped) {
    const cap = result.capped;
    const why = cap.by === 'maxDerived' ? `파생 사실이 상한 ${maxDerived.toLocaleString('en')}개를 넘었습니다`
      : cap.by === 'rounds' ? `규칙을 ${limit.rounds}회차 돌려도 끝나지 않았습니다`
      : `규칙 하나가 ${cap.seconds}초 걸려 시간 제한(${limit.ruleSeconds}초)을 넘었습니다`;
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
      perRule: result.perRule.filter((r) => r.derived).map((r) => {
        const rule = byId.get(r.rule);
        if (!rule) throw new Error(`알 수 없는 규칙: ${r.rule}`);
        return { id: r.rule, rule: rule.rule, axiom: rule.axiom.text, derived: r.derived };
      }),
      rounds: result.rounds, seconds: result.seconds, capped: result.capped, ...(sample ? { sample: true } : {}),
    },
  };
}

export const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
/** manifest에 적을 파일들: 경로, 파일 그대로의 해시, 내용 해시(만든 날짜와 줄바꿈을 뺀 것, @axioth/core/content-hash), 프로젝트에서 받은 것이면 from. */
export const fileHashes = (files: { path: string; text: string; from?: string }[]) => Promise.all(files.map(async (f) => ({ path: f.path, sha256: sha256(f.text), contentHash: await contentHash(f.text), ...(f.from ? { from: f.from } : {}) })));
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';

/** 폴더에서 찾은 파일 가운데 모델을 이루는 것(온톨로지, 정렬, vendor, rules.json)과 그 해시. */
export function modelPartsOf<T extends ModelFile>(found: T[]) {
  const files = found.filter((f) => ['ontology', 'alignment', 'vendor', 'rules'].includes(f.kind));
  return { files, hash: sha256(files.map((f) => `${f.path}\u0000${sha256(f.text)}\n`).join('')) };
}

/** 모델 파일(온톨로지, 정렬, vendor)을 한 그래프의 N-Quads로. 읽지 못한 파일은 경고로 남긴다. */
export async function modelQuads(files: { path: string; text: string }[], graph: string, warnings: string[]) {
  const g: Term = { type: 'iri', value: graph };
  const term = (t: RdfTerm, scope: number): Term => {
    if (t.termType !== 'NamedNode' && t.termType !== 'BlankNode' && t.termType !== 'Literal') throw new Error('지원하지 않는 RDF 항입니다.');
    return (t.termType === 'NamedNode' ? { type: 'iri', value: t.value }
    : t.termType === 'BlankNode' ? { type: 'blank', value: `m${scope}_${t.value.replace(/[^A-Za-z0-9]/g, '_')}` }
    : { type: 'literal', value: t.value, language: t.language || null, datatype: t.language || t.datatype.value === XSD_STRING ? null : t.datatype.value });
  };
  let text = '', triples = 0;
  for (const [i, f] of files.entries()) {
    try {
      if (/\.jsonld$/i.test(f.path)) throw new Error('JSON-LD는 아직 읽지 않습니다');
      const quads = new Parser({ baseIRI: 'file:///' + f.path }).parse(await asTurtle(f.text, f.path));
      for (const q of quads) text += quadLine({ s: term(q.subject, i), p: term(q.predicate, i), o: term(q.object, i), g });
      triples += quads.length;
    } catch (e) {
      warnings.push(`모델 파일 ${f.path}을 읽지 못해 뺐습니다: ${String(e instanceof Error ? e.message : e).split('\n')[0]}`);
    }
  }
  return { text, triples };
}
