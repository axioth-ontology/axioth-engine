export interface Schema {
  [key: string]: unknown;
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  enum?: unknown[];
  const?: unknown;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  $ref?: string;
  $defs?: Record<string, Schema>;
  definitions?: Record<string, Schema>;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
}

function resolveRef(schema: Schema, ref: string): Schema {
  const match = REF.exec(ref);
  const target = match && (match[1] === '$defs' ? schema.$defs : schema.definitions)?.[match[2]];
  if (!target) throw new Error('Invalid schema reference');
  return target;
}

// LLM의 답을 맞춰 볼 JSON 스키마. 페이지가 보낸 스키마는 믿을 수 없는 입력이므로, 받기 전에 꼴을 보고(checkSchema) 아는 낱말만 받는다.
// 의존성을 들이지 않으려고 직접 썼다. JSON Schema 전체가 아니라 구조화 출력에 쓰이는 부분이다:
//
//   검사한다      type, properties, required, additionalProperties, items, enum, const, anyOf, oneOf, allOf,
//                 $ref(#/$defs/이름, #/definitions/이름), minItems, maxItems, minLength, maxLength, minimum, maximum, exclusiveMinimum, exclusiveMaximum
//   읽고 넘긴다   title, description, default, examples, $schema, $id, $comment, deprecated, readOnly, writeOnly, format, pattern
//                 (format과 pattern은 검사하지 않는다: 페이지가 준 정규식을 여기서 돌리지 않는다)
//   받지 않는다   그 밖의 낱말 전부(not, if, patternProperties …). 검사하지 못할 것을 검사한 것처럼 받지 않는다.

const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
const IGNORED = new Set(['title', 'description', 'default', 'examples', '$schema', '$id', '$comment', 'deprecated', 'readOnly', 'writeOnly', 'format', 'pattern']);
const NUMBERS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'];
const COUNTS = ['minItems', 'maxItems', 'minLength', 'maxLength'];
/** 제공자의 구조화 출력이 받지 않는 제약. 보낼 때 빼고, 받은 답은 여기서 원래 스키마로 검사한다. */
const CONSTRAINTS = new Set([...NUMBERS, ...COUNTS, 'pattern', 'format']);
const REF = /^#\/(\$defs|definitions)\/([^/~]+)$/;

/** 스키마의 크기 한도: 마디 수, 깊이, enum의 값 수. 검사 한 번이 하는 일의 상한(걸음). */
export const SCHEMA_LIMITS = { nodes: 2000, depth: 40, enum: 500, steps: 200_000 };

const plain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = <T extends object, K extends keyof T>(o: T, k: K): o is T & Required<Pick<T, K>> => Object.hasOwn(o, k);

/**
 * 스키마의 꼴을 본다. 뿌리는 객체여야 한다(제공자들의 구조화 출력이 그렇다).
 * @returns {{ reason: string, path: string } | null} 받을 수 없으면 이유와 자리
 */
export function checkSchema(schema: unknown) {
  return parseSchema(schema).problem;
}

export function parseSchema(schema: unknown):
  | { schema: Schema, problem: null }
  | { schema?: never, problem: { reason: string, path: string } } {
  if (!plain(schema)) return { problem: { reason: 'not_object', path: '' } };
  if (schema.type !== 'object') return { problem: { reason: 'root_type', path: '/type' } };
  let nodes = 0;
  const bad = (reason: string, path: string) => ({ reason, path });
  const walk = (s: unknown, path: string, depth: number): ReturnType<typeof bad> | null => {
    if (!plain(s)) return bad('not_object', path);
    if (++nodes > SCHEMA_LIMITS.nodes) return bad('too_large', path);
    if (depth > SCHEMA_LIMITS.depth) return bad('too_deep', path);
    for (const key of Object.keys(s)) {
      const at = `${path}/${key}`, v = s[key];
      let r = null;
      if (IGNORED.has(key)) continue;
      else if (key === 'type') {
        const list = Array.isArray(v) ? v : [v];
        if (!list.length || list.some((t) => !TYPES.includes(t)) || new Set(list).size !== list.length) r = bad('type', at);
      } else if (key === 'properties' || key === '$defs' || key === 'definitions') {
        if (!plain(v)) r = bad(key, at);
        else for (const name of Object.keys(v)) { r = walk(v[name], `${at}/${name}`, depth + 1); if (r) break; }
      } else if (key === 'required') {
        if (!Array.isArray(v) || v.some((n) => typeof n !== 'string') || new Set(v).size !== v.length) r = bad('required', at);
      } else if (key === 'additionalProperties') {
        if (typeof v !== 'boolean') r = walk(v, at, depth + 1);
      } else if (key === 'items') r = walk(v, at, depth + 1);
      else if (key === 'enum') { if (!Array.isArray(v) || !v.length || v.length > SCHEMA_LIMITS.enum) r = bad('enum', at); }
      else if (key === 'const') continue;
      else if (key === 'anyOf' || key === 'oneOf' || key === 'allOf') {
        if (!Array.isArray(v) || !v.length) r = bad(key, at);
        else for (let i = 0; i < v.length && !r; i++) r = walk(v[i], `${at}/${i}`, depth + 1);
      } else if (key === '$ref') {
        const m = typeof v === 'string' ? REF.exec(v) : null;
        const defs = m && schema[m[1]];
        if (!m || !plain(defs) || !own(defs, m[2])) r = bad('ref', at);
      } else if (NUMBERS.includes(key)) { if (typeof v !== 'number' || !Number.isFinite(v)) r = bad(key, at); }
      else if (COUNTS.includes(key)) { if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) r = bad(key, at); }
      else r = bad('unsupported', at);
      if (r) return r;
    }
    return null;
  };
  const problem = walk(schema, '', 0);
  return problem ? { problem } : { schema, problem: null };
}

