// axioth loads: 적재본 목록, 지금 쓸 적재본 고르기, 되돌리기, 지우기. 모두 포인터와 파일만 다루고 데이터베이스에는 접속하지 않는다.
import { type LoadManifest, listLoads, readCurrent, removeLoad, rollback, setCurrent, storeDir } from '../loads.mjs';
import { projectRoot } from '../project.mjs';

export const HELP = `axioth loads <명령>

  axioth loads list [--json]   적재본 목록. *가 지금 쓰는 것
  axioth loads use <id>        지금 쓰는 적재본을 이것으로 바꾼다 (추론이 일부만 된 적재본은 --allow-partial을 줘야 한다)
  axioth loads rollback        바로 전에 쓰던 적재본으로 되돌린다
  axioth loads rm <id>         적재본을 지운다(지금 쓰는 것은 지우지 않는다)

적재본은 바뀌지 않는다. 바꾸고 되돌리는 것은 "지금 쓰는 것"을 가리키는 포인터 하나다.`;

const line = (m: LoadManifest) => `사실 ${m.triples.distinct.toLocaleString('en')}개${m.inference?.derived ? ` + 추론 ${m.inference.derived.toLocaleString('en')}개` : ''}, 기준 시각 ${m.asOf}`;

export default async function loads(argv: string[]) {
  const [command = 'list', ...rest] = argv;
  if (command === '--help' || command === '-h' || rest.includes('--help')) { console.log(HELP); return 0; }
  const dir = await storeDir(await projectRoot());
  if (command === 'list' || command === 'ls') {
    const all = await listLoads(dir), now = await readCurrent(dir);
    if (rest.includes('--json')) { console.log(JSON.stringify({ current: now?.id ?? null, previous: now?.previous ?? null, loads: all }, null, 2)); return 0; }
    if (!all.length) console.log('적재본이 없습니다. `axioth load`로 만드세요.');
    for (const m of all.reverse()) console.log(`${m.id === now?.id ? '*' : ' '} ${m.id}  ${line(m)}${m.limitRows ? `  표본(${m.limitRows}행)` : ''}${m.inference?.capped ? '  추론 일부' : ''}${m.dataFrom ? `  원본: ${m.dataFrom}` : ''}${m.warnings.length ? `  주의 ${m.warnings.length}건` : ''}`);
    return 0;
  }
  if (command === 'use') {
    const allowPartial = rest.includes('--allow-partial');
    const ids = rest.filter((a) => a !== '--allow-partial');
    if (ids.length !== 1) throw new Error('쓰는 법: axioth loads use <id> [--allow-partial]');
    const now = await setCurrent(dir, ids[0], { allowPartial });
    console.log(`지금 쓰는 적재본: ${now.id}${now.previous ? ` (이전: ${now.previous})` : ''}`);
    return 0;
  }
  if (command === 'rollback') {
    const now = await rollback(dir);
    const m = (await listLoads(dir)).find((x) => x.id === now.id);
    if (!m) throw new Error(`${now.id}가 없습니다.`);
    console.log(`되돌렸습니다. 지금 쓰는 적재본: ${now.id} (${line(m)})`);
    return 0;
  }
  if (command === 'rm' || command === 'remove') {
    if (rest.length !== 1) throw new Error('쓰는 법: axioth loads rm <id>');
    await removeLoad(dir, rest[0]);
    console.log(`적재본 ${rest[0]}를 지웠습니다.`);
    return 0;
  }
  throw new Error(`loads ${command}: 모르는 명령입니다. axioth loads --help`);
}
