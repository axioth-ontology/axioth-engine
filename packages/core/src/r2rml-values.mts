// SQL 값에서 RDF 용어로: R2RML 권고안 10절(자연 매핑)과 7.3절(IRI 안전 변환), 그리고 N-Quads 한 줄 쓰기.
// 값은 데이터베이스가 글로 준 것(PostgreSQL의 출력 형식)을 받는다. 순수 함수다.
//
// SQL 타입은 종류 이름으로 받는다:
//   string  integer  decimal  double  boolean  date  time  timetz  timestamp  timestamptz  binary

const XSD = 'http://www.w3.org/2001/XMLSchema#';

/** 종류 → 자연 매핑의 XSD 데이터타입(글자 종류는 타입 없는 리터럴이라 null). */
export const NATURAL_DATATYPE: Record<string, string | null | undefined> = {
  string: null, integer: XSD + 'integer', decimal: XSD + 'decimal', double: XSD + 'double', boolean: XSD + 'boolean',
  date: XSD + 'date', time: XSD + 'time', timetz: XSD + 'time', timestamp: XSD + 'dateTime', timestamptz: XSD + 'dateTime', binary: XSD + 'hexBinary',
};

/** 만들 수 없는 값: 잘못된 IRI, 데이터타입에 맞지 않는 리터럴(권고안 4.3절의 data error). */
export class R2rmlDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'R2rmlDataError';
  }
}

/**
 * 유한하지 않은 수(PostgreSQL의 NaN, Infinity, -Infinity)면 XSD의 표기(NaN, INF, -INF), 아니면 null.
 * @param {string} text @param {string} kind SQL 타입의 종류. 수가 아니면 늘 null이다(글자 'NaN'은 글이다)
 */
export function nonFinite(text: string, kind: string) {
  if (kind !== 'double' && kind !== 'decimal') return null;
  return /^nan$/i.test(text) ? 'NaN' : /^-inf(inity)?$/i.test(text) ? '-INF' : /^\+?inf(inity)?$/i.test(text) ? 'INF' : null;
}
/**
 * 날짜와 시각의 값 가운데 XSD로 적지 않는 것이면 그 까닭, 아니면 null.
 *   infinity  PostgreSQL의 infinity, -infinity. XSD의 날짜에는 무한대가 없다
 *   bc        기원전. 연도 0이 있는 판(XSD 1.1)과 없는 판(1.0)에서 같은 글이 다른 해라서, 한쪽으로 정해 적지 않는다
 * 다섯 자리가 넘는 연도(12345-01-01)는 XSD의 값이라 여기에 들지 않는다.
 * @param {string} text @param {string} kind @returns {'infinity' | 'bc' | null}
 */
export function undated(text: string, kind: string) {
  if (!['date', 'timestamp', 'timestamptz'].includes(kind)) return null;
  return /^-?infinity$/i.test(text) ? 'infinity' : / BC$/i.test(text) ? 'bc' : null;
}
/** 이 데이터타입에 그런 날짜를 데이터베이스가 적은 글 그대로 둘 수 있는가. */
export const holdsUndated = (datatype: string) => !datatype.startsWith(XSD) || datatype === XSD + 'string';

/** 이 데이터타입에 유한하지 않은 수를 적을 수 있는가. XSD 밖의 데이터타입은 알 수 없으므로 막지 않는다. */
export const holdsNonFinite = (datatype: string) => !datatype.startsWith(XSD) || ['double', 'float', 'string'].includes(datatype.slice(XSD.length));

