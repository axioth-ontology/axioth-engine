// 읽기 전용 SPARQL 검사: 질의가 읽기만 하는지 글에서 가려낸다. 순수 함수다.
// Axioth Workspace의 lib/ask-view.js에서 bare와 checkQuery 두 함수를 옮겨 왔다. 기본 동작은 그대로이고
// (SELECT 하나, 4,000자까지), 로컬 그래프에 쓰는 쪽이 받을 꼴과 길이를 넓힐 수 있게 옵션 둘(forms, maxLength)을 더했다.
// 보안 검사는 여러 눈이 보는 편이 낫다. 빠져나가는 꼴을 찾으면 알려 주기 바란다.

/** 기본 길이 한도(글자 수). */
export const MAX_SPARQL = 4000;

/** 질의의 꼴을 정하거나 저장소와 바깥을 건드리는 낱말. 접두어 이름이 이 낱말과 같으면 접두어로 보지 않는다(아래 bare). */
const KEYWORD = /^(?:INSERT|DELETE|LOAD|CLEAR|DROP|CREATE|ADD|MOVE|COPY|WITH|SERVICE|FROM|SELECT|ASK|CONSTRUCT|DESCRIBE|PREFIX|BASE)$/i;

/**
 * The query without comments, strings and IRIs, so keywords can be looked for.
 * A '#' inside an IRI or a string is not a comment.
 *
 * 무엇을 IRI로 보는가: '<' 다음에 IRI에 올 수 있는 글자만 이어지다 '>'로 닫히는 것(SPARQL의 IRIREF: 빈칸, <>"{}|^`\ 는 올 수 없다).
 * 비교 연산자 <와 > 사이의 글을 IRI로 잘못 보고 지우면 그 안의 낱말이 검사를 빠져나간다: FILTER(1<2)SERVICE:s{…}FILTER(2>1).
 * 접두어 붙은 이름(km:add)은 낱말이 아니지만, 접두어 자리에 낱말이 오면(FROM:g, SERVICE:s) 낱말을 남긴다:
 * 문법대로면 접두어 이름이지만, 그것을 낱말과 이름으로 끊어 읽는 엔진이 있다.
 */
