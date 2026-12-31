import { randomBytes } from 'node:crypto';
import { ident } from '@axioth/core/db-schema';
import { asText, kindOf, quote } from '../db/catalog.mjs';
import { readSchema } from '../db/schema.mjs';
import { inspect, openReadOnly, type ReadOnlySession } from '../db/session.mjs';
import type { Session } from './security.mjs';

type Row = (string | null)[];
type Source = { table: string; asOf: string; columns: { name: string; type: string }[]; iterator: AsyncIterator<Row> };
type Cursor = {
  token: string; busy: boolean; closed: boolean; timer?: NodeJS.Timeout;
  opening?: Promise<ReadOnlySession>; session?: ReadOnlySession; source?: Source; pending?: Row; close(): Promise<void>;
};
class ReadFailure {
  constructor(readonly error: string, readonly status = 400) {}
}

async function* postgresRows(db: ReadOnlySession, sql: string) {
  await db.query('DECLARE axioth_read NO SCROLL CURSOR FOR ' + sql);
  for (;;) {
    const { rows } = await db.query<Row>('FETCH FORWARD 64 FROM axioth_read');
    yield* rows;
    if (rows.length < 64) return;
  }
}

async function openSource(db: ReadOnlySession, table: string, select: string[]): Promise<Source> {
  if ((await inspect(db)).warnings.length) throw new ReadFailure('role',403);
  const matches = (await readSchema(db)).tables.filter(t => t.name === table || t.schema + '.' + t.name === table);
  if (matches.length !== 1) throw new ReadFailure('table');
  const target = matches[0], adapter = db.adapter;
  const q = (name: string) => adapter ? quote(adapter.my,name) : ident(name);
  const columns = select.map(name => {
    const field = target.columns.find(c => c.name === name);
    if (!field || (adapter ? kindOf(adapter.my,field.type) === 'binary' : field.type === 'bytea')) throw new ReadFailure('columns');
    return { name, type: field.type };
  });
  const fields = columns.map(c => adapter ? asText(adapter.my,q(c.name),c.type) : q(c.name) + '::text');
  const sql = 'SELECT ' + fields.join(', ') + ' FROM ' + q(target.schema) + '.' + q(target.name);
  const stream = adapter ? adapter.stream(sql) : postgresRows(db,sql);
  return { asOf: db.asOf, table: target.schema + '.' + target.name, columns, iterator: stream[Symbol.asyncIterator]() };
}

// One transaction and one forward-only result per approval. Rotate the cursor
// after each chunk so a stale request cannot consume another chunk.
export function databaseReads(maxBytes: number, reserve: () => () => void, open = openReadOnly, idle = 60_000) {
  const cursors = new Map<Session, Cursor>();
  function start(auth: Session): Cursor {
    const release = reserve();
    const cursor: Cursor = {
      token: '', busy: false, closed: false,
      async close() {
        if (cursor.closed) return;
        cursor.closed = true;
        clearTimeout(cursor.timer);
        cursors.delete(auth);
        delete auth.closeRead;
        try {
          const session = cursor.session ?? await cursor.opening?.catch(() => undefined);
          await session?.close().catch(() => {});
          await cursor.source?.iterator.return?.().catch(() => {});
        } finally { release(); }
      },
    };
    cursors.set(auth,cursor);
    auth.closeRead = cursor.close;
    return cursor;
  }
  return async (auth: Session, input: Record<string, unknown>, signal: AbortSignal) => {
    if (!auth.database || !auth.scopes.includes('db:read')) throw { status: 403, error: 'scope' };
    const { table, columns, cursor, cancel } = input;
    let current = cursors.get(auth);
    if (Object.hasOwn(input,'cursor')) {
      if (!current || !cursor || cursor !== current.token) throw { status: 409, error: 'cursor' };
      if ((cancel !== undefined && cancel !== true) || Object.keys(input).some(k => k !== 'cursor' && k !== 'cancel')) throw { status: 400, error: 'input' };
      if (cancel === true) { await current.close(); return { cancelled: true }; }
      if (current.busy) throw { status: 409, error: 'db_busy' };
    } else {
      if (Object.keys(input).length !== 2 || typeof table !== 'string' || !table || table.length > 200 ||
          !Array.isArray(columns) || !columns.length || columns.some(c => typeof c !== 'string' || !c) ||
          new Set(columns).size !== columns.length) throw { status: 400, error: 'columns' };
      if (current) throw { status: 409, error: 'db_busy' };
      current = start(auth);
    }
    const state = current;
    state.busy = true;
    clearTimeout(state.timer);
    const abort = () => { void state.close(); };
    signal.addEventListener('abort',abort,{ once: true });
    try {
      signal.throwIfAborted();
      if (!state.source) {
        state.opening = open(auth.database.conn);
        const session = await state.opening;
        if (state.closed) throw new ReadFailure('cancelled',409);
        state.session = session;
        state.source = await openSource(session,table as string,columns as string[]);
      }
      if (state.closed) throw new ReadFailure('cancelled',409);
      const { table: name, asOf, columns: fields, iterator } = state.source;
      const rows: Row[] = [];
      const chunk = { table: name, asOf, columns: fields, rows, cursor: randomBytes(32).toString('base64url') as string | null };
      let bytes = Buffer.byteLength(JSON.stringify(chunk));
      if (bytes > maxBytes) throw new ReadFailure('columns',413);
      for (;;) {
        const next = state.pending ? { done: false, value: state.pending } : await iterator.next();
        if (state.closed) throw new ReadFailure('cancelled',409);
        if (next.done) {
          chunk.cursor = null;
          await state.close();
          return chunk;
        }
        const row: Row = next.value;
        bytes += Buffer.byteLength(JSON.stringify(row)) + (rows.length ? 1 : 0);
        if (bytes > maxBytes) {
          if (!rows.length) throw new ReadFailure('row_too_large',413);
          state.pending = row;
          state.token = chunk.cursor!;
          state.timer = setTimeout(abort,idle).unref();
          return chunk;
        }
        state.pending = undefined;
        rows.push(row);
      }
    } catch (error) {
      await state.close();
      if (error instanceof ReadFailure) throw { status: error.status, error: error.error };
      throw { status: 502, error: 'db' };
    } finally {
      state.busy = false;
      signal.removeEventListener('abort',abort);
    }
  };
}
