import type { PlanStep } from '@axioth/core/r2rml-plan';
import type { DbTable } from '@axioth/core/db-schema';
import { quote, kindOf, asText } from './catalog.mjs';

function unquote(identifier: string) {
  return identifier.startsWith('"') ? identifier.slice(1,-1).replaceAll('""','"') : identifier;
}

// Only resolve actual catalog names. Pin unqualified names at approval so
// reconnecting cannot silently select another schema.
export function projection(my: boolean, catalog: DbTable[], step: PlanStep) {
  const relation = step.relation;
  if (step.views.length || !relation) throw Error('unsafe');
  const q = (s: string) => quote(my,s);
  const limit = relation.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw Error('limit');
  const sources = new Map<string, { table: DbTable; used: Set<string> }>();
  function resolve(alias: string, text: string) {
    const parts = text.match(/"(?:[^"]|"")+"|[^."]+/g)?.map(unquote);
    if (!parts || parts.length > 2) throw Error('table');
    const matches = catalog.filter(t => t.name === parts.at(-1) && (parts.length === 1 || t.schema === parts[0]));
    if (matches.length !== 1) throw Error('schema');
    const table = matches[0];
    sources.set(alias, { table, used: new Set() });
    return [table.schema, table.name].map(n => '"' + n.replaceAll('"','""') + '"').join('.');
  }
  relation.table = resolve(relation.parent ? 'child' : 't', relation.table);
  if (relation.parent) relation.parent = resolve('parent', relation.parent);
  function column(alias: string, text: string) {
    const source = sources.get(alias);
    const field = source?.table.columns.find(c => c.name === unquote(text));
    if (!source || !field) throw Error('columns');
    source.used.add(field.name);
    return { ref: q(alias) + '.' + q(field.name), type: field.type };
  }
  const kinds: string[] = [];
  const fields = step.columns.map((c,i) => {
    if (c === 'row_number() OVER ()') {
      kinds.push('integer');
      return (my ? 'ROW_NUMBER() OVER ()' : 'ROW_NUMBER() OVER (ORDER BY (SELECT NULL))') + ' AS c' + i;
    }
    if (c === '1') { kinds.push('integer'); return '1 AS c0'; }
    const dot = c.indexOf('.');
    const { ref, type } = column(c.slice(0,dot), c.slice(dot+1));
    kinds.push(kindOf(my,type));
    return asText(my,ref,type) + ' AS c' + i;
  });
  const where = relation.joins?.map(j => column('child',j.child).ref + ' = ' + column('parent',j.parent).ref).join(' AND ');
  const from = [...sources].map(([alias,{table,used}]) => {
    const target = q(table.schema) + '.' + q(table.name);
    if (!limit) return target + ' AS ' + q(alias);
    const cols = [...used].map(q).join(', ') || '1 AS c0';
    return `(SELECT ${my ? '' : 'TOP (' + limit + ') '}${cols} FROM ${target}${my ? ' LIMIT ' + limit : ''}) AS ${q(alias)}`;
  });
  const sql = 'SELECT ' + fields.join(', ') + ' FROM ' + from.join(', ') + (where ? ' WHERE ' + where : '');
  return { sql, kinds };
}
