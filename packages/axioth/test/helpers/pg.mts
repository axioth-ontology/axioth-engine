// PostgreSQL에 대고 도는 테스트가 함께 쓰는 것. AXIOTH_TEST_PG_URL(DB를 만들 수 있는 관리자 주소)이 있을 때만 쓸 수 있다.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { Parser } from 'n3';
import { fromUrl } from '../../src/db/connections.mjs';

export const ADMIN_URL = process.env.AXIOTH_TEST_PG_URL;
export const admin = ADMIN_URL ? fromUrl(ADMIN_URL) : null;
/** 테스트를 건너뛸 이유. 주소가 있으면 false. */
export const skip = ADMIN_URL ? false : 'AXIOTH_TEST_PG_URL이 없어 건너뜁니다';
/** CI에서는 조용히 건너뛰면 안 된다. */
export const required = Boolean(process.env.AXIOTH_TEST_PG_REQUIRED);

/**
 * PostgreSQL이 필요한 테스트 파일마다 맨 위에서 부른다: AXIOTH_TEST_PG_REQUIRED인데 주소가 없으면 그 파일이 실패한다.
 * 파일 하나만 따로 돌려도 조용히 건너뛰지 않는다.
 * @param {typeof import('node:test').test} test
 */
export function mustNotSkip(test: typeof import('node:test').test) {
  test('the PostgreSQL tests are not skipped where they are required', () => {
    if (required && !ADMIN_URL) throw new Error('AXIOTH_TEST_PG_REQUIRED인데 AXIOTH_TEST_PG_URL이 없습니다');
  });
}

/** 관리자 권한으로 SQL을 실행한다(읽기 전용 세션을 거치지 않는다). */
export async function sql(text: string, database = admin?.database) {
  if (!admin) throw new Error('Missing AXIOTH_TEST_PG_URL');
  const client = new pg.Client({ host: admin.host, port: admin.port, user: admin.user, password: admin.password, database });
  await client.connect();
  try { return await client.query(text); } finally { await client.end(); }
}

/** 임시 DB를 만든다. 이름과, 그 DB에 붙는 연결 정보와, 지우는 함수를 준다. */
export async function tempDatabase(label = 'db') {
  if (!admin) throw new Error('Missing AXIOTH_TEST_PG_URL');
  const name = `axioth_${label}_${randomBytes(5).toString('hex')}`;
  await sql(`CREATE DATABASE ${name}`);
  return { name, conn: { host: admin.host, port: admin.port, user: admin.user, password: admin.password, database: name, ssl: 'disable' as const }, drop: () => sql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
}

/** N-Quads 글을 쿼드의 집합으로(같은 쿼드는 하나로). RDF 데이터셋은 집합이다. */
export function dataset(text: string) {
  const seen = new Map<string, import('n3').Quad>();
  for (const q of new Parser({ format: 'N-Quads' }).parse(text)) seen.set([q.subject.id, q.predicate.id, q.object.id, q.graph.id].join(' '), q);
  return [...seen.values()];
}
