import type { Driver } from '../serve/llm/driver.mjs';
import type { Desktop, GateEvent } from '../serve/security.mjs';
import type { LlmOptions } from '../serve/llm/runner.mjs';
// axioth serve: 이 컴퓨터의 브라우저가 로컬 그래프와 내 DB의 구조를 읽을 수 있게 127.0.0.1에 문을 연다.
// 허락받은 출처의 페이지만, 터미널에서 승인한 범위만 쓴다. Axioth의 서버는 이 문에 닿지 않는다.
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { version } from '../cli.mjs';
import { storeDir } from '../loads.mjs';
import { projectRoot, readSettings } from '../project.mjs';
import { MAX_BODY, createApp } from '../serve/app.mjs';
import { graphHost } from '../serve/graph-host.mjs';
import { createMcp } from '../mcp/protocol.mjs';
import { rowsSwitch } from '../cq-record.mjs';
import { localToken, tokenWatcher } from '../mcp/token.mjs';
import { INSTRUCTIONS, PROJECT_SWITCH_NOTE, ROWS_WARNING, STRUCTURE_NOTE, createTools, mcpSettings, unknownMasks } from '../mcp/tools.mjs';
import { renewed } from '../serve/llm/chatgpt-auth.mjs';
import { localOrigin } from '../serve/llm/drivers/chatgpt.mjs';
import { builtinDrivers, type BuiltinOptions } from '../serve/llm/drivers/index.mjs';
import { killAllRunning } from '../serve/llm/process.mjs';
import { LLM_LIMITS, createLlm } from '../serve/llm/runner.mjs';
import { readLlmSettings } from '../serve/llm/settings.mjs';
import { createMemories } from '../serve/remember.mjs';
import { REMEMBER_DAYS } from '@axioth/core/pairing';
import { DEFAULT_ORIGINS, DEFAULT_PORT, PAIRING, PORT_TRIES, SCOPES, TOKEN_HOURS, checkBind, checkOrigin, gatekeeper } from '../serve/security.mjs';

const SCOPE_TEXT: Record<string, string> = { 'metrics:write': '로컬 지표 버전 확정과 소비처 등록', 'graph:read': '그래프 읽기(질의, 모델, 적재본 목록, 지표와 검증값)', 'db:schema': 'DB의 구조(테이블과 열)', 'db:sample': 'DB의 표본 행(행의 값이 페이지로 갑니다)',
  'llm:run': '내 AI에 요청 보내기(이 페이지가 보낸 글이 내 AI로 가고, 내 계정의 사용량을 씁니다)' };

