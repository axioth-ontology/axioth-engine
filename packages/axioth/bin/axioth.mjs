#!/usr/bin/env node
// axioth cq: 질문 파일, 질의, 온톨로지를 읽어 질문 보드를 만든다. 읽은 내용은 이 컴퓨터 밖으로 나가지 않는다.
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze } from '../src/cq/analyze.mjs';
import { readFile } from 'node:fs/promises';
import { boardHtml } from '../src/cq/board.mjs';
import { compare } from '../src/cq/compare.mjs';
import { loadProject, readConfig } from '../src/cq/load.mjs';
import { markdownReport, textReport } from '../src/cq/report.mjs';

const HELP = `axioth cq [options]

  --config <file>      설정 파일(JSON). 아래 옵션을 파일에 적어 둘 수 있다.
  --questions <file>   질문 파일(JSON 배열)
  --queries <dir>      질의(.rq) 폴더. 기본: 질문 파일이 있는 폴더
  --ontology <file>    온톨로지(Turtle). 여러 번 쓸 수 있다
  --shapes <file>      제약(SHACL, Turtle). 여러 번 쓸 수 있다
  --data <file>        데이터(R2RML 매핑, 예시 데이터. Turtle). 여러 번 쓸 수 있다
  --out <file>         질문 보드(HTML)를 이 파일로 쓴다
  --md                 마크다운으로 출력
  --json               JSON으로 출력
  --lang <ko|en>       출력 언어. 기본 ko
  --title <text>       보드 제목
  --compare <file>     지난번에 --json으로 저장한 결과와 견준다
  --strict             주의(warn)가 있어도 실패로 끝낸다

오류가 있거나, --compare에서 답할 수 있던 질문이 답할 수 없게 되면 종료 코드 1로 끝난다.`;

async function cq(argv) {
  const { values } = parseArgs({ args: argv, options: {
    config: { type: 'string' }, questions: { type: 'string' }, queries: { type: 'string' },
    ontology: { type: 'string', multiple: true }, shapes: { type: 'string', multiple: true }, data: { type: 'string', multiple: true },
    out: { type: 'string' }, md: { type: 'boolean' }, json: { type: 'boolean' }, lang: { type: 'string' }, title: { type: 'string' },
    compare: { type: 'string' }, strict: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  const config = values.config ? await readConfig(resolve(values.config)) : { root: process.cwd() };
  for (const k of ['questions', 'queries', 'ontology', 'shapes', 'data', 'title', 'lang']) if (values[k] !== undefined) config[k] = values[k];
  const lang = config.lang === 'en' ? 'en' : 'ko';

  const project = await loadProject(config);
  const result = { generatedAt: new Date().toISOString().slice(0, 10), ...analyze(project) };
  const changes = values.compare ? compare(JSON.parse(await readFile(resolve(values.compare), 'utf8')), result) : undefined;
  if (values.out) {
    await writeFile(resolve(values.out), await boardHtml(result, { title: config.title, lang, queries: project.queries, areas: config.areas, changes }));
    console.error(`→ ${resolve(values.out)}`);
  }
  console.log(values.json ? JSON.stringify(changes ? { ...result, changes } : result, null, 2) : values.md ? markdownReport(result, lang, changes) : textReport(result, lang, changes));
  return result.summary.errors || (values.strict && result.summary.warnings) || changes?.questions.regressed.length ? 1 : 0;
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'cq') process.exitCode = await cq(rest);
  else { console.log(HELP); process.exitCode = command && command !== '--help' && command !== '-h' ? 1 : 0; }
} catch (e) {
  console.error(`axioth: ${e.message}`);
  process.exitCode = 1;
}
