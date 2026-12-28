// 파일로 둔 역량 질문(CQ)과 그 판정의 형식. queries/manifest.json이 질문을 나열하고, 질문마다 .rq 파일이 답하거나 SHACL 셰이프 코드가 검사한다.
// 판정 보고서(verification)는 질문마다 맞았는지와, 무엇을 기준으로 판정했는지(basis)를 담는다.
// Axioth Workspace의 lib/cq.js와 lib/verification.js의 inputBasis를 옮겨 왔다. 순수 함수라 브라우저와 Node에서 같이 돈다.

import { isSnapshotPath } from '../snapshot.mjs';

export type AnswerValue = string | number | boolean;
export interface Expectation {
  var?: string;
  values?: AnswerValue[];
  contains?: AnswerValue[];
  boolean?: boolean;
  description?: string;
}
export interface ManifestEntry {
  id: string;
  question?: string;
  title?: string;
  layer?: string;
  implemented?: boolean;
  priority?: string;
  file?: string;
  shape?: string;
  expected?: Expectation;
  defaults?: Record<string, unknown>;
}
export interface VerdictResult {
  id: string;
  implemented?: boolean;
  ok?: boolean;
  unverified?: boolean;
  error?: string;
  actual?: AnswerValue[] | boolean | null;
  expected?: AnswerValue[] | boolean | null;
  targets?: number;
  rows?: number | null;
}
export interface ProjectFile { path: string; kind: string; updated_at?: number }
type BasisFile = ProjectFile & { sha256: string };
type Inference = { profile?: string; ruleSetHash?: string | null } | null;
type Verification = { results: ReadonlyMap<string, VerdictResult> };

export const LAYER_ORDER = ['model', 'domain', 'task', 'constraint'];
export const STATES = ['fail', 'todo', 'pass', 'none'];

export const dirOf = (path: string) => path.replace(/[^/]*$/, '');

export function findManifest<T extends ProjectFile>(files: T[] | null | undefined) {
  const all = (files ?? []).filter((f) => f.kind === 'manifest');
  return all.find((f) => /(^|\/)queries\/manifest\.json$/.test(f.path)) ?? all[0] ?? null;
}

export function readManifest(text: string): ManifestEntry[] {
  const data: ManifestEntry[] | { questions?: ManifestEntry[]; cqs?: ManifestEntry[] } = JSON.parse(text);
  const list = Array.isArray(data) ? data : data?.questions ?? data?.cqs;
  if (!Array.isArray(list)) throw new Error('manifest must be a list');
  return list.filter((e) => e && typeof e.id === 'string');
}

// 백엔드가 쓰는 것과 같은 꼴(Python json.dump indent=2, ensure_ascii=False): 고치면 그 줄만 바뀐다.
export const writeManifest = (list: readonly ManifestEntry[]) => JSON.stringify(list, null, 2) + '\n';

/** 판정 보고서: {checkedAt, modelHash, durationMs, results: Map(id → 결과), basis?} */
export function readVerification(text: string) {
  const data: {
    checkedAt?: string; modelHash?: string; durationMs?: number;
    basis?: Record<string, string>; results: VerdictResult[];
  } = JSON.parse(text);
  if (!Array.isArray(data?.results)) throw new Error('no results');
  return {
    checkedAt: data.checkedAt ?? null,
    modelHash: data.modelHash ?? null,
    durationMs: data.durationMs ?? null,
    basis: data.basis && typeof data.basis === 'object' && !Array.isArray(data.basis) ? data.basis : null,
    results: new Map(data.results.filter((r) => r?.id).map((r) => [r.id, r])),
  };
}

export const findVerification = <T extends ProjectFile>(files: T[] | null | undefined) =>
  (files ?? [])
    .filter((f) => f.kind === 'verification')
    .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))[0] ?? null;

/** 판정이 기대는 파일: manifest, 질의 파일, SHACL 셰이프. */
export const basisFiles = <T extends ProjectFile>(files: T[] | null | undefined) => (files ?? []).filter((f) => ['manifest', 'query', 'shapes'].includes(f.kind));

