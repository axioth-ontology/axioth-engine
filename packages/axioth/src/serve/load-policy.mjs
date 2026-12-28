// Parse both the generated statements and each view before checkPlan can send
// anything to PostgreSQL. Only relational projections and known built-ins.
const nodes = new Set(('SelectStmt ResTarget ColumnRef String RangeSubselect A_Expr A_Const CoalesceExpr CaseExpr CaseWhen FuncCall RangeVar TypeCast JoinExpr BoolExpr NullTest List SubLink RangeFunction A_Star SortBy Integer Float Boolean').split(' '));
const functions = new Set('substr left md5 min max count lower upper jsonb_array_elements_text jsonb_array_elements jsonb_array_length'.split(' '));
const operators = new Set('|| ~ * <> = + ->> -> - / < > <= >='.split(' '));
function requireSafe(ok) {
  if (!ok) throw new Error('unsafe');
}
function visit(tree) {
  if (!tree || typeof tree !== 'object') return;
  for (const [key, node] of Object.entries(tree)) {
    if (/^[A-Z]/.test(key)) requireSafe(nodes.has(key));
    if (key === 'SelectStmt') requireSafe(!node.intoClause && !node.lockingClause && !node.withClause);
    if (key === 'RangeVar') requireSafe(!node.catalogname && !/^(pg_|information_schema$)/i.test(node.schemaname || node.relname));
    if (key === 'FuncCall') requireSafe(node.funcname.length === 1 && functions.has(node.funcname[0].String.sval));
    if (key === 'A_Expr') requireSafe(node.name.length === 1 && operators.has(node.name[0].String.sval));
    if (key === 'TypeCast') {
      const names = node.typeName.names.map(n => n.String.sval);
      requireSafe(!node.typeName.typmods && !node.typeName.arrayBounds && (names.length === 1 || (names.length === 2 && names[0] === 'pg_catalog')) &&
        ['text', 'jsonb', 'int4', 'int8', 'date', 'numeric'].includes(names.at(-1)));
    }
    visit(node);
  }
}
export async function checkStatements(steps) {
  const { parse } = await import('libpg-query');
  for (const sql of new Set(steps.flatMap(step => [step.sql, ...step.views]))) {
    requireSafe(!sql.includes('\0'));
    const { stmts } = await parse(sql);
    requireSafe(stmts.length === 1 && stmts[0].stmt.SelectStmt);
    visit(stmts);
  }
}
