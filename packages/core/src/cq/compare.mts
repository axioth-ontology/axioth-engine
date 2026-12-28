// 두 시점의 분석 결과를 견준다. 앞의 것은 지난번에 --json으로 저장해 둔 결과다.
// 온톨로지나 질문을 고친 뒤 "무엇이 열렸고 무엇이 깨졌는가"를 알려 준다.

import type { Analysis as AnalysisResult } from './analyze.mjs';

export type Analysis = AnalysisResult & { generatedAt?: string };
export type Changes = ReturnType<typeof compare>;

const names = (xs: Iterable<string>) => new Set(xs);
const minus = (a: Set<string>, b: Set<string>) => [...a].filter((x) => !b.has(x)).sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));

/**
 * @param before 지난번 결과 (analyze의 반환값을 JSON으로 저장한 것)
 * @param after 이번 결과
 */
export function compare(before: Analysis, after: Analysis) {
  const was = new Map(before.questions.map((q) => [q.id, q.status]));
  const now = new Map(after.questions.map((q) => [q.id, q.status]));
  const both = [...now.keys()].filter((id) => was.has(id));
  const sortIds = (xs: string[]) => xs.sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
  const missing = (r: Analysis) => names(r.questions.filter((q) => q.status !== 'held').flatMap((q) => q.missing));
  const untouched = (r: Analysis) => names(r.terms.filter((t) => t.coverage === 'none' && t.kind !== 'annotationProperty').map((t) => t.name));
  const defined = (r: Analysis) => names(r.terms.map((t) => t.name));
  const flagged = (r: Analysis) => new Map(r.problems.filter((p) => p.level !== 'note').map((p) => [`${p.code} ${p.id ?? ''} ${p.detail ?? ''}`, p]));
  const pBefore = flagged(before), pAfter = flagged(after);
  const changes = {
    since: before.generatedAt,
    answerable: { before: before.summary.answerable, after: after.summary.answerable },
    questions: {
      opened: sortIds(both.filter((id) => now.get(id) === 'answerable' && was.get(id) !== 'answerable')),
      regressed: sortIds(both.filter((id) => was.get(id) === 'answerable' && now.get(id) === 'pending')),
      held: sortIds(both.filter((id) => now.get(id) === 'held' && was.get(id) !== 'held')),
      added: minus(names(now.keys()), names(was.keys())),
      removed: minus(names(was.keys()), names(now.keys())),
    },
    terms: { added: minus(defined(after), defined(before)), removed: minus(defined(before), defined(after)) },
    toBuild: { resolved: minus(missing(before), missing(after)), added: minus(missing(after), missing(before)) },
    untouched: { added: minus(untouched(after), untouched(before)), removed: minus(untouched(before), untouched(after)) },
    problems: { added: [...pAfter].filter(([k]) => !pBefore.has(k)).map(([, p]) => p), resolved: [...pBefore].filter(([k]) => !pAfter.has(k)).map(([, p]) => p) },
  };
  const anyChanges = [changes.questions, changes.terms, changes.toBuild, changes.untouched, changes.problems].some((group) => Object.values(group).some((xs) => xs.length));
  return { ...changes, any: anyChanges };
}
