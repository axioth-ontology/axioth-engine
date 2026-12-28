// axioth r2rml: R2RML 매핑을 내 PostgreSQL에 실행해 N-Quads로 낸다. 읽기 전용 트랜잭션에서 실행하고, 결과는 화면이나 파일로만 간다.
// 매핑의 SQL은 그대로 실행되므로 그 SQL이 부르는 함수까지 막지는 못한다: 믿을 수 있는 매핑을 SELECT만 가진 역할로 실행해야 한다.
// 적재본을 만들어 로컬 그래프에 넣는 일(axioth load)은 이 명령의 일이 아니다. 실행기를 직접 써 보는 길이다.
import { readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { planR2rml, readR2rml } from '@axioth/core/r2rml-plan';
import { describe, resolveConnection, scrub } from '../db/connections.mjs';
import { TIMEOUTS, openReadOnly } from '../db/session.mjs';
import { writeOut } from '../out-file.mjs';
import { runPlan, skippedWarnings } from '../r2rml/execute.mjs';

export const HELP = `axioth r2rml <매핑.ttl> [매핑.ttl …] --base <IRI> [옵션]

  R2RML 매핑을 읽기 전용 트랜잭션에서 실행해 N-Quads를 낸다.
  매핑에 적힌 SQL(rr:sqlQuery)은 그대로 실행된다. 믿을 수 있는 매핑만, SELECT 권한만 가진 역할로 실행하라:
  읽기 전용 트랜잭션은 SQL 안에서 부르는 함수가 하는 일까지 막지 못한다(axioth db test가 역할의 권한을 알려 준다).

  --base <IRI>         상대 IRI 앞에 붙일 기준 IRI (예: https://example.org/data/). 꼭 준다
  --out <파일>         결과를 이 파일로 쓴다. 없으면 화면에 낸다. 끝까지 성공했을 때만 파일이 생긴다
  --only <이름>        이 TriplesMap만 실행한다(이름이나 IRI). 여러 번 쓸 수 있다
  --plan               실행하지 않고, 실행할 SQL만 보여 준다(데이터베이스에 접속하지 않는다)
  --db <이름>          쓸 연결. 없으면 AXIOTH_PG_URL, 그것도 없으면 하나뿐인 저장 연결 (axioth db add)
  --timeout <초>       문장 하나의 시간 제한. 기본 ${TIMEOUTS.statement}

다루는 것: rr:tableName, rr:sqlQuery(SELECT·WITH·VALUES·TABLE로 시작하는 한 문장), 상수·열·틀 용어 맵, rr:termType,
rr:datatype, rr:language, rr:class, 그래프 맵, 조인 조건이 있는 참조 목적어 맵. 값은 SQL 타입에 따라 XSD 정규형으로 적는다.
NULL이 낀 트리플은 만들지 않는다. 그래프 맵이 모두 NULL인 행의 트리플도 만들지 않는다. 같은 쿼드가 여러 번 나올 수 있다(행이 겹치면).
rr:inverseExpression은 읽지 않는다.`;

export default async function r2rml(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    base: { type: 'string' }, out: { type: 'string' }, only: { type: 'string', multiple: true }, plan: { type: 'boolean' },
    db: { type: 'string' }, timeout: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  if (!positionals.length) throw new Error('매핑 파일이 필요합니다. axioth r2rml --help');
  if (!values.base) throw new Error('--base <IRI>가 필요합니다: 매핑이 만드는 상대 IRI 앞에 붙일 주소입니다.');
  if (!/^[A-Za-z][A-Za-z0-9+.\-]*:\S*$/.test(values.base)) throw new Error('--base는 절대 IRI여야 합니다(예: https://example.org/data/).');
  const timeout = values.timeout === undefined ? undefined : Number(values.timeout);
  if (timeout !== undefined && !(timeout > 0 && timeout <= 3600)) throw new Error('--timeout은 1에서 3600 사이의 초입니다.');

  // 쓸 곳이 있는지는 접속하기 전에 본다.
  if (values.out && !(await stat(dirname(resolve(values.out))).then((d) => d.isDirectory(), () => false))) throw new Error(`--out: 폴더가 없습니다: ${dirname(resolve(values.out))}`);

  const files = await Promise.all(positionals.map(async (p) => ({ path: basename(p), text: await readFile(resolve(p), 'utf8') })));
  const steps = planR2rml(readR2rml(files), { base: values.base, only: values.only ?? [] });
  if (!steps.length) throw new Error('실행할 TriplesMap이 없습니다.');
  if (values.plan) {
    for (const s of steps) console.log(`-- ${s.map}\n${s.sql};\n`);
    return 0;
  }

  const conn = await resolveConnection(values.db);
  let session;
  try {
    session = await openReadOnly(conn, { timeouts: timeout ? { statement: timeout } : {} });
  } catch (e) {
    throw new Error(scrub(`${describe(conn)}에 접속하지 못했습니다: ${e instanceof Error ? e.message : String(e)}. \`axioth db test\`로 연결을 확인하세요.`, conn.password));
  }
  // 파일로 낼 때는 옆에 쓰다가 끝까지 성공하면 이름을 바꾼다: 중간에 멈춘 결과가 온전한 것처럼 남지 않는다.
  const target = values.out ? resolve(values.out) : null;
  const partial = target ? target + '.part' : null;
  const toScreen = async (text: string) => { if (!process.stdout.write(text)) await once(process.stdout, 'drain'); };
  try {
    const counts = partial ? await writeOut(partial, (write) => runPlan(session, steps, write)) : await runPlan(session, steps, toScreen);
    if (target && partial) await rename(partial, target);
    for (const c of counts) console.error(`${c.map}: ${c.rows.toLocaleString('en')}행 → 쿼드 ${c.quads.toLocaleString('en')}개`);
    for (const w of skippedWarnings(counts)) console.error(`주의: ${w}`);
    console.error(`쿼드 ${counts.reduce((n, c) => n + c.quads, 0).toLocaleString('en')}개. 기준 시각 ${session.asOf}${target ? `\n→ ${target}` : ''}`);
    return 0;
  } catch (e) {
    if (partial) await rm(partial, { force: true });
    if (e instanceof Error && 'writing' in e && e.writing) throw new Error(`--out: ${e.message}`);
    if (e instanceof Error && 'code' in e && e.code === '57014') throw new Error(`시간 제한(${session.timeouts.statement}초)을 넘어 멈췄습니다. --timeout으로 늘리거나 --only로 나눠 실행하세요.`);
    throw new Error(scrub(e instanceof Error ? e.message : String(e), conn.password));
  } finally {
    await session.close();
  }
}