export const HELP = `axioth serve [옵션]

  이 컴퓨터(127.0.0.1)에 로컬 API를 연다. Workspace와 Studio의 페이지가 브라우저에서 직접 불러, 지금 쓰는 적재본에 질의하고 내 DB의 구조를 읽는다.
  페이지가 연결을 청하면 여기 터미널에 출처와 범위와 일회용 코드가 뜬다. 그 코드를 페이지에 입력해야 그 출처에 ${TOKEN_HOURS}시간짜리 토큰이 나간다.
  코드는 이 터미널에만 보이고 ${PAIRING.seconds}초 동안, ${PAIRING.attempts}번까지만 통한다. 내가 연 페이지가 아니면 입력하지 않으면 된다.
  페이지에서 "이 브라우저 기억"을 고르면 AI 연결(llm:run)만 ${REMEMBER_DAYS}일 동안 코드 없이 다시 연결된다. 보고 끊는 명령은 axioth llm browsers다.

  --port <번호>          열 포트. 기본 ${DEFAULT_PORT}(쓰이고 있으면 다음 번호로 ${PORT_TRIES}개까지 옮기고 경고한다). 직접 주면 그 포트만 쓴다
  --allow-origin <출처>  연결을 청할 수 있는 출처를 더한다. 여러 번 쓸 수 있다. 기본: ${DEFAULT_ORIGINS.join(', ')}
                         개발 중인 페이지는 그 주소를 그대로 적는다(예: http://127.0.0.1:3178). *는 쓸 수 없다
                         이 컴퓨터의 주소를 허용하면 그 포트를 잡는 아무 프로그램이나 연결을 청할 수 있다. 그 포트에서 내 개발 서버가 돌 때만 켠다
  --query-timeout <초>   질의 하나의 시간 제한. 기본 10. 넘기면 그래프 일꾼을 끝내고 다시 띄운다
  --mcp-allow-rows       /mcp(에이전트용)에서 행 값을 돌려주는 도구를 이 실행 동안 켠다. 기본은 꺼져 있다(axioth mcp --help).
                         계속 켜 두려면 axioth mcp rows on
  --quiet                요청 기록을 내지 않는다
  --llm                  LLM 실행을 켠다. 켜지 않으면 /v1/llm 주소가 없다(404). 짝지은 페이지가 보낸 글 하나를 내 AI로 실행해 JSON 하나를 돌려준다
                         내 AI: 이 컴퓨터에 깔고 로그인해 둔 Codex와 Claude Code, ChatGPT 로그인(axioth llm login chatgpt), 넣어 둔 API 키(axioth llm key set), 로컬 모델(Ollama). 무엇이 준비됐는지는 axioth llm으로 본다
  --llm-hourly <수>      한 시간에 실행할 수 있는 횟수. 기본 ${LLM_LIMITS.perHour.default}, 최대 ${LLM_LIMITS.perHour.max}. 한 번에 하나만 실행한다
  --llm-chatgpt-origin <출처>
                         이 컴퓨터에서 띄운 화면 하나에 ChatGPT 로그인(내 요금제)도 쓰게 한다. 예: http://localhost:3000. 여러 번 쓸 수 있다
                         Workspace를 이 컴퓨터에서 개발할 때 쓴다. 적은 출처는 --allow-origin으로도 더한 것이 된다. 약관 때문에 Axioth의 화면에만 켠다
  --llm-echo             가짜 드라이버 echo를 더한다(AI를 부르지 않고 스키마에 맞는 고정 답을 준다. 연결을 시험할 때만)

범위: graph:read(질의, 적재본 목록, 모델 요약, 사실의 근거), db:schema(테이블과 열), db:sample(표본 행), metrics:write(지표 버전 확정과 소비처 등록).
지표 변경은 metrics:write 승인이 필요하다. 적재하고 지우는 일은 이 터미널의 명령(axioth load, loads)으로만 한다.
--llm을 주면 범위 llm:run이 더해진다. 읽는 범위와 따로 승인하고, 그래프와 DB에는 닿지 않는다. 페이지가 정하는 것은 드라이버와 모델의 이름, 글, 스키마뿐이다.
DB는 프로젝트 설정(.axioth/project.json의 db)에 연결 이름을 적어 두었을 때만 연다. 적지 않았으면 db 범위의 연결 요청도 받지 않는다.
다른 컴퓨터에서 붙을 수 있게 열지 않는다(0.0.0.0은 받지 않는다). 페이지는 http://127.0.0.1:<포트>로만 부른다(localhost는 받지 않는다).`;

const listen = (server: import('node:http').Server, port: number, host = '127.0.0.1') => new Promise<number>((resolve, reject) => {
  const fail = (e: Error) => { server.off('listening', ok); reject(e); };
  const ok = () => {
    server.off('error', fail);
    const address = server.address();
    if (!address || typeof address === 'string') return reject(new Error('Missing TCP address'));
    resolve(address.port);
  };
  server.once('error', fail);
  server.once('listening', ok);
  server.listen({ port, host, exclusive: true });
});

export type ServerEvent = GateEvent;

export interface ServerOptions {
  root: string;
  port?: number;
  origins?: string[];
  notify?: (event: ServerEvent) => void;
  queryTimeout?: number;
  log?: (line: string) => void;
  mcpAllowRows?: boolean;
  now?: () => number;
  llm?: false | (Pick<BuiltinOptions, 'echo' | 'endpoints' | 'commands' | 'codex' | 'chatgpt'> & {
    perHour?: number;
    chatgptOrigins?: string[];
    drivers?: Driver[];
    now?: () => number;
    approveLogin?: LlmOptions['approve'];
  });
  desktop?: Desktop & { origin: string };
}

