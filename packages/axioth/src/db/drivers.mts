import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import type { Connection } from './connections.mjs';
import type { TIMEOUTS } from './session.mjs';

type Rows = (string | null)[][];
type Wire = { stream(sql: string): AsyncIterable<Rows[number]>; read(sql: string): Promise<Rows>; close(): void };
type Limits = typeof TIMEOUTS;

async function mysql(conn: Connection, limits: Limits): Promise<Wire> {
  const { createConnection } = await import('mysql2');
  const { host, port, user, password, database } = conn;
  // mysql2 only supplies the server name for identity checks on DNS hosts.
  if (conn.ssl !== 'disable' && isIP(host)) throw Error('hostname');
  const client = createConnection({
    host, port, user, password, database, connectTimeout: limits.connect * 1000,
    ssl: conn.ssl === 'disable' ? undefined : { rejectUnauthorized: true, verifyIdentity: true },
    multipleStatements: false, rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
    flags: ['-LOCAL_FILES'],
    allowPublicKeyRetrieval: conn.ssl === 'disable',
  });
  client.on('error', () => client.destroy());
  return {
    async *stream(sql) {
      const stream = client.query({ sql, timeout: limits.statement * 1000 }).stream();
      for await (const row of stream) yield (row as unknown[]).map(cell => cell == null ? null : String(cell));
    },
    async read(sql) {
      const [rows] = await client.promise().query({ sql, timeout: limits.statement * 1000 });
      return Array.isArray(rows) ? (rows as unknown[][]).map(row => row.map(cell => cell == null ? null : String(cell))) : [];
    },
    close: () => client.destroy(),
  };
}

async function sqlserver(conn: Connection, limits: Limits): Promise<Wire> {
  const { Connection, Request } = await import('tedious');
  const local = conn.ssl === 'disable';
  const client = new Connection({
    server: conn.host, authentication: { type: 'default', options: { userName: conn.user, password: conn.password } },
    options: { port: conn.port, database: conn.database, encrypt: !local, trustServerCertificate: local,
      connectTimeout: limits.connect * 1000, requestTimeout: limits.statement * 1000, readOnlyIntent: true },
  });
  client.on('error', () => client.close());
  await new Promise<void>((resolve, reject) => client.connect(err => {
    if (err) { client.close(); reject(err); } else resolve();
  }));
  return {
    stream(sql) {
      const result = new Readable({ objectMode: true, read() { request.resume(); } });
      const request = new Request(sql, err => { if (err) result.destroy(err); else result.push(null); });
      request.on('row', (cols: { value: unknown }[]) => {
        if (!result.push(cols.map(c => c.value == null ? null : String(c.value)))) request.pause();
      });
      client.execSqlBatch(request);
      return result;
    },
    read(sql) {
      return new Promise<Rows>((resolve, reject) => {
        const rows: Rows = [];
        const request = new Request(sql, err => err ? reject(err) : resolve(rows));
        request.on('row', (cols: { value: unknown }[]) => rows.push(cols.map(c => c.value == null ? null : String(c.value))));
        client.execSqlBatch(request);
      });
    },
    close: () => client.close(),
  };
}

// SQL Server has no READ ONLY transaction. Check effective server, database,
// schema, object and column permissions, including grants inherited from roles.
const permissions = `
SELECT TOP (1) 1 FROM (
 SELECT permission_name FROM sys.fn_my_permissions(NULL,'SERVER')
 WHERE permission_name NOT IN ('CONNECT SQL','VIEW ANY DATABASE','VIEW ANY COLUMN ENCRYPTION KEY DEFINITION','VIEW ANY COLUMN MASTER KEY DEFINITION')
 UNION ALL
 SELECT permission_name FROM sys.fn_my_permissions(NULL,'DATABASE')
 WHERE permission_name NOT IN ('CONNECT','SELECT','VIEW DEFINITION','VIEW ANY COLUMN ENCRYPTION KEY DEFINITION','VIEW ANY COLUMN MASTER KEY DEFINITION')
 UNION ALL
 SELECT p.permission_name FROM sys.schemas s CROSS APPLY sys.fn_my_permissions(QUOTENAME(s.name),'SCHEMA') p
 WHERE s.name NOT IN ('sys','INFORMATION_SCHEMA') AND p.permission_name NOT IN ('SELECT','VIEW DEFINITION')
 UNION ALL
 SELECT p.permission_name FROM sys.objects o CROSS APPLY sys.fn_my_permissions(QUOTENAME(SCHEMA_NAME(o.schema_id))+'.'+QUOTENAME(o.name),'OBJECT') p
 WHERE o.is_ms_shipped=0 AND p.permission_name NOT IN ('SELECT','VIEW DEFINITION')
) AS unsafe`;

export async function connect(conn: Connection, limits: Limits) {
  const my = conn.driver === 'mysql';
  const wire = await (my ? mysql : sqlserver)(conn, limits);
  try {
    const unsafe = my ? (await wire.read('SHOW GRANTS')).some(([grant]) =>
      !grant || !/^GRANT (USAGE|SELECT) ON /i.test(grant) || /WITH GRANT OPTION/i.test(grant))
      : (await wire.read(permissions)).length > 0;
    if (unsafe) throw Object.assign(new Error('role'), { code: 'role' });
    if (my) {
      await wire.read("SET SESSION time_zone = '+00:00'");
      await wire.read('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await wire.read('SET SESSION lock_wait_timeout = ' + Number(limits.lock));
      await wire.read('SET SESSION max_execution_time = ' + Number(limits.statement * 1000));
      await wire.read('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    } else {
      await wire.read('SET LOCK_TIMEOUT ' + Number(limits.lock * 1000));
      await wire.read('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
      await wire.read('BEGIN TRANSACTION');
    }
    const [[version]] = await wire.read(my ? 'SELECT VERSION()' : "SELECT CONVERT(varchar(64),SERVERPROPERTY('ProductVersion'))");
    return { ...wire, my, label: my ? 'MySQL' : 'SQL Server', version: version ?? '' };
  } catch (error) { wire.close(); throw error; }
}
export type Adapter = Awaited<ReturnType<typeof connect>>;
