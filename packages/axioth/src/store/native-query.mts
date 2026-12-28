import { defaultGraphs } from './graph-store.mjs';
import { DataFactory } from 'n3';

interface Lexer {
  next(): string | number | false;
  lex(): string | number;
  yytext: string;
  yylineno: number;
}

// sparqljs exposes its generated Jison lexer on each parser.
declare module 'sparqljs' {
  interface ParserOptions { skipValidation?: boolean }
  interface SparqlParser {
    lexer: Lexer;
    terminals_: Record<string, string>;
  }
}

// 디스크 저장소에 넘길 질의를 다시 쓴다. 네이티브 엔진의 명령은 내장 저장소와 두 가지가 다르다:
//   SERVICE   엔진이 정말로 바깥에 요청을 보낸다(끄는 옵션이 없다).
//   데이터셋  질의의 FROM이 볼 그래프를 정한다(밖에서 못박는 옵션이 없다).
// 그래서 사용자의 글을 그대로 넘기지 않는다. 글을 문법대로 읽어 나무로 만들고, SERVICE를 걷어 내고, 데이터셋을 우리가 정한 것으로 바꾸고, 나무에서 새 글을 만든다.
// 엔진이 읽는 것은 우리가 만든 글뿐이라, 글을 끊어 읽는 법의 차이로 낱말을 숨길 수 없다. 만든 글은 읽기 전용 글 검사(@axioth/core/sparql-read)를 한 번 더 지난다.
// 읽는 쪽과 만드는 쪽(sparqljs)이 뜻을 바꾸는 것으로 알려진 것은 아래에서 하나씩 바로잡고, 모르는 것은 만든 글을 다시 읽어 견주어 막는다: 다르면 묻지 않고 거절한다.
import sparqljs from 'sparqljs';
import { safeIri } from '@axioth/core/inference';
import { checkQuery } from '@axioth/core/sparql-read';

/** 뜻을 지키며 다시 쓸 수 없는 글. */
export class Unreadable extends Error {}

/** 괄호가 이보다 깊게 겹친 질의는 받지 않는다. 읽고 쓰는 일이 깊이의 제곱으로 느려진다(9,000겹에 7초). */
const DEEPEST = 500;

/**
 * 상대 IRI를 기준 IRI에 대어 푼다(RFC 3986의 5.2). 읽는 쪽은 글자로 이어 붙여 ../ 같은 것을 풀지 못한다.
 * 두 저장소의 답이 같아야 하므로 내장 엔진처럼 푼다: 온전한 IRI, 호스트까지 적은 것(//호스트/a/../b), 기준 IRI에 든 점은 손대지 않는다.
 */