export function bare(query: unknown) {
  return String(query)
    .replace(
      /<[^<>"{}|^`\\\x00-\x20]*>|"""[\s\S]*?"""|\'\'\'[\s\S]*?\'\'\'|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\\[\s\S]|#[^\n]*/g,
      // 이름 안에서는 역슬래시로 글자를 적는다(ex:a\#). 그 #은 주석의 시작이 아니다: 주석으로 보고 줄 끝까지 지우면 뒤의 낱말이 숨는다.
      (m) => (m[0] === '#' ? ' ' : m[0] === '<' ? '<>' : m[0] === '\\' ? '_' : '""'),
    )
    // Variables and prefixed names can spell a keyword (?from, km:add); they are not one.
    .replace(/[?$]\w+|(?<![\w:])([A-Za-z][\w-]*)?:[A-Za-z_][\w.-]*/g, (m, prefix: string | undefined) => (prefix && KEYWORD.test(prefix) ? ` ${prefix} _ ` : ' _ '));
}

/** \uXXXX, \UXXXXXXXX를 그 글자로. 표준은 이 풀이를 문법보다 먼저 하라고 한다. 그렇게 하는 엔진에서는 낱말을 이렇게 숨길 수 있다. */
const unescaped = (query: string) => query.replace(/\\u([0-9A-Fa-f]{4})|\\U([0-9A-Fa-f]{8})/g, (m, a: string | undefined, b: string | undefined) => { const code = parseInt(a ?? b ?? '', 16); return code <= 0x10ffff ? String.fromCodePoint(code) : m; });

/**
 * null when the query is one read-only query over the loaded data; otherwise a reason code:
 * 'empty', 'tooLong', 'update' (it would change the store), 'external' (SERVICE, FROM), 'notQuery', 'notSelect'.
 * @param {string} query
 * @param {{ allowAsk?: boolean, forms?: string[], maxLength?: number }} [options]
 *   forms: the query forms accepted (default SELECT, plus ASK with allowAsk). maxLength: default MAX_SPARQL.
 *
 * 글만 보는 검사다. 엔진마다 글을 끊어 읽는 법이 달라 이것 하나에 기대지 않는다: 저장소도 SERVICE를 실행하지 않고
 * 질의의 FROM이 데이터셋을 바꾸지 못하게 한다(axioth의 GraphStore). 이 검사는 그 앞에서 이유를 알려 주는 첫 겹이다.
 */
export function checkQuery(query: unknown, { allowAsk = false, forms = allowAsk ? ['SELECT', 'ASK'] : ['SELECT'], maxLength = MAX_SPARQL }: { allowAsk?: boolean, forms?: readonly string[], maxLength?: number } = {}) {
  if (query !== undefined && query !== null && typeof query !== 'string') return 'notQuery';
  const q = query ?? '';
  if (!q.trim()) return 'empty';
  if (q.length > maxLength) return 'tooLong';
  // 글 그대로와, 코드포인트 이스케이프를 푼 글을 둘 다 본다. 어느 쪽으로 읽는 엔진이든 걸리게.
  const decoded = unescaped(q);
  const texts = (decoded === q ? [q] : [q, decoded]).map(bare);
  if (texts.some((plain) => /\b(INSERT|DELETE|LOAD|CLEAR|DROP|CREATE|ADD|MOVE|COPY|WITH)\b/i.test(plain))) return 'update';
  if (texts.some((plain) => /\b(SERVICE|FROM)\b/i.test(plain))) return 'external';
  for (const plain of texts) {
    const form = /^\s*(?:(?:PREFIX\s+[^\s:]*:\s*<>|BASE\s*<>)\s*)*(SELECT|ASK|CONSTRUCT|DESCRIBE)\b/i.exec(plain);
    if (!form) return 'notQuery';
    if (!forms.includes(form[1].toUpperCase())) return 'notSelect';
  }
  return null;
}

/** 질의의 꼴(SELECT, ASK, CONSTRUCT, DESCRIBE). 질의가 아니면 null. */
export function queryForm(query: unknown) {
  const form = /^\s*(?:(?:PREFIX\s+[^\s:]*:\s*<>|BASE\s*<>)\s*)*(SELECT|ASK|CONSTRUCT|DESCRIBE)\b/i.exec(bare(String(query ?? '')));
  return form ? form[1].toUpperCase() : null;
}

/**
 * SELECT 질의를 행 상한 안에 든 하위 질의로 감싼다: 엔진이 상한까지만 만들고 멈추게 한다(결과를 다 만든 뒤에 자르면 그동안 메모리가 든다).
 * 앞머리(BASE, PREFIX)는 밖에 두고 나머지를 { } 안에 넣는다. 하위 질의의 차례(ORDER BY)는 그대로 나온다.
 * variables: 원래 질의가 내는 열의 차례. 주면 그 차례로 낸다(안 주면 엔진이 정한 차례다).
 * 감쌀 수 없는 꼴이면 null. 감싼 질의가 문법에 맞지 않으면 부르는 쪽이 원래 질의를 그대로 실행한다.
 * @param {string} sparql @param {number} rows @param {string[]} [variables]
 */
export function cappedSelect(sparql: string, rows: number, variables: readonly string[] = []) {
  const m = /^((?:\s|#[^\n]*\n)*(?:(?:PREFIX\s+[^\s:<>]*:\s*<[^<>\s]*>|BASE\s*<[^<>\s]*>)(?:\s|#[^\n]*\n)*)*)(SELECT\b[\s\S]*)$/i.exec(sparql);
  if (!m || variables.some((v) => !/^\w+$/u.test(v))) return null;
  return `${m[1]}SELECT ${variables.length ? variables.map((v) => '?' + v).join(' ') : '*'} WHERE { {\n${m[2]}\n} } LIMIT ${rows}`;
}
