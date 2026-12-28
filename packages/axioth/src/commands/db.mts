import type { Connection } from '../db/connections.mjs';
import type { ReadOnlySession } from '../db/session.mjs';
// axioth db: 내 PostgreSQL에 읽기 전용으로 붙어 스키마와 표본 행을 읽는다.
// 접속 정보와 읽은 내용은 이 컴퓨터 밖으로 나가지 않는다. 이 명령은 Workspace를 부르지 않는다.
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { LIMITS, SAMPLE, rowsInsert, schemaDdl, schemaProblems, schemaSize, sizeBySchema } from '@axioth/core/db-schema';
import { SSL_MODES, checkName, defaultSsl, describe, fromUrl, loadConnections, removeConnection, resolveConnection, saveConnection, scrub } from '../db/connections.mjs';
import { readSample, readSchema } from '../db/schema.mjs';
import { TIMEOUTS, inspect, openReadOnly, readerRoleSql } from '../db/session.mjs';
import { defaultDb, isHome } from '../project.mjs';
import { ask, tty } from '../prompt.mjs';
import { safe, screen } from '../screen.mjs';

export const HELP = `axioth db <명령> [옵션]

  axioth db add <이름>         연결을 저장한다. 호스트, DB, 사용자, 비밀번호를 묻고 접속해 본 뒤 저장한다
                               프로젝트 폴더(.axioth가 있는 폴더와 그 아래)에서 돌리면, 프로젝트 설정에 기본 DB가 없을 때 이 이름을 적는다
      --project                지금 폴더를 프로젝트 폴더로 만들고(.axioth/project.json) 이 이름을 적는다. 윗폴더가 이미 프로젝트여도 지금 폴더에 만들고, 가려지는 것을 알린다. 홈 폴더에서는 확인을 받는다
      --host --port --database --user   묻지 않고 정한다
      --url <주소>             postgres://사용자@호스트:포트/DB (AXIOTH_PG_URL 환경 변수로도 줄 수 있다)
      --ssl <방식>             disable | require(암호화만) | verify(인증서 확인). 기본: 내 컴퓨터는 disable, 그 밖은 verify
      --password-stdin         비밀번호를 표준 입력에서 읽는다
      --no-save-password       비밀번호를 저장하지 않는다. 쓸 때마다 PGPASSWORD로 준다
      --no-test                접속해 보지 않고 저장한다
  axioth db test [이름]        접속해 보고, 읽기 전용인지와 이 역할의 권한을 알려 준다
      --strict                 쓰기 권한이 있으면 실패로 끝낸다
  axioth db schema             테이블, 열, 타입, 기본 키, 외래 키, 주석, 추정 행 수를 읽는다
      --out <파일>             결과를 이 파일로 쓴다 (예: schema.sql). 없으면 화면에 낸다
      --json                   DDL 대신 JSON으로 낸다
      --schema <이름>          이 스키마만. 여러 번 쓸 수 있다
      --table <이름>           이 테이블만('이름' 또는 '스키마.이름'). 여러 번 쓸 수 있다
      --no-limit               한도(DDL ${LIMITS.chars.toLocaleString('en')}자, 열과 외래 키 합계 ${LIMITS.items.toLocaleString('en')}개)를 넘어도 낸다
  axioth db sample <테이블>    표본 행을 본다
      -n <수>                  행 수. 기본 ${SAMPLE.rows}, 최대 ${SAMPLE.max}
      --mask <열>              이 열의 값은 가져오지 않고 ***로 보인다. 여러 번 쓸 수 있다
      --insert | --json        INSERT 문이나 JSON으로 낸다
  axioth db list               저장한 연결
  axioth db remove <이름>      저장한 연결을 지운다

  test, schema, sample 공통:
      --db <이름>              쓸 연결. 없으면 AXIOTH_PG_URL, 그것도 없으면 하나뿐인 저장 연결
      --timeout <초>           문장 하나의 시간 제한. 기본 ${TIMEOUTS.statement}

연결은 이 컴퓨터의 설정 폴더(connections.json, 나만 읽는 파일)에 둔다. 저장한 비밀번호가 없으면 PGPASSWORD를 쓴다.
모든 질의는 읽기 전용 트랜잭션 안에서 한 문장씩 실행한다. 그래도 SELECT만 가진 전용 역할로, 가능하면 읽기 복제본에 붙이는 것이 안전하다.`;

const COMMON = { db: { type: 'string' }, timeout: { type: 'string' }, help: { type: 'boolean', short: 'h' } } as const;

