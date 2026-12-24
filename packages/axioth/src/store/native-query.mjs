// 디스크 저장소에 넘길 질의를 다시 쓴다. 네이티브 엔진의 명령은 내장 저장소와 두 가지가 다르다:
//   SERVICE   엔진이 정말로 바깥에 요청을 보낸다(끄는 옵션이 없다).
//   데이터셋  질의의 FROM이 볼 그래프를 정한다(밖에서 못박는 옵션이 없다).
// 그래서 사용자의 글을 그대로 넘기지 않는다. 글을 문법대로 읽어 나무로 만들고, SERVICE를 걷어 내고, 데이터셋을 우리가 정한 것으로 바꾸고, 나무에서 새 글을 만든다.
// 엔진이 읽는 것은 우리가 만든 글뿐이라, 글을 끊어 읽는 법의 차이로 낱말을 숨길 수 없다. 만든 글은 읽기 전용 글 검사(@axioth/core/sparql-read)를 한 번 더 지난다.
import sparqljs from 'sparqljs';
import { safeIri } from '@axioth/core/inference';
import { checkQuery } from '@axioth/core/sparql-read';

export class Unreadable extends Error {}

/** 나무의 모든 마디를 한 번씩 본다. 돌려준 것이 있으면 그 자리에 바꿔 넣는다. */
function walk(node, visit) {
  if (!node || typeof node !== 'object') return node;
  const next = visit(node) ?? node;
  if (next.termType && next.termType !== 'Literal' && next.termType !== 'Quad') return next;
  for (const key of Object.keys(next)) if (next[key] && typeof next[key] === 'object') next[key] = walk(next[key], visit);
  return next;
}

/**
 * @param {string} sparql
 * @param {{ graphs: string[], maxRows?: number }} options graphs: 볼 수 있는 그래프 전부. 기본 그래프는 그 합이고, GRAPH로도 이것들만 읽는다. maxRows: SELECT가 만들 행의 상한
 * @returns {string} 엔진에 넘길 글. 읽지 못한 글이면 Unreadable
 */
export function rewriteQuery(sparql, { graphs, maxRows }) {
  let tree;
  try {
    // 변수의 쓰임새(묶지 않은 변수 등)는 엔진이 본다. 여기서는 글의 짜임만 읽는다.
    tree = new sparqljs.Parser(/** @type {any} */ ({ skipValidation: true })).parse(sparql);
  } catch (e) { const line = /line (\d+)/.exec(e.message)?.[1]; throw new Unreadable(line ? `${line}번째 줄 근처` : String(e.message).split('\n')[0]); }
  if (tree.type !== 'query') throw new Error('SELECT, ASK, CONSTRUCT, DESCRIBE 질의가 아닙니다.');
  tree = walk(tree, (node) => {
    if (node.type === 'service') {
      if (!node.silent) throw new Error('SERVICE는 실행하지 않습니다. 질의는 이 적재본만 읽습니다.');
      // SILENT는 실패를 못 본 척하라는 뜻이다: 실패한 SERVICE는 아무것도 묶지 않은 답 하나다.
      return { type: 'group', patterns: [] };
    }
    if (node.termType === 'NamedNode') {
      // 읽는 쪽이 접두어 이름의 역슬래시(ex:a\#)를 풀지 않고 준다.
      const value = node.value.replace(/\\([_~.\-!$&'()*+,;=/?#@%])/g, '$1');
      if (!safeIri(value)) throw new Unreadable(`IRI로 쓸 수 없는 글입니다: ${node.value.slice(0, 100)}`);
      if (value !== node.value) node.value = value;
    }
    // 만드는 쪽이 HAVING 여럿을 잘못 잇는다. 뜻이 같은 && 하나로 묶는다.
    if (node.type === 'query' && node.having?.length > 1) node.having = [node.having.reduce((a, b) => ({ type: 'operation', operator: '&&', args: [a, b] }))];
    return node;
  });
  const top = /** @type {any} */ (tree);
  if (maxRows && top.queryType === 'SELECT') top.limit = Math.min(top.limit ?? Infinity, maxRows);
  delete top.from;
  top.prefixes = {};
  const write = () => new sparqljs.Generator().stringify(top);
  if (checkQuery(write(), { forms: ['SELECT', 'ASK', 'CONSTRUCT', 'DESCRIBE'], maxLength: Infinity })) throw new Unreadable('읽는 질의로 다시 쓰지 못했습니다.');
  const nodes = graphs.map((value) => ({ termType: 'NamedNode', value }));
  top.from = { default: nodes, named: nodes };
  return write();
}
