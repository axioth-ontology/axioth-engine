import type { LoadManifest } from '../loads.mjs';
import type { StoreFiles } from '../store/graph-store.mjs';
import type { RulePlan } from '../store/derive.mjs';
// 무엇을 발행할지: 사람이 적은 이름을 적재본의 클래스와 속성으로 풀고, 뺀 속성이 추론을 거쳐 새어 나가지 않게 한다.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LIMITS, needsLoop } from '@axioth/core/inference';
import { ruleSecondsFor } from '../inference.mjs';
import { loadDir } from '../loads.mjs';
import { derivedGraph, kindOf, openStore } from '../store/graph-store.mjs';

const plain = (name: string) => { try { return decodeURIComponent(name); } catch { return name; } };
/** IRI의 끝 이름. */
export const short = (iri: string) => plain(iri.split(/[/#:]/).filter(Boolean).pop() ?? iri);

/**
 * 사람이 적은 이름(IRI 전체, <IRI>, 끝 이름)을 IRI로. 없거나 여럿이면 멈춘다: 잘못 적은 이름을 못 본 척하면 빼려던 것이 나간다.
 * @param {string} given @param {Iterable<string>} known @param {string} what
 */
export function resolveName(given: string, known: Iterable<string>, what: string) {
  const name = given.replace(/^<(.*)>$/, '$1');
  const all = [...known];
  if (all.includes(name)) return name;
  const same = all.filter((iri: string) => short(iri) === plain(name)).sort();
  if (same.length === 1) return same[0];
  if (same.length) throw new Error(`${what} "${given}"가 여럿입니다. IRI 전체로 적으세요.\n${same.map((i) => '  ' + i).join('\n')}`);
  throw new Error(`적재본에 ${what} "${given}"가 없습니다.\n있는 것:\n${all.sort().slice(0, 30).map((i) => '  ' + i).join('\n')}${all.length > 30 ? `\n  … 그 밖에 ${all.length - 30}개` : ''}`);
}

/** 규칙들에서 담지 않는 속성을 전제로 삼는 것을 뺀다. 하위 속성을 한꺼번에 보는 규칙은 그 속성만 뺀다. without: 그래서 전제에서 빠진 속성. */
export function rulesWithout<R extends { body: { p: string }[], values?: { name: string, iris: string[] } }>(rules: R[], leftOut: (iri: string) => boolean) {
  const out: R[] = [], without = new Set<string>();
  const gone = (iri: string) => leftOut(iri) && Boolean(without.add(iri));
  for (const rule of rules) {
    if (rule.body.map((t) => t.p.startsWith('<') && gone(t.p.slice(1, -1))).some(Boolean)) continue;
    // 값의 목록(VALUES)은 하위 속성일 때만 본다. 하위 클래스를 한꺼번에 보는 규칙에서는 클래스의 목록이다.
    const values = rule.values;
    if (!values || !rule.body.some((t) => t.p === values.name)) { out.push(rule); continue; }
    const iris = values.iris.filter((i) => !gone(i));
    if (iris.length) out.push(iris.length === values.iris.length ? rule : { ...rule, values: { ...rule.values, iris } });
  }
  return { rules: out, without: [...without].sort() };
}

/**
 * 발행에 쓸 파생 사실. 담지 않는 속성(뺀 것, --property로 고르지 않은 것)을 전제로 삼는 규칙이 있으면(예: 이메일 ⊑ 연락처) 그 규칙 없이 추론을 다시 돌린다:
 * 그러지 않으면 담지 않은 속성의 값이 다른 이름으로 나간다. 적재본은 바꾸지 않는다.
 * @param {(property: string) => boolean} leftOut 담지 않는 속성인가(rdf:type에는 늘 아니라고 답한다)
 * @returns {Promise<{ derived: string | string[] | undefined, without: string[], capped: boolean }>}
 */
export async function derivedFacts(dir: string, manifest: LoadManifest, files: StoreFiles, leftOut: (iri: string) => boolean) {
  const same = { derived: files.derived, without: [], capped: Boolean(manifest.inference?.capped) };
  if (!files.derived) return same;
  const { rules: all }: Pick<RulePlan, 'rules'> = JSON.parse(await readFile(join(loadDir(dir, manifest.id), 'rules.json'), 'utf8'));
  const { rules, without } = rulesWithout(all, leftOut);
  if (!without.length) return same;
  // 일부만 추론한 적재본은 다시 추론하면 다른 일부가 나온다: 건수를 적재본과 견줄 수 없다.
  const capped = () => new Error(`담지 않는 속성(${without.slice(0, 5).map(short).join(', ')}${without.length > 5 ? ' …' : ''})이 추론에 쓰여 그 속성 없이 다시 추론해야 하는데, 추론이 상한에 걸려 건수를 적재본과 견줄 수 없습니다. 아무것도 보내지 않았습니다.
프로젝트 설정의 inference.maxDerived를 올리거나 규칙을 줄여 axioth infer로 끝까지 추론한 뒤 다시 발행하세요. 추론 없이 적재해도(axioth load --inference none) 됩니다.`);
  if (same.capped) throw capped();
  const maxDerived = manifest.inference && 'maxDerived' in manifest.inference ? manifest.inference.maxDerived : undefined;
  if (maxDerived === undefined) throw new Error('적재본에 추론 상한이 없습니다.');
  const graph = derivedGraph(manifest.id);
  const store = await openStore(kindOf(manifest));
  try {
    await store.put(manifest.id, { data: files.data, ...(files.model ? { model: files.model } : {}) }, { index: null });
    const result = await store.derive(manifest.id, {
      rules, loop: needsLoop(rules), graphs: { data: manifest.graph, model: manifest.model?.graph ?? null, derived: graph },
      limits: { rounds: LIMITS.rounds, ruleSeconds: ruleSecondsFor(store, manifest.triples.distinct), maxDerived },
    });
    if (result.capped) throw capped();
    const texts: string[] = [];
    if (result.derived) await store.dump(manifest.id, graph, (text) => { texts.push(text); });
    return { derived: texts, without, capped: false };
  } finally {
    await store.close();
  }
}
