import type { DbTable } from '@axioth/core/db-schema';
import type { Adapter } from './drivers.mjs';

const mysqlKeys = `SELECT k.TABLE_SCHEMA,k.TABLE_NAME,k.CONSTRAINT_NAME,c.CONSTRAINT_TYPE,k.COLUMN_NAME,
 k.REFERENCED_TABLE_SCHEMA,k.REFERENCED_TABLE_NAME,k.REFERENCED_COLUMN_NAME
 FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.TABLE_CONSTRAINTS c
 USING(TABLE_SCHEMA,TABLE_NAME,CONSTRAINT_NAME) WHERE k.TABLE_SCHEMA=DATABASE()
 ORDER BY k.TABLE_NAME,k.CONSTRAINT_NAME,k.ORDINAL_POSITION`;
const sqlKeys = `SELECT SCHEMA_NAME(t.schema_id),t.name,k.name,
 CASE WHEN k.type='PK' THEN 'PRIMARY KEY' ELSE 'UNIQUE' END,c.name,NULL,NULL,NULL,i.key_ordinal
 FROM sys.key_constraints k JOIN sys.tables t ON t.object_id=k.parent_object_id
 JOIN sys.index_columns i ON t.object_id=i.object_id AND i.index_id=k.unique_index_id
 JOIN sys.columns c ON c.object_id=i.object_id AND c.column_id=i.column_id WHERE i.key_ordinal>0
 UNION ALL
 SELECT OBJECT_SCHEMA_NAME(f.parent_object_id),OBJECT_NAME(f.parent_object_id),OBJECT_NAME(f.constraint_object_id),
 'FOREIGN KEY',COL_NAME(f.parent_object_id,f.parent_column_id),OBJECT_SCHEMA_NAME(f.referenced_object_id),
 OBJECT_NAME(f.referenced_object_id),COL_NAME(f.referenced_object_id,f.referenced_column_id),f.constraint_column_id
 FROM sys.foreign_key_columns f ORDER BY 1,2,3,9`;

export async function catalog(db: Adapter) {
  const columns = await db.read(`SELECT c.TABLE_SCHEMA,c.TABLE_NAME,c.COLUMN_NAME,c.DATA_TYPE,c.IS_NULLABLE
    FROM INFORMATION_SCHEMA.COLUMNS c JOIN INFORMATION_SCHEMA.TABLES t
    ON c.TABLE_SCHEMA=t.TABLE_SCHEMA AND c.TABLE_NAME=t.TABLE_NAME
    WHERE t.TABLE_TYPE='BASE TABLE' AND ${db.my ? "t.TABLE_SCHEMA=DATABASE() AND t.ENGINE='InnoDB'" :
      "t.TABLE_SCHEMA NOT IN ('sys','INFORMATION_SCHEMA') AND HAS_PERMS_BY_NAME(QUOTENAME(t.TABLE_SCHEMA)+'.'+QUOTENAME(t.TABLE_NAME),'OBJECT','SELECT')=1"}
    ORDER BY c.TABLE_SCHEMA,c.TABLE_NAME,c.ORDINAL_POSITION`);
  const tables = new Map<string, DbTable>();
  const key = (schema: string | null, table: string | null) => JSON.stringify([schema, table]);
  for (const [schema, name, column, type, nullable] of columns) {
    if (!schema || !name || !column || !type) throw Error('schema');
    const id = key(schema, name);
    if (!tables.has(id)) tables.set(id, { schema, name, columns: [], primaryKey: [], uniques: [], foreignKeys: [], comment: null, estimatedRows: null });
    tables.get(id)!.columns.push({ name: column, type, nullable: nullable === 'YES', comment: null });
  }
  const groups = new Map<string, { columns: string[]; refColumns: string[] }>();
  for (const [s,t,k,kind,column,schema,table,ref] of await db.read(db.my ? mysqlKeys : sqlKeys)) {
    const target = tables.get(key(s,t));
    if (!target || !column) continue;
    const id = JSON.stringify([s,t,k]);
    if (!groups.has(id)) {
      const group = { columns: [] as string[], refColumns: [] as string[] };
      groups.set(id, group);
      if (kind === 'PRIMARY KEY') target.primaryKey = group.columns;
      if (kind === 'UNIQUE') target.uniques.push(group.columns);
      if (kind === 'FOREIGN KEY' && schema && table && tables.has(key(schema,table))) target.foreignKeys.push({ schema, table, ...group });
    }
    const group = groups.get(id)!;
    group.columns.push(column);
    if (ref) group.refColumns.push(ref);
  }
  return [...tables.values()];
}

export function quote(my: boolean, name: string) {
  return my ? '`' + name.replaceAll('`','``') + '`' : '[' + name.replaceAll(']',']]') + ']';
}
export function kindOf(my: boolean, type: string) {
  if (/^(tinyint|smallint|mediumint|int|bigint)$/.test(type)) return 'integer';
  if (/^(numeric|decimal|money|smallmoney)$/.test(type)) return 'decimal';
  if (/^(real|float|double)$/.test(type)) return 'double';
  if (!my && type === 'bit') return 'boolean';
  if (type === 'date' || type === 'time') return type;
  if (type === 'datetimeoffset') return 'timestamptz';
  if (/^(datetime2?|smalldatetime)$/.test(type) || (my && type === 'timestamp')) return 'timestamp';
  if (/binary|blob|image|rowversion|^bit$|^timestamp$/.test(type)) return 'binary';
  return 'string';
}
export function asText(my: boolean, column: string, type: string) {
  const kind = kindOf(my,type);
  if (my) return kind === 'binary' ? 'HEX(' + column + ')' : 'CAST(' + column + ' AS CHAR CHARACTER SET utf8mb4)';
  const style = kind === 'binary' || /money/.test(type) ? 2 : kind === 'double' ? 3 : 126;
  return 'CONVERT(nvarchar(max),' + column + ',' + style + ')';
}