/**
 * basis 안에서 추론 설정을 적는 자리. 파일 경로가 아니다.
 * 같은 파일로도 추론 규칙이 다르면 답이 달라지므로, 판정의 기준에 규칙 집합을 함께 적는다.
 */
export const INFERENCE_KEY = 'urn:axioth:inference';

/**
 * 추론 설정을 basis에 적는 값: 추론하지 않았으면 'none', 했으면 규칙 집합의 해시.
 * 프로필 이름이 아니라 실제로 만들어진 규칙으로 견준다: 스위치나 제외할 용어나 모델의 공리가 바뀌면 달라진다.
 */
export const inferenceBasis = (inference?: Inference) => (!inference || inference.profile === 'none' || !inference.ruleSetHash ? 'none' : inference.ruleSetHash);

/**
 * 보고서가 무엇을 기준으로 판정했는지 적는다: 기대는 파일마다 경로 → sha256.
 * inference를 주면 그 추론 설정도 적는다(INFERENCE_KEY).
 */
export function withBasis(text: string, files: BasisFile[], { inference }: { inference?: Inference } = {}) {
  const data: { basis: Record<string, string> } = JSON.parse(text);
  data.basis = Object.fromEntries(basisFiles(files).map((f) => [f.path, f.sha256]));
  if (inference !== undefined) data.basis[INFERENCE_KEY] = inferenceBasis(inference);
  return JSON.stringify(data, null, 2) + '\n';
}

/**
 * 보고서 뒤에 바뀌거나 생기거나 없어진 파일. basis가 없는 보고서는 빈 목록이다.
 * inference를 주면, 보고서가 추론 설정을 적어 두었고 그것이 지금 것과 다를 때 INFERENCE_KEY도 넣는다.
 * 추론 설정을 적지 않은 보고서(브라우저가 쓴 것)는 무엇으로 판정했는지 알 수 없으므로 이 항목으로는 걸지 않는다.
 */
export function changedSince(verification: { basis?: Record<string, string> | null } | null, files: BasisFile[], { inference }: { inference?: Inference } = {}) {
  if (!verification?.basis) return [];
  const now = new Map(basisFiles(files).map((f) => [f.path, f.sha256]));
  const out = [];
  for (const [path, sha] of Object.entries(verification.basis)) if (path !== INFERENCE_KEY && now.get(path) !== sha) out.push(path);
  for (const path of now.keys()) if (!(path in verification.basis)) out.push(path);
  if (inference !== undefined && INFERENCE_KEY in verification.basis && verification.basis[INFERENCE_KEY] !== inferenceBasis(inference)) out.push(INFERENCE_KEY);
  return out.sort();
}

/**
 * 프로젝트의 입력 전체: 판정 보고서와 발행한 데이터 스냅샷을 뺀 모든 파일의 [경로, 종류, sha256], 경로순.
 * 스냅샷(@axioth/core/snapshot)은 적재본에서 만든 결과물이라, 다시 발행해도 판정의 기준은 바뀌지 않는다.
 * 보고서의 inputs에 적어, 어느 파일 한 벌에서 나온 판정인지 견준다.
 */
