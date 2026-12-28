import type { Rule } from '@axioth/core/inference';

export interface RulePlan {
  rules: Rule[];
  loop: boolean;
  limits: { maxDerived: number; rounds: number; ruleSeconds: number };
}
interface RuleEngine {
  apply(rule: Rule, room: number): number | Promise<number>;
  more(rule: Rule): boolean | Promise<boolean>;
  schema?(rules: Rule[], room: number): Promise<number[]>;
}
export interface Derivation {
  derived: number;
  rounds: number;
  seconds: number;
  capped: null | { by: 'rounds'; rule: null } | { by: 'maxDerived'; rule: string } | { by: 'ruleSeconds'; rule: string; seconds: number };
  perRule: { rule: string; derived: number }[];
}

// 추론을 고정점까지 돌리는 차례와 상한. 저장소마다 다른 것은 규칙 하나를 실행하는 법뿐이다: 차례가 한곳에 있어야 두 저장소가 같은 사실, 같은 건수를 낸다.

/**
 * 순서: 계층 사실 → 속성 규칙을 변화가 없을 때까지 → 정의역·치역 → 타입 상속. 타입 사실이 속성 규칙의 전제가 되는 모델이면(loop) 전체를 되풀이한다.
 * 상한: 파생 총량(maxDerived. 규칙마다 남은 만큼만 더하게 해 그 수를 넘지 않는다), 회차(rounds), 규칙 하나의 시간(ruleSeconds. 도는 규칙을 끊지 않고, 넘긴 규칙이 끝난 뒤에 멈춘다).
 * 상한에 걸리면 capped에 어디서 걸렸는지 적고 거기서 멈춘다.
 *   apply: 규칙을 실행해 파생 그래프에 room개까지 더하고, 더한 수를 준다. more: 이 규칙이 만들 것이 아직 남았는가.
 *   schema: 전제가 없는 규칙(계층 사실)을 한꺼번에 실행하고 규칙마다 더한 수를 준다. 없으면 하나씩 한다.
 */
export async function runRules({ rules, loop, limits }: RulePlan, { apply, more, schema }: RuleEngine): Promise<Derivation> {
  const perRule = new Map(rules.map((r) => [r.id, 0]));
  let total = 0, rounds = 0, capped: Derivation["capped"] = null;
  const started = Date.now();
  const add = (rule: Rule, n: number) => { total += n; perRule.set(rule.id, (perRule.get(rule.id) ?? 0) + n); };
  const run = async (rule: Rule) => {
    const room = limits.maxDerived - total;
    // 자리가 없으면 더하지 않는다. 이 규칙이 만들 것이 남아 있을 때만 상한에 걸린 것이다.
    if (room <= 0) { if (await more(rule)) capped = { by: 'maxDerived', rule: rule.id }; return 0; }
    const t0 = Date.now();
    const added = await apply(rule, room);
    add(rule, added);
    if (added === room && await more(rule)) capped = { by: 'maxDerived', rule: rule.id };
    else if ((Date.now() - t0) / 1000 > limits.ruleSeconds) capped = { by: 'ruleSeconds', rule: rule.id, seconds: Math.round((Date.now() - t0) / 100) / 10 };
    return added;
  };
  const layer = (name: string) => rules.filter((r) => r.layer === name);
  const facts = layer('schema');
  if (schema && facts.length && facts.length < limits.maxDerived) (await schema(facts, limits.maxDerived)).forEach((n, i) => add(facts[i], n));
  else for (const r of facts) { if (capped) break; await run(r); }
  for (let pass = 0; !capped; pass++) {
    let changed = 0;
    // 속성 규칙은 서로의 결과를 전제로 삼는다: 한 회차에 아무것도 늘지 않을 때까지.
    for (let quiet = false; !quiet && !capped; ) {
      if (rounds >= limits.rounds) { capped = { by: 'rounds', rule: null }; break; }
      rounds++;
      let added = 0;
      for (const r of layer('property')) { if (capped) break; added += await run(r); }
      changed += added;
      quiet = added === 0;
    }
    for (const name of ['domainRange', 'type']) for (const r of layer(name)) { if (capped) break; changed += await run(r); }
    // 타입 사실이 다시 속성 규칙을 움직이는 모델이 아니면 한 번으로 끝난다.
    if (!loop || changed === 0) break;
    if (pass + 1 >= limits.rounds) { capped = { by: 'rounds', rule: null }; break; }
  }
  return { derived: total, rounds, capped, seconds: Math.round((Date.now() - started) / 100) / 10, perRule: [...perRule].map(([rule, derived]) => ({ rule, derived })) };
}
