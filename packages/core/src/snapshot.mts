// 데이터 스냅샷(axioth.snapshot/1)의 약속: 전문가의 컴퓨터에서 고른 객체를 프로젝트 파일로 발행한 것.
// 만드는 쪽(axioth publish)과 읽는 쪽(Workspace, Studio)이 같은 경로와 같은 검사를 쓴다. 순수 함수라 브라우저와 Node에서 돈다.
//
//   data/snapshot.manifest.json   무엇을, 언제의 자료에서, 얼마나 담았는지
//   data/snapshot/part-<n>.nt     고른 객체의 원본 사실(N-Triples)
//   data/snapshot/derived.nt      그 객체의, 추론으로 얻은 사실
//
// 읽는 쪽의 규칙: manifest를 먼저 읽고(checkManifest), 거기 적힌 조각이 모두 있고 SHA-256이 같을 때만(checkParts) 자료로 쓴다.
// 하나라도 어긋나면 발행이 끝나지 않은 것이다: 옛 조각과 새 조각이 섞였을 수 있으므로 아무것도 보여 주지 않는다.
// manifest는 남이 만든 파일이다. 글은 글로만 보이고, http(s)가 아닌 IRI는 링크로 만들지 않고, 조각의 바이트와 사실 수가 적힌 것과 같은지는 읽으면서 확인한다.

export const SNAPSHOT_FORMAT = 'axioth.snapshot/1';
export const SNAPSHOT_DIR = 'data/snapshot/';
export const SNAPSHOT_MANIFEST = 'data/snapshot.manifest.json';
export const SNAPSHOT_DERIVED = SNAPSHOT_DIR + 'derived.nt';
/** 자료 조각의 합계(바이트)와 조각 파일의 수. manifest는 세지 않는다. */
export const SNAPSHOT_LIMITS = { bytes: 3_500_000, parts: 8 };
/** 클래스가 전체가 아닌 까닭. budget: 크기 한도로 골라 담았다. excluded: 뺀 속성 때문에 그 클래스인지 알 수 없는 객체가 있다. 나머지는 적재본부터 전체가 아니다. */
export const PARTIAL_REASONS = ['budget', 'excluded', 'limitRows', 'only', 'inferenceCapped'];

/** 스냅샷의 파일인가. axioth push와 저장소 동기화는 이 경로를 올리지도 지우지도 않는다. @param {string} path */
export const isSnapshotPath = (path: string) => path === SNAPSHOT_MANIFEST || path.startsWith(SNAPSHOT_DIR);

/** manifest의 크기(글자)와 목록들의 길이. 읽는 쪽이 남이 만든 파일에 붙잡히지 않게 한다. */
export const MANIFEST_LIMITS = { chars: 1_000_000, classes: 1000, properties: 10_000, files: 10_000, text: 2000 };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
/** 보이는 글: 제어 글자, 방향 글자, 줄을 나누는 글자, 짝 없는 서로게이트가 없고 길지 않다. */
const isText = (v: unknown, max = MANIFEST_LIMITS.text): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(v);
const DAY = 86_400_000;
/** 있는 날짜의 UTC 시각인가(2월 31일은 아니다). 아니면 NaN. */
const timeOf = (v: unknown) => {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/.test(v)) return NaN;
  const at = Date.parse(v);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 19) !== v.slice(0, 19) ? NaN : at;
};
/** 클래스와 속성의 주소. 실행되거나 이 컴퓨터의 것을 여는 주소(javascript:, data:, file: …)가 끼지 못하게 받는 것을 적어 둔다. */
export const isSnapshotIri = (v: unknown) => isText(v) && /^(https?:\/\/|urn:|tag:)[^\s<>"{}|\\^`]+$/i.test(v);
const isHash = (v: unknown) => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v);
const isHex = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
/** 규칙의 이름이 앞에 붙은 내용 해시(@axioth/core/content-hash). 모르는 규칙은 견주지 못할 뿐 틀린 것이 아니다. */
const isContentHash = (v: unknown) => typeof v === 'string' && /^axioth-content\/\d{1,4}:[0-9a-f]{64}$/.test(v);
/** 프로젝트 안의 상대 경로. */
const isRelative = (v: unknown) => isText(v) && !/^([/\\]|[A-Za-z]:)|(^|[/\\])\.\.([/\\]|$)/.test(v);
const isPart = (v: unknown) => typeof v === 'string' && /^data\/snapshot\/[a-z0-9][a-z0-9-]{0,63}\.nt$/.test(v);
/** N-Triples 한 줄은 아무리 짧아도 이만큼이다: <a:> <a:> "" .\n */
const MIN_LINE = 15;

