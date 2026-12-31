import type { Connection } from './connections.mjs';

import { connect, type Adapter } from './drivers.mjs';
export type ReadOnlySession = Awaited<ReturnType<typeof postgres>> & { adapter?: Adapter };
// 읽기 전용 세션. 데이터베이스에 하는 모든 일은 여기서 연 세션의 읽기 전용 트랜잭션 안에서 한다.
// 겹겹이 막는다:
//   1. 연결한 역할의 권한을 살펴 쓰기 권한이 있으면 알리고, SELECT만 가진 역할을 만드는 SQL을 보여 준다(inspect, readerRoleSql).
//      실제 방어선은 이것이다: 아래 2~4는 부작용이 있는 함수 호출(SELECT 안에서 부르는 함수)까지 막지는 못한다.
//   2. 세션을 default_transaction_read_only=on으로 두고, BEGIN TRANSACTION READ ONLY ISOLATION LEVEL REPEATABLE READ 안에서만 질의한다.
//      이 트랜잭션의 시작 시각이 읽은 자료의 기준 시각(asOf)이다.
//   3. statement_timeout, lock_timeout, idle_in_transaction_session_timeout을 건다.
//   4. 질의는 확장 프로토콜로 한 문장씩만 보낸다. 여러 문장을 한 번에 보내면 서버가 거부한다.
//      남이 쓴 SQL을 실행할 때는 문장마다 2와 3의 설정을 다시 건다(reassert): SQL 안의 set_config()로 푼 제한이 다음 문장까지 가지 않는다.
//   5. 가능하면 읽기 복제본에 붙이라고 안내한다(문서와 db add의 출력).
import { ident, literal } from '@axioth/core/db-schema';

/** 시간 제한(초). */
export const TIMEOUTS = { connect: 10, statement: 30, lock: 5, idle: 60 };

const sslOption = (mode: string) => (mode === 'disable' ? false : mode === 'require' ? { rejectUnauthorized: false } : { rejectUnauthorized: true });

export async function openReadOnly(conn: Connection, options: { timeouts?: Partial<typeof TIMEOUTS> } = {}): Promise<ReadOnlySession> {
  if (!conn.driver || conn.driver === 'postgres') return postgres(conn, options);
  const timeouts = { ...TIMEOUTS, ...options.timeouts };
  const adapter = await connect(conn, timeouts);
  const unsupported = async (): Promise<never> => { throw Error('unsupported'); };
  return {
    adapter, timeouts, asOf: new Date().toISOString(), database: conn.database, user: conn.user, version: adapter.version,
    query: unsupported, queryText: unsupported, reassert: unsupported, async close() { adapter.close(); },
  };
}

async function postgres(conn: Connection, { timeouts = {} }: { timeouts?: Partial<typeof TIMEOUTS> } = {}) {
  const limit = { ...TIMEOUTS, ...timeouts };
  const { default: pg } = await import('pg');
  const client = new pg.Client({
    host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: conn.password, ssl: sslOption(conn.ssl),
    connectionTimeoutMillis: limit.connect * 1000, application_name: 'axioth',
  });
  // 서버가 세션을 끊으면(유휴 시간 제한 등) 다음 질의가 오류로 알린다. 처리되지 않은 오류로 프로세스가 죽지 않게만 한다.
  client.on('error', () => {});
  // 접속에 실패하면 소켓을 닫아야 프로세스가 바로 끝난다.
  await client.connect().catch(async (e) => { await client.end().catch(() => {}); throw e; });
  // 한 문장씩, 확장 프로토콜로.
  const extended = { queryMode: 'extended', rowMode: 'array' } as const;
  const send = <Row extends unknown[],>(text: string, values: unknown[] = []) =>
    client.query<Row>({ text, values, ...extended });
  try {
    const guard = () => send(
      `SELECT set_config('default_transaction_read_only', 'on', false), set_config('statement_timeout', $1, false),
              set_config('lock_timeout', $2, false), set_config('idle_in_transaction_session_timeout', $3, false)`,
      [limit.statement * 1000 + 'ms', limit.lock * 1000 + 'ms', limit.idle * 1000 + 'ms'],
    );
    await guard();
    await send('BEGIN TRANSACTION READ ONLY ISOLATION LEVEL REPEATABLE READ');
    // 첫 질의가 스냅샷을 잡는다. 이 뒤로는 트랜잭션을 읽기·쓰기로 바꿀 수 없다.
    const { rows: [[asOf, user, database, version, readOnly]] } = await send<[string, string, string, string, string]>(
      `SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), current_user::text, current_database()::text,
              current_setting('server_version'), current_setting('transaction_read_only')`,
    );
    if (readOnly !== 'on') throw new Error('읽기 전용 트랜잭션을 열지 못했습니다.');
    return {
      asOf, user, database, version, timeouts: limit,
      /** 한 문장을 실행한다. 행은 열 순서의 배열이다. */
      async query<Row extends unknown[] = unknown[]>(text: string, values?: unknown[]) {
        const r = await send<Row>(text, values);
        return { rows: r.rows, fields: r.fields.map((f) => f.name) };
      },
      /**
       * 한 문장을 실행하되 값을 바꾸지 않고 데이터베이스가 준 글 그대로 받는다(char(n)의 채움 공백, 수의 표기가 그대로다).
       * fields에는 열마다의 타입 OID가 있다. 값의 뜻을 우리가 정해야 하는 R2RML 실행이 쓴다.
       */
      async queryText(text: string, values: unknown[] = []) {
        const r = await client.query<(string | null)[]>({ text, values, ...extended, types: { getTypeParser: () => <T,>(v: T) => v } });
        return { rows: r.rows, fields: (r.fields ?? []).map((f) => ({ name: f.name, type: f.dataTypeID })) };
      },
      /**
       * 세션의 읽기 전용 기본값과 시간 제한을 다시 건다. 남이 쓴 SQL(매핑의 rr:sqlQuery)을 실행하는 쪽은 문장마다 앞에서 부른다:
       * 그 SQL이 set_config()로 제한을 풀어도 다음 문장에는 다시 걸려 있다.
       */
      async reassert() { await guard(); },
      async close() {
        await client.query('ROLLBACK').catch(() => {});
        await client.end().catch(() => {});
      },
    };
  } catch (e) {
    await client.end().catch(() => {});
    throw e;
  }
}