function timeoutsOf(values: { timeout?: string }) {
  if (values.timeout === undefined) return {};
  const seconds = Number(values.timeout);
  if (!(seconds > 0 && seconds <= 3600)) throw new Error('--timeout은 1에서 3600 사이의 초입니다.');
  return { statement: seconds };
}

/** 접속 오류를 사람이 읽을 말로. 비밀번호는 가린다. */
function connectError(e: NodeJS.ErrnoException, conn: Connection) {
  const why = e.code === '28P01' ? '비밀번호가 맞지 않습니다'
    : /password must be a string/.test(e.message) ? '비밀번호가 없습니다. PGPASSWORD로 주거나 `axioth db add`로 저장하세요'
    : e.code === '28000' ? '서버가 이 사용자와 주소의 접속을 받지 않습니다(pg_hba.conf)'
    : e.code === '3D000' ? `DB ${conn.database}가 없습니다`
    : e.code === 'ECONNREFUSED' ? '서버가 연결을 받지 않습니다. 호스트와 포트를 확인하세요'
    : e.code === 'ENOTFOUND' ? '호스트 이름을 찾지 못했습니다'
    : /timeout/i.test(e.message) ? `${TIMEOUTS.connect}초 안에 연결하지 못했습니다`
    : /certificate|self.signed|SSL/i.test(e.message) ? `${e.message}. 인증서를 확인하지 않으려면 --ssl require, 암호화하지 않으려면 --ssl disable` : e.message;
  return new Error(scrub(`${describe(conn)}에 접속하지 못했습니다: ${why}.`, conn.password));
}

/** 연결을 열고 일을 한 뒤 닫는다. 오류 글에서 비밀번호를 가린다. */
async function withSession<T>(conn: Connection, timeouts: Partial<typeof TIMEOUTS>, work: (session: ReadOnlySession) => Promise<T>) {
  let session;
  try { session = await openReadOnly(conn, { timeouts }); } catch (error) {
    throw connectError(error instanceof Error ? error : new Error(String(error)), conn);
  }
  try {
    return await work(session);
  } catch (error) {
    const e: NodeJS.ErrnoException = error instanceof Error ? error : new Error(String(error));
    if (e.code === '57014') throw new Error(`시간 제한(${session.timeouts.statement}초)을 넘어 멈췄습니다. --timeout으로 늘리거나 범위를 줄이세요.`);
    if (e.code === '55P03') throw new Error(`다른 작업이 잠근 테이블을 ${session.timeouts.lock}초 동안 기다리다 멈췄습니다.`);
    throw new Error(scrub(e.message, conn.password));
  } finally {
    await session.close();
  }
}

function report(conn: Connection, session: ReadOnlySession, role: Awaited<ReturnType<typeof roleOf>>, out = console.log) {
  out(`접속      ${describe(conn)} (PostgreSQL ${session.version})`);
  out(`읽기 전용 예. 기준 시각 ${session.asOf}${role.replica ? ', 읽기 복제본' : ''}`);
  out(`시간 제한 문장 ${session.timeouts.statement}초, 잠금 대기 ${session.timeouts.lock}초`);
  if (!role.warnings.length) return out('권한      이 역할은 읽기만 할 수 있습니다.');
  out('');
  for (const w of role.warnings) out(`주의: ${w}`);
  out('axioth는 읽기 전용 트랜잭션으로만 질의하지만, 그것으로 함수 호출의 부작용까지 막지는 못합니다.');
  out('SELECT만 가진 전용 역할을 만들어 그 역할로 연결하세요. DB 관리자가 아래를 실행합니다:\n');
  out(readerRoleSql({ database: session.database, schemas: role.schemas.length ? role.schemas : ['public'] }).replace(/^/gm, '  '));
  if (!role.replica) out('\n가능하면 운영 DB가 아니라 읽기 복제본에 붙이세요.');
}

async function roleOf(session: ReadOnlySession) {
  const role = await inspect(session);
  const { rows } = await session.query<[string]>(`SELECT n.nspname::text FROM pg_namespace n WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND has_schema_privilege(n.oid, 'USAGE') ORDER BY 1`);
  return { ...role, schemas: rows.map(([s]) => s) };
}

