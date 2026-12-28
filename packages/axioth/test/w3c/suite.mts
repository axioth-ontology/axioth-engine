// W3C RDB2RDF 테스트 케이스(R2RML 쪽) 받기와 읽기.
// 케이스 파일은 W3C의 문서 이용 조건을 따르고 테스트 묶음용 라이선스 표기가 없어 이 저장소에 넣지 않는다.
// 테스트를 돌릴 때 W3C에서 받아 캐시에 두고, 받은 파일이 우리가 확인한 그 파일인지 SHA-256으로 본다.
// 압축은 메모리에서만 푼다(디스크에 풀지 않는다).
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Parser } from 'n3';

export const SUITE_URL = 'https://dvcs.w3.org/hg/rdb2rdf-tests/raw-file/default/rdb2rdf-ts.zip';
export const SUITE_SHA256 = '128270b483042fd7612e10c071c3b81eb44c1c534f341ec6d5c2286675781f71';
/** 케이스들이 가정하는 기준 IRI(매핑 문서의 @base와 같다). */
export const BASE = 'http://example.com/base/';

const T = 'http://purl.org/NET/rdb2rdf-test#';
const DC = 'http://purl.org/dc/elements/1.1/';

/** zip 파일을 { 경로: Buffer }로 읽는다. 저장(0)과 deflate(8)만 다룬다. */
export function unzip(buffer: Buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('zip 파일이 아닙니다.');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('zip 목록을 읽지 못했습니다.');
    const method = buffer.readUInt16LE(at + 10), packed = buffer.readUInt32LE(at + 20), size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28), extra = buffer.readUInt16LE(at + 30), comment = buffer.readUInt16LE(at + 32), local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extra + comment;
    if (name.endsWith('/')) continue;
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + packed);
    const data = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : null;
    if (!data || data.length !== size) throw new Error(`${name}: 압축을 풀지 못했습니다.`);
    files.set(name, data);
  }
  return files;
}

/** 테스트 묶음 zip. AXIOTH_W3C_ZIP에 파일 경로를 주면 받지 않고 그 파일을 쓴다(해시는 똑같이 확인한다). */
export async function loadSuite(env = process.env) {
  const file = env.AXIOTH_W3C_ZIP || join(env.AXIOTH_W3C_CACHE || join(tmpdir(), 'axioth-w3c'), `rdb2rdf-ts-${SUITE_SHA256.slice(0, 12)}.zip`);
  let zip = await readFile(file).catch(() => null);
  if (!zip && !env.AXIOTH_W3C_ZIP) {
    const response = await fetch(SUITE_URL, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`${SUITE_URL}: ${response.status}`);
    zip = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(zip).digest('hex') === SUITE_SHA256) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, zip);
    }
  }
  if (!zip) throw new Error(`${file}: 테스트 묶음을 읽지 못했습니다.`);
  const hash = createHash('sha256').update(zip).digest('hex');
  if (hash !== SUITE_SHA256) throw new Error(`테스트 묶음이 확인해 둔 것과 다릅니다(sha256 ${hash}). W3C가 바꿨다면 내용을 살펴본 뒤 SUITE_SHA256을 고치세요.`);
  return unzip(zip);
}

/**
 * R2RML 케이스 목록(manifest.ttl에서). id순.
 * @returns {{ id: string, title: string, dir: string, sql: string, mapping: string, mappingFile: string, expected: string | null }[]}
 *   expected: 기대하는 N-Quads. null이면 오류가 나야 하는 케이스다.
 */
export function r2rmlCases(files: ReadonlyMap<string, Buffer>) {
  const cases = [];
  for (const [path, data] of files) {
    if (!path.endsWith('/manifest.ttl')) continue;
    const dir = dirname(path);
    const quads = new Parser({ baseIRI: 'http://www.w3.org/2001/sw/rdb2rdf/test-cases/' }).parse(data.toString('utf8'));
    const value = (s: import('n3').Term, p: string) => {
      const result = quads.find((q) => q.subject.equals(s) && q.predicate.value === p)?.object.value;
      if (result === undefined) throw new Error(`${path}: missing ${p}`);
      return result;
    };
    const text = (name: string) => { const f = files.get(dir + '/' + name); if (!f) throw new Error(`${dir}/${name}이 묶음에 없습니다.`); return f.toString('utf8'); };
    for (const q of quads) {
      if (q.predicate.value !== 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type' || q.object.value !== T + 'R2RML') continue;
      const database = quads.find((d) => d.subject.equals(q.subject) && d.predicate.value === T + 'database')?.object;
      if (!database) throw new Error(`${path}: missing database`);
      const mappingFile = value(q.subject, T + 'mappingDocument');
      cases.push({
        id: value(q.subject, DC + 'identifier'), title: value(q.subject, DC + 'title'), dir,
        sql: text(value(database, T + 'sqlScriptFile')), mapping: text(mappingFile), mappingFile,
        expected: value(q.subject, T + 'hasExpectedOutput') === 'true' ? text(value(q.subject, T + 'output')) : null,
      });
    }
  }
  return cases.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * create.sql을 PostgreSQL이 받는 글로. 케이스는 표준 SQL로 적혀 있고 PostgreSQL이 받지 않는 것은 이진 타입 둘뿐이다.
 *   VARBINARY(n) → BYTEA,  X'89AB…' → '\x89AB…'::bytea
 * 값과 구조는 바꾸지 않는다.
 */
export const forPostgres = (sql: string) => sql.replace(/\bVARBINARY\s*\(\s*\d+\s*\)/gi, 'BYTEA').replace(/\bX'([0-9A-Fa-f]*)'/g, "'\\x$1'::bytea");
