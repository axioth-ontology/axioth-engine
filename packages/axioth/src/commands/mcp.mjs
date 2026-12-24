// axioth mcp: 에이전트(Claude Code, Claude Desktop, Cursor …)가 띄워 쓰는 MCP 서버. 표준 입출력으로 말한다.
// 이 컴퓨터의 모델, 매핑, DB 구조, 로컬 그래프를 읽는 도구를 준다. 쓰는 도구는 없다. 어떤 LLM도 부르지 않는다.
import { stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { version } from '../cli.mjs';
import { storeDir } from '../loads.mjs';
import { createMcp, serveStdio } from '../mcp/protocol.mjs';
import { localToken, tokenPath } from '../mcp/token.mjs';
import { INSTRUCTIONS, ROWS, ROWS_WARNING, createTools, mcpSettings } from '../mcp/tools.mjs';
import { findRoot, readSettings } from '../project.mjs';
import { graphHost } from '../serve/graph-host.mjs';

export const HELP = `axioth mcp [옵션]
axioth mcp token [--rotate]

  MCP 서버를 표준 입출력으로 띄운다. 사람이 직접 실행하는 명령이 아니라, 에이전트(Claude Code, Claude Desktop, Cursor …)에
  등록해 두면 에이전트가 띄운다. 프로젝트 폴더에서 실행되어야 한다(등록할 때 폴더를 정한다).

  에이전트가 읽을 수 있는 것: 프로젝트 상태, 모델(클래스, 속성, 클래스별 객체 수), R2RML 매핑, DB의 구조, 적재본 목록,
  역량 질문과 그 판정. 모두 읽기다. 적재하거나 지우거나 올리는 도구는 없다.

  --project <폴더>       프로젝트 폴더. 기본은 실행된 폴더(와 그 윗폴더 가운데 .axioth가 있는 곳).
                         띄우는 폴더를 정할 수 없는 에이전트(Claude Desktop)에서는 이것으로 준다
  --allow-rows           행 값을 돌려주는 도구를 켠다: axioth_query(SPARQL), axioth_get_entity, axioth_explain, axioth_db_sample,
                         그리고 판정에 든 답의 값. 기본은 꺼져 있다. 켜면 그 값이 에이전트가 쓰는 AI 서비스로 전달된다
  --query-timeout <초>   질의 하나의 시간 제한. 기본 10

  프로젝트 설정(.axioth/project.json)의 mcp로도 정한다:
    "mcp": { "allowRows": true, "maxRows": ${ROWS.default}, "mask": ["email", "customer.phone"] }
  maxRows: 한 번에 돌려줄 행의 상한(기본 ${ROWS.default}). mask: 표본 행에서 가릴 열(열 이름, 또는 테이블.열).

  axioth mcp token       axioth serve의 /mcp(HTTP)를 여는 로컬 토큰을 보인다. 없으면 만든다. --rotate는 새로 만든다

무슨 도구가 몇 행을 돌려줬는지는 이 컴퓨터의 감사 기록(자료 폴더의 mcp-audit.jsonl)에 남는다. 값은 남기지 않는다.
이 프로그램은 어떤 LLM도 부르지 않고 API 키를 갖지 않는다.`;

export default async function mcp(argv) {
  if (argv[0] === 'token') {
    const { values } = parseArgs({ args: argv.slice(1), options: { rotate: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) { console.log(HELP); return 0; }
    const t = await localToken({ rotate: values.rotate });
    // 토큰만 표준 출력에(명령 치환으로 쓰기 좋게), 설명은 표준 오류에.
    console.log(t.token);
    console.error(`${t.created ? '새 토큰을 만들었습니다' : '저장된 토큰입니다'}: ${t.file} (이 사용자만 읽을 수 있습니다). axioth serve의 /mcp에 Authorization: Bearer로 보냅니다.`);
    return 0;
  }
  const { values } = parseArgs({ args: argv, options: { project: { type: 'string' }, 'allow-rows': { type: 'boolean' }, 'query-timeout': { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) { console.log(HELP); return 0; }
  const queryTimeout = values['query-timeout'] === undefined ? 10 : Number(values['query-timeout']);
  if (!(queryTimeout >= 1 && queryTimeout <= 600)) throw new Error('--query-timeout은 1에서 600 사이의 초입니다.');
  const root = await findRoot(values.project);
  if (values.project && !(await stat(root).then((x) => x.isDirectory(), () => false))) throw new Error(`프로젝트 폴더가 없습니다: ${values.project}`);
  const dir = await storeDir(root);
  // 설정이 틀렸으면 띄우기 전에 말한다.
  const now = mcpSettings((await readSettings(root)).mcp, { allowRows: values['allow-rows'] });
  const graph = graphHost(dir, { timeoutSeconds: queryTimeout });
  const { tools, call } = createTools({ root, dir, graph, version: await version(), transport: 'stdio', allowRows: values['allow-rows'] });
  // 표준 출력은 규격의 메시지만 쓴다. 사람에게 하는 말은 표준 오류로.
  console.error(`axioth mcp: ${root} (도구 ${tools.length}개, 모두 읽기)`);
  console.error(now.allowRows ? `주의: ${ROWS_WARNING} 한 번에 ${now.maxRows}행까지, 가릴 열 ${now.mask.length}개.` : '행 값을 돌려주는 도구는 꺼져 있습니다. 켜려면 axioth mcp --allow-rows.');
  try {
    await serveStdio(createMcp({ name: 'axioth', title: 'Axioth local graph', version: await version(), instructions: INSTRUCTIONS, tools, call }));
  } finally {
    await graph.close();
  }
  return 0;
}

export { tokenPath };
