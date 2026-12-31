import type { DbSchema, DbTable } from '@axioth/core/db-schema';
import type { ReadOnlySession } from './session.mjs';

type ConstraintRow =
  | [string, 'p', string[], null, null, null, null]
  | [string, 'u', string[], null, null, null, null]
  | [string, 'f', string[], string, string, string[], null]
  | [string, 'c', string[] | null, null, null, null, string];

// 스키마와 표본 행 읽기. pg_catalog에서 읽고, 읽기 전용 세션(session.mjs) 안에서만 질의한다.
import { asText, catalog, kindOf, quote } from './catalog.mjs';
import { SAMPLE, ident } from '@axioth/core/db-schema';

// 사용자가 만든 스키마만: 시스템 스키마와 확장이 만든 테이블은 뺀다.
const USER_TABLES = `
  c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')`;

/** CHECK 제약이 "열이 이 값들 가운데 하나"일 때만 [열, 값들]을 돌려준다. 그 밖의 식은 null. */
export function checkValues(def: string): [string, string[]] | null {
  const m = def.match(/^CHECK \(\(+"?([^"()\s:]+)"?\)?(?:::[\w ]+)? = ANY \(\(?ARRAY\[((?:'(?:[^']|'')*'(?:::[\w ]+)?(?:, )?)+)\]\)?(?:::[\w ]+\[\])?\)+$/);
  if (!m) return null;
  const values = [...m[2].matchAll(/'((?:[^']|'')*)'(?:::[\w ]+)?(?:, |$)/g)].map((x) => x[1].replace(/''/g, "'"));
  return values.length ? [m[1], values] : null;
}

/** 'schema.table' 또는 'table'을 나눈다. */
const splitName = (text: string) => { const i = text.indexOf('.'); return i < 0 ? { schema: null, name: text } : { schema: text.slice(0, i), name: text.slice(i + 1) }; };

/**
 * 고른 스키마와 테이블('이름' 또는 '스키마.이름'). 비우면 전부.
 */
