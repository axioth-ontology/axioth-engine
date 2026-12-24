// 무엇을 발행할지: 사람이 적은 이름을 적재본의 클래스와 속성으로 풀고, 뺀 속성이 추론을 거쳐 새어 나가지 않게 한다.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LIMITS, needsLoop } from '@axioth/core/inference';
import { loadDir } from '../loads.mjs';
import { derivedGraph, openStore } from '../store/graph-store.mjs';

const plain = (name) => { try { return decodeURIComponent(name); } catch { return name; } };
/** IRI의 끝 이름. */
export const short = (iri) => plain(iri.split(/[/#:]/).filter(Boolean).pop() ?? iri);

/**
 * 사람이 적은 이름(IRI 전체, <IRI>, 끝 이름)을 IRI로. 없거나 여럿이면 멈춘다: 잘못 적은 이름을 못 본 척하면 빼려던 것이 나간다.
 * @param {string} given @param {Iterable<string>} known @param {string} what
 */
export function resolveName(given, known, what) {
  const name = given.replace(/^<(.*)>$/, '$1');
  const all = [...known];
  if (all.includes(name)) return name;
  const same = all.filter((iri) => short(iri) === plain(name)).sort();
  if (same.length === 1) return same[0];
  if (same.length) throw new Error(`${what} "${given}"가 여럿입니다. IRI 전체로 적으세요.\n${same.map((i) => '  ' + i).join('\n')}`);
  throw new Error(`적재본에 ${what} "${given}"가 없습니다.\n있는 것:\n${all.sort().slice(0, 30).map((i) => '  ' + i).join('\n')}${all.length > 30 ? `\n  … 그 밖에 ${all.length - 30}개` : ''}`);
}

/** 규칙들에서 이 속성들을 전제로 삼는 것을 뺀다. 하위 속성을 한꺼번에 보는 규칙은 그 속성만 뺀다. */
export function rulesWithout(rules, excluded) {
  const out = [];
  let changed = false;
  for (const rule of rules) {
    if (rule.body.some((t) => excluded.has(t.p.slice(1, -1)))) { changed = true; continue; }
    if (rule.values && rule.values.iris.some((i) => excluded.has(i))) {
      changed = true;
      const iris = rule.values.iris.filter((i) => !excluded.has(i));
      if (iris.length) out.push({ ...rule, values: { ...rule.values, iris } });
      continue;
    }
    out.push(rule);
  }
  return { rules: out, changed };
}

/**
 * 발행에 쓸 파생 사실. 뺀 속성을 전제로 삼는 규칙이 있으면(예: 이메일 ⊑ 연락처) 그 규칙 없이 추론을 다시 돌린다:
 * 그러지 않으면 뺀 속성의 값이 다른 이름으로 나간다. 적재본은 바꾸지 않는다.
 * @returns {Promise<{ derived: string | string[] | undefined, without: string[], capped: boolean }>}
 */
export async function derivedFacts(dir, manifest, files, excluded) {
  const same = { derived: files.derived, without: [], capped: Boolean(manifest.inference?.capped) };
  if (!files.derived || !excluded.length) return same;
  const { rules: all } = JSON.parse(await readFile(join(loadDir(dir, manifest.id), 'rules.json'), 'utf8'));
  const { rules, changed } = rulesWithout(all, new Set(excluded));
  if (!changed) return same;
  const graph = derivedGraph(manifest.id);
  const store = await openStore();
  try {
    await store.put(manifest.id, { data: files.data, ...(files.model ? { model: files.model } : {}) });
    const result = await store.derive(manifest.id, {
      rules, loop: needsLoop(rules), graphs: { data: manifest.graph, model: manifest.model?.graph ?? null, derived: graph },
      limits: { rounds: LIMITS.rounds, ruleSeconds: LIMITS.ruleSeconds, maxDerived: manifest.inference.maxDerived },
    });
    const texts = [];
    if (result.derived) await store.dump(manifest.id, graph, (text) => { texts.push(text); });
    return { derived: texts, without: excluded, capped: same.capped || Boolean(result.capped) };
  } finally {
    await store.close();
  }
}
