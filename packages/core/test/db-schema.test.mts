// 읽은 스키마를 DDL로 내면 ddl.ts의 파서가 같은 테이블과 키로 다시 읽는지 본다. 데이터베이스 없이 돈다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDdl } from '@axioth/core/ddl';
import { type DbColumn, type DbTable, type DbSchema, LIMITS, ident, literal, rowsInsert, schemaDdl, schemaProblems, schemaSize, shortType, sizeBySchema } from '@axioth/core/db-schema';

const column = (name: string, type: string, extra: Partial<DbColumn> = {}): DbColumn => ({ name, type, nullable: true, comment: null, ...extra });
const table = (schema: string, name: string, columns: DbColumn[], extra: Partial<DbTable> = {}): DbTable => ({ schema, name, comment: null, estimatedRows: null, columns, primaryKey: [], foreignKeys: [], uniques: [], ...extra });
const schemaOf = (tables: DbTable[]): DbSchema => ({ format: 'axioth.schema/1', database: 'shop', schemas: [...new Set(tables.map((t) => t.schema))], readAt: '2026-12-23T00:00:00.000Z', tables, warnings: [] });

test('ident and literal quote only what needs quoting', () => {
  assert.equal(ident('book'), 'book');
  assert.equal(ident('order'), '"order"');
  assert.equal(ident('key'), '"key"');
  assert.equal(ident('Book'), '"Book"');
  assert.equal(ident('a"b'), '"a""b"');
  assert.equal(literal("it's"), "'it''s'");
});

test('shortType gives multi-word PostgreSQL types the one-word name the parser reads', () => {
  assert.equal(shortType('character varying(80)'), 'varchar(80)');
  assert.equal(shortType('character(2)'), 'char(2)');
  assert.equal(shortType('timestamp with time zone'), 'timestamptz');
  assert.equal(shortType('timestamp(3) without time zone'), 'timestamp(3)');
  assert.equal(shortType('time with time zone'), 'timetz');
  assert.equal(shortType('double precision'), 'float8');
  assert.equal(shortType('interval year to month'), 'interval');
  assert.equal(shortType('numeric(10,2)'), 'numeric(10,2)');
  assert.equal(shortType('integer[]'), 'integer[]');
});

test('schemaDdl is read back by parseDdl with the same tables, columns, keys and comments', () => {
  const schema = schemaOf([
    table('public', 'author', [column('id', 'integer', { nullable: false }), column('name', 'character varying(80)', { nullable: false, comment: "The author's name; as printed" })], { primaryKey: ['id'], uniques: [['name']], comment: 'People who write -- and co-write' }),
    table('public', 'order', [column('id', 'bigint', { nullable: false }), column('group', 'text'), column('status', 'text', { enumValues: ['open', "won't ship"] }), column('placed', 'timestamp with time zone')], { primaryKey: ['id'] }),
    table('public', 'order_line', [column('order_id', 'bigint', { nullable: false }), column('line', 'integer', { nullable: false }), column('author_id', 'integer'), column('price', 'numeric(10,2)')], {
      primaryKey: ['order_id', 'line'],
      foreignKeys: [{ columns: ['order_id'], schema: 'public', table: 'order', refColumns: ['id'] }, { columns: ['author_id'], schema: 'public', table: 'author', refColumns: ['id'] }],
    }),
    table('public', 'note', [column('order_id', 'bigint'), column('line', 'integer'), column('body', 'text')], { foreignKeys: [{ columns: ['order_id', 'line'], schema: 'public', table: 'order_line', refColumns: ['order_id', 'line'] }] }),
  ]);
  const ddl = schemaDdl(schema);
  const parsed = parseDdl(ddl);
  assert.deepEqual(parsed.warnings, []);
  assert.deepEqual(parsed.tables.map((t) => t.name), schema.tables.map((t) => t.name));
  for (const t of schema.tables) {
    const p = parsed.tables.find((x) => x.name === t.name);
    assert.ok(p, t.name);
    assert.deepEqual(p.columns.map((c) => [c.name, c.nullable, c.comment, c.enumValues]), t.columns.map((c) => [c.name, c.nullable, c.comment, c.enumValues]), t.name);
    assert.deepEqual(p.pk, t.primaryKey, t.name);
    assert.deepEqual(p.uniques, t.uniques, t.name);
    assert.deepEqual(p.fks, t.foreignKeys.map((f) => ({ columns: f.columns, table: f.table, refColumns: f.refColumns })), t.name);
    assert.equal(p.comment, t.comment, t.name);
  }
  assert.equal(parsed.tables[1].columns[3].type, 'timestamptz');
  assert.equal(parsed.tables[2].columns[3].type, 'numeric(10,2)');
});

