// axioth serve: 이 컴퓨터의 브라우저가 로컬 그래프와 내 DB의 구조를 읽을 수 있게 127.0.0.1에 문을 연다.
// 허락받은 출처의 페이지만, 터미널에서 승인한 범위만, 읽기만 한다. Axioth의 서버는 이 문에 닿지 않는다.
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { version } from '../cli.mjs';
import { storeDir } from '../loads.mjs';
import { findRoot, readSettings } from '../project.mjs';
import { MAX_BODY, createApp } from '../serve/app.mjs';
import { graphHost } from '../serve/graph-host.mjs';
import { DEFAULT_ORIGINS, DEFAULT_PORT, PAIRING, PORT_TRIES, TOKEN_HOURS, checkBind, checkOrigin, gatekeeper } from '../serve/security.mjs';

export const HELP = `axioth serve [옵션]

  이 컴퓨터(127.0.0.1)에 읽기 전용 API를 연다. Workspace와 Studio의 페이지가 브라우저에서 직접 불러, 지금 쓰는 적재본에 질의하고 내 DB의 구조를 읽는다.
  페이지가 연결을 청하면 여기 터미널에 출처와 코드와 범위가 뜬다. 페이지의 코드와 같은지 보고 y를 눌러야 그 출처에 ${TOKEN_HOURS}시간짜리 토큰이 나간다.

  --port <번호>          열 포트. 기본 ${DEFAULT_PORT}(쓰이고 있으면 다음 번호로 ${PORT_TRIES}개까지 옮긴다). 직접 주면 그 포트만 쓴다
  --allow-origin <출처>  연결을 청할 수 있는 출처를 더한다. 여러 번 쓸 수 있다. 기본: ${DEFAULT_ORIGINS.join(', ')}
                         개발 중인 페이지는 그 주소를 그대로 적는다(예: http://127.0.0.1:3178). *는 쓸 수 없다
  --query-timeout <초>   질의 하나의 시간 제한. 기본 10. 넘기면 그래프 일꾼을 끝내고 다시 띄운다
  --quiet                요청 기록을 내지 않는다

범위: graph:read(질의, 적재본 목록, 모델 요약, 사실의 근거), db:schema(테이블과 열), db:sample(표본 행).
브라우저는 읽기만 한다. 적재하고 지우는 일은 이 터미널의 명령(axioth load, loads)으로만 한다.
다른 컴퓨터에서 붙을 수 있게 열지 않는다(0.0.0.0은 받지 않는다).`;

const listen = (server, port) => new Promise((resolve, reject) => {
  const fail = (e) => { server.off('listening', ok); reject(e); };
  const ok = () => { server.off('error', fail); resolve(server.address().port); };
  server.once('error', fail);
  server.once('listening', ok);
  server.listen({ port, host: '127.0.0.1', exclusive: true });
});

/**
 * 서버를 띄운다. 명령과 테스트가 함께 쓴다.
 * @param {{ root: string, port?: number, origins?: string[], approve: Function, queryTimeout?: number, log?: Function }} options
 * @returns {Promise<{ port: number, origins: string[], close: () => Promise<void> }>}
 */