export async function readSchema(session: Pick<ReadOnlySession, 'query' | 'adapter' | 'database' | 'asOf'>, { schemas = [], tables = [] }: { schemas?: string[]; tables?: string[] } = {}): Promise<DbSchema> {
  if (session.adapter) {
    const all = (await catalog(session.adapter)).filter(t => (!schemas.length || schemas.includes(t.schema)) &&
      (!tables.length || tables.includes(t.name) || tables.includes(t.schema + '.' + t.name)));
    return { format: 'axioth.schema/1', database: session.adapter.label, schemas: [...new Set(all.map(t => t.schema))],
      readAt: session.asOf, tables: all, warnings: [] };
  }
  const { rows: found } = await session.query<[string, string, string, string | null, string | null, boolean]>(
    `SELECT c.oid::text, n.nspname::text, c.relname::text, obj_description(c.oid, 'pg_class'),
            CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint::text END, has_table_privilege(c.oid, 'SELECT')
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${USER_TABLES} AND has_schema_privilege(n.oid, 'USAGE') AND ($1::text[] IS NULL OR n.nspname = ANY($1::text[]))
     ORDER BY n.nspname, c.relname`,
    [schemas.length ? schemas : null],
  );
  const warnings = [];
  const wanted = tables.map(splitName);
  const picked = found.filter(([, schema, name]) => !wanted.length || wanted.some((w) => w.name === name && (!w.schema || w.schema === schema)));
  for (const s of schemas) if (!found.some(([, schema]) => schema === s)) warnings.push(`스키마 ${s}에서 읽을 수 있는 테이블을 찾지 못했습니다.`);
  for (const w of wanted) if (!picked.some(([, schema, name]) => w.name === name && (!w.schema || w.schema === schema))) warnings.push(`테이블 ${w.schema ? w.schema + '.' : ''}${w.name}을 찾지 못했습니다.`);
  const hidden = picked.filter((r) => !r[5]);
  if (hidden.length) warnings.push(`SELECT 권한이 없는 테이블 ${hidden.length}개는 뺐습니다: ${hidden.slice(0, 5).map((r) => r[1] + '.' + r[2]).join(', ')}${hidden.length > 5 ? ' …' : ''}`);

  const byOid = new Map<string, DbTable>(picked.filter((r) => r[5]).map(([oid, schema, name, comment, rows]) => [oid, {
    schema, name, comment: comment ?? null, estimatedRows: rows === null ? null : Number(rows), columns: [], primaryKey: [], foreignKeys: [], uniques: [],
  }]));
  const oids = [...byOid.keys()];
  if (oids.length) {
    const { rows: columns } = await session.query<[string, string, string, boolean, string | null, string[] | null]>(
      `SELECT a.attrelid::text, a.attname::text, format_type(a.atttypid, a.atttypmod), a.attnotnull, col_description(a.attrelid, a.attnum),
              CASE WHEN t.typtype = 'e' THEN (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) END
       FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
       WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`,
      [oids],
    );
    const tableByOid = (oid: string) => {
      const table = byOid.get(oid);
      if (!table) throw new Error(`Unknown table OID: ${oid}`);
      return table;
    };
    for (const [oid, name, type, notNull, comment, labels] of columns) {
      tableByOid(oid).columns.push({ name, type, nullable: !notNull, comment: comment ?? null, ...(labels ? { enumValues: labels, enumType: type } : {}) });
    }
    const names = (key: string, rel: string) => `(SELECT array_agg(att.attname::text ORDER BY k.ord) FROM unnest(${key}) WITH ORDINALITY AS k(attnum, ord)
                                 JOIN pg_attribute att ON att.attrelid = ${rel} AND att.attnum = k.attnum)`;
    const { rows: constraints } = await session.query<ConstraintRow>(
      `SELECT con.conrelid::text, con.contype::text, ${names('con.conkey', 'con.conrelid')}, fn.nspname::text, fc.relname::text,
              ${names('con.confkey', 'con.confrelid')}, CASE WHEN con.contype = 'c' THEN pg_get_constraintdef(con.oid) END
       FROM pg_constraint con LEFT JOIN pg_class fc ON fc.oid = con.confrelid LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
       WHERE con.conrelid = ANY($1::oid[]) AND con.contype IN ('p', 'u', 'f', 'c') ORDER BY con.conrelid, con.contype, con.conname`,
      [oids],
    );
    for (const [oid, type, columns, refSchema, refTable, refColumns, def] of constraints) {
      const t = tableByOid(oid);
      if (type === 'p') t.primaryKey = columns;
      else if (type === 'u') t.uniques.push(columns);
      else if (type === 'f') t.foreignKeys.push({ columns, schema: refSchema, table: refTable, refColumns });
      else {
        const found = checkValues(def);
        const column = found && t.columns.find((c) => c.name === found[0]);
        if (found && column && !column.enumValues) column.enumValues = found[1];
      }
    }
  }
  const all = [...byOid.values()];
  // ddl.ts의 파서는 이름을 공백과 점으로 끊어 읽는다.
  const odd = all.flatMap((t) => [t.schema, t.name, ...t.columns.map((c) => c.name)].filter((n) => /[\s."'`]/.test(n)).map((n) => `${t.schema}.${t.name}: ${n}`));
  if (odd.length) warnings.push(`공백, 점, 따옴표가 든 이름 ${odd.length}개는 DDL 파서가 제대로 읽지 못할 수 있습니다: ${odd.slice(0, 5).join(', ')}${odd.length > 5 ? ' …' : ''}`);
  return { format: 'axioth.schema/1', database: session.database, schemas: [...new Set(all.map((t) => t.schema))], readAt: session.asOf, tables: all, warnings };
}

/**
 * 표본 행. 가린 열과 이진 열은 데이터베이스에서 가져오지 않는다.
 * @param table '이름' 또는 '스키마.이름'
 */
export async function readSample(session: Pick<ReadOnlySession, 'query' | 'adapter' | 'asOf'>, table: string, { rows = SAMPLE.rows, mask = [], select, probe, ignoreUnknownMask = false }: { select?: string[]; probe?: boolean; rows?: number; mask?: string[]; ignoreUnknownMask?: boolean } = {}) {
  if (!Number.isInteger(rows) || rows < 1 || rows > SAMPLE.max) throw new Error(`행 수는 1에서 ${SAMPLE.max} 사이여야 합니다.`);
  const limit = rows + (probe ? 1 : 0);
  function project<T extends { name: string }>(cols: T[]) {
    return select ? select.map(name => {
      const found = cols.find(c => c.name === name);
      if (!found) throw { status: 400, error: 'columns', detail: '열이 변경되었습니다. 다시 선택하세요.' };
      return found;
    }) : cols;
  }
  const db = session.adapter;
  if (db) {
    const matches = (await catalog(db)).filter(t => t.name === table || t.schema + '.' + t.name === table);
    if (matches.length !== 1) throw Error('table');
    const { name, schema, columns: cols } = matches[0];
    const q = (n: string) => quote(db.my,n);
    const target = q(schema) + '.' + q(name);
    const columns = project(cols).map(({ name, type }) => {
      const kind = kindOf(db.my,type);
      return { name, type, kind: ['integer','decimal','double'].includes(kind) ? 'number' : kind === 'boolean' ? 'boolean' : 'text',
        hidden: mask.includes(name) ? 'masked' : kind === 'binary' ? 'binary' : null } as const;
    });
    const shown = columns.filter(c => !c.hidden);
    const fields = shown.map(c => asText(db.my,q(c.name),c.type)).join(', ') || 'NULL';
    const fetched = await db.read(`SELECT ${db.my ? '' : 'TOP (' + limit + ') '}${fields} FROM ${target}${db.my ? ' LIMIT ' + limit : ''}`);
    return { schema, name, target, asOf: session.asOf, columns, shown, rows: shown.length ? fetched : fetched.map(() => []) };
  }
  const want = splitName(table);
  const { rows: matches } = await session.query<[string, string, string]>(
    `SELECT c.oid::text, n.nspname::text, c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
       AND c.relname = $1 AND ($2::text IS NULL OR n.nspname = $2) ORDER BY 2`,
    [want.name, want.schema],
  );
  if (!matches.length) throw new Error(`테이블 ${table}을 찾지 못했습니다. \`axioth db schema\`로 이름을 확인하세요.`);
  if (matches.length > 1) throw new Error(`${want.name}이라는 테이블이 여러 스키마에 있습니다. 스키마를 붙여 적으세요: ${matches.map((m) => m[1] + '.' + m[2]).join(', ')}`);
  const [oid, schema, name] = matches[0];
  const { rows: cols } = await session.query<[string, string, string, string]>(
    `SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), t.typcategory::text, t.typname::text
     FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
    [oid],
  );
  // 여러 테이블에 걸친 가릴 열 목록(프로젝트 설정)을 받을 때는 이 테이블에 없는 이름을 그냥 넘긴다.
  const unknown = ignoreUnknownMask ? [] : mask.filter((m) => !cols.some(([c]) => c === m));
  if (unknown.length) throw new Error(`가릴 열을 찾지 못했습니다: ${unknown.join(', ')}. 이 테이블의 열: ${cols.map(([c]) => c).join(', ')}`);
  const columns = project(cols.map(([column, type, category, typname]) => ({
    name: column, type, kind: category === 'N' ? 'number' : category === 'B' ? 'boolean' : 'text',
    hidden: mask.includes(column) ? 'masked' : typname === 'bytea' ? 'binary' : null,
  } as const)));
  const shown = columns.filter((c) => !c.hidden);
  const target = ident(schema) + '.' + ident(name);
  const { rows: fetched } = await session.query<(string | null)[]>(`SELECT ${shown.length ? shown.map((c) => ident(c.name) + '::text').join(', ') : 'NULL'} FROM ${target} LIMIT $1`, [limit]);
  return { schema, name, target, asOf: session.asOf, columns, shown, rows: shown.length ? fetched : fetched.map(() => []) };
}