async function add(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    host: { type: 'string' }, port: { type: 'string' }, database: { type: 'string' }, user: { type: 'string' }, url: { type: 'string' }, ssl: { type: 'string' },
    'password-stdin': { type: 'boolean' }, 'no-save-password': { type: 'boolean' }, 'no-test': { type: 'boolean' }, project: { type: 'boolean' },
  } });
  if (positionals.length !== 1) throw new Error('쓰는 법: axioth db add <이름>');
  const name = checkName(positionals[0]);
  // 홈 폴더를 프로젝트로 만들면 홈 아래 모든 폴더가 그 프로젝트의 것이 된다. 연결을 저장하기 전에 확인받고, 물을 수 없으면 멈춘다.
  if (values.project && await isHome(process.cwd())) {
    const why = `여기는 홈 폴더(${process.cwd()})입니다. 홈 폴더를 프로젝트로 만들면 그 아래에서 돌리는 axioth가 모두 이 설정을 쓰게 됩니다.`;
    if (!tty()) throw new Error(`${why} 프로젝트로 쓸 폴더로 옮겨 가서 다시 실행하세요. 아무것도 저장하지 않았습니다.`);
    if (!/^(y|yes|예|네)$/i.test(await ask(`${why}\n그래도 홈 폴더를 프로젝트로 만들까요? (y/N): `))) { console.error('멈췄습니다. 아무것도 저장하지 않았습니다.'); return 1; }
  }
  const urlText = values.url || process.env.AXIOTH_PG_URL;
  const fromAddress: Partial<Connection> = urlText ? fromUrl(urlText) : {};
  if (values.url && fromAddress.password) console.error('주의: 명령줄에 적은 비밀번호는 셸 기록에 남습니다. 다음에는 --password-stdin이나 PGPASSWORD를 쓰세요.');
  const interactive = tty();
  const field = async (key: 'host' | 'port' | 'database' | 'user', label: string, fallback?: string) => {
    const given = values[key] ?? fromAddress[key];
    if (given !== undefined) return String(given);
    if (!interactive) { if (fallback !== undefined) return fallback; throw new Error(`--${key}가 필요합니다.`); }
    return (await ask(`${label}${fallback ? ` (${fallback})` : ''}: `)) || fallback || '';
  };
  const host = await field('host', '호스트', 'localhost');
  const port = Number(await field('port', '포트', '5432'));
  const database = await field('database', 'DB 이름');
  const user = await field('user', '사용자');
  if (!database || !user || !(port > 0 && port < 65536)) throw new Error('호스트, 포트, DB 이름, 사용자가 필요합니다.');
  const ssl = values.ssl ?? fromAddress.ssl ?? defaultSsl(host);
  if (!SSL_MODES.includes(ssl)) throw new Error(`--ssl은 ${SSL_MODES.join(', ')} 가운데 하나입니다.`);

  // 비밀번호: 주소 → 표준 입력 → PGPASSWORD(저장하지 않음) → 터미널에서 묻기.
  let password = fromAddress.password;
  let keep = !values['no-save-password'];
  if (!password && values['password-stdin']) password = await ask('');
  else if (!password && process.env.PGPASSWORD) [password, keep] = [process.env.PGPASSWORD, false];
  else if (!password && interactive) password = await ask('비밀번호 (보이지 않습니다): ', { hidden: true });
  const conn = { host, port, database, user, ssl, password: password || undefined };

  if (!values['no-test']) await withSession(conn, {}, async (session) => report(conn, session, await roleOf(session)));
  const { password: secret, ...saved } = conn;
  const file = await saveConnection(name, keep && secret ? { ...saved, password: secret } : saved);
  console.log(`\n연결 "${name}"을 저장했습니다: ${file}`);
  console.log(keep && secret ? '비밀번호는 그 파일에만 있습니다(나만 읽는 파일). 프로젝트와 Workspace에는 들어가지 않습니다.'
    : '비밀번호는 저장하지 않았습니다. 쓸 때 PGPASSWORD로 주세요.');
  // 프로젝트의 기본 DB: 비어 있을 때만 적는다. 이름만 적고 접속 정보는 적지 않는다.
  const project = await defaultDb(name, { create: values.project }).catch((e) => { throw new Error(`연결은 저장했지만 프로젝트 설정을 고치지 못했습니다: ${e.message}`); });
  // 윗폴더에 적었으면 어느 폴더인지부터 말한다. 홈 폴더의 .axioth(옛 CLI의 link가 만든다)에 뜻하지 않게 적는 일이 있었다.
  if (project.parent && project.state !== 'no-project') screen.log(`프로젝트 폴더는 지금 폴더가 아니라 윗폴더${project.home ? '인 홈 폴더' : ''}입니다: ${project.root}\n지금 폴더를 따로 프로젝트로 쓰려면 axioth db add ${name} --project 로 다시 실행하세요.`);
  console.log({
    written: `이 프로젝트의 기본 DB를 "${name}"으로 적었습니다: ${project.file}`,
    same: `이 프로젝트의 기본 DB는 이미 "${name}"입니다: ${project.file}`,
    kept: `이 프로젝트의 기본 DB는 ${JSON.stringify(project.db)}입니다. 바꾸지 않았습니다. "${name}"을 쓰려면 ${project.file}의 "db"를 고치세요.`,
    'no-project': `프로젝트 폴더가 아니어서 기본 DB는 적지 않았습니다. 이 폴더를 프로젝트로 쓰려면 axioth db add ${name} --project 로 다시 실행하세요.`,
  }[project.state]);
  if (project.hides) {
    const { root, home, links, settings } = project.hides;
    const has = [...links.map((l) => `Workspace 연결 "${safe(l.name, 60)}"`), ...(settings.length ? [`설정 ${settings.join(', ')}`] : [])];
    screen.log(`주의: 이제 이 폴더에서는 윗폴더${home ? '인 홈 폴더' : ''}의 프로젝트(${safe(root)}${has.length ? ': ' + has.join(', ') : ''})를 쓰지 않습니다.${links.length ? ` 이 폴더도 이으려면 ${links.map((l) => `axioth connect ${safe(l.page)}`).join(' 또는 ')}` : ''}`);
  }
  return 0;
}