/**
 * manifest를 검사한다. 모르는 항목은 문제로 보지 않는다(같은 판에서 항목이 늘 수 있다). 읽는 쪽은 모르는 항목을 화면에 내지 않는다.
 * 통과한 IRI도 http(s)가 아니면 링크로 만들지 않는다. 글은 모두 글로만 보인다(HTML로 넣지 않는다).
 * @param {unknown} value JSON 글이거나 읽은 값
 * @param {{ now?: number }} [options] now: 지금(밀리초). 이보다 하루 넘게 뒤의 시각은 받지 않는다
 * @returns {{ manifest: SnapshotManifest | null, problems: string[] }} 문제가 하나라도 있으면 manifest는 null이다
 */
export function checkManifest(value: unknown, { now = Date.now() } = {}): { manifest: SnapshotManifest | null, problems: string[] } {
  let m = value;
  if (typeof value === 'string') {
    if (value.length > MANIFEST_LIMITS.chars) return { manifest: null, problems: [`longer than ${MANIFEST_LIMITS.chars} characters`] };
    try { m = JSON.parse(value); } catch { return { manifest: null, problems: ['not JSON'] }; }
  }
  if (!isObject(m)) return { manifest: null, problems: ['not an object'] };
  if (m.format !== SNAPSHOT_FORMAT) return { manifest: null, problems: [`format is not ${SNAPSHOT_FORMAT}`] };
  const problems: string[] = [];
  return { manifest: validManifest(m, now, problems) ? m : null, problems };
}