// xsd:double의 정규형: 가수는 소수점 앞 한 자리(0이 아닌)와 뒤 한 자리 이상, 지수는 부호 + 없이. 80.25 → 8.025E1
function canonicalDouble(text: string) {
  const special = nonFinite(text, 'double');
  if (special) return special;
  const m = text.match(/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/);
  if (!m || !(m[2] || m[3])) throw new R2rmlDataError(`수가 아닌 값입니다: ${text}`);
  const sign = m[1] === '-' ? '-' : '';
  const whole = m[2] || '';
  let digits = whole + (m[3] || '');
  let exponent = Number(m[4] || 0) + whole.length - 1;
  const lead = digits.match(/^0*/)?.[0].length ?? 0;
  if (lead === digits.length) return sign + '0.0E0';
  digits = digits.slice(lead).replace(/0+$/, '');
  exponent -= lead;
  return `${sign}${digits[0]}.${digits.slice(1) || '0'}E${exponent}`;
}

// xsd:decimal의 정규형(XSD 1.0): 소수점 양쪽에 한 자리 이상, 불필요한 0 없음. 80.2500 → 80.25, 30 → 30.0
function canonicalDecimal(text: string) {
  const m = text.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!m || !(m[2] || m[3])) throw new R2rmlDataError(`xsd:decimal로 적을 수 없는 값입니다: ${text}`);
  const whole = (m[2] || '').replace(/^0+(?=\d)/, '') || '0';
  const fraction = (m[3] || '').replace(/0+$/, '') || '0';
  return (m[1] === '-' && !(whole === '0' && fraction === '0') ? '-' : '') + whole + '.' + fraction;
}

// PostgreSQL의 시간대 표기(+09, +05:30, +00)를 XSD 표기로. 세션을 UTC로 두므로 보통 +00이고 Z가 된다.
function zone(text: string) {
  const m = text.match(/^(.*?)([+-])(\d\d)(?::?(\d\d))?(?::\d\d)?$/);
  if (!m) return text;
  return m[1] + (m[3] === '00' && (m[4] ?? '00') === '00' ? 'Z' : `${m[2]}${m[3]}:${m[4] ?? '00'}`);
}

