// 데이터베이스에서 읽은 스키마(테이블, 열, 키, 주석)를 DDL 글로 바꾸고, 표본 행을 INSERT 문으로 바꾼다.
// 내는 DDL은 ddl.ts의 parseDdl이 읽는 꼴이다: CREATE TABLE(열, PRIMARY KEY, FOREIGN KEY, UNIQUE, CHECK … IN)과 COMMENT ON.
// 순수 함수다. 데이터베이스에 접속하는 일은 axioth CLI의 db 명령이 한다.

export type DbColumn = { name: string, type: string, nullable: boolean, comment: string | null, enumValues?: string[], enumType?: string };
export type DbForeignKey = { columns: string[], schema: string, table: string, refColumns: string[] };
export type DbTable = { schema: string, name: string, comment: string | null, estimatedRows: number | null, columns: DbColumn[], primaryKey: string[], foreignKeys: DbForeignKey[], uniques: string[][] };
export type DbSchema = { format: 'axioth.schema/1', database: string, schemas: string[], readAt: string, tables: DbTable[], warnings: string[] };
export type SchemaProblem = { kind: 'items' | 'chars', count: number, limit: number } | { kind: 'names', tables: string[][] };

/** Workspace의 표 구조 화면이 받는 한도: DDL 글자 수와, 열과 외래 키를 합친 개수. */
export const LIMITS = { chars: 100_000, items: 1_500 };
/** 표본 행의 기본값과 상한. */
export const SAMPLE = { rows: 5, max: 2_000 };

// PostgreSQL이 식별자로 그냥 쓰게 두지 않는 낱말. 여기에 있거나 소문자·숫자·밑줄만이 아니면 큰따옴표로 감싼다.
const RESERVED = new Set(('all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate collation column concurrently '
  + 'constraint create cross current_catalog current_date current_role current_schema current_time current_timestamp current_user default deferrable desc '
  + 'distinct do else end except false fetch for foreign freeze from full grant group having ilike in initially inner intersect into is isnull join lateral '
  + 'leading left like limit localtime localtimestamp natural not notnull null offset on only or order outer overlaps placing primary references returning '
  + 'right select session_user similar some symmetric system_user table tablesample then to trailing true union unique user using variadic verbose when where '
  + 'window with index key exclude fulltext spatial comment').split(' '));

