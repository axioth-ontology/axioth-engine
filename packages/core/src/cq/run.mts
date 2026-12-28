// 역량 질문(CQ)을 실행하고 판정한다: 질문마다 질의를 기본 입력값으로 실행해 기대한 답과 견주고, SHACL을 돌리고,
// 결과를 백엔드가 보내는 것과 같은 꼴의 판정 보고서로 쓴다.
// Axioth Workspace의 lib/cq-run.js를 옮겨 왔다. 브라우저(Workspace의 실행 탭)와 로컬(axioth cq run)이 이 파일 하나로 판정한다.
//
// 저장소는 Oxigraph Store처럼 생긴 것이면 된다: query(sparql) → 참·거짓 | 글 | Map의 배열(값은 { termType, value }),
// 그리고 SHACL에는 dump() → N-Quads(또는 N-Triples) 글. 질의는 그 저장소의 기본 그래프를 본다.
import type { Term, Quad } from '@rdfjs/types';
import { Parser } from 'n3';
import { answerOf, compareValues, type AnswerValue, type ManifestEntry, type VerdictResult } from './verdict.mjs';

type Source = { path: string; text: string };
type Input = Source & { kind: string };
type Binding = { termType?: string; value: string };
type Row = Record<string, Binding>;
type AskResult = { kind: 'ask'; value: boolean; rows?: never; vars?: never };
type TableResult = { kind: 'select' | 'graph'; rows: Row[]; vars: string[]; value?: never };
export type QueryResult = AskResult | TableResult;
export interface QueryStore {
  query(query: string): boolean | string | (Map<string, Binding> | { subject: unknown })[];
}
interface BindOptions { ownNs?: string; store?: QueryStore }
export interface ShapeQuery {
  shape: string;
  message: string | null;
  file: string;
  query: string | null;
  target?: string;
  sparql?: boolean;
}
export interface RunOptions {
  list: ManifestEntry[];
  manifestPath: string;
  files: Source[];
  store: QueryStore;
  ownNs?: string;
  shapes: Record<string, ShapeQuery>;
  core?: { results: { code: string | null; focus: string; value?: string | null }[] } | null;
  shaclStore?: QueryStore;
}
export interface RunResult extends VerdictResult {
  implemented: boolean;
  ok: boolean;
  file?: string;
  shape?: string;
  errorKind?: string;
  difference?: ReturnType<typeof compareValues>;
  vars?: string[];
  sample?: Row[] | null;
  query?: string | null;
  ms?: number;
}
export interface Run { results: RunResult[]; ms: number }
export type ReportRow = VerdictResult & {
  ok: boolean;
  implemented: boolean;
  shape?: string;
  errorKind?: string;
  difference?: RunResult['difference'];
  count?: number | null;
  differenceCount?: { mode: string; found: number; missing: number; extra: number; judged: boolean };
};
export type RunReport = {
  checkedAt: string | null;
  engine: string | null;
  modelHash: string | null;
  durationMs: number | null;
  loaded: unknown;
  results: ReportRow[];
  inference?: unknown;
  values?: 'included' | 'omitted';
  shacl?: { scope?: string; derived?: number; partial?: boolean } | null;
  basis?: Record<string, string>;
  inputs?: string[][];
  warnings?: string[];
  inferenceCompare?: {
    without: { durationMs?: number; results: ReportRow[] };
    dependsOnInference: { id: string; without: string; with: string; verdictChanged: boolean }[];
  };
};
const messageOf = (e: unknown) => String(e && typeof e === 'object' && 'message' in e ? e.message ?? e : e);

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const SH = 'http://www.w3.org/ns/shacl#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
export const LOADED_KINDS = ['ontology', 'alignment', 'vendor', 'data'];
/** 보고서에 적는 실행기의 이름. 브라우저에서 돌린 것과 내 컴퓨터의 적재본에서 돌린 것을 가른다. */
export const ENGINE = 'workspace-browser';
export const LOCAL_ENGINE = 'axioth-local';

export function formatOf(path: string) {
  if (/\.(nt)$/i.test(path)) return 'application/n-triples';
  if (/\.(nq)$/i.test(path)) return 'application/n-quads';
  if (/\.(trig)$/i.test(path)) return 'application/trig';
  if (/\.(rdf|owl)$/i.test(path)) return 'application/rdf+xml';
  if (/\.(n3)$/i.test(path)) return 'text/n3';
  return 'text/turtle';
}

