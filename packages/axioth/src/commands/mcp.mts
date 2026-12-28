// axioth mcp: 에이전트(Claude Code, Claude Desktop, Cursor …)가 띄워 쓰는 MCP 서버. 표준 입출력으로 말한다.
// 이 컴퓨터의 모델, 매핑, DB 구조, 로컬 그래프를 읽는 도구를 준다. 쓰는 도구는 없다. 어떤 LLM도 부르지 않는다.
import { stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { version } from '../cli.mjs';
import { storeDir } from '../loads.mjs';
import { createMcp, serveStdio } from '../mcp/protocol.mjs';
import { rowsSwitch, setRowsSwitch } from '../cq-record.mjs';
import { localToken, tokenPath } from '../mcp/token.mjs';
import { INSTRUCTIONS, PROJECT_SWITCH_NOTE, ROWS, ROWS_WARNING, STRUCTURE_NOTE, createTools, mcpSettings, unknownMasks } from '../mcp/tools.mjs';
import { projectRoot, readSettings } from '../project.mjs';
import { graphHost } from '../serve/graph-host.mjs';

export const HELP = `axioth mcp [옵션]
axioth mcp token [--rotate]
axioth mcp rows on | off | status

  MCP 서버를 표준 입출력으로 띄운다. 사람이 직접 실행하는 명령이 아니라, 에이전트(Claude Code, Claude Desktop, Cursor …)에
  등록해 두면 에이전트가 띄운다. 프로젝트 폴더에서 실행되어야 한다(등록할 때 폴더를 정한다).

  에이전트가 읽을 수 있는 것: 프로젝트 상태, 모델(클래스, 속성, 클래스별 객체 수), R2RML 매핑, DB의 구조, 적재본 목록,
  역량 질문과 그 판정, 지표 정의와 버전. 지표 계산과 근거는 행 값을 켜야 한다. 모두 읽기다. 적재하거나 지우거나 올리는 도구는 없다.

  --project <폴더>       프로젝트 폴더. 기본은 실행된 폴더(와 그 윗폴더 가운데 .axioth가 있는 곳).
                         띄우는 폴더를 정할 수 없는 에이전트(Claude Desktop)에서는 이것으로 준다
  --allow-rows           행 값을 돌려주는 도구를 이 실행 동안 켠다: axioth_query(SPARQL), axioth_get_entity, axioth_explain, axioth_db_sample,
                         그리고 판정에 든 답의 값. 기본은 꺼져 있다. 켜면 그 값이 에이전트가 쓰는 AI 서비스로 전달된다
  --query-timeout <초>   질의 하나의 시간 제한. 기본 10

  axioth mcp rows on     이 프로젝트에서 행 값을 내주도록 켜 둔다(다시 끌 때까지). off로 끈다. status로 본다.
                         사람이 터미널에서 실행한다. 스위치는 프로젝트 폴더 밖(자료 폴더)에 적힌다: 프로젝트 폴더의 파일은
                         에이전트가 고칠 수 있으므로, 프로젝트 설정의 mcp.allowRows는 읽지 않는다

  행 값이 꺼져 있으면 axioth_run_cqs는 사람이 axioth cq run으로 마지막에 실행한 것과 같은 질문일 때만 실행한다
  (질의를 고칠 수 있으면 통과·실패와 건수만으로도 값을 읽어 낼 수 있다).

  프로젝트 설정(.axioth/project.json)의 mcp로 정하는 것:
    "mcp": { "maxRows": ${ROWS.default}, "mask": ["email", "customer.phone"] }
  maxRows: 한 번에 돌려줄 행의 상한(기본 ${ROWS.default}). mask: 표본 행에서 가릴 열(열 이름, 또는 테이블.열).

  axioth mcp token       axioth serve의 /mcp(HTTP)를 여는 로컬 토큰을 보인다. 없으면 만든다. --rotate는 새로 만든다

무슨 도구가 몇 행을 돌려줬는지는 이 컴퓨터의 감사 기록(자료 폴더의 mcp-audit.jsonl)에 남는다. 값은 남기지 않는다.
MCP 서버는 어떤 LLM도 부르지 않고 API 키를 갖지 않는다.`;

export default async function mcp(argv: string[]) {
  if (argv[0] === 'token') {
    const { values } = parseArgs({ args: argv.slice(1), options: { rotate: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) { console.log(HELP); return 0; }
    const t = await localToken({ rotate: values.rotate });
    // 토큰만 표준 출력에(명령 치환으로 쓰기 좋게), 설명은 표준 오류에.
    console.log(t.token);
    console.error(`${t.created ? '새 토큰을 만들었습니다' : '저장된 토큰입니다'}: ${t.file} (이 사용자만 읽을 수 있습니다). axioth serve의 /mcp에 Authorization: Bearer로 보냅니다.`);
    if (values.rotate) console.error('옛 토큰은 지금부터 통하지 않습니다(떠 있는 axioth serve에서도). 에이전트에 등록해 둔 토큰을 새것으로 바꾸세요.');
    if (t.tightened) console.error('주의: 토큰 파일이 다른 사용자도 읽을 수 있게 열려 있어 권한을 되돌렸습니다(0600). 그동안 읽혔을 수 있으면 --rotate로 바꾸세요.');
    return 0;
  }
  if (argv[0] === 'rows') {
    const root = await projectRoot(), dir = await storeDir(root);
    const want = argv[1];
    if (!['on', 'off', 'status'].includes(want) || argv.length > 2) throw new Error('쓰는 법: axioth mcp rows on | off | status');
    if (want !== 'status') await setRowsSwitch(dir, want === 'on');
    const on = await rowsSwitch(dir);
    console.log(`${on ? '행 값: 켜짐' : '행 값: 꺼짐'}\n프로젝트: ${root} (이 폴더의 스위치만 봅니다. 다른 폴더의 프로젝트는 그 폴더에서 실행하세요)`);
    if (want === 'on') console.log(`주의: ${ROWS_WARNING}\n끄려면 axioth mcp rows off. 떠 있는 서버에도 바로 적용됩니다.`);
    else console.log('이 스위치와 상관없이, axioth mcp --allow-rows나 axioth serve --mcp-allow-rows로 띄운 서버는 떠 있는 동안 계속 값을 내줍니다. 그 서버를 내려야 꺼집니다.');
    return 0;
  }
  const { values } = parseArgs({ args: argv, options: { project: { type: 'string' }, 'allow-rows': { type: 'boolean' }, 'query-timeout': { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) { console.log(HELP); return 0; }
  const queryTimeout = values['query-timeout'] === undefined ? 10 : Number(values['query-timeout']);
  if (!(queryTimeout >= 1 && queryTimeout <= 600)) throw new Error('--query-timeout은 1에서 600 사이의 초입니다.');
  const root = await projectRoot(values.project);
  if (values.project && !(await stat(root).then((x) => x.isDirectory(), () => false))) throw new Error(`프로젝트 폴더가 없습니다: ${values.project}`);
  const dir = await storeDir(root);
  // 설정이 틀렸으면 띄우기 전에 말한다.
  const project = await readSettings(root);
  const now = mcpSettings(project.mcp, { allowRows: values['allow-rows'] === true || await rowsSwitch(dir) });
  const graph = graphHost(dir, { timeoutSeconds: queryTimeout });
  const { tools, call } = createTools({ root, dir, graph, version: await version(), transport: 'stdio', allowRows: values['allow-rows'] });
  // 표준 출력은 규격의 메시지만 쓴다. 사람에게 하는 말은 표준 오류로.
  console.error(`axioth mcp: ${root} (도구 ${tools.length}개, 모두 읽기)`);
  console.error(now.allowRows ? `주의: ${ROWS_WARNING} 한 번에 ${now.maxRows}행까지, 가릴 열 ${now.mask.length}개.` : '행 값을 돌려주는 도구는 꺼져 있습니다. 켜려면 터미널에서 axioth mcp rows on.');
  console.error(STRUCTURE_NOTE);
  if (now.ignoredProjectSwitch) console.error(`주의: ${PROJECT_SWITCH_NOTE}`);
  // 가릴 열의 이름이 DB에 있는지는 뒤에서 본다(붙는 에이전트를 기다리게 하지 않는다).
  if (now.allowRows && now.mask.length) unknownMasks({ db: project.db, mask: now.mask }).then((m) => {
    if (m.unknown.length) console.error(`주의: 가리라고 한 열 가운데 DB에 없는 이름이 있습니다. 이 이름으로는 아무것도 가려지지 않습니다: ${m.unknown.join(', ')}`);
    else if (!m.checked) console.error('주의: 가릴 열의 이름이 DB에 있는지 확인하지 못했습니다(DB에 붙지 못했거나 연결이 정해지지 않았습니다).');
  }, () => {});
  try {
    await serveStdio(createMcp({ name: 'axioth', title: 'Axioth local graph', version: await version(), instructions: INSTRUCTIONS, tools, call }));
  } finally {
    await graph.close();
  }
  return 0;
}

export { tokenPath };
