// axioth explain: 사실 하나가 원본에 있는지 추론으로 얻은 것인지, 추론이면 어떤 규칙이 어떤 전제에서 만들었는지 한 단계를 보여 준다.
// 유도 기록을 따로 저장하지 않는다. 물을 때, 그 적재본을 만든 규칙의 전제를 그래프에서 다시 찾는다.
import { parseArgs } from 'node:util';
import { type Term, type Rule, explainTriple, termSparql } from '@axioth/core/inference';
import { filesOf, graphsOf, loadDir, readCurrent, readManifest, storeDir } from '../loads.mjs';
import { readJson } from '../config.mjs';
import { projectRoot } from '../project.mjs';
import { kindOf, openStore } from '../store/graph-store.mjs';
import { join } from 'node:path';

export const HELP = `axioth explain <주어> <술어> <목적어> [옵션]

  사실 하나가 원본인지 추론으로 얻은 것인지 알려 주고, 추론이면 한 단계를 되짚는다: 어떤 규칙이, 모델의 어떤 공리로, 어떤 사실에서 만들었는지.
  전제가 다시 추론된 사실이면 그 사실로 한 번 더 물으면 된다.

  용어는 IRI(<…> 또는 그대로)나 리터럴("글", "글"@ko, "3"^^<데이터타입 IRI>)로 적는다. 빈 노드가 든 사실은 물을 수 없다.

  --load <id>          지금 쓰는 것 말고 이 적재본에 묻는다
  --json               결과를 JSON으로 낸다: { asserted, derived, derivations: [{ rule, label, axiom: { text, file, line }, premises: [{ s, p, o, derived }] }] }`;

/** 명령줄에 적은 용어 하나를 읽는다. */
export function parseTerm(text: string): Term {
  const t = String(text).trim();
  let m;
  if ((m = t.match(/^<([^<>\s]+)>$/))) return { type: 'uri', value: m[1] };
  if ((m = t.match(/^"((?:[^"\\]|\\.)*)"(?:@([A-Za-z][A-Za-z0-9-]*)|\^\^<([^<>\s]+)>)?$/s))) {
    const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
    const value = m[1].replace(/\\(.)/g, (_, c: string) => escapes[c] ?? c);
    return { type: 'literal', value, ...(m[2] ? { 'xml:lang': m[2] } : m[3] ? { datatype: m[3] } : {}) };
  }
  if (/^_:/.test(t)) throw new Error('빈 노드가 든 사실은 설명하지 못합니다(질의에서 빈 노드를 가리킬 수 없습니다).');
  if (/^[A-Za-z][A-Za-z0-9+.\-]*:\S+$/.test(t)) return { type: 'uri', value: t };
  throw new Error(`용어를 읽지 못했습니다: ${t}. IRI는 <…>로, 리터럴은 "…"로 적으세요.`);
}

const show = (t: Term) => (t.type === 'uri' ? `<${t.value}>` : t.type === 'bnode' ? `_:${t.value}` : termSparql(t));

export default async function explain(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { load: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) { console.log(HELP); return 0; }
  if (positionals.length !== 3) throw new Error('주어, 술어, 목적어 셋을 적으세요. axioth explain --help');
  const [s, p, o] = positionals.map(parseTerm);
  if (s.type !== 'uri' || p.type !== 'uri') throw new Error('주어와 술어는 IRI여야 합니다.');

  const dir = await storeDir(await projectRoot());
  const id = values.load ?? (await readCurrent(dir))?.id;
  if (!id) throw new Error('적재본이 없습니다. `axioth load`로 만드세요.');
  const manifest = await readManifest(dir, id);
  const graphs = graphsOf(manifest);
  // 이 적재본을 만든 규칙으로만 설명한다. 지금의 모델이 달라졌어도 이 적재본의 사실은 그 규칙에서 나왔다.
  const rules = manifest.inference?.derived ? (await readJson<{ rules: Rule[] }>(join(loadDir(dir, id), 'rules.json')))?.rules ?? [] : [];
  const store = await openStore(kindOf(manifest));
  try {
    await store.put(id, filesOf(dir, id, manifest));
    const result = await explainTriple(rules, { s, p, o }, {
      ask: async (pattern: string, scope: string) => {
        if (scope === 'derived' && !graphs.derived) return false;
        const result = await store.query(id, `ASK { ${pattern} }`, { graphs: scope === 'derived' && graphs.derived ? [graphs.derived] : graphs.asserted });
        if (result.form !== 'ASK') throw new Error('Expected ASK result');
        return result.value;
      },
      select: async (sparql: string) => {
        const result = await store.query(id, sparql);
        if (result.form !== 'SELECT') throw new Error('Expected SELECT result');
        return result.rows;
      },
    });
    if (values.json) console.log(JSON.stringify({ load: id, ruleSetHash: manifest.inference?.ruleSetHash ?? null, ...result }, null, 2));
    else {
      const fact = `${show(s)} ${show(p)} ${show(o)}`;
      if (result.asserted) console.log(`원본 사실입니다: ${fact}`);
      else if (!result.derived) {
        console.log(`이 적재본에 없는 사실입니다: ${fact}`);
        // ex:Book처럼 적으면 그것이 통째로 IRI가 되어 언제나 없는 사실이다.
        const short = positionals.find((t) => /^<?(?!(urn|mailto|tel|tag|data|did):)[A-Za-z][\w.-]*:(?!\/)/i.test(t.trim()));
        if (short) console.log(`  ${short}: 줄인 이름은 풀지 않습니다. 온전한 IRI로 적으세요(axioth query의 결과에 나온 그대로).`);
      }
      else {
        console.log(`추론으로 얻은 사실입니다: ${fact}`);
        if (!result.derivations.length) console.log('  어느 규칙에서 나왔는지 찾지 못했습니다.');
        for (const d of result.derivations) {
          console.log(`\n  ${d.label} (${d.rule}): ${d.axiom.text}${d.axiom.file ? `  [${d.axiom.file}${d.axiom.line ? ':' + d.axiom.line : ''}]` : ''}`);
          for (const t of d.premises) console.log(`    ${t.derived ? '추론' : t.derived === null ? '    ' : '원본'}  ${show(t.s)} ${show(t.p)} ${show(t.o)}`);
        }
      }
    }
    console.error(`적재본 ${id}${manifest.inference?.ruleSetHash ? `, 이 적재본을 만든 규칙 기준(${manifest.inference.ruleSetHash.slice(7, 19)})` : ''}`);
    return 0;
  } finally {
    await store.close();
  }
}
