interface McpServer {
  name: string;
  title?: string;
  version: string;
  instructions: string;
  tools: { name: string, title?: string, description: string, inputSchema: object, annotations?: object }[];
  call(name: string, args: object): Promise<{ content: object[], structuredContent?: object, isError?: boolean }>;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

// MCP(Model Context Protocol)의 서버 쪽: JSON-RPC 메시지 하나를 받아 답 하나를 만든다. 전송(stdio, HTTP)은 이 함수를 부르기만 한다.
// 다루는 것은 도구뿐이다: initialize, ping, tools/list, tools/call. 자원, 프롬프트, 표본 추출(sampling)은 없다.
// 공식 SDK를 실행에 쓰지 않고 직접 썼다(이유는 docs/adr/0030). 대신 테스트가 공식 SDK의 클라이언트로 이 서버와 왕복한다.

/** 말할 수 있는 규격 버전. 클라이언트가 청한 것이 여기 있으면 그것으로, 없으면 가장 새것으로 답한다. */
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
/** 한 묶음에 받는 메시지의 수. */
export const MAX_BATCH = 20;

const error = (id: unknown, code: number, message: string, data?: unknown) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });

/**
 * @param {{ name: string, title?: string, version: string, instructions: string,
 *   tools: { name: string, title?: string, description: string, inputSchema: object, annotations?: object }[],
 *   call: (name: string, args: object) => Promise<{ content: object[], structuredContent?: object, isError?: boolean }> }} server
 * @returns {(message: unknown) => Promise<object | object[] | null>} 답. 알림에는 답이 없다(null)
 */
export function createMcp({ name, title, version, instructions, tools, call }: McpServer) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  async function one(message: unknown) {
    if (!record(message) || message.jsonrpc !== '2.0') return error(null, -32600, 'Invalid Request');
    const { id, method } = message;
    const params = record(message.params) ? message.params : undefined;
    const notification = id === undefined;
    if (typeof method !== 'string') return notification ? null : (('result' in message || 'error' in message) ? null : error(id, -32600, 'Invalid Request'));
    // 알림(initialized, cancelled …)에는 답하지 않는다.
    if (notification) return null;
    if (method === 'initialize') {
      const asked = params?.protocolVersion;
      return { jsonrpc: '2.0', id, result: {
        protocolVersion: typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name, ...(title ? { title } : {}), version },
        instructions,
      } };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: tools.map(({ name: n, title: t, description, inputSchema, annotations }) => ({ name: n, ...(t ? { title: t } : {}), description, inputSchema, ...(annotations ? { annotations } : {}) })) } };
    if (method === 'tools/call') {
      if (!params || typeof params.name !== 'string' || !byName.has(params.name)) return error(id, -32602, `Unknown tool: ${String(params?.name).slice(0, 100)}`);
      const args = params.arguments ?? {};
      if (typeof args !== 'object' || Array.isArray(args)) return error(id, -32602, 'Tool arguments must be an object');
      try {
        return { jsonrpc: '2.0', id, result: await call(params.name, args) };
      } catch {
        // 도구가 스스로 다루지 못한 일. 무엇이었는지는 밖으로 내지 않는다(자료의 값이 섞일 수 있다).
        return error(id, -32603, 'Internal error');
      }
    }
    return error(id, -32601, `Method not found: ${method.slice(0, 100)}`);
  }
  return async function handle(message: unknown) {
    if (Array.isArray(message)) {
      if (!message.length) return error(null, -32600, 'Invalid Request');
      if (message.length > MAX_BATCH) return error(null, -32600, `Too many messages in one batch (at most ${MAX_BATCH})`);
      // 묶음도 차례로 한다: 한 요청이 도구 여러 개를 한꺼번에 돌리지 못한다.
      const answers = [];
      for (const m of message) { const a = await one(m); if (a) answers.push(a); }
      return answers.length ? answers : null;
    }
    return one(message);
  };
}

/**
 * 표준 입출력 전송: 한 줄에 JSON 메시지 하나. 표준 출력에는 규격의 메시지만 쓴다(그 밖의 글은 표준 오류로).
 * @param {ReturnType<typeof createMcp>} handle @param {{ input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream }} [streams]
 * @returns {Promise<void>} 입력이 닫히면 끝난다
 */
export function serveStdio(handle: ReturnType<typeof createMcp>, { input = process.stdin, output = process.stdout }: { input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream } = {}) {
  return new Promise<void>((resolve) => {
    let pending = '', busy = Promise.resolve();
    const write = (answer: unknown) => { if (answer) output.write(JSON.stringify(answer) + '\n'); };
    const line = (text: string) => {
      if (!text.trim()) return;
      // 차례대로 답한다: 도구 하나가 그래프를 잡고 있는 동안 다음 것이 끼어들지 않고, 답의 차례가 온 차례와 같다.
      busy = busy.then(() => {
        let message: unknown;
        try { message = JSON.parse(text); } catch { return error(null, -32700, 'Parse error'); }
        return handle(message);
      }).then(write, () => {});
    };
    input.setEncoding?.('utf8');
    input.on('data', (chunk) => {
      pending += chunk;
      for (let at = pending.indexOf('\n'); at >= 0; at = pending.indexOf('\n')) { line(pending.slice(0, at)); pending = pending.slice(at + 1); }
    });
    input.on('end', () => { line(pending); busy.then(resolve); });
    input.on('close', () => busy.then(resolve));
  });
}