const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (!plain(a) || !plain(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => own(b, k) && same(a[k], b[k]));
};

const typeOk = (t: string, v: unknown) => t === 'null' ? v === null : t === 'array' ? Array.isArray(v) : t === 'object' ? plain(v)
  : t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeof v === t;

/**
 * 값이 스키마에 맞는지 본다. checkSchema를 지난 스키마에만 쓴다.
 * 자기 자신을 가리키며 값을 먹지 않는 스키마($ref가 돌기만 하는 것)와 너무 큰 일은 틀린 것으로 끝낸다(멈추지 않는 검사가 없다).
 * @returns {string | null} 맞으면 null, 틀리면 틀린 자리("/items/0/name" 꼴)
 */
export function validate(schema: Schema, value: unknown) {
  let steps = 0;
  const check = (s: Schema, v: unknown, path: string, open: Set<Schema>): string | null => {
    if (++steps > SCHEMA_LIMITS.steps || open.has(s)) return path || '/';
    open.add(s);
    try {
      if (own(s, '$ref')) { const r = check(resolveRef(schema, s.$ref), v, path, open); if (r !== null) return r; }
      if (own(s, 'type') && !(Array.isArray(s.type) ? s.type : [s.type]).some((t) => typeOk(t, v))) return path || '/';
      if (own(s, 'const') && !same(s.const, v)) return path || '/';
      if (own(s, 'enum') && !s.enum.some((e) => same(e, v))) return path || '/';
      for (const sub of s.allOf ?? []) { const r = check(sub, v, path, open); if (r !== null) return r; }
      if (s.anyOf && !s.anyOf.some((sub) => check(sub, v, path, new Set(open)) === null)) return path || '/';
      if (s.oneOf && s.oneOf.filter((sub) => check(sub, v, path, new Set(open)) === null).length !== 1) return path || '/';
      if (typeof v === 'number') {
        if ((own(s, 'minimum') && v < s.minimum) || (own(s, 'maximum') && v > s.maximum) || (own(s, 'exclusiveMinimum') && v <= s.exclusiveMinimum) || (own(s, 'exclusiveMaximum') && v >= s.exclusiveMaximum)) return path || '/';
      } else if (typeof v === 'string') {
        // 길이는 글자(코드포인트)로 센다.
        if (own(s, 'minLength') || own(s, 'maxLength')) { const n = [...v].length; if ((own(s, 'minLength') && n < s.minLength) || (own(s, 'maxLength') && n > s.maxLength)) return path || '/'; }
      } else if (Array.isArray(v)) {
        if ((own(s, 'minItems') && v.length < s.minItems) || (own(s, 'maxItems') && v.length > s.maxItems)) return path || '/';
        if (s.items) for (let i = 0; i < v.length; i++) { const r = check(s.items, v[i], `${path}/${i}`, new Set()); if (r !== null) return r; }
      } else if (plain(v)) {
        for (const name of s.required ?? []) if (!own(v, name)) return `${path}/${name}`;
        const props = s.properties ?? {};
        for (const name of Object.keys(v)) {
          if (own(props, name)) { const r = check(props[name], v[name], `${path}/${name}`, new Set()); if (r !== null) return r; }
          else if (s.additionalProperties === false) return `${path}/${name}`;
          else if (plain(s.additionalProperties)) { const r = check(s.additionalProperties, v[name], `${path}/${name}`, new Set()); if (r !== null) return r; }
        }
      }
      return null;
    } finally { open.delete(s); }
  };
  return check(schema, value, '', new Set());
}

