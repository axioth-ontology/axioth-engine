// 데이터 스냅샷(axioth.snapshot/1)의 약속: 전문가의 컴퓨터에서 고른 객체를 프로젝트 파일로 발행한 것.
// 만드는 쪽(axioth publish)과 읽는 쪽(Workspace, Studio)이 같은 경로와 같은 검사를 쓴다. 순수 함수라 브라우저와 Node에서 돈다.
//
//   data/snapshot.manifest.json   무엇을, 언제의 자료에서, 얼마나 담았는지
//   data/snapshot/part-<n>.nt     고른 객체의 원본 사실(N-Triples)
//   data/snapshot/derived.nt      그 객체의, 추론으로 얻은 사실
//
// 읽는 쪽의 규칙: manifest를 먼저 읽고(checkManifest), 거기 적힌 조각이 모두 있고 SHA-256이 같을 때만(checkParts) 자료로 쓴다.
// 하나라도 어긋나면 발행이 끝나지 않은 것이다: 옛 조각과 새 조각이 섞였을 수 있으므로 아무것도 보여 주지 않는다.

export const SNAPSHOT_FORMAT = 'axioth.snapshot/1';
export const SNAPSHOT_DIR = 'data/snapshot/';
export const SNAPSHOT_MANIFEST = 'data/snapshot.manifest.json';
export const SNAPSHOT_DERIVED = SNAPSHOT_DIR + 'derived.nt';
/** 자료 조각의 합계(바이트)와 조각 파일의 수. manifest는 세지 않는다. */
export const SNAPSHOT_LIMITS = { bytes: 3_500_000, parts: 8 };
/** 클래스가 전체가 아닌 까닭. budget: 크기 한도로 골라 담았다. excluded: 뺀 속성 때문에 그 클래스인지 알 수 없는 객체가 있다. 나머지는 적재본부터 전체가 아니다. */
export const PARTIAL_REASONS = ['budget', 'excluded', 'limitRows', 'only', 'inferenceCapped'];

/** 스냅샷의 파일인가. axioth push와 저장소 동기화는 이 경로를 올리지도 지우지도 않는다. @param {string} path */
export const isSnapshotPath = (path) => path === SNAPSHOT_MANIFEST || path.startsWith(SNAPSHOT_DIR);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isTime = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v));
const isIri = (v) => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"{}|\\^`]*$/.test(v);
const HASH = /^sha256:[0-9a-f]{64}$/, HEX = /^[0-9a-f]{64}$/;
const isPart = (v) => typeof v === 'string' && /^data\/snapshot\/[a-z0-9][a-z0-9-]*\.nt$/.test(v);

/**
 * manifest를 검사한다. 모르는 항목은 문제로 보지 않는다(같은 판에서 항목이 늘 수 있다).
 * @param {unknown} value JSON 글이거나 읽은 값
 * @returns {{ manifest: SnapshotManifest | null, problems: string[] }} 문제가 하나라도 있으면 manifest는 null이다
 */
