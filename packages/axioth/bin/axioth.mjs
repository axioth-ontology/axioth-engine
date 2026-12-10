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
import { PUBLIC_ENDPOINT, namesToMatch, publicMatches } from '../src/cq/public-terms.mjs';
import { documentReport, markdownReport, textReport } from '../src/cq/report.mjs';

const HELP = `axioth cq [options]

  --config <file>      설정 파일(JSON). 아래 옵션을 파일에 적어 둘 수 있다.
  --questions <file>   질문 파일. JSON 배열, 또는 한 줄에 질문 하나인 글(.txt, .md).
                       없으면 질의 파일마다 첫 주석 줄을 질문으로 읽는다
  --queries <dir>      질의(.rq) 폴더. 기본: 질문 파일이 있는 폴더
  --ontology <file>    온톨로지(Turtle 또는 RDF/XML). 여러 번 쓸 수 있다
  --shapes <file>      제약(SHACL, Turtle). 여러 번 쓸 수 있다
  --data <file>        데이터(R2RML 매핑, 예시 데이터. Turtle). 여러 번 쓸 수 있다
  --out <file>         질문 보드(HTML)를 이 파일로 쓴다
  --md                 마크다운으로 출력 (요약, 만들 개념, 닿지 않는 용어. PR 설명에 붙이기 좋다)
  --doc                질문 목록까지 담은 마크다운 문서로 출력 (손으로 쓰던 질문 표를 대신한다)
  --json               JSON으로 출력
  --lang <ko|en>       출력 언어. 기본 ko
  --title <text>       보드 제목
  --compare <file>     지난번에 --json으로 저장한 결과와 견준다
  --suggest <file>     어떤 질문도 닿지 않는 용어마다 질문을 하나씩 제안해 이 파일(JSON)에 쓴다.
                       질문 파일과 같은 꼴이다. 쓸 것은 질문 파일로 옮기고, 버릴 용어는 설정의 ignore에 적는다
  --public             내 용어와 같은 이름의 공개 온톨로지 용어를 Axioth에 묻는다.
                       용어의 이름, 영어 라벨, 종류만 보낸다. 이 옵션이 없으면 네트워크를 쓰지 않는다
  --strict             주의(warn)가 있어도 실패로 끝낸다

오류가 있거나, --compare에서 답할 수 있던 질문이 답할 수 없게 되면 종료 코드 1로 끝난다.`;

// 설정에 적어 둔 범위 문서의 글: 목적, 범위, 쓰는 사람.
const scopeOf = (config) => ({ purpose: config.purpose, scope: config.scope, users: config.users });

async function cq(argv) {
  const { values } = parseArgs({ args: argv, options: {
    config: { type: 'string' }, questions: { type: 'string' }, queries: { type: 'string' },
    ontology: { type: 'string', multiple: true }, shapes: { type: 'string', multiple: true }, data: { type: 'string', multiple: true },
    out: { type: 'string' }, md: { type: 'boolean' }, doc: { type: 'boolean' }, json: { type: 'boolean' }, lang: { type: 'string' }, title: { type: 'string' },
    compare: { type: 'string' }, suggest: { type: 'string' }, public: { type: 'boolean' }, strict: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  const config = values.config ? await readConfig(resolve(values.config)) : { root: process.cwd() };
  for (const k of ['questions', 'queries', 'ontology', 'shapes', 'data', 'title', 'lang']) if (values[k] !== undefined) config[k] = values[k];
  const lang = config.lang === 'en' ? 'en' : 'ko';

  const project = await loadProject(config);
  const result = { generatedAt: new Date().toISOString().slice(0, 10), ...analyze({ ...project, ignore: config.ignore || [], lang }) };
  const changes = values.compare ? compare(JSON.parse(await readFile(resolve(values.compare), 'utf8')), result) : undefined;
  let found;
  if (values.public || config.public) {
    const endpoint = config.publicEndpoint || PUBLIC_ENDPOINT;
    console.error(`용어 이름 ${namesToMatch(result).length}개를 ${new URL(endpoint).host}에 보냅니다 (이름, 영어 라벨, 종류).`);
    found = await publicMatches(result, { endpoint });
  }
  if (values.suggest) {
    await writeFile(resolve(values.suggest), JSON.stringify(result.suggestions, null, 2) + '\n');
    console.error(`제안 질문 ${result.suggestions.length}개 → ${resolve(values.suggest)}`);
  }
  if (values.out) {
    await writeFile(resolve(values.out), await boardHtml(result, { title: config.title, lang, scope: scopeOf(config), queries: project.queries, areas: config.areas, changes, publicMatches: found }));
    console.error(`→ ${resolve(values.out)}`);
  }
  console.log(values.json ? JSON.stringify({ ...result, ...(changes && { changes }), ...(found && { publicMatches: found }) }, null, 2) : values.doc ? documentReport(result, lang, { title: config.title, changes, found, scope: scopeOf(config) }) : values.md ? markdownReport(result, lang, changes, found) : textReport(result, lang, changes, found));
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
