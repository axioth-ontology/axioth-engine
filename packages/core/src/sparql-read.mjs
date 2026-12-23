// 읽기 전용 SPARQL 검사: 질의가 읽기만 하는지 글에서 가려낸다. 순수 함수다.
// Axioth Workspace의 lib/ask-view.js에서 bare와 checkQuery 두 함수를 옮겨 왔다. 기본 동작은 그대로이고
// (SELECT 하나, 4,000자까지), 로컬 그래프에 쓰는 쪽이 받을 꼴과 길이를 넓힐 수 있게 옵션 둘(forms, maxLength)을 더했다.
// 보안 검사는 여러 눈이 보는 편이 낫다. 빠져나가는 꼴을 찾으면 알려 주기 바란다.

/** 기본 길이 한도(글자 수). */
export const MAX_SPARQL = 4000;

/**
 * The query without comments, strings and IRIs, so keywords can be looked for.
 * A '#' inside an IRI or a string is not a comment.
 */
export function bare(query) {
  return String(query)
    .replace(
      /<[^<>\s]*>|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|#[^\n]*/g,
      (m) => (m[0] === '#' ? ' ' : m[0] === '<' ? '<>' : '""'),
    )
    // Variables and prefixed names can spell a keyword (?from, km:add); they are not one.
    .replace(/[?$]\w+|(?<![\w:])(?:[A-Za-z][\w-]*)?:[A-Za-z_][\w.-]*/g, ' _ ');
}

/**
 * null when the query is one read-only query over the loaded data; otherwise a reason code:
 * 'empty', 'tooLong', 'update' (it would change the store), 'external' (SERVICE, FROM), 'notQuery', 'notSelect'.
 * @param {string} query
 * @param {{ allowAsk?: boolean, forms?: string[], maxLength?: number }} [options]
 *   forms: the query forms accepted (default SELECT, plus ASK with allowAsk). maxLength: default MAX_SPARQL.
 */
export function checkQuery(query, { allowAsk = false, forms = allowAsk ? ['SELECT', 'ASK'] : ['SELECT'], maxLength = MAX_SPARQL } = {}) {
  const q = String(query ?? '');
  if (!q.trim()) return 'empty';
  if (q.length > maxLength) return 'tooLong';
  const plain = bare(q);
  if (/\b(INSERT|DELETE|LOAD|CLEAR|DROP|CREATE|ADD|MOVE|COPY|WITH)\b/i.test(plain)) return 'update';
  if (/\b(SERVICE|FROM)\b/i.test(plain)) return 'external';
  const form = /^\s*(?:(?:PREFIX\s+[^\s:]*:\s*<>|BASE\s*<>)\s*)*(SELECT|ASK|CONSTRUCT|DESCRIBE)\b/i.exec(plain);
  if (!form) return 'notQuery';
  if (!forms.includes(form[1].toUpperCase())) return 'notSelect';
  return null;
}

/** 질의의 꼴(SELECT, ASK, CONSTRUCT, DESCRIBE). 질의가 아니면 null. */
export function queryForm(query) {
  const form = /^\s*(?:(?:PREFIX\s+[^\s:]*:\s*<>|BASE\s*<>)\s*)*(SELECT|ASK|CONSTRUCT|DESCRIBE)\b/i.exec(bare(String(query ?? '')));
  return form ? form[1].toUpperCase() : null;
}