export function checkManifest(value) {
  let m = value;
  if (typeof value === 'string') {
    try { m = JSON.parse(value); } catch { return { manifest: null, problems: ['not JSON'] }; }
  }
  if (!isObject(m)) return { manifest: null, problems: ['not an object'] };
  if (m.format !== SNAPSHOT_FORMAT) return { manifest: null, problems: [`format is not ${SNAPSHOT_FORMAT}`] };
  const problems = [];
  const need = (ok, what) => { if (!ok) problems.push(what); return Boolean(ok); };
  const list = (v, what) => (need(Array.isArray(v), `${what} is not a list`) ? v : []);
  need(m.kind === 'data', 'kind is not "data"');
  need(typeof m.loadId === 'string' && m.loadId, 'loadId is missing');
  need(isTime(m.asOf), 'asOf is not a UTC time');
  need(isTime(m.publishedAt), 'publishedAt is not a UTC time');
  need(isObject(m.source), 'source is missing');
  if (need(isObject(m.basis), 'basis is missing')) {
    need(m.basis.model === null || HASH.test(m.basis.model), 'basis.model is not a hash');
    for (const key of ['modelFiles', 'mappings']) list(m.basis[key], `basis.${key}`).forEach((f, i) => need(isObject(f) && typeof f.path === 'string' && HEX.test(f.sha256), `basis.${key}[${i}] is not {path, sha256}`));
  }
  if (need(isObject(m.inference), 'inference is missing')) {
    need(typeof m.inference.profile === 'string', 'inference.profile is missing');
    need(m.inference.ruleSetHash === null || HASH.test(m.inference.ruleSetHash), 'inference.ruleSetHash is not a hash');
    need(typeof m.inference.capped === 'boolean', 'inference.capped is not true or false');
  }
  const classes = new Set();
  const coverage = list(m.coverage, 'coverage');
  need(!Array.isArray(m.coverage) || coverage.length, 'coverage is empty');
  coverage.forEach((c, i) => {
    const at = `coverage[${i}]`;
    if (!need(isObject(c), `${at} is not an object`)) return;
    need(isIri(c.class), `${at}.class is not an IRI`);
    need(!classes.has(c.class), `${at}.class is listed twice`);
    classes.add(c.class);
    if (!need(isCount(c.total) && isCount(c.included) && c.included <= c.total, `${at}: included and total do not fit`)) return;
    const reasons = list(c.reasons, `${at}.reasons`);
    need(reasons.every((r) => PARTIAL_REASONS.includes(r)), `${at}.reasons has an unknown reason`);
    // "전체"라고 적으려면 빠진 객체도, 전체가 아닌 까닭도 없어야 한다.
    need(c.complete === (c.included === c.total && !reasons.length), `${at}.complete does not follow from the counts and reasons`);
  });
  if (need(isObject(m.derived), 'derived is missing')) {
    const d = m.derived;
    if (need(isCount(d.total) && isCount(d.included) && d.included <= d.total, 'derived: included and total do not fit')) need(d.complete === (d.included === d.total), 'derived.complete does not follow from the counts');
  }
  list(m.properties, 'properties').forEach((p, i) => need(isObject(p) && isIri(p.property) && isCount(p.triples) && isCount(p.dropped), `properties[${i}] is not {property, triples, dropped}`));
  list(m.excludedProperties, 'excludedProperties').forEach((p, i) => need(isIri(p), `excludedProperties[${i}] is not an IRI`));
  const paths = new Set();
  const parts = list(m.parts, 'parts');
  need(!Array.isArray(m.parts) || parts.length, 'parts is empty');
  need(parts.length <= SNAPSHOT_LIMITS.parts, `more than ${SNAPSHOT_LIMITS.parts} parts`);
  let derived = 0;
  parts.forEach((p, i) => {
    const at = `parts[${i}]`;
    if (!need(isObject(p), `${at} is not an object`)) return;
    need(isPart(p.path), `${at}.path is not a file in ${SNAPSHOT_DIR}`);
    need(!paths.has(p.path), `${at}.path is listed twice`);
    paths.add(p.path);
    need(typeof p.sha256 === 'string' && HEX.test(p.sha256), `${at}.sha256 is not a SHA-256`);
    need(isCount(p.bytes) && isCount(p.triples), `${at}: bytes and triples are not counts`);
    need(p.derived === (p.path === SNAPSHOT_DERIVED), `${at}.derived does not match its path`);
    if (p.derived) derived += p.triples;
  });
  if (isObject(m.derived) && isCount(m.derived.included)) need(derived === m.derived.included, 'derived.included is not what derived.nt holds');
  return problems.length ? { manifest: null, problems } : { manifest: /** @type {any} */ (m), problems };
}

/**
 * 프로젝트에 있는 파일이 manifest와 맞는가. 맞지 않으면 발행이 끝나지 않았거나 깨진 것이다: 자료를 보여 주지 않는다.
 * extra(manifest에 없는 data/snapshot/ 파일)는 자료로 읽지 않으면 되고, 그 자체로 어긋난 것은 아니다.
 * @param {SnapshotManifest} manifest @param {{ path: string, sha256: string }[]} files 프로젝트의 파일 목록
 * @returns {{ ok: boolean, missing: string[], changed: string[], extra: string[] }}
 */
export function checkParts(manifest, files) {
  const there = new Map(files.map((f) => [f.path, f.sha256]));
  const listed = new Set(manifest.parts.map((p) => p.path));
  const missing = manifest.parts.filter((p) => !there.has(p.path)).map((p) => p.path);
  const changed = manifest.parts.filter((p) => there.has(p.path) && there.get(p.path) !== p.sha256).map((p) => p.path);
  return { ok: !missing.length && !changed.length, missing, changed, extra: files.filter((f) => f.path.startsWith(SNAPSHOT_DIR) && !listed.has(f.path)).map((f) => f.path) };
}

/**
 * @typedef {object} SnapshotManifest
 * @property {'axioth.snapshot/1'} format
 * @property {'data'} kind
 * @property {string} loadId 어느 적재본에서 만들었나
 * @property {string} asOf 자료의 기준 시각(데이터베이스를 읽은 시각)
 * @property {string} publishedAt
 * @property {{ client: string }} [publisher]
 * @property {{ kind?: string, fingerprint?: string, limitRows?: number, only?: string[] }} source 어느 DB인지의 지문. limitRows, only: 적재본이 DB의 일부만 읽은 것이면
 * @property {{ model: string | null, modelFiles: { path: string, sha256: string }[], mappings: { path: string, sha256: string }[] }} basis 적재본을 만든 모델과 매핑. 경로는 axioth push가 올리는 경로다
 * @property {{ profile: string, ruleSetHash: string | null, capped: boolean, without?: string[] }} inference without: 이 속성들을 빼고 추론을 다시 했다
 * @property {{ class: string, total: number, included: number, complete: boolean, reasons: string[] }[]} coverage 고른 클래스마다. total은 적재본에서 센 수다
 * @property {{ total: number, included: number, complete: boolean }} derived 담은 객체의 파생 사실 가운데 담은 수
 * @property {{ property: string, triples: number, dropped: number }[]} properties 담은 속성. dropped: 가리키는 객체를 담지 않아 뺀 관계의 수
 * @property {string[]} excludedProperties 사람이 빼라고 한 속성
 * @property {{ path: string, sha256: string, bytes: number, triples: number, derived: boolean, classes?: string[] }[]} parts
 */