test('tables outside public, or several schemas, are written with their schema', () => {
  const one = schemaDdl(schemaOf([table('sales', 'deal', [column('id', 'integer')])]));
  assert.match(one, /CREATE TABLE sales\.deal \(/);
  const two = schemaOf([table('public', 'a', [column('id', 'integer', { nullable: false })], { primaryKey: ['id'] }), table('crm', 'b', [column('a_id', 'integer')], { foreignKeys: [{ columns: ['a_id'], schema: 'public', table: 'a', refColumns: ['id'] }], comment: 'B' })]);
  const ddl = schemaDdl(two);
  assert.match(ddl, /CREATE TABLE public\.a \(/);
  assert.match(ddl, /REFERENCES public\.a \(id\)/);
  const parsed = parseDdl(ddl);
  assert.deepEqual(parsed.tables.map((t) => [t.name, t.comment]), [['a', null], ['b', 'B']]);
  assert.deepEqual(parsed.tables[1].fks, [{ columns: ['a_id'], table: 'a', refColumns: ['id'] }]);
});

test('the DDL runs in order: schemas and enum types first, foreign keys to later tables last', () => {
  const schema = schemaOf([
    table('crm', 'contact', [column('author_id', 'integer'), column('mood', 'crm.mood', { enumValues: ['ok', 'sad'], enumType: 'crm.mood' }), column('kind', 'text', { enumValues: ['a'] })], { foreignKeys: [{ columns: ['author_id'], schema: 'public', table: 'author', refColumns: ['id'] }] }),
    table('public', 'author', [column('id', 'integer', { nullable: false }), column('boss', 'integer')], { primaryKey: ['id'], foreignKeys: [{ columns: ['boss'], schema: 'public', table: 'author', refColumns: ['id'] }] }),
  ]);
  const ddl = schemaDdl(schema);
  const at = (text: string) => { const i = ddl.indexOf(text); assert.ok(i >= 0, text); return i; };
  assert.ok(at('CREATE SCHEMA IF NOT EXISTS crm;') < at("CREATE TYPE crm.mood AS ENUM ('ok', 'sad');"));
  assert.ok(at('CREATE TYPE crm.mood') < at('CREATE TABLE crm.contact ('));
  assert.ok(at('CREATE TABLE public.author (') < at('ALTER TABLE crm.contact ADD FOREIGN KEY (author_id) REFERENCES public.author (id);'));
  // 자기 자신을 가리키는 키는 테이블 안에 둔다. 글자 열의 값 목록은 타입을 만들지 않는다.
  assert.match(ddl, /^  FOREIGN KEY \(boss\) REFERENCES public\.author \(id\)$/m);
  assert.equal(ddl.match(/CREATE TYPE/g)?.length, 1);
  const parsed = parseDdl(ddl);
  assert.deepEqual(parsed.warnings, []);
  assert.deepEqual(parsed.tables.map((t) => [t.name, t.fks]), [
    ['contact', [{ columns: ['author_id'], table: 'author', refColumns: ['id'] }]],
    ['author', [{ columns: ['boss'], table: 'author', refColumns: ['id'] }]],
  ]);
  assert.deepEqual(parsed.tables[0].columns.map((c) => c.enumValues), [undefined, ['ok', 'sad'], ['a']]);
});

test('schemaProblems counts columns and foreign keys, the length of the DDL, and tables the parser cannot tell apart', () => {
  const wide = (name: string, n: number) => table('public', name, Array.from({ length: n }, (_, i) => column('c' + i, 'integer')));
  const under = schemaOf([wide('a', LIMITS.items - 1), table('public', 'b', [column('a_id', 'integer')], { foreignKeys: [{ columns: ['a_id'], schema: 'public', table: 'a', refColumns: ['c0'] }] })]);
  assert.deepEqual(schemaSize(under), { tables: 2, columns: LIMITS.items, foreignKeys: 1, items: LIMITS.items + 1 });
  assert.deepEqual(schemaProblems(under), [{ kind: 'items', count: LIMITS.items + 1, limit: LIMITS.items }]);
  assert.deepEqual(schemaProblems(schemaOf([wide('a', LIMITS.items)])), []);
  const long = schemaOf([table('public', 'a', [column('c', 'text', { comment: 'x'.repeat(LIMITS.chars) })])]);
  assert.deepEqual(schemaProblems(long).map((p) => p.kind), ['chars']);
  const twins = schemaOf([table('a', 'deal', [column('id', 'integer')]), table('b', 'Deal', [column('id', 'integer')])]);
  assert.deepEqual(schemaProblems(twins), [{ kind: 'names', tables: [['a.deal', 'b.Deal']] }]);
  assert.deepEqual(sizeBySchema(twins).map((s) => [s.schema, s.tables, s.items]), [['a', 1, 1], ['b', 1, 1]]);
});

test('rowsInsert writes rows the parser reads back', () => {
  const columns = [{ name: 'id', kind: 'number' }, { name: 'title', kind: 'text' }, { name: 'lent', kind: 'boolean' }, { name: 'price', kind: 'number' }, { name: 'isbn', kind: 'text' }];
  const insert = rowsInsert('book', columns, [['1', "It's (new), really", 't', '9.50', '0123'], ['2', null, 'f', null, '1e5']]);
  const parsed = parseDdl('CREATE TABLE book (id integer, title text, lent boolean, price numeric, isbn text);\n' + insert);
  assert.deepEqual(parsed.warnings, []);
  assert.deepEqual(parsed.tables[0].rows, [
    { id: 1, title: "It's (new), really", lent: true, price: 9.5, isbn: '0123' },
    { id: 2, title: null, lent: false, price: null, isbn: '1e5' },
  ]);
  // NaN, Infinity처럼 수가 아닌 값은 따옴표로 감싼다.
  assert.match(rowsInsert('t', [{ name: 'x', kind: 'number' }], [['NaN']]), /\('NaN'\)/);
  assert.match(rowsInsert('t', columns, []), /행이 없다/);
});