/** 식별자 하나를 SQL에 쓸 수 있게: 필요할 때만 큰따옴표. */
export const ident = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED.has(name) ? name : '"' + String(name).replace(/"/g, '""') + '"');
/** 글자 값 하나를 SQL 리터럴로. */
export const literal = (text: string) => "'" + String(text).replace(/'/g, "''") + "'";

// 파서는 타입의 첫 낱말(과 바로 붙은 괄호)을 읽는다. 여러 낱말로 된 PostgreSQL 타입 이름을 한 낱말짜리 같은 이름으로 바꾼다.
const TYPE_NAMES: [RegExp, string][] = [
  [/^character varying/, 'varchar'], [/^character/, 'char'], [/^double precision/, 'float8'], [/^bit varying/, 'varbit'],
  [/^timestamp(\(\d+\))? with time zone/, 'timestamptz$1'], [/^timestamp(\(\d+\))? without time zone/, 'timestamp$1'],
  [/^time(\(\d+\))? with time zone/, 'timetz$1'], [/^time(\(\d+\))? without time zone/, 'time$1'], [/^interval .*/, 'interval'],
];
/** format_type()이 내는 타입 이름을 DDL에 쓸 한 낱말짜리 이름으로. */
export function shortType(type: string) {
  for (const [from, to] of TYPE_NAMES) if (from.test(type)) return type.replace(from, to);
  return type;
}

const qualified = (schema: DbSchema, t: DbTable) => (schema.schemas.length > 1 || t.schema !== 'public' ? ident(t.schema) + '.' : '') + ident(t.name);

/**
 * 스키마를 DDL 글로. 테이블마다 CREATE TABLE 하나와 그 주석을 낸다. 기본값, 색인, 그 밖의 CHECK는 내지 않는다.
 * 빈 데이터베이스에서 그대로 실행되도록, 뒤에 나오는 테이블을 가리키는 외래 키는 맨 끝의 ALTER TABLE로 미루고
 * public이 아닌 스키마와 enum 타입을 먼저 만든다(파서는 그 문장들을 건너뛴다).
 * @param {DbSchema} schema
 */
export function schemaDdl(schema: DbSchema) {
  const out = [`-- ${schema.database}: 테이블 ${schema.tables.length}개 (${schema.schemas.join(', ')}). axioth db schema가 ${schema.readAt}에 읽었다.`];
  const extra = schema.schemas.filter((s) => s !== 'public');
  if (extra.length) out.push('', ...extra.map((s) => `CREATE SCHEMA IF NOT EXISTS ${ident(s)};`));
  const enums = new Map<string, string[]>();
  for (const t of schema.tables) for (const c of t.columns) if (c.enumType && c.enumValues) enums.set(c.enumType, c.enumValues);
  if (enums.size) out.push('', ...[...enums].map(([type, values]) => `CREATE TYPE ${type} AS ENUM (${values.map(literal).join(', ')});`));

  const key = (s: string, n: string) => s + '\u0000' + n;
  const made = new Set<string>();
  const later = [];
  for (const t of schema.tables) {
    const name = qualified(schema, t);
    made.add(key(t.schema, t.name));
    const lines = t.columns.map((c) => `  ${ident(c.name)} ${shortType(c.type)}${c.nullable ? '' : ' NOT NULL'}`);
    if (t.primaryKey.length) lines.push(`  PRIMARY KEY (${t.primaryKey.map(ident).join(', ')})`);
    for (const u of t.uniques) lines.push(`  UNIQUE (${u.map(ident).join(', ')})`);
    for (const fk of t.foreignKeys) {
      const target = (schema.schemas.length > 1 || fk.schema !== 'public' ? ident(fk.schema) + '.' : '') + ident(fk.table);
      const clause = `FOREIGN KEY (${fk.columns.map(ident).join(', ')}) REFERENCES ${target} (${fk.refColumns.map(ident).join(', ')})`;
      if (made.has(key(fk.schema, fk.table))) lines.push('  ' + clause);
      else later.push(`ALTER TABLE ${name} ADD ${clause};`);
    }
    // 값 목록이 정해진 열(enum 타입, CHECK … IN)은 파서가 읽는 CHECK (열 IN (…))로 적는다.
    for (const c of t.columns) if (c.enumValues?.length) lines.push(`  CHECK (${ident(c.name)} IN (${c.enumValues.map(literal).join(', ')}))`);
    out.push('', `CREATE TABLE ${name} (`, lines.join(',\n'), ');');
    if (t.comment) out.push(`COMMENT ON TABLE ${name} IS ${literal(t.comment)};`);
    for (const c of t.columns) if (c.comment) out.push(`COMMENT ON COLUMN ${name}.${ident(c.name)} IS ${literal(c.comment)};`);
  }
  if (later.length) out.push('', ...later);
  return out.join('\n') + '\n';
}

/**
 * 한도에 견준다. 넘은 것과, 파서가 구분하지 못하는 것을 글로 돌려준다(없으면 빈 배열).
 * @param {DbSchema} schema @param {string} [ddl] 이미 만든 DDL 글. 없으면 만든다.
 */
export function schemaProblems(schema: DbSchema, ddl = schemaDdl(schema)) {
  const problems: SchemaProblem[] = [];
  const size = schemaSize(schema);
  if (size.items > LIMITS.items) problems.push({ kind: 'items', count: size.items, limit: LIMITS.items });
  if (ddl.length > LIMITS.chars) problems.push({ kind: 'chars', count: ddl.length, limit: LIMITS.chars });
  // 파서는 스키마 이름을 떼고 테이블의 짧은 이름으로 구분한다.
  const seen = new Map<string, string[]>();
  for (const t of schema.tables) seen.set(t.name.toLowerCase(), [...(seen.get(t.name.toLowerCase()) || []), t.schema + '.' + t.name]);
  const same = [...seen.values()].filter((v) => v.length > 1);
  if (same.length) problems.push({ kind: 'names', tables: same });
  return problems;
}

/** @param {DbSchema} schema */
export function schemaSize(schema: DbSchema) {
  const columns = schema.tables.reduce((n, t) => n + t.columns.length, 0);
  const foreignKeys = schema.tables.reduce((n, t) => n + t.foreignKeys.length, 0);
  return { tables: schema.tables.length, columns, foreignKeys, items: columns + foreignKeys };
}

/** 스키마별 크기: 한도를 넘었을 때 무엇을 고를지 보여 준다. @param {DbSchema} schema */
export function sizeBySchema(schema: DbSchema) {
  return schema.schemas.map((name) => ({ schema: name, ...schemaSize({ ...schema, tables: schema.tables.filter((t) => t.schema === name) }) }));
}

/**
 * 표본 행을 INSERT 문 하나로. 값은 데이터베이스가 글로 준 것이고, 수와 참·거짓만 따옴표 없이 적는다.
 * @param {string} table 이미 따옴표 처리한 테이블 이름
 * @param {{ name: string, kind: 'number' | 'boolean' | 'text' }[]} columns
 * @param {(string | null)[][]} rows
 */
export function rowsInsert(table: string, columns: { name: string, kind: string }[], rows: (string | null)[][]) {
  if (!rows.length) return `-- ${table}: 행이 없다.\n`;
  const value = (v: string | null, kind: string) => (v === null ? 'NULL' : kind === 'boolean' ? (v === 't' || v === 'true' ? 'TRUE' : 'FALSE') : kind === 'number' && /^-?\d+(\.\d+)?$/.test(v) ? v : literal(v));
  const lines = rows.map((r) => '  (' + r.map((v, i) => value(v, columns[i].kind)).join(', ') + ')');
  return `INSERT INTO ${table} (${columns.map((c) => ident(c.name)).join(', ')}) VALUES\n${lines.join(',\n')};\n`;
}