export function inputBasis(files: BasisFile[]) {
  return files
    .filter((f) => f.kind !== 'verification' && !isSnapshotPath(f.path))
    .map((f): [string, string, string] => [f.path, f.kind, f.sha256])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** pass, fail, todo(implemented: false이고 아직 통과하지 않음), none(판정하지 않음). */
export function stateOf(entry: ManifestEntry, verification?: Verification | null) {
  const r = verification?.results.get(entry.id);
  if (r?.unverified) return 'none';
  if (r?.ok && r.implemented !== false && entry.implemented !== false) return 'pass';
  if (entry.implemented === false || r?.implemented === false) return 'todo';
  return r ? 'fail' : 'none';
}

/** stateOf에서 실행 오류를 실패와 따로 둔 것: error, fail, todo, pass, none. */
export const VERDICTS = ['fail', 'error', 'todo', 'pass', 'none'];
export function verdictOf(entry: ManifestEntry, verification?: Verification | null) {
  const r = verification?.results.get(entry.id);
  if (r?.error && entry.implemented !== false && r.implemented !== false) return 'error';
  return stateOf(entry, verification);
}

/** 답이 어디서 오나: {type: 'query', path} 또는 {type: 'shape', code} 또는 null. */
export function answerOf(entry: ManifestEntry, manifestPath: string): { type: 'query'; path: string } | { type: 'shape'; code: string } | null {
  if (entry.file) return { type: 'query', path: dirOf(manifestPath) + entry.file };
  if (entry.shape) return { type: 'shape', code: entry.shape };
  return null;
}

/** 기대한 값과 나온 값을 나란히: 기대한 것 가운데 나온 것, 안 나온 것, 더 나온 것. */
export function compareValues(entry: Partial<ManifestEntry>, result?: Pick<VerdictResult, 'actual'> | null) {
  const spec = entry.expected ?? {};
  const actual = Array.isArray(result?.actual) ? result.actual.map(String) : [];
  if ('boolean' in spec) return { boolean: true, expected: spec.boolean, actual: result?.actual ?? null };
  const expected = (spec.values ?? spec.contains ?? []).map(String);
  const got = new Set(actual);
  return {
    mode: 'contains' in spec ? 'contains' : 'values',
    found: expected.filter((v) => got.has(v)),
    missing: expected.filter((v) => !got.has(v)),
    extra: 'contains' in spec ? [] : actual.filter((v) => !expected.includes(v)),
    judged: Boolean(result && 'actual' in result),
  };
}

/** manifest의 번호 매김을 따른 다음 id (CQ-46 → CQ-47). */
export function nextCqId(list: { id: string }[]) {
  let prefix = 'CQ-';
  let width = 2;
  let max = 0;
  for (const e of list) {
    const m = /^(.*?)(\d+)$/.exec(e.id);
    if (!m) continue;
    if (Number(m[2]) >= max) {
      max = Number(m[2]);
      prefix = m[1];
      width = m[2].length;
    }
  }
  return prefix + String(max + 1).padStart(width, '0');
}

/** 새 질문의 질의 틀. 프로젝트의 질의들이 쓰는 PREFIX 줄을 가져온다. */
export function queryTemplate(files: { kind: string; text?: string }[]) {
  const prefixes = new Map<string, string>();
  for (const f of files ?? [])
    if (f.kind === 'query')
      for (const m of f.text?.matchAll(/^PREFIX\s+([\w-]*):\s*<([^>]*)>/gim) ?? []) if (!prefixes.has(m[1])) prefixes.set(m[1], m[2]);
  const head = [...prefixes].slice(0, 6).map(([p, ns]) => `PREFIX ${p}: <${ns}>`).join('\n');
  return (head ? head + '\n' : '') + 'SELECT ?answer WHERE {\n  \n}\n';
}

/** Workspace 프로젝트의 질문(흐름 모델)을 manifest 항목과 질의 파일로. */
export function fromFlow<T extends { id: string; text: string; answer?: unknown; priority?: string; sparql?: string }>(questions: T[], statusOf: (q: T) => string) {
  const entries = [];
  const queries = [];
  for (const q of questions ?? []) {
    const status = statusOf(q);
    if (status === 'held') continue;
    const entry: ManifestEntry = { id: q.id, question: q.text, layer: 'domain', implemented: status === 'accepted' };
    if (typeof q.answer === 'string') {
      const values = q.answer.split(',').map((v) => v.trim()).filter(Boolean);
      if (values.length) entry.expected = { var: 'answer', values };
    }
    if (q.priority) entry.priority = q.priority;
    if (q.sparql?.trim()) {
      entry.file = q.id.toLowerCase().replace(/[^\w-]+/g, '-') + '.rq';
      queries.push({ path: 'queries/' + entry.file, text: q.sparql.trim() + '\n', kind: 'query' });
    }
    entries.push(entry);
  }
  return { entries, queries };
}