async function test(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { ...COMMON, strict: { type: 'boolean' } } });
  if (positionals.length > 1) throw new Error('쓰는 법: axioth db test [이름]');
  const timeouts = timeoutsOf(values);
  const conn = await resolveConnection(positionals[0] ?? values.db);
  return withSession(conn, timeouts, async (session) => {
    const role = await roleOf(session);
    console.log(`연결      ${conn.name ?? conn.source} (비밀번호: ${conn.passwordFrom})`);
    report(conn, session, role);
    return values.strict && role.warnings.length ? 1 : 0;
  });
}

/** 한도를 넘었을 때의 안내. */
function limitMessage(full: Awaited<ReturnType<typeof readSchema>>, problems: ReturnType<typeof schemaProblems>) {
  const lines = problems.map((p) => p.kind === 'names' ? `이름이 같은 테이블이 여러 스키마에 있습니다: ${p.tables.map((t) => t.join(' = ')).join('; ')}`
    : p.kind === 'items' ? `열과 외래 키가 ${p.count.toLocaleString('en')}개입니다(한도 ${p.limit.toLocaleString('en')}개).`
    : `DDL이 ${p.count.toLocaleString('en')}자입니다(한도 ${p.limit.toLocaleString('en')}자).`);
  const sizes = sizeBySchema(full).map((s) => `  ${s.schema}  테이블 ${s.tables}개, 열과 외래 키 ${s.items}개`);
  return `${lines.join('\n')}\nWorkspace의 표 구조 화면이 받는 크기를 넘거나 테이블을 구분할 수 없습니다. 스키마나 테이블을 고르세요.\n${sizes.join('\n')}`;
}

async function schema(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    ...COMMON, out: { type: 'string' }, json: { type: 'boolean' }, schema: { type: 'string', multiple: true }, table: { type: 'string', multiple: true }, 'no-limit': { type: 'boolean' },
  } });
  const timeouts = timeoutsOf(values);
  const conn = await resolveConnection(values.db);
  let only = { schemas: values.schema ?? [], tables: values.table ?? [] };
  const result = await withSession(conn, timeouts, async (session) => {
    for (;;) {
      const read = await readSchema(session, only);
      const problems = values['no-limit'] ? [] : schemaProblems(read);
      if (!problems.length) return read;
      const message = limitMessage(read, problems);
      if (!tty()) throw new Error(`${message}\n--schema <이름>이나 --table <이름>으로 범위를 줄여 다시 실행하세요(여러 번 쓸 수 있습니다). 그대로 내려면 --no-limit.`);
      console.error(message);
      const picked = (await ask('읽을 스키마(쉼표로 여럿, 테이블은 스키마.이름): ')).split(',').map((s) => s.trim()).filter(Boolean);
      if (!picked.length) throw new Error('고르지 않아 멈췄습니다.');
      only = { schemas: picked.filter((p) => !p.includes('.')), tables: picked.filter((p) => p.includes('.')) };
    }
  });
  if (!result.tables.length) throw new Error(['읽을 수 있는 테이블이 없습니다.', ...result.warnings].join('\n'));
  const text = values.json ? JSON.stringify(result, null, 2) + '\n' : schemaDdl(result);
  const size = schemaSize(result);
  for (const w of result.warnings) console.error(`주의: ${w}`);
  console.error(`테이블 ${size.tables}개, 열 ${size.columns}개, 외래 키 ${size.foreignKeys}개 (${result.schemas.join(', ')}). 기준 시각 ${result.readAt}`);
  if (values.out) {
    await writeFile(resolve(values.out), text);
    console.error(`→ ${resolve(values.out)}`);
  } else process.stdout.write(text);
  return 0;
}