function resolveIri(ref: string, base: string) {
  const parts = (iri: string) => /^(?:([^:/?#]+):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(iri) ?? [];
  let [, scheme, authority, path = '', query, fragment] = parts(ref);
  if (scheme) return ref;
  if (!base) throw new Unreadable(`BASE가 없는 상대 IRI입니다: ${ref.slice(0, 100)}`);
  const [, baseScheme, baseAuthority, basePath = '', baseQuery] = parts(base);
  if (authority === undefined) {
    authority = baseAuthority;
    if (!path) { path = basePath; query ??= baseQuery; } else {
      const rooted = path[0] === '/' || basePath[0] === '/' || authority !== undefined;
      const kept = path[0] === '/' ? [] : basePath.split('/').slice(rooted ? 1 : 0, -1), steps = path.split('/').slice(path[0] === '/' ? 1 : 0);
      steps.forEach((step, i) => {
        // 호스트가 없는 기준(urn:)에서 뿌리 위로 올라가는 것은 표준과 내장 엔진의 답이 다르다.
        if (step === '..' && !kept.length && path[0] === '/' && authority === undefined) throw new Unreadable(`뿌리 위로 올라가는 상대 IRI입니다: ${ref.slice(0, 100)}`);
        if (step === '..') kept.pop();
        if (step !== '..' && step !== '.') kept.push(step); else if (i === steps.length - 1) kept.push('');
      });
      path = (rooted ? '/' : '') + kept.join('/');
    }
  }
  return `${baseScheme}:${authority === undefined ? '' : '//' + authority}${path}${query === undefined ? '' : '?' + query}${fragment === undefined ? '' : '#' + fragment}`;
}

/** `?p<100&&?p>1`의 `<100&&?p>`처럼, 빈칸 없이 적은 비교가 IRI로 읽힌 것으로 보이는 글. 표준의 낱말 규칙으로는 IRI가 맞다. */
const COMPARISON = /&&|^=?[?$][\p{L}_]|^=?[-+.]?\d/u;
const SPACE = '비교하려던 것이면 `<` 뒤에 빈칸을 넣으세요(`<=`이면 `<=` 뒤에)';

/**
 * 글을 읽어 나무로. 읽는 쪽이 낱말을 끊은 뒤, 나무로 만들며 잘못 다루는 낱말을 여기서 먼저 바로잡는다.
 * 변수의 쓰임새(묶지 않은 변수 등)는 엔진이 본다. 여기서는 글의 짜임만 읽는다.
 */
function read(sparql: string) {
  const parser = new sparqljs.Parser({ skipValidation: true });
  let base = '', before = '', depth = 0, row: Set<string> | null = null, joined = false;
  const words: Lexer = Object.create(parser.lexer);
  words.lex = function () {
    let token;
    do token = this.next(); while (!token);
    const name = parser.terminals_[token] ?? String(token), text = this.yytext;
    if (name === 'IRIREF') {
      joined ||= before !== 'BASE' && COMPARISON.test(text.slice(1, -1));
      const iri = resolveIri(text.slice(1, -1), base);
      if (!safeIri(iri)) throw new Unreadable(`IRI로 쓸 수 없는 글입니다: ${iri.slice(0, 100)}`);
      if (before === 'BASE') base = iri;
      this.yytext = `<${iri}>`;
    // _:x와 _:e_x가 한 이름이 된다.
    } else if (name === 'BLANK_NODE_LABEL') this.yytext = '_:e_' + text.slice(2);
    // 큰 코드포인트를 잘못 센다(U+FFFF, 끝을 넘은 것).
    else if (/^STRING/.test(name)) this.yytext = text.replace(/\\(?:U([0-9A-Fa-f]{8})|[^])/g, (all: string, hex: string) => { const code = parseInt(hex, 16); if (code > 0x10ffff) throw new Unreadable('없는 문자의 코드입니다: ' + all); return code >= 0xffff ? String.fromCodePoint(code) : all; });
    // 표준과 내장 엔진은 이 둘의 대소문자를 가린다.
    else if ((name === 'a' || name === 'BOOLEAN') && text !== text.toLowerCase()) throw new Unreadable(`${this.yylineno + 1}번째 줄 근처`);
    else if (name === '(' || name === '{' || name === '[') { if (++depth > DEEPEST) throw new Error(`괄호가 너무 깊습니다(${DEEPEST}겹까지).`); } else if (name === ')' || name === '}' || name === ']') depth--;
    // VALUES의 같은 변수 둘은 뒤의 것이 앞의 것을 덮는다.
    if (name === '(' && before === 'VALUES') row = new Set();
    else if (name === 'VAR' && row) { if (row.has(text.slice(1))) throw new Unreadable(`VALUES에 같은 변수가 두 번 있습니다: ${text}`); row.add(text.slice(1)); } else row = null;
    before = name;
    return token;
  };
  parser.lexer = words;
  try { return parser.parse(sparql); } catch (e) {
    if (!(e instanceof Error)) throw new Unreadable(String(e));
    if (/^괄호가/.test(e.message)) throw e;
    const line = /line (\d+)/.exec(e.message)?.[1];
    const why = e instanceof Unreadable ? e.message : line ? `${line}번째 줄 근처` : String(e.message).split('\n')[0];
    throw new Unreadable(joined ? `${why}. ${SPACE}` : why);
  }
}

/** 나무의 모든 마디를 한 번씩 본다. 돌려준 것이 있으면 그 자리에 바꿔 넣는다. */
type Node = Record<string, unknown>;
function record(value: unknown): value is Node {
  return typeof value === 'object' && value !== null;
}
function list(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function walk(node: unknown, visit: (part: Node) => Node): unknown {
  if (!record(node)) return node;
  const next = visit(node) ?? node;
  if (next.termType && next.termType !== 'Literal' && next.termType !== 'Quad') return next;
  for (const key of Object.keys(next)) if (next[key] && typeof next[key] === 'object') next[key] = walk(next[key], visit);
  return next;
}

/** 괄호로 감싼다: 이름 없는 함수는 (식)으로, 하나짜리 차례는 (경로)로 쓰인다. */
const parens = { operation: (x: unknown) => ({ type: 'operation', operator: '', args: [x] }), path: (x: unknown) => ({ type: 'path', pathType: '/', items: [x] }) };

/**
 * 나무를 견줄 글로. 같은 뜻을 달리 적은 것만 하나로 모은다: 우리가 더한 괄호, UNION과 EXISTS의 겹친 묶음, 사실이 없는 묶음, 낱말의 대소문자.
 * blank: 빈 노드의 이름 앞에 붙일 것(다시 읽으면 이름마다 e_가 붙는다).
 */
function shape(node: unknown, blank: string): string {
  if (list(node)) return `[${node.filter((x) => !(record(x) && x.type === 'bgp' && list(x.triples) && !x.triples.length)).map((x) => shape(x, blank)).join()}]`;
  if (!record(node)) return JSON.stringify(node) ?? 'null';
  if (node.termType) return `${node.termType} ${JSON.stringify([node.termType === 'BlankNode' ? blank + String(node.value) : node.value, node.language, record(node.datatype) ? node.datatype.value : undefined])}`;
  if (node.operator === '' && list(node.args)) return shape(node.args[0], blank);
  if (node.pathType === '/' && list(node.items) && node.items.length === 1) return shape(node.items[0], blank);
  const single = (x: unknown) => { while (record(x) && x.type === 'group' && list(x.patterns) && x.patterns.length === 1) x = x.patterns[0]; return x; };
  const operator = node.type === 'operation' && typeof node.operator === 'string' ? node.operator.toLowerCase() : undefined;
  const plain: Node = operator?.endsWith('exists') && list(node.args) ? { ...node, operator, args: node.args.map(single) } : operator ? { ...node, operator } : node.type === 'union' && list(node.patterns) ? { ...node, patterns: node.patterns.map(single) } : node;
  // 값이 없는 칸(VALUES의 UNDEF)은 null로 남긴다: 칸이 사라진 것과 다르다.
  return `{${Object.keys(plain).filter((k) => plain[k] !== undefined || k[0] === '?' || k[0] === '$').sort().map((k) => `${k}:${shape(plain[k], blank)}`).join()}}`;
}

/**
 * graphs: 볼 수 있는 그래프 전부. 기본 그래프는 그 합이고, GRAPH로도 이것들만 읽는다. maxRows: SELECT가 만들 행의 상한
 * @returns 엔진에 넘길 글. 읽지 못한 글이면 Unreadable
 */
export function rewriteQuery(sparql: string, { graphs, maxRows }: { graphs: string[]; maxRows?: number }) {
  const tree = read(sparql);
  if (tree.type !== 'query') throw new Error('SELECT, ASK, CONSTRUCT, DESCRIBE 질의가 아닙니다.');
  let hollow = false, star = false;
  walk(tree, (node) => {
    if (node.type === 'service') {
      if (!node.silent) throw new Error('SERVICE는 실행하지 않습니다. 질의는 이 적재본만 읽습니다.');
      // SILENT는 실패를 못 본 척하라는 뜻이다: 실패한 SERVICE는 아무것도 묶지 않은 답 하나다.
      return { type: 'group', patterns: [] };
    }
    if (node.termType === 'NamedNode' && typeof node.value === 'string') {
      // 읽는 쪽이 접두어 이름의 역슬래시(ex:a\#)를 풀지 않고 준다.
      const value = node.value.replace(/\\([_~.\-!$&'()*+,;=/?#@%])/g, '$1');
      if (!safeIri(value)) throw new Unreadable(`IRI로 쓸 수 없는 글입니다: ${node.value.slice(0, 100)}`);
      if (value !== node.value) node.value = value;
    }
    // 만드는 쪽이 HAVING 여럿을 잘못 잇는다. 뜻이 같은 && 하나로 묶는다.
    if (node.type === 'query' && list(node.having) && node.having.length > 1) node.having = [node.having.reduce((a, b) => ({ type: 'operation', operator: '&&', args: [a, b] }))];
    // 만드는 쪽이 IN의 왼쪽 식과, ^와 되풀이 안의 경로에 괄호를 치지 않는다.
    if ((node.operator === 'in' || node.operator === 'notin') && list(node.args) && record(node.args[0]) && node.args[0].type) node.args[0] = parens.operation(node.args[0]);
    if (node.type === 'path' && typeof node.pathType === 'string' && '^*+?'.includes(node.pathType) && list(node.items) && record(node.items[0]) && typeof node.items[0].pathType === 'string' && '^!'.includes(node.items[0].pathType)) node.items = [parens.path(node.items[0])];
    if (Array.isArray(node.values) && !node.values.length) hollow = true;
    if (node.queryType === 'SELECT' && list(node.variables) && record(node.variables[0]) && node.variables[0].termType === 'Wildcard') star = true;
    return node;
  });
  // 읽는 쪽이 행 없는 VALUES의 변수 이름을 버린다. 이름이 답의 열이 되는 SELECT *에서만 다르다.
  if (hollow && star) throw new Unreadable('행이 없는 VALUES와 SELECT *를 함께 썼습니다. 열의 이름을 적으세요');
  const top = tree;
  // 빈 틀이 사라져 CONSTRUCT WHERE(찾은 것을 모두 내는 짧은 꼴)가 된다.
  if (top.queryType === 'CONSTRUCT') top.template ??= [];
  if (maxRows && top.queryType === 'SELECT') top.limit = Math.min(top.limit ?? Infinity, maxRows);
  delete top.from;
  // BASE는 남긴다: 글의 IRI는 이미 풀었지만, IRI("이름")은 엔진이 실행하면서 푼다.
  top.prefixes = {};
  // 들여쓰지 않는다: 만드는 쪽은 리터럴 안의 U+2028과 U+2029 뒤도 줄의 처음으로 본다.
  const write = () => new sparqljs.Generator({ indent: '' }).stringify(top);
  if (checkQuery(write(), { forms: ['SELECT', 'ASK', 'CONSTRUCT', 'DESCRIBE'], maxLength: Infinity })) throw new Unreadable('읽는 질의로 다시 쓰지 못했습니다');
  const nodes = graphs.map((value) => DataFactory.namedNode(value));
  top.from = { default: defaultGraphs(graphs).map(value => DataFactory.namedNode(value)), named: nodes };
  const written = write();
  // 만든 글을 다시 읽으면 같은 나무여야 한다. 우리가 모르는 잘못이 더 있어도 틀린 답이 아니라 오류가 된다.
  const again = read(written);
  if (again.type === 'query' && again.queryType === 'CONSTRUCT') again.template ??= [];
  again.prefixes = {};
  if (/\p{Surrogate}/u.test(written) || shape(again, '') !== shape(top, 'e_')) throw new Unreadable('뜻을 지키며 다시 쓰지 못했습니다');
  return written;
}