/** 온톨로지, 정렬, vendor, 데이터 파일을 Oxigraph 저장소에 넣는다. 읽지 못한 파일은 따로 적는다. */
export function loadFiles(store: { size: number; load(text: string, options: { format: string; base_iri: string }): void }, files: Input[]) {
  const loaded = [];
  const errors = [];
  for (const f of files ?? []) {
    if (!LOADED_KINDS.includes(f.kind)) continue;
    const before = store.size;
    try {
      store.load(f.text, { format: formatOf(f.path), base_iri: 'file:///' + f.path });
      loaded.push({ path: f.path, kind: f.kind, triples: store.size - before });
    } catch (e) {
      errors.push({ path: f.path, message: messageOf(e).split('\n')[0].slice(0, 200) });
    }
  }
  return { loaded, errors };
}

const iri = (v: string) => `<${String(v).replace(/[<>"{}|^`\\\s]/g, encodeURIComponent)}>`;
const literal = (v: string, dt?: string) => `"${String(v).replace(/["\\\n\r]/g, (c) => ({ '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r' })[c] ?? c)}"${dt ? `^^<${dt}>` : ''}`;

/**
 * 입력값을 RDF 항으로. 백엔드가 기본 입력값을 읽는 방식과 같다: ISO 날짜는 xsd:date, http(s) IRI는 그대로,
 * 자료가 프로젝트 이름공간의 자원으로 쓰는 id는 그 IRI, 그 밖에는 문자열.
 */