/** sample이 만드는 값의 크기 상한(값의 개수와 글자 수의 합). */
export const SAMPLE_LIMIT = 200_000;

/**
 * 스키마에 맞는 값 하나를 만든다. 언제나 같은 값이다(가짜 드라이버 echo의 답).
 * 만들 수 없는 스키마(끝없이 자기를 품는 것 등)면 던진다. 만든 값이 맞는지는 부른 쪽이 validate로 본다.
 */
export function sample(schema: Schema) {
  // 만드는 값의 개수와 글자 수에 상한을 둔다: 페이지가 준 minItems와 minLength가 메모리를 정하게 두지 않는다.
  let left = SAMPLE_LIMIT;
  const spend = (n: number) => { left -= n; if (left < 0) throw new Error('too large'); };
  const make = (s: Schema, depth: number): unknown => {
    if (depth > 24) throw new Error('too deep');
    spend(1);
    if (own(s, '$ref')) { return make(resolveRef(schema, s.$ref), depth + 1); }
    if (own(s, 'const')) return s.const;
    if (own(s, 'enum')) return s.enum[0];
    if (s.anyOf || s.oneOf) return make((s.anyOf ?? s.oneOf ?? [])[0], depth + 1);
    if (s.allOf) return make(Object.assign({}, ...s.allOf, { allOf: undefined }), depth + 1);
    const types = own(s, 'type') ? (Array.isArray(s.type) ? s.type : [s.type]) : [s.properties ? 'object' : s.items ? 'array' : 'string'];
    // 깊이 들어가면 null이 되는 쪽을 골라 끝낸다(자기를 품는 스키마).
    const type = depth > 8 && types.includes('null') ? 'null' : types.find((t) => t !== 'null') ?? 'null';
    if (type === 'object') {
      // 이름이 __proto__여도 제 속성이 되게, 원형이 없는 객체에 담는다.
      const out: Record<string, unknown> = Object.create(null);
      const props = s.properties ?? {};
      for (const name of Object.keys(props)) if ((s.required ?? []).includes(name) || depth < 4) out[name] = make(props[name], depth + 1);
      return out;
    }
    if (type === 'array') {
      const n = Math.min(Math.max(s.minItems ?? 0, s.items && depth < 6 ? 1 : 0), s.maxItems ?? Infinity);
      spend(n);
      return Array.from({ length: n }, () => (s.items ? make(s.items, depth + 1) : 'echo'));
    }
    if (type === 'string') spend(s.minLength ?? 0);
    if (type === 'string') return [...'echo'.padEnd(s.minLength ?? 0, '.')].slice(0, s.maxLength ?? Infinity).join('');
    if (type === 'number' || type === 'integer') {
      let n = s.minimum ?? (own(s, 'exclusiveMinimum') ? Math.floor(s.exclusiveMinimum) + 1 : 0);
      if (own(s, 'maximum') && n > s.maximum) n = s.maximum;
      if (own(s, 'exclusiveMaximum') && n >= s.exclusiveMaximum) n = Math.ceil(s.exclusiveMaximum) - 1;
      return type === 'integer' ? Math.ceil(n) : n;
    }
    return type === 'boolean' ? false : null;
  };
  return make(schema, 0);
}

/** 제공자가 받지 않는 제약(길이, 범위, 개수, 꼴)을 뺀 스키마. 구조는 그대로다. 받은 답은 원래 스키마로 검사하므로 느슨해지는 것은 보내는 쪽뿐이다. */
export function withoutConstraints(schema: Schema) {
  const strip = (s: unknown): unknown => {
    if (Array.isArray(s)) return s.map(strip);
    if (!plain(s)) return s;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s)) {
      if (CONSTRAINTS.has(k)) continue;
      // 속성 이름은 낱말이 아니다: properties와 $defs의 한 겹 아래는 이름 그대로 둔다. enum, const, default, examples의 값은 건드리지 않는다.
      if ((k === 'properties' || k === '$defs' || k === 'definitions') && plain(v)) out[k] = Object.fromEntries(Object.entries(v).map(([name, sub]) => [name, strip(sub)]));
      else out[k] = ['enum', 'const', 'default', 'examples', 'required'].includes(k) ? v : strip(v);
    }
    return out;
  };
  return strip(schema);
}
