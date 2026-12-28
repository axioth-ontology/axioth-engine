// axioth query: 지금 쓰는 적재본에 읽기 전용 SPARQL을 실행한다. 이 컴퓨터의 파일만 읽고 네트워크를 쓰지 않는다.
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkQuery } from '@axioth/core/sparql-read';
import { filesOf, graphsOf, readCurrent, readManifest, storeDir } from '../loads.mjs';
import { projectRoot } from '../project.mjs';
import { kindOf, openStore } from '../store/graph-store.mjs';

export const HELP = `axioth query <파일.rq> [옵션]
axioth query -e '<SPARQL>' [옵션]

  지금 쓰는 적재본에 읽기 전용 SPARQL(SELECT, ASK, CONSTRUCT, DESCRIBE)을 실행한다.
  질의는 그 적재본의 원본 사실, 모델 사실, 추론으로 얻은 사실을 한 그래프처럼 본다.

  -e <SPARQL>          파일 대신 질의를 바로 적는다
  --load <id>          지금 쓰는 것 말고 이 적재본에 묻는다
  --scope <범위>       all(기본): 원본과 추론으로 얻은 사실을 함께 본다. asserted: 추론으로 얻은 사실을 빼고 본다
  --json               SELECT와 ASK의 결과를 SPARQL JSON 결과 형식으로 낸다

바꾸는 질의(INSERT, DELETE, LOAD, DROP …)와 바깥을 읽는 질의(SERVICE, FROM)는 실행하지 않는다.
내장 저장소는 메모리에만 있어, 실행할 때마다 적재본 파일을 다시 읽어 들인다. 디스크 저장소(axioth store)로 만든 적재본은 그러지 않는다.`;

const REASON = {
  empty: '질의가 비어 있습니다.', tooLong: '질의가 너무 깁니다(10만 자까지).', update: '자료를 바꾸는 질의는 실행하지 않습니다(INSERT, DELETE, LOAD, CLEAR, DROP, CREATE, ADD, MOVE, COPY, WITH).',
  external: 'SERVICE와 FROM은 쓸 수 없습니다. 질의는 이 적재본만 읽습니다.', notQuery: 'SELECT, ASK, CONSTRUCT, DESCRIBE로 시작하는 질의가 아닙니다.', notSelect: '이 꼴의 질의는 받지 않습니다.',
};
const FORMS = ['SELECT', 'ASK', 'CONSTRUCT', 'DESCRIBE'];

const cell = (t: { type: string, value: string } | undefined) => (!t ? '' : t.type === 'uri' ? `<${t.value}>` : t.type === 'bnode' ? `_:${t.value}` : t.value.replace(/\s+/g, ' '));

export default async function query(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    e: { type: 'string', short: 'e' }, load: { type: 'string' }, scope: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  if ((values.e === undefined) === (positionals.length !== 1)) throw new Error('질의 파일 하나를 적거나 -e로 질의를 적으세요. axioth query --help');
  const scope = values.scope ?? 'all';
  if (!['all', 'asserted'].includes(scope)) throw new Error('--scope는 all이나 asserted입니다.');
  const sparql = values.e ?? await readFile(resolve(positionals[0]), 'utf8').catch((e) => { throw e.code === 'ENOENT' ? new Error(`질의 파일이 없습니다: ${resolve(positionals[0])}`) : e; });
  const refused = checkQuery(sparql, { forms: FORMS, maxLength: 100_000 });
  if (refused) throw new Error(REASON[refused]);

  const dir = await storeDir(await projectRoot());
  const id = values.load ?? (await readCurrent(dir))?.id;
  if (!id) throw new Error('적재본이 없습니다. `axioth load`로 만드세요.');
  const manifest = await readManifest(dir, id);
  const store = await openStore(kindOf(manifest));
  try {
    await store.put(id, filesOf(dir, id, manifest));
    let result;
    // asserted: 원본과 모델 그래프만 기본 데이터셋으로 삼는다.
    try { result = await store.query(id, sparql, scope === 'asserted' ? { graphs: graphsOf(manifest).asserted } : {}); } catch (e) { throw new Error(`질의를 실행하지 못했습니다: ${String(e instanceof Error ? e.message : e).split('\n')[0]}`); }
    if (result.form === 'ASK') console.log(values.json ? JSON.stringify({ head: {}, boolean: result.value }) : String(result.value));
    else if (result.form === 'SELECT') {
      if (values.json) console.log(JSON.stringify({ head: { vars: result.variables }, results: { bindings: result.rows } }, null, 2));
      else {
        console.log(result.variables.map((v) => '?' + v).join('\t'));
        for (const row of result.rows) console.log(result.variables.map((v) => cell(row[v])).join('\t'));
      }
    } else process.stdout.write(result.ntriples);
    console.error(`적재본 ${id}, 기준 시각 ${manifest.asOf}${result.form === 'SELECT' ? `. ${result.rows.length.toLocaleString('en')}행` : ''}${manifest.limitRows ? '. 표본 적재본입니다' : ''}${manifest.inference?.derived ? (scope === 'asserted' ? '. 추론으로 얻은 사실은 빼고 봤습니다' : `. 추론으로 얻은 사실 ${manifest.inference.derived.toLocaleString('en')}개를 함께 봤습니다`) : ''}${manifest.inference?.capped ? '. 추론이 일부만 된 적재본입니다' : ''}`);
    return 0;
  } finally {
    await store.close();
  }
}