function validManifest(m: Record<string, unknown>, now: number, problems: string[]): m is Record<string, unknown> & SnapshotManifest {
  const need = (ok: boolean | number, what: string) => { if (!ok && problems.length < 100) problems.push(what); return Boolean(ok); };
  /** 목록. 너무 길면 훑지 않는다. */
  const list = (v: unknown, what: string, max: number): unknown[] => {
    if (!Array.isArray(v)) { need(false, `${what} is not a list`); return []; }
    return need(v.length <= max, `${what} has more than ${max} entries`) ? v : [];
  };
  /** 겹치지 않는 IRI의 목록 */
  const iris = (v: unknown, what: string, max = MANIFEST_LIMITS.properties) => {
    const all = list(v, what, max);
    all.forEach((p, i) => need(isSnapshotIri(p), `${what}[${i}] is not an IRI this format allows`));
    need(new Set(all).size === all.length, `${what} lists something twice`);
    return all;
  };
  need(m.kind === 'data', 'kind is not "data"');
  need(typeof m.loadId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(m.loadId), 'loadId is missing or not an id');
  const asOf = timeOf(m.asOf), publishedAt = timeOf(m.publishedAt);
  need(!Number.isNaN(asOf), 'asOf is not a UTC time');
  if (need(!Number.isNaN(publishedAt), 'publishedAt is not a UTC time')) {
    need(publishedAt <= now + DAY, 'publishedAt is in the future');
    // 데이터베이스의 시계와 발행한 컴퓨터의 시계가 조금 다를 수 있다.
    need(!(asOf > publishedAt + DAY), 'asOf is after publishedAt');
  }
  if (m.publisher !== undefined) need(isObject(m.publisher) && isText(m.publisher.client, 100), 'publisher is not {client}');
  // 적재본부터 전체가 아닌 까닭. 클래스마다의 reasons와 어긋나면 안 된다.
  const partial = { limitRows: false, only: false, inferenceCapped: false };
  if (!isObject(m.source)) need(false, 'source is missing');
  else {
    if (m.source.kind !== undefined) need(typeof m.source.kind === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(m.source.kind), 'source.kind is not a name');
    if (m.source.limitRows !== undefined) partial.limitRows = need(isCount(m.source.limitRows) && m.source.limitRows > 0, 'source.limitRows is not a count');
    if (m.source.only !== undefined) {
      const only = list(m.source.only, 'source.only', MANIFEST_LIMITS.files);
      partial.only = need(only.length > 0 && only.every((x) => isText(x)), 'source.only is not a list of names');
    }
  }
  if (!isObject(m.basis)) need(false, 'basis is missing');
  else {
    need(m.basis.model === null || isHash(m.basis.model), 'basis.model is not a hash');
    for (const key of ['modelFiles', 'mappings']) list(m.basis[key], `basis.${key}`, MANIFEST_LIMITS.files).forEach((f, i) => need(isObject(f) && isRelative(f.path) && isHex(f.sha256) && (f.contentHash === undefined || isContentHash(f.contentHash)), `basis.${key}[${i}] is not {path, sha256, contentHash?}`));
  }
  let without: unknown[] = [];
  if (!isObject(m.inference)) need(false, 'inference is missing');
  else {
    need(typeof m.inference.profile === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(m.inference.profile), 'inference.profile is missing');
    need(m.inference.ruleSetHash === null || isHash(m.inference.ruleSetHash), 'inference.ruleSetHash is not a hash');
    if (typeof m.inference.capped !== 'boolean') need(false, 'inference.capped is not true or false');
    else partial.inferenceCapped = m.inference.capped;
    if (m.inference.without !== undefined) without = iris(m.inference.without, 'inference.without');
  }
  const classes = new Set();
  const coverage = list(m.coverage, 'coverage', MANIFEST_LIMITS.classes);
  need(!Array.isArray(m.coverage) || m.coverage.length, 'coverage is empty');
  let typed = 0;
  coverage.forEach((c, i) => {
    const at = `coverage[${i}]`;
    if (!isObject(c)) { need(false, `${at} is not an object`); return; }
    need(isSnapshotIri(c.class), `${at}.class is not an IRI this format allows`);
    need(!classes.has(c.class), `${at}.class is listed twice`);
    classes.add(c.class);
    if (!(isCount(c.total) && isCount(c.included) && c.included <= c.total)) { need(false, `${at}: included and total do not fit`); return; }
    typed += c.included;
    const reasons = list(c.reasons, `${at}.reasons`, PARTIAL_REASONS.length);
    need(reasons.every((r) => typeof r === 'string' && PARTIAL_REASONS.includes(r)) && new Set(reasons).size === reasons.length, `${at}.reasons has an unknown or repeated reason`);
    for (const [reason, is] of Object.entries(partial)) need(reasons.includes(reason) === is, `${at}.reasons and the load do not agree on ${reason}`);
    need(!reasons.includes('excluded') || without.length, `${at}.reasons says excluded but inference.without is empty`);
    // 덜 담았으면 그 까닭(크기 한도, 뺀 속성)이 있고, 다 담았으면 그런 까닭이 없다. 나머지 까닭은 적재본의 것이라 건수와 상관없다.
    need((c.included < c.total) === (reasons.includes('budget') || reasons.includes('excluded')), `${at}.reasons do not explain the counts`);
    // "전체"라고 적으려면 빠진 객체도, 전체가 아닌 까닭도 없어야 한다.
    need(c.complete === (c.included === c.total && !reasons.length), `${at}.complete does not follow from the counts and reasons`);
  });
  if (!isObject(m.derived)) need(false, 'derived is missing');
  else {
    const d = m.derived;
    if (need(isCount(d.total) && isCount(d.included) && d.included <= d.total, 'derived: included and total do not fit')) need(d.complete === (d.included === d.total), 'derived.complete does not follow from the counts');
  }
  const excluded = new Set([...iris(m.excludedProperties, 'excludedProperties'), ...without]);
  const seen = new Set();
  let said = 0;
  list(m.properties, 'properties', MANIFEST_LIMITS.properties).forEach((p, i) => {
    if (isObject(p) && typeof p.property === 'string' && !need(isSnapshotIri(p.property), `properties[${i}].property is not an IRI this format allows`)) return;
    if (!(isObject(p) && isSnapshotIri(p.property) && isCount(p.triples) && isCount(p.dropped))) { need(false, `properties[${i}] is not {property, triples, dropped}`); return; }
    need(!seen.has(p.property), `properties[${i}] is listed twice`);
    need(!excluded.has(p.property), `properties[${i}] is also listed as left out`);
    seen.add(p.property);
    said += p.triples;
  });
  const paths = new Set(), placed = new Set();
  const parts = list(m.parts, 'parts', SNAPSHOT_LIMITS.parts);
  need(!Array.isArray(m.parts) || m.parts.length, 'parts is empty');
  let derived = 0, bytes = 0, triples = 0;
  parts.forEach((p, i) => {
    const at = `parts[${i}]`;
    if (!isObject(p)) { need(false, `${at} is not an object`); return; }
    need(isPart(p.path), `${at}.path is not a file in ${SNAPSHOT_DIR}`);
    need(!paths.has(p.path), `${at}.path is listed twice`);
    paths.add(p.path);
    need(isHex(p.sha256), `${at}.sha256 is not a SHA-256`);
    need(p.derived === (p.path === SNAPSHOT_DERIVED), `${at}.derived does not match its path`);
    if (p.derived !== true || p.classes !== undefined) {
      for (const c of iris(p.classes, `${at}.classes`, MANIFEST_LIMITS.classes)) {
        need(classes.has(c) && !placed.has(c), `${at}.classes names a class that coverage does not list, or one in another part`);
        placed.add(c);
      }
    }
    if (!(isCount(p.bytes) && isCount(p.triples) && p.triples > 0 && p.bytes >= p.triples * MIN_LINE)) { need(false, `${at}: bytes and triples do not fit`); return; }
    bytes += p.bytes;
    triples += p.triples;
    if (p.derived) derived += p.triples;
  });
  need(bytes <= SNAPSHOT_LIMITS.bytes, `parts hold more than ${SNAPSHOT_LIMITS.bytes} bytes`);
  if (isObject(m.derived) && isCount(m.derived.included)) need(derived === m.derived.included, 'derived.included is not what derived.nt holds');
  // 사실은 속성의 것이거나, 객체가 어느 클래스인지 말하는 것이다(객체와 클래스마다 하나).
  if (!problems.length) need(typed + said === triples, 'coverage and properties do not add up to the facts in parts');
  return !problems.length;
}