/**
 * 연결한 역할이 할 수 있는 일을 살핀다. 쓰기 권한이 있으면 warnings에 적는다.
 */
export async function inspect(session: Pick<ReadOnlySession, 'query' | 'adapter'>) {
  if (session.adapter) return { superuser: false, replica: false, writableTables: 0, warnings: [] };
  const { rows: [[superuser, createRole, createDb, bypassRls, replica, createInDb]] } = await session.query<[boolean, boolean, boolean, boolean, boolean, boolean]>(
    `SELECT r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls, pg_is_in_recovery(), has_database_privilege(current_database(), 'CREATE')
     FROM pg_roles r WHERE r.rolname = current_user`,
  );
  const { rows: writable } = await session.query<[string, string]>(
    `SELECT n.nspname::text, c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
       AND (has_table_privilege(c.oid, 'INSERT') OR has_table_privilege(c.oid, 'UPDATE') OR has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE'))
     ORDER BY 1, 2`,
  );
  const { rows: creatable } = await session.query<[string]>(
    `SELECT n.nspname::text FROM pg_namespace n
     WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND has_schema_privilege(n.oid, 'CREATE') ORDER BY 1`,
  );
  const warnings = [];
  if (superuser) warnings.push('이 역할은 슈퍼유저입니다. 모든 것을 바꿀 수 있습니다.');
  if (createRole || createDb || bypassRls) warnings.push(`이 역할은 ${[createRole && '역할 만들기', createDb && 'DB 만들기', bypassRls && '행 보안 건너뛰기'].filter(Boolean).join(', ')} 권한이 있습니다.`);
  if (writable.length) warnings.push(`이 역할은 테이블 ${writable.length}개에 쓸 수 있습니다: ${writable.slice(0, 5).map(([s, t]) => s + '.' + t).join(', ')}${writable.length > 5 ? ' …' : ''}`);
  if (creatable.length || createInDb) warnings.push(`이 역할은 ${[createInDb && '이 DB에 스키마를', creatable.length && `스키마 ${creatable.map(([s]) => s).join(', ')}에 테이블을`].filter(Boolean).join(', ')} 만들 수 있습니다.`);
  return { superuser, replica, writableTables: writable.length, warnings };
}

/**
 * SELECT만 가진 전용 역할을 만드는 SQL. DB 관리자가 실행한다. 비밀번호는 자리만 둔다.
 */
export function readerRoleSql({ database, schemas, role = 'axioth_reader' }: { database: string; schemas: string[]; role?: string }) {
  const r = ident(role);
  return [
    `CREATE ROLE ${r} LOGIN PASSWORD ${literal('<비밀번호를 여기에>')};`,
    `GRANT CONNECT ON DATABASE ${ident(database)} TO ${r};`,
    ...schemas.flatMap((s) => [
      `GRANT USAGE ON SCHEMA ${ident(s)} TO ${r};`,
      `GRANT SELECT ON ALL TABLES IN SCHEMA ${ident(s)} TO ${r};`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${ident(s)} GRANT SELECT ON TABLES TO ${r};`,
    ]),
    `ALTER ROLE ${r} SET default_transaction_read_only = on;`,
  ].join('\n');
}