// 확인할 수 있는 데이터타입의 어휘 공간(권고안 10.3절: 자연 매핑 표에 나오는 타입들).
const LEXICAL: Record<string, RegExp | undefined> = {
  integer: /^[+-]?\d+$/, decimal: /^[+-]?(\d+(\.\d*)?|\.\d+)$/, double: /^([+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|[+-]?INF|NaN)$/, boolean: /^(true|false|1|0)$/,
  date: /^-?\d{4,}-\d\d-\d\d(Z|[+-]\d\d:\d\d)?$/, time: /^\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/,
  dateTime: /^-?\d{4,}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/, hexBinary: /^([0-9a-fA-F]{2})*$/,
};
/** 리터럴의 글이 데이터타입에 맞는가. 확인할 수 없는 데이터타입은 맞는 것으로 본다. */
export const wellTyped = (lexical: string, datatype: string) => !datatype.startsWith(XSD) || (LEXICAL[datatype.slice(XSD.length)]?.test(lexical) ?? true);

function lexical(text: string, kind: string) {
  switch (kind) {
    case 'integer': return text.replace(/^\+/, '');
    case 'decimal': return canonicalDecimal(text);
    case 'double': return canonicalDouble(text);
    case 'boolean': return /^(t|true)$/i.test(text) ? 'true' : /^(f|false)$/i.test(text) ? 'false' : text;
    case 'timestamp': return text.replace(' ', 'T');
    case 'timestamptz': return zone(text.replace(' ', 'T'));
    case 'timetz': return zone(text);
    case 'binary': return text.replace(/^\\x/, '').toUpperCase();
    default: return text;
  }
}

/**
 * 자연 RDF 어휘 꼴: SQL 값을 글자 자리에 쓸 때의 글. XSD 정규형으로 적는다.
 * XSD로 적을 수 없는 값(무한대인 날짜와 시각, 기원전 날짜)은 data error다: 잘못된 리터럴을 조용히 내지 않는다.
 * @param {string} text 데이터베이스가 준 글 @param {string} kind SQL 타입의 종류
 */
export function naturalLexical(text: string, kind: string) {
  const out = lexical(text, kind);
  const datatype = NATURAL_DATATYPE[kind];
  if (datatype && !wellTyped(out, datatype)) throw new R2rmlDataError(`${datatype.slice(XSD.length)}로 적을 수 없는 값입니다: ${text}`);
  return out;
}


// RFC 3987의 iunreserved: ALPHA / DIGIT / "-" / "." / "_" / "~" / ucschar
const UNRESERVED = /^(?:[A-Za-z0-9\-._~\u00A0-\uD7FF\uF900-\uFDCF\uFDF0-\uFFEF]|[\u{10000}-\u{1FFFD}\u{20000}-\u{2FFFD}\u{30000}-\u{3FFFD}\u{40000}-\u{4FFFD}\u{50000}-\u{5FFFD}\u{60000}-\u{6FFFD}\u{70000}-\u{7FFFD}\u{80000}-\u{8FFFD}\u{90000}-\u{9FFFD}\u{A0000}-\u{AFFFD}\u{B0000}-\u{BFFFD}\u{C0000}-\u{CFFFD}\u{D0000}-\u{DFFFD}\u{E1000}-\u{EFFFD}])$/u;
const encoder = new TextEncoder();
/** IRI 안전 변환: iunreserved가 아닌 글자를 UTF-8 옥텟마다 퍼센트 인코딩한다. */
export function iriSafe(text: string) {
  let out = '';
  for (const ch of text) out += UNRESERVED.test(ch) ? ch : [...encoder.encode(ch)].map((b) => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join('');
  return out;
}

// IRI에 쓸 수 없는 글자: 공백과 제어 문자, < > " { } | \ ^ `
const BAD_IRI = /[\u0000-\u0020<>"{}|\\^`\u007F-\u009F]/;
const ABSOLUTE = /^[A-Za-z][A-Za-z0-9+.\-]*:/;
/**
 * 만든 글을 IRI로: 절대 IRI면 그대로, 아니면 기준 IRI를 앞에 붙인다. 그래도 IRI가 아니면 data error다.
 * @param {string} text @param {string} base
 */
export function toIri(text: string, base: string) {
  const iri = ABSOLUTE.test(text) && !BAD_IRI.test(text) ? text : base + text;
  if (!ABSOLUTE.test(iri) || BAD_IRI.test(iri)) throw new R2rmlDataError(`IRI로 쓸 수 없는 값입니다: ${text}`);
  return iri;
}

/** 빈 노드의 이름: 같은 글은 같은 이름, 다른 글은 다른 이름이 되게 N-Quads에 쓸 수 있는 글자로 바꾼다. */
export const blankLabel = (text: string) => 'b' + [...text].map((ch) => (/[A-Za-z0-9]/.test(ch) ? ch : '_' + ch.codePointAt(0)?.toString(16) + '_')).join('');

export type Term = { type: 'iri', value: string } | { type: 'blank', value: string } | { type: 'literal', value: string, datatype?: string | null, language?: string | null };
export interface R2rmlQuad { s: Term; p: Term; o: Term; g: Term | null }

const escapeLiteral = (s: string) => s.replace(/[\\"\n\r]/g, (c: string) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r' })[c] ?? c);
/** 용어 하나를 N-Quads 표기로. @param {Term} t */
export function termText(t: Term) {
  if (t.type === 'iri') return '<' + t.value + '>';
  if (t.type === 'blank') return '_:' + t.value;
  return '"' + escapeLiteral(t.value) + '"' + (t.language ? '@' + t.language : t.datatype ? '^^<' + t.datatype + '>' : '');
}
/** 쿼드 하나를 N-Quads 한 줄로(줄바꿈 포함). graph가 없으면 기본 그래프다. @param {{ s: Term, p: Term, o: Term, g?: Term | null }} q */
export const quadLine = (q: Omit<R2rmlQuad, 'g'> & { g?: Term | null }) => `${termText(q.s)} ${termText(q.p)} ${termText(q.o)}${q.g ? ' ' + termText(q.g) : ''} .\n`;