/**
 * 프로젝트에 있는 파일이 manifest와 맞는가. 맞지 않으면 발행이 끝나지 않았거나 깨진 것이다: 자료를 보여 주지 않는다.
 * extra(manifest에 없는 data/snapshot/ 파일)는 자료로 읽지 않으면 되고, 그 자체로 어긋난 것은 아니다.
 * @param {SnapshotManifest} manifest @param {{ path: string, sha256: string }[]} files 프로젝트의 파일 목록
 * @returns {{ ok: boolean, missing: string[], changed: string[], extra: string[] }}
 */
export function checkParts(manifest: SnapshotManifest, files: { path: string, sha256: string }[]) {
  const there = new Map(files.map((f) => [f.path, f.sha256]));
  const listed = new Set(manifest.parts.map((p) => p.path));
  const missing = manifest.parts.filter((p) => !there.has(p.path)).map((p) => p.path);
  const changed = manifest.parts.filter((p) => there.has(p.path) && there.get(p.path) !== p.sha256).map((p) => p.path);
  return { ok: !missing.length && !changed.length, missing, changed, extra: files.filter((f) => f.path.startsWith(SNAPSHOT_DIR) && !listed.has(f.path)).map((f) => f.path) };
}

export interface SnapshotManifest {
  format: 'axioth.snapshot/1';
  kind: 'data';
  loadId: string; // 어느 적재본에서 만들었나
  asOf: string; // 자료의 기준 시각(데이터베이스를 읽은 시각)
  publishedAt: string;
  publisher?: { client: string };
  source: { kind?: string, limitRows?: number, only?: string[] }; // 어떤 종류의 DB인가. limitRows, only: 적재본이 DB의 일부만 읽은 것이면. 어느 DB인지는 적지 않는다
  basis: { model: string | null, modelFiles: { path: string, sha256: string, contentHash?: string }[], mappings: { path: string, sha256: string, contentHash?: string }[] }; // 적재본을 만든 모델과 매핑. 경로는 axioth push가 올리는 경로다. 프로젝트의 지금 파일과 견줄 때는 contentHash를 쓴다(없으면 옛 적재본이라 알 수 없다)
  inference: { profile: string, ruleSetHash: string | null, capped: boolean, without?: string[] }; // without: 담지 않는 이 속성들이 규칙의 전제여서, 그것 없이 추론을 다시 했다
  coverage: { class: string, total: number, included: number, complete: boolean, reasons: string[] }[]; // 고른 클래스마다. total은 적재본에서 센 수다
  derived: { total: number, included: number, complete: boolean }; // 담은 객체의 파생 사실 가운데 담은 수
  properties: { property: string, triples: number, dropped: number }[]; // 담은 속성. dropped: 가리키는 객체를 담지 않아 뺀 관계의 수
  excludedProperties: string[]; // 사람이 빼라고 한 속성
  parts: { path: string, sha256: string, bytes: number, triples: number, derived: boolean, classes?: string[] }[]; // classes: 이 조각에 담은 클래스(derived.nt에는 없다)
}