export interface DesktopServer {
  port: number;
  sessions(): number;
  close(): Promise<void>;
}
export interface ProjectServer {
  port: number;
  moved: boolean;
  origins: string[];
  db: string | null;
  llm: boolean;
  tools: { id: string; file: string | null }[];
  mcp: { tokenFile: string; allowRows: boolean; maxRows: number; mask: string[]; ignoredProjectSwitch: boolean };
  remembered(): Promise<number>;
  pending(): number;
  close(): Promise<void>;
}

/**
 * 서버를 띄운다. 명령과 테스트가 함께 쓴다.
 *   notify: 짝짓기에서 터미널에 알릴 일(코드가 여기로만 나온다).
 *   now: 코드, 토큰, 기억의 기한을 재는 시계(시험용).
 *   mcpAllowRows: /mcp의 행 값 도구를 명령줄에서 켰는가.
 *   llm: LLM 실행. 주지 않으면 꺼져 있다. chatgptOrigins: ChatGPT 로그인도 쓰게 할, 이 컴퓨터에서 띄운 화면의 출처(연결을 청할 수 있는 출처에도 더해진다). drivers(목록에 더할 드라이버), endpoints(드라이버가 부를 주소), commands(드라이버가 실행할 파일), codex와 chatgpt(그 드라이버의 선택), now는 시험용이다.
 *   tools: LLM 실행이 쓸 이 컴퓨터의 도구와 그 실행 파일의 절대 경로(찾지 못했으면 null). 시작할 때 정한 것이다.
 *   moved: 기본 포트가 쓰이고 있어 다른 포트로 옮겼는가. pending: 지금 떠 있는 연결 코드의 수.
 */
