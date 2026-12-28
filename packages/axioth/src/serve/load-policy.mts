import { ident } from '@axioth/core/db-schema';
import type { ReadOnlySession } from '../db/session.mjs';

type Reference = { name: string; offset: number };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';
function nameOf(node: unknown) {
  requireSafe(record(node) && record(node.String) && typeof node.String.sval === 'string');
  return node.String.sval;
}
// Parse both the generated statements and each view before checkPlan can send
// anything to PostgreSQL. Only relational projections and known built-ins.
const nodes = new Set(('SelectStmt ResTarget ColumnRef String RangeSubselect A_Expr A_Const CoalesceExpr CaseExpr CaseWhen FuncCall RangeVar TypeCast JoinExpr BoolExpr NullTest List SubLink RangeFunction A_Star SortBy Integer Float Boolean').split(' '));
const functions = new Set('substr left rtrim md5 min max count lower upper jsonb_array_elements_text jsonb_array_elements jsonb_array_length'.split(' '));
const operators = new Set('|| ~ * <> = + ->> -> - / < > <= >='.split(' '));
function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error('unsafe');
}
function visit(tree: unknown, tables: Set<string>, refs: Reference[]) {
  if (!record(tree)) return;
  for (const [key, node] of Object.entries(tree)) {
    if (/^[A-Z]/.test(key)) requireSafe(nodes.has(key));
    if (key === 'SelectStmt') requireSafe(record(node) && !node.intoClause && !node.lockingClause && !node.withClause);
    if (key === 'RangeVar') {
      requireSafe(record(node) && !node.catalogname && !/^(pg_|information_schema$)/i.test(String(node.schemaname || node.relname)));
      if (!node.schemaname) {
        requireSafe(typeof node.relname === 'string' && typeof node.location === 'number' && node.location >= 0);
        refs.push({ name: node.relname, offset: node.location });
      }
      tables.add([node.schemaname, node.relname].filter(Boolean).join('.'));
    }
    if (key === 'FuncCall') requireSafe(record(node) && Array.isArray(node.funcname) && node.funcname.length === 1 && (functions.has(nameOf(node.funcname[0])) ||
      (nameOf(node.funcname[0]) === 'row_number' && !node.args && record(node.over) &&
        Object.keys(node.over).every(k => ['location', 'frameOptions'].includes(k)))));
    if (key === 'A_Expr') requireSafe(record(node) && Array.isArray(node.name) && node.name.length === 1 && operators.has(nameOf(node.name[0])));
    if (key === 'TypeCast') {
      requireSafe(record(node) && record(node.typeName) && Array.isArray(node.typeName.names));
      const names = node.typeName.names.map(nameOf);
      requireSafe(!node.typeName.typmods && !node.typeName.arrayBounds && (names.length === 1 || (names.length === 2 && names[0] === 'pg_catalog')) &&
        ['text', 'jsonb', 'int4', 'int8', 'date', 'numeric'].includes(names.at(-1)!));
    }
    visit(node, tables, refs);
  }
}
export async function checkStatements(steps: Pick<import('@axioth/core/r2rml-plan').PlanStep, 'sql' | 'views'>[], references?: Map<string, Reference[]>) {
  const { parse } = await import('libpg-query');
  const labels = new Map<string, string>();
  for (const sql of new Set(steps.flatMap(step => [step.sql, ...step.views]))) {
    requireSafe(!sql.includes('\0'));
    const { stmts } = await parse(sql);
    requireSafe(stmts?.length === 1 && stmts[0].stmt && 'SelectStmt' in stmts[0].stmt && stmts[0].stmt.SelectStmt);
    const tables = new Set<string>();
    const refs: Reference[] = [];
    visit(stmts, tables, refs);
    references?.set(sql, refs);
    if (tables.size === 1) labels.set(sql, [...tables][0]);
  }
  return steps.map(step => labels.get(step.sql));
}

// Pin relation names before approval without extending search_path for functions,
// operators or types. Outside the role's path accept only a unique readable table.
export async function qualifyTables(session: Pick<ReadOnlySession, 'query'>, steps: Pick<import('@axioth/core/r2rml-plan').PlanStep, 'sql' | 'views'>[], references: Map<string, Reference[]>) {
  const names = [...new Set([...references.values()].flat().map(r => r.name))];
  if (!names.length) return [];
  const { rows } = await session.query<[string, string, boolean, boolean]>(`
    SELECT c.relname, n.nspname, pg_catalog.pg_table_is_visible(c.oid),
           c.relkind IN ('r','p') AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = ANY($1::text[]) AND c.relkind IN ('r','p','v','m','f')
      AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')`, [names]);
  const schemas = new Map<string, string>();
  for (const name of names) {
    const candidates = rows.filter(r => r[0] === name);
    const visible = candidates.find(r => r[2]);
    const readable = candidates.filter(r => r[3] && !/^(pg_|information_schema$)/i.test(r[1]));
    const schema = visible?.[1] ?? (readable.length === 1 ? readable[0][1] : undefined);
    requireSafe(schema && !/^(pg_|information_schema$)/i.test(schema));
    schemas.set(name, schema);
  }
  const rewritten = new Map<string, string>();
  for (const [sql, refs] of references) {
    // libpg-query reports UTF-8 byte offsets, including comments and quoted text.
    const bytes = Buffer.from(sql);
    let start = 0, text = '';
    for (const { name, offset } of refs.sort((a, b) => a.offset - b.offset)) {
      requireSafe(offset >= start && offset < bytes.length);
      text += bytes.toString('utf8', start, offset) + ident(schemas.get(name)!) + '.';
      start = offset;
    }
    rewritten.set(sql, text + bytes.toString('utf8', start));
  }
  for (const step of steps) {
    step.sql = rewritten.get(step.sql)!;
    step.views = step.views.map(sql => rewritten.get(sql)!);
  }
  await checkStatements(steps);
  return [...schemas].map(([name, schema]) => ident(schema) + '.' + ident(name));
}