export async function startServer({ root, port, origins = [], approve, queryTimeout = 10, log = () => {} }) {
  const settings = await readSettings(root);
  const dir = await storeDir(root);
  const gate = gatekeeper({ origins: [...DEFAULT_ORIGINS, ...origins], approve });
  const graph = graphHost(dir, { timeoutSeconds: queryTimeout });
  let handle = null;
  const server = createServer(async (req, res) => {
    try {
      // 본문은 정한 크기까지만 읽는다.
      const chunks = [];
      let size = 0;
      // 넘치면 더는 담지 않고 흘려보낸 뒤 413으로 답한다(중간에 끊으면 보내는 쪽은 이유를 모른다).
      for await (const chunk of req) { size += chunk.length; if (size <= MAX_BODY) chunks.push(chunk); }
      if (size > MAX_BODY) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end('{"error":"too_large"}'); return; }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const request = new Request(`http://${req.headers.host ?? '127.0.0.1'}${req.url}`, { method: req.method, headers, ...(size ? { body: Buffer.concat(chunks) } : {}) });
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
  let bound = null;
  if (port !== undefined) bound = await listen(server, port).catch((e) => { throw e.code === 'EADDRINUSE' ? new Error(`포트 ${port}는 쓰이고 있습니다. 다른 포트를 주거나 --port 없이 실행하세요.`) : e; });
  else {
    for (let p = DEFAULT_PORT; p < DEFAULT_PORT + PORT_TRIES && bound === null; p++) bound = await listen(server, p).catch((e) => { if (e.code === 'EADDRINUSE') return null; throw e; });
    if (bound === null) throw new Error(`포트 ${DEFAULT_PORT}~${DEFAULT_PORT + PORT_TRIES - 1}이 모두 쓰이고 있습니다.`);
  }
  handle = createApp({ port: bound, version: await version(), gate, graph, dir, project: basename(root), db: settings.db, log });
  // 요청이 없어도, 포인터가 바뀌면 새 적재본을 미리 넣어 둔다.
  const timer = setInterval(() => graph.refresh(), 2000);
  timer.unref();
  graph.refresh();
  return {
    port: bound, origins: gate.origins,
    async close() { clearInterval(timer); await new Promise((r) => { server.close(r); server.closeAllConnections(); }); await graph.close(); },
  };
}

export default async function serve(argv) {
  const { values } = parseArgs({ args: argv, options: {
    port: { type: 'string' }, host: { type: 'string' }, 'allow-origin': { type: 'string', multiple: true }, 'query-timeout': { type: 'string' }, quiet: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  checkBind(values.host);
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) throw new Error('--port는 1024에서 65535 사이의 수입니다.');
  const queryTimeout = values['query-timeout'] === undefined ? 10 : Number(values['query-timeout']);
  if (!(queryTimeout >= 1 && queryTimeout <= 600)) throw new Error('--query-timeout은 1에서 600 사이의 초입니다.');
  const origins = (values['allow-origin'] ?? []).map(checkOrigin);
  const root = await findRoot();

  // 승인은 이 터미널에서, 한 번에 하나씩 묻는다. 입력이 닫혀 있으면(터미널이 아니면) 아무것도 승인하지 않는다.
  const input = createInterface({ input: process.stdin });
  let closedInput = false;
  input.on('close', () => { closedInput = true; });
  let asking = Promise.resolve();
  const approve = (request) => (asking = asking.then(() => new Promise((resolve) => {
    if (closedInput) return resolve(false);
    console.log(`\n연결 요청: ${request.origin}\n  코드   ${request.code}   (페이지에 보이는 코드와 같은지 보세요)\n  범위   ${request.scopes.join(', ')}\n  ${TOKEN_HOURS}시간 동안 이 출처의 페이지가 위 범위를 읽을 수 있습니다. 허락할까요? [y/N] `);
    const timer = setTimeout(() => { input.off('line', onLine); console.log('  답이 없어 거절했습니다.'); resolve(false); }, PAIRING.seconds * 1000);
    const onLine = (line) => { clearTimeout(timer); const yes = /^y(es)?$/i.test(line.trim()); console.log(yes ? '  허락했습니다.' : '  거절했습니다.'); resolve(yes); };
    input.once('line', onLine);
    input.once('close', () => { clearTimeout(timer); resolve(false); });
  })));

  const server = await startServer({ root, port, origins, approve, queryTimeout, log: values.quiet ? () => {} : (line) => console.log(line) });
  console.log(`axioth serve: http://127.0.0.1:${server.port} (이 컴퓨터에서만 닿습니다)`);
  console.log(`프로젝트   ${root}`);
  console.log(`허용 출처  ${server.origins.join(', ')}`);
  console.log('끝내려면 Ctrl+C. 페이지가 연결을 청하면 여기에 묻습니다.');
  await new Promise((resolve) => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  input.close();
  await server.close();
  return 0;
}