export function startServer(options: ServerOptions & { desktop: NonNullable<ServerOptions['desktop']> }): Promise<DesktopServer>;
export function startServer(options: ServerOptions & { desktop?: undefined }): Promise<ProjectServer>;
export async function startServer({ desktop, root, port, origins = [], notify, queryTimeout = 10, log = () => {}, llm: llmOptions = false, mcpAllowRows, now = Date.now }: ServerOptions): Promise<DesktopServer | ProjectServer> {
  const settings: Awaited<ReturnType<typeof readSettings>> = desktop ? {} : await readSettings(root);
  const dir = desktop ? root : await storeDir(root);
  // 주소가 정해지기 전에 허용 출처의 꼴부터 본다.
  const pages = (llmOptions ? llmOptions.chatgptOrigins ?? [] : []).map(checkOrigin);
  const allowed = desktop ? [checkOrigin(desktop.origin)] : [...DEFAULT_ORIGINS, ...origins, ...pages].map(checkOrigin);
  const graph = desktop ? null : graphHost(dir, { timeoutSeconds: queryTimeout });
  let handle: ReturnType<typeof createApp> | null = null;
  const server = createServer(async (req, res) => {
    // 페이지가 답을 받기 전에 연결을 끊으면 꺼진다. 오래 걸리는 일(LLM 실행)이 이것을 보고 그만둔다.
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableEnded) gone.abort(); });
    try {
      // 본문은 정한 크기까지만 읽는다.
      const max = req.url === '/load-helper' && req.headers.origin === 'http://127.0.0.1:' + bound ? 4 * 1024 * 1024 : MAX_BODY;
      const chunks = [];
      let size = 0;
      // 넘치면 더는 담지 않고 흘려보낸 뒤 413으로 답한다(중간에 끊으면 보내는 쪽은 이유를 모른다).
      for await (const chunk of req) { size += chunk.length; if (size <= max) chunks.push(chunk); }
      if (size > max) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end('{"error":"too_large"}'); return; }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const request = new Request(`http://${req.headers.host ?? '127.0.0.1'}${req.url}`, { method: req.method, headers, signal: gone.signal, ...(size ? { body: Buffer.concat(chunks) } : {}) });
      if (!handle) throw new Error();
      const response = await handle(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      // 요청 줄이 깨졌거나(주소로 읽을 수 없는 Host 등) 처리 중에 뜻밖의 일이 났다. 무엇이었는지 밖으로 내지 않는다.
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":"bad_request"}');
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  let bound: number | null = null;
  if (desktop?.vault) {
    // Only the dedicated container entry point supplies a vault. Host and
    // browser origin checks use the published port.
    if (llmOptions || port === undefined) throw Error('docker');
    await listen(server, 17894, '0.0.0.0');
    bound = port;
  } else if (desktop) {
    for (let i = 0; i < 20 && !bound; i++) {
      bound = await listen(server, 17881 + ((18 + i) % 20)).catch(e => { if (e.code !== 'EADDRINUSE') throw e; return null; });
    }
    if (!bound) throw new Error('17881~17900 포트를 사용할 수 없습니다.');
  } else if (port !== undefined) bound = await listen(server, port).catch((e) => { throw e.code === 'EADDRINUSE' ? new Error(`포트 ${port}는 쓰이고 있습니다. 다른 포트를 주거나 --port 없이 실행하세요.`) : e; });
  else {
    for (let p = DEFAULT_PORT; p < DEFAULT_PORT + PORT_TRIES && bound === null; p++) bound = await listen(server, p).catch((e) => { if (e.code === 'EADDRINUSE') return null; throw e; });
    if (bound === null) throw new Error(`포트 ${DEFAULT_PORT}~${DEFAULT_PORT + PORT_TRIES - 1}이 모두 쓰이고 있습니다.`);
  }
  // 문지기는 주소가 정해진 뒤에 만든다: 짝짓기의 증명이 이 주소에 묶인다.
  const db = typeof settings.db === 'string' && settings.db ? settings.db : null;
  // LLM 실행은 켰을 때만 만든다.
  const drivers = llmOptions ? [...builtinDrivers({ echo: Boolean(llmOptions.echo), endpoints: llmOptions.endpoints, commands: llmOptions.commands, codex: llmOptions.codex, chatgpt: { onLoose: log, ...llmOptions.chatgpt, pages }, root }), ...(llmOptions.drivers ?? [])] : [];
  const llm = llmOptions ? createLlm({
    root, approve: llmOptions.approveLogin,
    drivers: desktop ? drivers.filter(d => ['codex', 'claude-code'].includes(d.id)) : drivers,
    perHour: llmOptions.perHour, preferred: async () => (await readLlmSettings()).default, log, ...(llmOptions.now ? { now: llmOptions.now } : {}),
  }) : null;
  // 열리지 않을 것은 내주지 않는다: DB를 열지 않는 프로젝트에서는 db 범위를, LLM 실행을 켜지 않았으면 llm:run을 청해도 거절한다(터미널에 허락해 달라고 띄우지 않는다).
  // 기억된 브라우저는 LLM 실행을 켰을 때만 본다. 기억을 끊으면 그 연결이 돌리던 실행도 멈춘다.
  const memories = llm ? createMemories({ now, onNotice: log }) : null;
  const gate = gatekeeper({ desktop, origins: allowed, port: bound, notify, now, memories, onEnd: (session) => { session.localLoad?.close(); llm?.cancel(session, {}); llm?.stopLogin(session); }, scopes: desktop ? (llm ? ['llm:run'] : []) : SCOPES.filter((s) => (db || !s.startsWith('db:')) && (llm || s !== 'llm:run')) });
  if (desktop) {
    handle = createApp({ desktop, port: bound, version: await version(), gate, dir, root, llm });
    const check = setInterval(() => gate.checkMemories().catch(() => {}), 2000);
    check.unref();
    return {
      port: bound, sessions: () => gate.counts().sessions,
      async close() {
        clearInterval(check);
        await gate.closeLoads();
        server.closeAllConnections();
        await Promise.all([llm?.close(), new Promise(resolve => server.close(resolve))]);
      },
    };
  }
  // /mcp: 에이전트의 길. 같은 그래프 일꾼을 쓴다. 로컬 토큰은 설정 폴더에 있고, 없으면 만든다.
  if (!graph) throw new Error();
  const mcpNow = mcpSettings(settings.mcp, { allowRows: mcpAllowRows === true || await rowsSwitch(dir) });
  const token = await localToken();
  if (token.tightened) log(`주의: 토큰 파일 ${token.file}이 다른 사용자도 읽을 수 있게 열려 있어 권한을 되돌렸습니다(0600). 그동안 읽혔을 수 있으면 axioth mcp token --rotate로 바꾸세요.`);
  const tools = createTools({ root, dir, graph, version: await version(), transport: 'http', allowRows: mcpAllowRows });
  // 토큰은 요청마다 파일에서 확인한다: axioth mcp token --rotate로 바꾸면 떠 있는 서버에서도 옛 토큰이 바로 죽는다.
  const mcp = { token: tokenWatcher({ onTightened: (file: string) => log(`주의: 토큰 파일 ${file}의 권한이 넓혀져 있어 되돌렸습니다(0600).`) }), handle: createMcp({ name: 'axioth', title: 'Axioth local graph', version: await version(), instructions: INSTRUCTIONS, tools: tools.tools, call: tools.call }) };
  handle = createApp({ port: bound, version: await version(), gate, graph, dir, root, project: basename(root), db: db ?? undefined, llm: llm ?? undefined, mcp, log });
  // 요청이 없어도, 포인터가 바뀌면 새 적재본을 미리 넣어 둔다.
  // 같은 박자로, 시간이 지난 연결 코드도 치운다(요청이 없어도 터미널에 지났다고 알린다).
  const timer = setInterval(() => { graph.refresh(); gate.counts(); gate.checkMemories().catch(() => {}); }, 2000);
  timer.unref();
  graph.refresh();
  return {
    mcp: { tokenFile: token.file, allowRows: mcpNow.allowRows, maxRows: mcpNow.maxRows, mask: mcpNow.mask, ignoredProjectSwitch: mcpNow.ignoredProjectSwitch },
    port: bound, moved: port === undefined && bound !== DEFAULT_PORT, origins: gate.origins, db, llm: Boolean(llm),
    tools: drivers.filter((d) => d.file !== undefined).map((d) => ({ id: d.id, file: d.file ?? null })), remembered: async () => (memories ? (await memories.list()).length : 0), pending: () => gate.counts().pending,
    // 도는 LLM 실행을 먼저 끊는다(자식 프로세스를 남기지 않는다).
    async close() { clearInterval(timer); await gate.closeLoads(); await llm?.close(); await new Promise((r) => { server.close(r); server.closeAllConnections(); }); await graph.close(); },
  };
}