export function termFor(value: unknown, { ownNs, store }: BindOptions) {
  const v = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return literal(v, XSD + 'date');
  if (/^https?:\/\//.test(v)) return iri(v);
  if (ownNs) {
    const candidate = iri(ownNs + encodeURIComponent(v).replace(/%2F/g, '/'));
    if (!store || store.query(`ASK { { ${candidate} ?p ?o } UNION { ?s ?p ${candidate} } }`)) return candidate;
  }
  return literal(v);
}

/**
 * 입력값을 묶은 질의. 백엔드의 초기 바인딩처럼, WHERE 그룹의 맨 앞에 VALUES 블록을 넣는다:
 * 그 그룹의 FILTER도 입력값을 본다(뒤에 붙인 VALUES는 나중에야 조인된다).
 * 블록은 줄을 늘리지 않으므로 파서 오류의 줄 번호는 파일의 줄 그대로다.
 */
export function bindQuery(query: string, defaults: Record<string, unknown> | undefined, opts: BindOptions) {
  const names = Object.keys(defaults ?? {}).filter((k) => /^[A-Za-z_]\w*$/.test(k));
  if (!names.length) return query;
  const terms = names.map((k) => termFor(defaults?.[k], opts));
  const block = `VALUES (${names.map((k) => '?' + k).join(' ')}) { (${terms.join(' ')}) }`;
  // 질의 형식의 첫 그룹: WHERE {, 또는 WHERE 없는 ASK { / SELECT … {. 주석은 건너뛴다.
  const plain = query.replace(/#[^\n]*/g, (c) => ' '.repeat(c.length));
  const where = plain.search(/\bWHERE\s*\{/i);
  const at = where >= 0 ? plain.indexOf('{', where) : plain.search(/\b(ASK|SELECT|CONSTRUCT|DESCRIBE)\b[^{]*\{/i) >= 0 ? plain.indexOf('{', plain.search(/\b(ASK|SELECT|CONSTRUCT|DESCRIBE)\b/i)) : -1;
  if (at < 0) return `${query.trimEnd()}\n${block}\n`;
  // 중괄호와 같은 줄에 넣는다: 질의의 줄이 파일의 줄과 같게 남는다.
  return query.slice(0, at + 1) + ' ' + block + ' ' + query.slice(at + 1);
}

/** 질의를 실행해 값을 그대로 둔다: {kind: 'select', vars, rows: [{변수: {termType, value}}]} 또는 {kind: 'ask', value}. */
export function execute(store: QueryStore, query: string): QueryResult {
  const r = store.query(query);
  if (typeof r === 'boolean') return { kind: 'ask', value: r };
  if (typeof r === 'string') return { kind: 'graph', rows: [], vars: [] };
  const rows = r.filter((b) => b instanceof Map).map((b) =>
    Object.fromEntries([...b].map(([k, v]): [string, Binding] => [k, { termType: v.termType, value: v.value }])),
  );
  const vars = [...new Set(rows.flatMap((b) => Object.keys(b)))];
  return { kind: 'select', vars, rows };
}

/** 변수 하나의 값들. 프로젝트 이름공간을 떼고, 정렬하고, 같은 것은 하나로(백엔드의 _values_of). */
export function valuesOf(result: { rows?: Row[] }, name?: string, ownNs?: string) {
  const key = String(name);
  const out = (result?.rows ?? []).filter((b) => b[key]).map((b) => (ownNs ? b[key].value.replace(ownNs, '') : b[key].value));
  return [...new Set(out)].sort();
}

/** CQ 결과의 {ok, expected, actual}. manifest의 `expected`로 판정한다(백엔드의 check_expectation). */
export function judge(entry: Partial<ManifestEntry>, result: AskResult | Omit<TableResult, 'vars'> & { vars?: string[] }, ownNs?: string) {
  const spec = entry.expected;
  if (!spec) {
    if (result.kind === 'ask') return { ok: result.value, expected: null, actual: result.value };
    const column = result.vars?.length === 1 ? result.vars[0] : null;
    return { ok: result.rows.length > 0, expected: null, actual: column ? valuesOf(result, column, ownNs) : null };
  }
  if ('boolean' in spec) return { ok: result.value === spec.boolean, expected: spec.boolean, actual: result.value ?? null };
  const actual = valuesOf(result, spec.var, ownNs);
  if ('contains' in spec && spec.contains !== undefined)
    return { ok: spec.contains.every((v) => actual.includes(String(v))), expected: [...spec.contains].sort(), actual };
  const want = new Set((spec.values ?? []).map(String));
  return {
    ok: want.size === actual.length && actual.every((v) => want.has(v)),
    expected: [...want].sort(),
    actual,
  };
}

/**
 * 코드로 찾는 셰이프(셰이프에 붙은 `…code` 리터럴): {코드: {shape, message, query}}.
 * SPARQL 제약이 있는 셰이프에는 위반을 찾는 질의를 만든다: 대상에 대해 SELECT DISTINCT (?this AS ?focus) ?value.
 */
export function shapeQueries(shapeFiles: Source[]) {
  const out: Record<string, ShapeQuery> = {};
  for (const f of shapeFiles ?? []) {
    let quads;
    const prefixes: Record<string, string> = {};
    try {
      quads = new Parser({ baseIRI: 'file:///' + f.path }).parse(f.text, null, (p, ns) => (prefixes[p] = ns.value));
    } catch {
      continue;
    }
    const one = (s: Term, p: string) => quads.find((q) => q.subject.equals(s) && q.predicate.value === p)?.object;
    for (const q of quads) {
      if (!/[#/]code$/.test(q.predicate.value) || q.object.termType !== 'Literal') continue;
      const shape = q.subject;
      const code = q.object.value;
      const constraint = one(shape, SH + 'sparql');
      const select = constraint && one(constraint, SH + 'select')?.value;
      const message = (constraint && one(constraint, SH + 'message')?.value) ?? one(shape, SH + 'message')?.value ?? null;
      const entry: ShapeQuery = { shape: shape.value, message, file: f.path, query: null };
      const target =
        (one(shape, SH + 'targetClass') && `?this a <${one(shape, SH + 'targetClass')?.value}> .`) ??
        (one(shape, SH + 'targetSubjectsOf') && `?this <${one(shape, SH + 'targetSubjectsOf')?.value}> [] .`) ??
        (one(shape, SH + 'targetObjectsOf') && `[] <${one(shape, SH + 'targetObjectsOf')?.value}> ?this .`);
      entry.target = target;
      entry.sparql = !!constraint;
      if (select && target) {
        const text = select.replace(/\$this/g, '?this').trim();
        const at = text.search(/\bWHERE\b/i);
        const rest = at >= 0 ? text.slice(at + 5).trim() : '';
        if (rest.startsWith('{') && rest.endsWith('}')) {
          const head = text.slice(0, at);
          const declared = [...head.matchAll(/PREFIX\s+[\w-]*:\s*<[^>]*>/gi)].map((m) => m[0]);
          const known = Object.entries(prefixes).map(([p, ns]) => `PREFIX ${p}: <${ns}>`);
          entry.query = [
            ...new Set([...known, ...declared]),
            'SELECT DISTINCT (?this AS ?focus) ?value WHERE {',
            '  { ' + rest.slice(1, -1).trim() + ' }',
            '  ' + target,
            '} ORDER BY ?this ?value',
          ].join('\n');
        }
      }
      out[code] = entry;
    }
  }
  return out;
}

/** 저장소의 사실에 SHACL Core를 돌린다. 위반은 그것이 나온 셰이프의 코드로 묶는다. */
export async function coreShacl(store: { dump(options: { format: 'application/n-quads' }): string }, shapeFiles: Source[]) {
  const [{ Parser: P, Store: N3Store }, { default: SHACLValidator }] = await Promise.all([import('n3'), import('rdf-validate-shacl')]);
  const shapeQuads: Quad[] = [];
  for (const f of shapeFiles) {
    try {
      shapeQuads.push(...new P({ baseIRI: 'file:///' + f.path, blankNodePrefix: 's' + shapeQuads.length + '_' }).parse(f.text));
    } catch {
      // 읽지 못한 셰이프 파일은 건너뛴다.
    }
  }
  // n3의 평범한 항으로 바꾼다: 검증기가 항을 여러 번 훑는데, Oxigraph의 wasm 항은 스택을 넘친다.
  // rdfs:subClassOf의 순환(A ⊑ A, 또는 추론이 owl:equivalentClass에서 양쪽으로 남긴 것)은 검증기의 하위 클래스 걷기를
  // 끝없는 재귀로 보낸다. 추론한 그래프에는 타입이 이미 적혀 있으므로, 검증기에는 순환 없는 부분만 주면 된다.
  const SUB = 'http://www.w3.org/2000/01/rdf-schema#subClassOf';
  const all = new P({ format: 'N-Quads' }).parse(store.dump({ format: 'application/n-quads' }));
  const up = new Map<string, string[]>();
  for (const q of all) if (q.predicate.value === SUB) up.set(q.subject.value, [...(up.get(q.subject.value) ?? []), q.object.value]);
  const reaches = (from: string, to: string) => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const c = stack.pop();
      if (c === undefined) break;
      if (c === to) return true;
      if (seen.has(c)) continue;
      seen.add(c);
      stack.push(...(up.get(c) ?? []));
    }
    return false;
  };
  const data = all.filter((q) => {
    if (q.predicate.value !== SUB) return true;
    if (q.subject.value === q.object.value) return false;
    if (!reaches(q.object.value, q.subject.value)) return true;
    // 순환의 한 방향만 남겨 걷기가 끝나게 한다: 이 변을 버리고, 뒤의 변들이 그것이 없어진 것을 보게 한다.
    up.set(q.subject.value, (up.get(q.subject.value) ?? []).filter((x) => x !== q.object.value));
    return false;
  });
  // SPARQL 제약은 질의로 실행한다(shapeQueries). Core 검증기는 그것을 모른다.
  const validator = new SHACLValidator(new N3Store(shapeQuads.filter((q) => q.predicate.value !== SH + 'sparql')));
  const report = await validator.validate(validator.factory.dataset(data));
  const codeOf = new Map<string | undefined, string>();
  for (const q of shapeQuads) if (/[#/]code$/.test(q.predicate.value) && q.object.termType === 'Literal') codeOf.set(q.subject.value, q.object.value);
  const parent = new Map<string, string>();
  for (const q of shapeQuads) if (q.predicate.value === SH + 'property') parent.set(q.object.value, q.subject.value);
  const tail = (v?: string) => v?.replace(/^.*[#/]/, '') ?? '';
  return {
    conforms: report.conforms,
    shapes: new Set(shapeQuads.filter((q) => q.predicate.value === RDF + 'type' && q.object.value === SH + 'NodeShape').map((q) => q.subject.value)).size,
    results: report.results.map((r) => {
      const source = r.sourceShape?.value ?? '';
      return {
        code: codeOf.get(source) ?? codeOf.get(parent.get(source)) ?? null,
        shape: source,
        focus: r.focusNode?.value ?? '',
        path: r.path?.value ?? null,
        value: r.value?.value ?? null,
        component: tail(r.sourceConstraintComponent?.value).replace(/ConstraintComponent$/, ''),
        message: r.message.map((m) => m.value).join(' '),
        severity: tail(r.severity?.value) || 'Violation',
      };
    }),
  };
}

/**
 * 입력값을 묶은 질의의 파서 오류를 파일 기준으로 다시 말한다: VALUES 블록이 그 줄의 칸을 밀기 때문에,
 * 파일의 글을 그대로 다시 읽혀 그 위치를 알린다. 묶은 뒤에만 틀리는 질의는 묶은 쪽의 오류를 그대로 둔다.
 */
function fileError(store: QueryStore, text: string, bound: string, error: unknown) {
  if (bound === text || !/^error at \d+:\d+/.test(messageOf(error))) return error;
  try {
    store.query(text);
  } catch (own) {
    return own;
  }
  return error;
}

/**
 * 결과를 어떻게 세나(실행 오류는 실패와 따로 둔다): 질의나 셰이프를 실행하지 못했으면 error,
 * manifest가 아직 구현하지 않았다고 적었거나 견줄 것이 없으면 todo, 그 밖에는 pass나 fail.
 */
export function outcomeOf(r?: Partial<VerdictResult> | null) {
  if (!r) return 'none';
  if (r.implemented === false) return 'todo';
  if (r.error) return 'error';
  if (r.unverified) return 'todo';
  return r.ok ? 'pass' : 'fail';
}

/**
 * manifest의 모든 CQ를 실행한다: {results: [{id, ok, implemented, expected, actual, rows, ms, error?}], ms}.
 * `core`는 coreShacl()의 결과로, SPARQL 제약이 없는 셰이프에 쓴다.
 * `shaclStore`를 주면 셰이프로 검사하는 질문(대상 세기, SPARQL 제약)은 그 저장소를 본다. coreShacl()에 준 것과 같은 저장소여야 한다.
 * 추론한 사실 가운데 일부만 검증에 쓸 때 이것으로 가른다. 주지 않으면 질의와 같은 저장소다.
 */
export function runAll({ list, manifestPath, files, store, ownNs, shapes, core, shaclStore = store }: RunOptions): Run {
  const started = performance.now();
  const byPath = new Map((files ?? []).map((f) => [f.path, f]));
  const results = list.map((entry): RunResult => {
    const t0 = performance.now();
    const base: Omit<RunResult, 'ok'> = { id: entry.id, implemented: entry.implemented !== false };
    try {
      const how = answerOf(entry, manifestPath);
      if (!how) return { ...base, ok: false, error: 'no query or shape', errorKind: 'missing' };
      let result: QueryResult;
      let query = null;
      const spec = entry.expected;
      if (!spec || !(typeof spec.boolean === 'boolean' || (spec.var && (Array.isArray(spec.values) || spec.contains?.length)))) base.unverified = true;
      if (how.type === 'query') {
        const file = byPath.get(how.path);
        if (!file) return { ...base, ok: false, error: 'missing ' + how.path, errorKind: 'missing' };
        base.file = how.path;
        query = bindQuery(file.text, entry.defaults, { ownNs, store });
        try {
          result = execute(store, query);
        } catch (e) {
          throw fileError(store, file.text, query, e);
        }
      } else {
        base.shape = how.code;
        const shape = shapes[how.code];
        if (!shape) return { ...base, ok: false, error: 'missing shape ' + how.code, errorKind: 'missing' };
        if (shape.target) {
          const targets = execute(shaclStore, 'SELECT DISTINCT ?this WHERE { ' + shape.target + ' }');
          if (!targets.rows) throw new TypeError("Cannot read properties of undefined (reading 'length')");
          base.targets = targets.rows.length;
        } else base.targets = 0;
        if (!base.targets) base.unverified = true;
        if ((shape.sparql && !shape.query) || (!shape.query && !core)) throw Error('SHACL unavailable');
        if (shape.query) {
          query = shape.query;
          result = execute(shaclStore, query);
        } else {
          const hits = (core?.results ?? []).filter((r) => r.code === how.code);
          result = { kind: 'select', vars: ['focus', 'value'], rows: hits.map((h) => ({ focus: { termType: 'NamedNode', value: h.focus }, ...(h.value ? { value: { termType: 'Literal', value: h.value } } : {}) })) };
        }
      }
      const judgement = judge(entry, result, ownNs);
      if (spec?.var && result.rows?.length && !result.vars.includes(spec.var)) base.unverified = true;
      return {
        ...base,
        ...judgement,
        ...(base.unverified ? { ok: false } : {}),
        difference: compareValues(entry, judgement),
        rows: result.kind === 'ask' ? null : result.rows.length,
        vars: result.vars ?? [],
        sample: result.kind === 'ask' ? null : result.rows.slice(0, 50),
        query,
        ms: Math.round(performance.now() - t0),
      };
    } catch (e) {
      const error = messageOf(e).split('\n')[0].slice(0, 300);
      return { ...base, ok: false, error, errorKind: /^error at \d+:\d+/.test(error) ? 'syntax' : 'run', ms: Math.round(performance.now() - t0) };
    }
  });
  return { results, ms: Math.round(performance.now() - started) };
}

/**
 * 판정 보고서. 백엔드가 쓰는 꼴에, 이 실행이 무엇을 읽었는지(loaded)를 더한다.
 * engine: 실행기의 이름(기본은 브라우저). inference: 추론 설정({ profile, ruleSetHash, … })을 주면 보고서에 적는다.
 * 추론 설정이 다르면 같은 파일로도 답이 달라지므로, 로컬 실행은 반드시 적는다.
 */
export function report(run: Run, loaded: unknown, { engine = ENGINE, inference }: { engine?: string; inference?: unknown } = {}): RunReport {
  return {
    checkedAt: new Date().toISOString(),
    engine,
    modelHash: null,
    durationMs: run.ms,
    loaded,
    ...(inference !== undefined ? { inference } : {}),
    results: run.results.map(({ id, ok, implemented, expected, actual, error, errorKind, shape, targets, unverified, difference }) => ({
      id,
      ok,
      implemented,
      expected: expected ?? null,
      actual: actual ?? null,
      ...(shape ? { shape, targets } : {}),
      ...(unverified ? { unverified } : {}),
      ...(difference ? { difference } : {}),
      ...(error ? { error, ...(errorKind ? { errorKind } : {}) } : {}),
    })),
  };
}

const array = (v: unknown): v is unknown[] => Array.isArray(v);
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const text = (v: unknown, max = 300) => (typeof v === 'string' && v.length <= max ? v : null);
const flag = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
const pick = (o: unknown, shape: Record<string, (v: unknown) => unknown>) => {
  if (!record(o) || Array.isArray(o)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, read] of Object.entries(shape)) { const v = read(o[k]); if (v !== undefined && v !== null) out[k] = v; }
  return out;
};
/** 판정에 붙는 주의. 값을 뺀 보고서에는 이 글만 남는다(그 밖의 글에는 무엇이 들었는지 알 수 없다). */
export const RUN_WARNINGS = {
  sample: '표본 적재본에 실행한 판정입니다. 전체 자료의 판정과 다를 수 있습니다.',
  capped: '추론이 일부만 된 적재본에 실행한 판정입니다. 답이 틀릴 수 있습니다.',
  model: '모델 파일이 이 적재본을 만든 뒤에 바뀌었습니다. 판정은 적재본에 든 모델과 그때의 추론 규칙으로 한 것입니다. `axioth infer`로 다시 추론하세요.',
  shaclCapped: 'SHACL 검증에 쓸 계층 사실을 만들다 상한에 걸렸습니다. 셰이프로 검사한 질문의 판정이 틀릴 수 있습니다.',
  shaclFailed: 'SHACL 검증기를 돌리지 못했습니다.',
};
/** 아는 주의면 그 글, 아니면 null. 검증기의 오류 글이 뒤에 붙은 것은 떼어 낸다(자료의 값이 섞일 수 있다). */
const knownWarning = (w: unknown) => (typeof w !== 'string' ? null : w.startsWith(RUN_WARNINGS.shaclFailed.slice(0, -1)) ? RUN_WARNINGS.shaclFailed : Object.values(RUN_WARNINGS).includes(w) ? w : null);
const OUTCOMES = ['pass', 'fail', 'error', 'todo', 'none'];

/**
 * 판정 보고서에서 자료의 값을 뺀 보고서를 새로 만든다. **아는 항목만, 정해진 꼴일 때만 옮긴다**: 모르는 항목은 무엇이 들었는지 알 수 없으므로 버린다
 * (다른 판의 도구가 쓴 보고서, 표시와 내용이 어긋난 보고서에서도 값이 따라오지 않게).
 *   남는 것   판정(ok, implemented, unverified), 기대한 답(expected. 질문 목록에 적힌 것이다), 나온 답의 수(count), 기대한 답과 견준 수(differenceCount),
 *             셰이프와 검사한 대상의 수, 판정의 기준과 추론 설정, 무엇을 읽었는지의 요약
 *   빠지는 것 나온 답(actual), 견준 값(difference), 그 밖의 모든 항목
 *   주의      아는 글(RUN_WARNINGS)만
 *   오류 글   자료에서 오지 않는 것만: 파일이나 셰이프가 없다는 글, 질의의 문법 오류(질의 파일의 자리를 가리킨다), SHACL을 돌리지 못했다는 글. 그 밖에는 종류만
 * 보고서에 `values: 'omitted'`를 적는다. 이미 값을 뺀 보고서를 넣어도 같은 꼴이 나온다.
 * @param fields report()가 만든 보고서(다른 항목을 더한 것이어도 된다)
 */
export function withoutValues(fields: Record<string, unknown>): RunReport {
  const expected = (v: unknown) => (typeof v === 'boolean' ? v : array(v) && v.every((x): x is AnswerValue => ['string', 'number', 'boolean'].includes(typeof x)) ? v : null);
  const errorOf = (row: Record<string, unknown>) => {
    if (typeof row.error !== 'string') return {};
    const kind = typeof row.errorKind === 'string' && ['syntax', 'missing', 'run'].includes(row.errorKind) ? row.errorKind : 'run';
    const plain = (kind === 'syntax' && /^error at \d+:\d+/.test(row.error)) || (kind === 'missing' && /^(missing |no query or shape$)/.test(row.error)) || row.error === 'SHACL unavailable' || row.error === 'run error (message omitted)';
    return { error: plain ? row.error.slice(0, 300) : 'run error (message omitted)', errorKind: kind };
  };
  const strip = (row: unknown) => {
    if (!record(row) || typeof row.id !== 'string') return null;
    const diff = row.difference;
    const lengthOf = (v: unknown) => typeof v === 'string' || record(v) ? v.length : undefined;
    const d = diff && !(record(diff) && diff.boolean)
      ? record(diff) && { mode: diff.mode, found: lengthOf(diff.found), missing: lengthOf(diff.missing), extra: lengthOf(diff.extra), judged: diff.judged }
      : row.differenceCount;
    const found = record(d) ? int(d.found) : null;
    const missing = record(d) ? int(d.missing) : null;
    const extra = record(d) ? int(d.extra) : null;
    const counts = record(d) && (d.mode === 'values' || d.mode === 'contains') && found !== null && missing !== null && extra !== null
      ? { mode: d.mode, found, missing, extra, judged: Boolean(d.judged) } : null;
    return {
      id: row.id, ok: row.ok === true, implemented: row.implemented !== false, expected: expected(row.expected),
      ...(typeof row.shape === 'string' ? { shape: row.shape, targets: int(row.targets) ?? 0 } : {}),
      ...(row.unverified === true ? { unverified: true } : {}),
      count: Array.isArray(row.actual) ? row.actual.length : int(row.count),
      ...(counts ? { differenceCount: counts } : {}),
      ...errorOf(row),
    };
  };
  const rows = (list: unknown) => (array(list) ? list.map(strip).filter((row) => row !== null) : []);
  const loaded = pick(fields.loaded, {
    files: (v) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : undefined), triples: int, inferred: int,
    load: (v) => pick(v, { id: (x) => text(x, 60), asOf: (x) => text(x, 60), dataFrom: (x) => text(x, 60), model: (x) => text(x, 100), modelCurrent: flag, sample: flag }),
  });
  const inference = pick(fields.inference, {
    profile: (v) => text(v, 40), ruleSetHash: (v) => text(v, 100), derived: int, partial: flag,
    rules: (v) => (v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'boolean') ? v : undefined),
    exclude: (v) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : undefined),
  });
  const warnings = (array(fields.warnings) ? fields.warnings : []).map(knownWarning).filter((w): w is string => Boolean(w));
  const basis = record(fields.basis) && !Array.isArray(fields.basis) ? Object.fromEntries(Object.entries(fields.basis).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length <= 100)) : null;
  const without = record(fields.inferenceCompare) && record(fields.inferenceCompare.without) ? fields.inferenceCompare.without : undefined;
  const durationMs = int(without?.durationMs);
  const compare = record(fields.inferenceCompare) ? {
    without: { ...(durationMs !== null ? { durationMs } : {}), results: rows(without?.results) },
    dependsOnInference: (array(fields.inferenceCompare.dependsOnInference) ? fields.inferenceCompare.dependsOnInference : [])
      .flatMap((d) => record(d) && typeof d.id === 'string'
        && typeof d.without === 'string' && OUTCOMES.includes(d.without)
        && typeof d.with === 'string' && OUTCOMES.includes(d.with)
        ? [{ id: d.id, without: d.without, with: d.with, verdictChanged: d.verdictChanged === true }] : []),
  } : null;
  return {
    checkedAt: text(fields.checkedAt, 60), engine: text(fields.engine, 60), modelHash: text(fields.modelHash, 100), durationMs: int(fields.durationMs),
    loaded, ...(inference ? { inference } : {}),
    results: rows(fields.results),
    values: 'omitted',
    ...(pick(fields.shacl, { scope: (v) => ((v === 'asserted' || v === 'hierarchy') ? v : undefined), derived: int, partial: flag }) ? { shacl: pick(fields.shacl, { scope: (v) => ((v === 'asserted' || v === 'hierarchy') ? v : undefined), derived: int, partial: flag }) } : {}),
    ...(array(fields.inputs) && fields.inputs.every((x): x is string[] => array(x) && x.length === 3 && x.every((y) => typeof y === 'string')) ? { inputs: fields.inputs } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(compare ? { inferenceCompare: compare } : {}),
    ...(basis ? { basis } : {}),
  };
}

/**
 * 추론 없이 돌린 결과와 추론해서 돌린 결과를 견줘, 추론에 기대는 질문을 고른다: 판정이 달라졌거나, 판정은 같아도 나온 답이나 셰이프가 검사한 대상의 수가 달라진 것.
 */
export function inferenceDependent(without: { results: VerdictResult[] }, withInference: { results: VerdictResult[] }) {
  const before = new Map(without.results.map((r) => [r.id, r]));
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  type Outcome = ReturnType<typeof outcomeOf>;
  const out: { id: string; without: Outcome; with: Outcome; verdictChanged: boolean }[] = [];
  for (const r of withInference.results) {
    const b = before.get(r.id);
    const was = outcomeOf(b), now = outcomeOf(r);
    if (was !== now || !same(b?.actual, r.actual) || (b?.rows ?? null) !== (r.rows ?? null) || (b?.targets ?? null) !== (r.targets ?? null)) out.push({ id: r.id, without: was, with: now, verdictChanged: was !== now });
  }
  return out;
}

const RDF_TYPE = RDF + 'type';
const OWL = 'http://www.w3.org/2002/07/owl#';

/**
 * 프로젝트의 이름공간: 온톨로지와 정렬 파일에서 클래스와 속성이 가장 많이 선언된 이름공간.
 * 판정은 답에서 이 이름공간을 떼고 기대한 값과 견준다. Workspace의 실행 탭과 같은 규칙이다(읽지 못한 파일은 건너뛴다).
 */
export function projectNamespace(files: Input[]) {
  const count = new Map<string, number>();
  for (const f of files ?? []) {
    if (f.kind !== 'ontology' && f.kind !== 'alignment') continue;
    let quads;
    try {
      quads = new Parser({ baseIRI: 'file:///' + f.path }).parse(f.text);
    } catch {
      continue;
    }
    for (const q of quads)
      if (q.predicate.value === RDF_TYPE && q.subject.termType === 'NamedNode' && q.object.value.startsWith(OWL)) {
        const ns = q.subject.value.replace(/[^#/]*$/, '');
        count.set(ns, (count.get(ns) ?? 0) + 1);
      }
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}
