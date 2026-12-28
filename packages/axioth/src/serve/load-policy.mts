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
function visit(tree: unknown, tables: Set<string>) {
  if (!record(tree)) return;
  for (const [key, node] of Object.entries(tree)) {
    if (/^[A-Z]/.test(key)) requireSafe(nodes.has(key));
    if (key === 'SelectStmt') requireSafe(record(node) && !node.intoClause && !node.lockingClause && !node.withClause);
    if (key === 'RangeVar') {
      requireSafe(record(node) && !node.catalogname && !/^(pg_|information_schema$)/i.test(String(node.schemaname || node.relname)));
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
    visit(node, tables);
  }
}
export async function checkStatements(steps: Pick<import('@axioth/core/r2rml-plan').PlanStep, 'sql' | 'views'>[]) {
  const { parse } = await import('libpg-query');
  const labels = new Map<string, string>();
  for (const sql of new Set(steps.flatMap(step => [step.sql, ...step.views]))) {
    requireSafe(!sql.includes('\0'));
    const { stmts } = await parse(sql);
    requireSafe(stmts?.length === 1 && stmts[0].stmt && 'SelectStmt' in stmts[0].stmt && stmts[0].stmt.SelectStmt);
    const tables = new Set<string>();
    visit(stmts, tables);
    if (tables.size === 1) labels.set(sql, [...tables][0]);
  }
  return steps.map(step => labels.get(step.sql));
}