const clip = (text: string, width: number) => (text.length > width ? text.slice(0, width - 1) + '…' : text);

async function sample(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    ...COMMON, n: { type: 'string', short: 'n' }, mask: { type: 'string', multiple: true }, insert: { type: 'boolean' }, json: { type: 'boolean' },
  } });
  if (positionals.length !== 1) throw new Error('쓰는 법: axioth db sample <테이블> [-n 5] [--mask 열]');
  const rows = values.n === undefined ? SAMPLE.rows : Number(values.n);
  if (!Number.isInteger(rows) || rows < 1 || rows > SAMPLE.max) throw new Error(`-n은 1에서 ${SAMPLE.max} 사이의 수입니다.`);
  const timeouts = timeoutsOf(values);
  const conn = await resolveConnection(values.db);
  const s = await withSession(conn, timeouts, (session) => readSample(session, positionals[0], { rows, mask: values.mask ?? [] }));
  const mark = { masked: '***', binary: '(이진)' };
  // 가져오지 않은 열의 자리를 채워 원래 열 순서로 돌린다.
  const full = s.rows.map((r) => { let i = 0; return s.columns.map((c) => (c.hidden ? mark[c.hidden] : r[i++])); });
  if (values.json) {
    console.log(JSON.stringify({
      table: s.schema + '.' + s.name, asOf: s.asOf, columns: s.columns.map(({ name, type, hidden }) => ({ name, type, ...(hidden ? { hidden } : {}) })),
      rows: full.map((r) => Object.fromEntries(s.columns.map((c, i) => [c.name, r[i]]))),
    }, null, 2));
  } else if (values.insert) {
    const left = s.columns.filter((c) => c.hidden);
    if (left.length) console.log(`-- 뺀 열: ${left.map((c) => `${c.name}(${c.hidden === 'masked' ? '가림' : '이진'})`).join(', ')}`);
    process.stdout.write(rowsInsert(s.target, s.shown, s.rows));
  } else {
    const cells = [s.columns.map((c) => c.name), ...full.map((r) => r.map((v) => (v === null ? '∅' : clip(v.replace(/\s+/g, ' '), 40))))];
    const widths = s.columns.map((_, i) => Math.max(...cells.map((r) => [...r[i]].length)));
    for (const r of cells) console.log(r.map((v, i) => v + ' '.repeat(widths[i] - [...v].length)).join('  ').trimEnd());
  }
  console.error(`${s.schema}.${s.name}: ${s.rows.length}행. 기준 시각 ${s.asOf}`);
  return 0;
}

async function list() {
  const all = await loadConnections();
  if (!Object.keys(all).length) console.log('저장한 연결이 없습니다. `axioth db add <이름>`으로 더하세요.');
  for (const [name, c] of Object.entries(all)) console.log(`${name}  ${describe(c)}  ssl=${c.ssl}  비밀번호 ${c.password ? '저장함' : '저장 안 함'}`);
  return 0;
}

async function remove(argv: string[]) {
  if (argv.length !== 1) throw new Error('쓰는 법: axioth db remove <이름>');
  console.log((await removeConnection(argv[0])) ? `연결 "${argv[0]}"을 지웠습니다.` : `"${argv[0]}"이라는 연결이 없습니다.`);
  return 0;
}

const COMMANDS: Record<string, (argv: string[]) => Promise<number>> = { add, test, schema, sample, list, remove, rm: remove };

export default async function db(argv: string[]) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || rest.includes('--help') || rest.includes('-h')) {
    console.log(HELP);
    return command ? 0 : 1;
  }
  if (!Object.hasOwn(COMMANDS, command)) throw new Error(`db ${command}: 모르는 명령입니다. axioth db --help`);
  return COMMANDS[command](rest);
}