export default async function serve(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    port: { type: 'string' }, host: { type: 'string' }, 'mcp-allow-rows': { type: 'boolean' }, 'allow-origin': { type: 'string', multiple: true }, 'query-timeout': { type: 'string' }, quiet: { type: 'boolean' },
    llm: { type: 'boolean' }, 'llm-hourly': { type: 'string' }, 'llm-echo': { type: 'boolean' }, 'llm-chatgpt-origin': { type: 'string', multiple: true }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  checkBind(values.host);
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) throw new Error('--port는 1024에서 65535 사이의 수입니다.');
  const queryTimeout = values['query-timeout'] === undefined ? 10 : Number(values['query-timeout']);
  if (!(queryTimeout >= 1 && queryTimeout <= 600)) throw new Error('--query-timeout은 1에서 600 사이의 초입니다.');
  const perHour = values['llm-hourly'] === undefined ? LLM_LIMITS.perHour.default : Number(values['llm-hourly']);
  if (!(Number.isInteger(perHour) && perHour >= 1 && perHour <= LLM_LIMITS.perHour.max)) throw new Error(`--llm-hourly는 1에서 ${LLM_LIMITS.perHour.max} 사이의 수입니다.`);
  if (!values.llm && (values['llm-hourly'] !== undefined || values['llm-echo'] || values['llm-chatgpt-origin'])) throw new Error('--llm-hourly, --llm-echo, --llm-chatgpt-origin은 --llm과 함께 씁니다.');
  const origins = (values['allow-origin'] ?? []).map(checkOrigin), chatgptOrigins = (values['llm-chatgpt-origin'] ?? []).map(checkOrigin);
  for (const o of chatgptOrigins) if (!localOrigin(o)) throw new Error(`--llm-chatgpt-origin은 이 컴퓨터에서 띄운 화면만 받습니다(http://localhost:<포트>, http://127.0.0.1:<포트>): ${o}`);
  const root = await projectRoot();

  // 짝짓기에서 사람에게 알릴 일. 코드는 여기, 이 터미널에만 나온다.
  const notify = (e: ServerEvent) => {
    if (e.type === 'code') {
      console.log(`\n연결 요청: ${e.origin}`);
      for (const scope of e.scopes) console.log(`  범위   ${scope}  ${SCOPE_TEXT[scope] ?? ''}`);
      console.log(`  코드   ${e.code}`);
      console.log(`  내가 연 페이지가 청한 것이면 이 코드를 페이지에 입력하세요. ${TOKEN_HOURS}시간 동안 이 출처의 페이지가 위 범위를 ${e.scopes.some((scope) => scope === 'llm:run' || scope === 'metrics:write') ? '씁니다' : '읽습니다'}.`);
      if (e.remember) console.log(`  기억   이 브라우저를 ${REMEMBER_DAYS}일 동안 기억해 달라고 합니다. 그동안 코드 없이 다시 연결해 내 AI를 씁니다(llm:run만). 끊으려면 axioth llm browsers`);
      else if (e.remember === false) console.log('  기억   이 브라우저를 기억해 달라고 했지만, 안전하게 저장할 수 없어 기억하지 않습니다.');
      console.log(`  ${e.seconds}초 동안, ${PAIRING.attempts}번까지만 통합니다. 청한 적이 없으면 아무것도 하지 마세요.${e.waiting > 1 ? ` (떠 있는 연결 요청 ${e.waiting}개. 코드는 요청마다 다릅니다)` : ''}\n`);
    } else if (e.type === 'paired') console.log(`연결됨: ${e.origin} (${e.scopes.join(', ')}). ${e.expiresAt}까지.${e.remembered ? ` 이 브라우저를 ${REMEMBER_DAYS}일 동안 기억합니다(이름 ${e.remembered}).` : ''}`);
    else if (e.type === 'reconnected') console.log(`다시 연결됨: ${e.origin} (${e.scopes.join(', ')}). 기억된 브라우저 ${e.name} (${e.label}). 끊으려면 axioth llm browsers forget ${e.name}`);
    else if (e.type === 'forgotten') console.log(`연결을 끊었습니다: ${e.origin}. 기억된 브라우저 ${e.name}을 더는 기억하지 않습니다.`);
    else if (e.type === 'locked') console.log(`연결 요청을 버렸습니다: ${e.origin}의 요청에 틀린 코드가 ${PAIRING.attempts}번 왔습니다.`);
    else if (e.type === 'expired') console.log(`연결 요청의 시간이 지났습니다: ${e.origin}`);
  };
  // 코드가 떠 있는 동안에는 요청 기록을 내지 않는다(기록이 코드를 화면 밖으로 밀어내지 않게). 몇 줄을 걸렀는지는 뒤에 알린다.
  let server: ProjectServer | null = null, held = 0;
  const log = values.quiet ? () => {} : (line: string) => {
    if (server?.pending()) { held++; return; }
    if (held) { console.log(`(연결 코드가 떠 있는 동안의 요청 기록 ${held}줄은 내지 않았습니다)`); held = 0; }
    console.log(line);
  };

  server = await startServer({ root, port, origins, notify, queryTimeout, log, mcpAllowRows: values['mcp-allow-rows'], llm: values.llm ? { perHour, chatgptOrigins, echo: Boolean(values['llm-echo']) } : false });
  console.log(`axioth serve: http://127.0.0.1:${server.port} (이 컴퓨터에서만 닿습니다)`);
  if (server.moved) {
    console.log(`\n경고: 기본 포트 ${DEFAULT_PORT}을 다른 프로그램이 쓰고 있어 ${server.port}로 옮겼습니다.`);
    console.log(`  페이지는 기본 포트부터 찾으므로, 지금 ${DEFAULT_PORT}에 있는 프로그램이 먼저 답합니다. 그것이 내가 띄운 다른 axioth serve가 아니라면 무엇인지 확인하세요.`);
    console.log(`  이 서버에 붙으려면 페이지에 주소 http://127.0.0.1:${server.port} 를 직접 적어야 합니다. ${DEFAULT_PORT}의 프로그램은 이 터미널의 코드를 받아도 연결을 얻지 못합니다.\n`);
  }
  console.log(`프로젝트   ${root}`);
  console.log(`허용 출처  ${server.origins.join(', ')}`);
  console.log(`DB         ${server.db ? `연결 "${server.db}" (프로젝트 설정)` : '열지 않음 (프로젝트 설정에 db가 없습니다)'}`);
  console.log(`MCP        http://127.0.0.1:${server.port}/mcp (에이전트용. 토큰 파일 ${server.mcp.tokenFile}, 보려면 axioth mcp token)`);
  console.log(`           ${STRUCTURE_NOTE}`);
  if (server.mcp.ignoredProjectSwitch) console.log(`주의: ${PROJECT_SWITCH_NOTE}`);
  if (server.mcp.allowRows) {
    console.log(`주의: ${ROWS_WARNING} 한 번에 ${server.mcp.maxRows}행까지.`);
    const masks = await unknownMasks({ db: server.db ?? undefined, mask: server.mcp.mask });
    if (masks.unknown.length) console.log(`주의: 가리라고 한 열 가운데 DB에 없는 이름이 있습니다. 이 이름으로는 아무것도 가려지지 않습니다: ${masks.unknown.join(', ')}`);
    else if (!masks.checked && server.mcp.mask.length) console.log('주의: 가릴 열의 이름이 DB에 있는지 확인하지 못했습니다(DB에 붙지 못했거나 연결이 정해지지 않았습니다).');
  }
  console.log(`LLM 실행   ${server.llm ? `켜짐 (한 번에 하나, 한 시간에 ${perHour}번까지${values['llm-echo'] ? ', 가짜 드라이버 echo 포함' : ''}). 짝지은 페이지가 보낸 글을 내 AI로 실행합니다. 준비된 AI는 axioth llm으로 봅니다` : '꺼짐 (--llm으로 켭니다)'}`);
  const remembered = await server.remembered();
  if (remembered) console.log(`  기억된 브라우저 ${remembered}개가 코드 없이 다시 연결할 수 있습니다. 보고 끊으려면 axioth llm browsers`);
  if (chatgptOrigins.length) console.log(`  chatgpt      ${chatgptOrigins.join(', ')}도 내 ChatGPT 요금제를 쓸 수 있습니다. 그 포트를 잡은 프로그램이 Axioth의 화면일 때만 켜 두세요`);
  const barred = server.llm ? server.origins.filter((o) => localOrigin(o) && !chatgptOrigins.includes(o)) : [];
  if (barred.length) console.log(`  chatgpt      ${barred.join(', ')}에서는 쓸 수 없습니다. Axioth의 화면이면 --llm-chatgpt-origin ${barred[0]}로 켭니다`);
  for (const tool of server.tools) console.log(`  ${tool.id.padEnd(12)} ${tool.file ?? '찾지 못함 (프로젝트 폴더 안과 node_modules/.bin은 보지 않습니다)'}`);
  console.log('끝내려면 Ctrl+C. 페이지가 연결을 청하면 여기에 코드가 뜹니다.');
  // 첫 신호(Ctrl+C, 끝내라는 요청, 터미널을 닫음)에는 차례로 닫는다. 기다리는 동안 신호가 또 오면 도는 AI를 바로 끝내고 나간다(ChatGPT 로그인을 갱신하는 중이면 저장까지만 기다린다: 그 사이에 끝나면 로그인을 잃는다).
  // 신호를 받는 것은 다 닫을 때까지 떼지 않는다: 떼면 두 번째 신호가 이 프로그램만 끝내고 띄운 것을 남긴다.
  await new Promise((resolve) => {
    let asked = false;
    for (const [name, number] of Object.entries({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 })) process.on(name, () => {
      if (asked) { killAllRunning(); renewed().then(() => process.exit(128 + number)); return; }
      asked = true;
      resolve(undefined);
    });
  });
  await server.close();
  return 0;
}
