// 저장한 DB 연결. 접속 정보는 이 컴퓨터의 설정 폴더(connections.json, 권한 0600)에만 두고 Workspace로 보내지 않는다.
// 프로젝트 파일에는 연결의 이름만 적는다. 비밀번호를 저장하지 않고 환경 변수(PGPASSWORD, AXIOTH_PG_URL)로 줄 수도 있다.
import { join } from 'node:path';
import { configDir, readJson, writeSecret } from '../config.mjs';

export interface Connection {
  driver?: 'postgres' | 'mysql' | 'sqlserver';
  host: string;
  port: number;
  database: string;
  user: string;
  ssl: string;
  password?: string;
}
export type SavedConnection = Connection & { savedAt: string };
export type ResolvedConnection = Connection & { name: string | null; source: string; passwordFrom: string };

const FILE = 'connections.json';
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);
export const SSL_MODES = ['disable', 'require', 'verify'];

export function checkName(name: string) {
  if (!NAME.test(name ?? '')) throw new Error('연결 이름은 영문자, 숫자, -, _ 로 40자까지 적습니다. 예: axioth db add main');
  return name;
}

/** 암호화를 적지 않았을 때: 내 컴퓨터면 끄고, 그 밖에는 인증서까지 확인한다. */
export const defaultSsl = (host: string) => (LOOPBACK.has(host) ? 'disable' : 'verify');

/** postgres://사용자:비밀번호@호스트:포트/DB?sslmode=… 를 항목으로 나눈다. */
export function fromUrl(value: string) {
  let u;
  try { u = new URL(String(value).trim()); } catch { u = null; }
  if (!u || !/^postgres(ql)?:$/.test(u.protocol) || !u.hostname) throw new Error('연결 주소는 postgres://사용자@호스트:포트/DB 꼴이어야 합니다.');
  const mode = u.searchParams.get('sslmode');
  const ssl = !mode ? undefined : mode === 'disable' ? 'disable' : /^verify-/.test(mode) ? 'verify' : 'require';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  return {
    host, port: u.port ? Number(u.port) : 5432,
    database: decodeURIComponent(u.pathname.replace(/^\//, '')) || undefined,
    user: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    ssl,
  };
}

export async function loadConnections(): Promise<Record<string, SavedConnection>> {
  return (await readJson<Record<string, SavedConnection>>(join(configDir(), FILE))) ?? {};
}
export async function saveConnection(name: string, conn: Connection) {
  const all = await loadConnections();
  all[checkName(name)] = { ...conn, savedAt: new Date().toISOString() };
  return writeSecret(FILE, all);
}
export async function removeConnection(name: string) {
  const all = await loadConnections();
  if (!Object.hasOwn(all, name)) return false;
  delete all[name];
  await writeSecret(FILE, all);
  return true;
}

/**
 * 쓸 연결을 정한다. 이름을 주면 저장한 연결, 안 주면 AXIOTH_PG_URL, 그것도 없으면 하나뿐인 저장 연결이다.
 * 저장한 비밀번호가 없으면 PGPASSWORD를 쓴다(그것도 없으면 드라이버가 ~/.pgpass를 찾는다).
 */
export async function resolveConnection(name?: string | null, env: NodeJS.ProcessEnv = process.env): Promise<ResolvedConnection> {
  let conn: Connection, source;
  if (!name && env.AXIOTH_PG_URL) {
    const u = fromUrl(env.AXIOTH_PG_URL);
    if (!u.database || !u.user) throw new Error('AXIOTH_PG_URL에 사용자와 DB 이름이 있어야 합니다.');
    conn = { ...u, user: u.user, database: u.database, ssl: u.ssl ?? defaultSsl(u.host) };
    source = 'AXIOTH_PG_URL';
  } else {
    const all = await loadConnections();
    const names = Object.keys(all);
    if (!name) {
      if (!names.length) throw new Error('저장한 연결이 없습니다. `axioth db add <이름>`으로 더하거나 AXIOTH_PG_URL을 주세요.');
      if (names.length > 1) throw new Error(`연결이 여럿입니다. --db <이름>으로 고르세요: ${names.join(', ')}`);
      name = names[0];
    }
    if (!Object.hasOwn(all, name)) throw new Error(`"${name}"이라는 연결이 없습니다.${names.length ? ' 저장한 연결: ' + names.join(', ') : ' `axioth db add ' + name + '`으로 더하세요.'}`);
    conn = all[name];
    source = 'connections.json';
  }
  const fallback = !conn.driver || conn.driver === 'postgres' ? env.PGPASSWORD : undefined;
  const passwordFrom = conn.password ? source : fallback ? 'PGPASSWORD' : '없음';
  return { name: name ?? null, source, ...conn, password: conn.password || fallback || undefined, passwordFrom };
}

/** 사람에게 보여 줄 접속 대상. 비밀번호는 넣지 않는다. */
export const describe = (c: Pick<Connection, 'user' | 'host' | 'port' | 'database'>) => `${c.user}@${c.host}:${c.port}/${c.database}`;

/** 오류 글에 비밀번호가 섞여 나가지 않게 가린다(드라이버는 넣지 않지만 한 번 더 막는다). */
export const scrub = (text: unknown, password?: string) => (password ? String(text).split(password).join('***') : String(text));
