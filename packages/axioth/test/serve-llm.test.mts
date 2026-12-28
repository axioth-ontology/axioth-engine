// axioth serve의 LLM 실행(/v1/llm)을 시험한다. 진짜 AI는 한 번도 부르지 않는다: 가짜 드라이버(echo), 이 파일이 띄운 가짜 HTTP 서버(Ollama와 제공자 API의 자리),
// 시험용 드라이버가 띄우는 node 프로세스(프로그램을 실행하는 드라이버의 자리)만 쓴다.
// 보는 것: 꺼진 상태(404), 범위(llm:run 없는 토큰 거부), 요청의 꼴(정해진 한 가지만), 한도(동시 1, 시간당 상한, 본문 크기), 취소와 시간 초과가 프로세스를 끝내는지,
// 키가 응답과 기록에 나오지 않는지, 글과 답이 기록에 남지 않는지.
import './helpers/guard.mjs';
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ServerEvent, type ServerOptions, startServer } from '../src/commands/serve.mjs';
import { localToken } from '../src/mcp/token.mjs';
import { MAX_BODY } from '../src/serve/app.mjs';
import { type Driver, LLM_ERRORS, LlmError, MODEL_NAME } from '../src/serve/llm/driver.mjs';
import { apiKeyDriver, PROVIDERS } from '../src/serve/llm/drivers/api-key.mjs';
import { builtinDrivers } from '../src/serve/llm/drivers/index.mjs';
import { ollamaUrl } from '../src/serve/llm/drivers/ollama.mjs';
import { PASSED_ENV, RUN_MARK, runCommand } from '../src/serve/llm/process.mjs';
import { LLM_LIMITS, createLlm } from '../src/serve/llm/runner.mjs';
import { SCHEMA_LIMITS, checkSchema, sample, validate, withoutConstraints } from '../src/serve/llm/schema.mjs';
import { readLlmSettings, saveKey } from '../src/serve/llm/settings.mjs';
import { SCOPES, gatekeeper } from '../src/serve/security.mjs';
import { sandbox } from './helpers/loads.mjs';
import { pagePair } from './helpers/pairing.mjs';

function portOf(server: import('node:http').Server) {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

export type CallOptions = { origin?: string, token?: string, body?: string | object | null, headers?: import('node:http').OutgoingHttpHeaders };
type Description = Awaited<ReturnType<ReturnType<typeof createLlm>['describe']>>;
export interface HttpResult<Path extends string = string> {
  status: number;
  text: string;
  json: Record<string, unknown> & (
    Path extends '/v1/llm' ? Description :
    Path extends '/mcp' ? { result: { tools: { name: string }[] } } :
    unknown
  );
}

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const DEV = 'http://127.0.0.1:3178', OTHER = 'http://127.0.0.1:3179';
// 이 파일의 시험은 설정 폴더를 제 것으로 쓴다(사용자의 llm.json을 읽지도 쓰지도 않는다).
const CONFIG = mkdtempSync(join(tmpdir(), 'axioth-llm-cfg-'));
process.env.AXIOTH_CONFIG_DIR = CONFIG;
process.on('exit', () => rmSync(CONFIG, { recursive: true, force: true }));
/** 넣어 둔 키와 설정을 지운다(앞의 시험이 남긴 것에 기대지 않게). */
const resetConfig = () => rmSync(join(CONFIG, 'llm.json'), { force: true });

/** 머리를 마음대로 줄 수 있는 HTTP 요청. abort()로 중간에 끊을 수 있다. */
function call<Path extends string>(port: number, method: string, path: Path, { origin, token, body, headers = {} }: CallOptions = {}) {
  let req: import('node:http').ClientRequest;
  const done = new Promise<HttpResult<Path> & { headers: import('node:http').IncomingHttpHeaders }>((resolve, reject) => {
    const text = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    req = httpRequest({ host: '127.0.0.1', port, method, path, headers: {
      host: `127.0.0.1:${port}`, ...(origin ? { origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(text !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {}), ...headers,
    } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode ?? assert.fail(), headers: res.headers, json, text: data }); });
    });
    req.on('error', reject);
    req.end(text ?? undefined);
  });
  return Object.assign(done, { abort: () => req.destroy() });
}

/** 서버 하나. events: 터미널에 알린 일. logs: 터미널에 낸 기록. */
async function server(t: TestContext, { llm, origins = [DEV, OTHER] }: { llm?: Exclude<ServerOptions['llm'], false>, origins?: string[] } = {}) {
  const { project } = sandbox(t);
  const events: ServerEvent[] = [], logs: string[] = [];
  const s = await startServer({ root: project, port: 0, origins, notify: (e) => events.push(e), log: (line: string) => logs.push(line), ...(llm === undefined ? {} : { llm: { commands: NO_CLI, ...llm } }) });
  t.after(() => s.close());
  return { ...s, events, logs };
}

/** 짝짓기를 끝까지 해 토큰을 받는다(페이지가 하는 일 그대로). */
async function pair(s: Awaited<ReturnType<typeof server>>, scopes: string[], origin = DEV) {
  return pagePair({ call, origin, port: s.port, scopes, codes: () => s.events.findLast((e): e is Extract<ServerEvent, { type: 'code' }> => e.type === 'code' && e.origin === origin)?.code });
}
const tokenFor = async (s: Awaited<ReturnType<typeof server>>, scopes = ['llm:run'], origin = DEV) => { const r = await pair(s, scopes, origin); assert.ok('token' in r && r.token, 'error' in r ? r.error.reason : undefined); return r.token; };

const SCHEMA = { type: 'object', properties: { title: { type: 'string' }, widgets: { type: 'array', items: { type: 'object', properties: { kind: { enum: ['table', 'chart'] }, sparql: { type: 'string' } }, required: ['kind', 'sparql'], additionalProperties: false } } }, required: ['title', 'widgets'], additionalProperties: false };
const ASK = { driver: 'echo', system: 'SYSTEM-PROMPT-TEXT', user: 'USER-QUESTION-TEXT', schema: SCHEMA };
/** 이 파일의 시험은 이 컴퓨터에 깔린 진짜 codex와 claude를 실행하지 않는다: 없는 경로를 준다(그 드라이버들의 시험은 serve-llm-cli.test.mjs). */
const NO_CLI = { codex: '/nonexistent/axioth-test/codex', 'claude-code': '/nonexistent/axioth-test/claude' };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (check: () => unknown, what: string) => { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); } assert.fail(`기다렸지만 되지 않았다: ${what}`); };

/**
 * 프로그램을 실행하는 드라이버의 자리(다음 PR의 Codex, Claude Code가 이렇게 생긴다). node를 고정한 인자로 띄운다.
 * hang: 끝나지 않는다(취소와 시간 초과를 본다). 아니면 받은 것(인자, 표준 입력, 작업 폴더, 환경 변수 이름)을 JSON으로 낸다.
 */
type SpawnRecord = { pid: number, dir: string };
function processDriver(id: string, { hang = false, seen = [] }: { hang?: boolean, seen?: SpawnRecord[] } = {}): Driver & { seen: SpawnRecord[] } {
  const script = hang
    // 끝내라는 신호(SIGTERM)를 무시해 본다: 그래도 SIGKILL로 끝나야 한다. 손자 프로세스도 하나 띄운다.
    ? `process.on('SIGTERM', () => {}); const g = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('fs').writeFileSync('grandchild.pid', String(g.pid)); setInterval(() => {}, 1000);`
    : `let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), stdin: s, cwd: process.cwd(), files: require('fs').readdirSync('.'), env: Object.keys(process.env).sort() })));`;
  return {
    id, label: id, kind: 'cli', seen,
    detect: async () => ({ installed: true, signedIn: true, models: ['m-1'], defaultModel: null }),
    async run({ model, system, user, signal }) {
      const r = await runCommand({ file: process.execPath, args: ['-e', script, '--', ...(model ? ['--model', model] : [])], input: `${system}\n${user}`, signal, onSpawn: (child, dir) => seen.push({ pid: child.pid ?? assert.fail(), dir }) });
      return { data: { report: JSON.parse(r.stdout) } };
    },
  };
}
const REPORT = { type: 'object', properties: { report: { type: 'object' } }, required: ['report'] };

test('schemas: only known keywords are accepted, answers are checked against them, and no check runs forever', () => {
  assert.equal(checkSchema(SCHEMA), null);
  for (const [bad, reason] of [[null, 'not_object'], [[], 'not_object'], ['{}', 'not_object'], [{ type: 'string' }, 'root_type'], [{ type: 'object', properties: [] }, 'properties'], [{ type: 'object', not: {} }, 'unsupported'],
    [{ type: 'object', patternProperties: {} }, 'unsupported'], [{ type: 'object', properties: { a: { type: 'text' } } }, 'type'], [{ type: 'object', properties: { a: { $ref: '#/$defs/none' } } }, 'ref'],
    [{ type: 'object', properties: { a: { $ref: 'https://example.com/s.json' } } }, 'ref'], [{ type: 'object', required: 'a' }, 'required'], [{ type: 'object', properties: { a: { enum: [] } } }, 'enum'],
    [{ type: 'object', properties: { a: { minLength: -1 } } }, 'minLength'], [{ type: 'object', properties: { a: { anyOf: [] } } }, 'anyOf'], [{ type: 'object', properties: { a: true } }, 'not_object'],
    [JSON.parse('{"type":"object","__proto__":{"x":1}}'), 'unsupported']]) assert.equal(checkSchema(bad)?.reason, reason, JSON.stringify(bad));
  // 크기와 깊이.
  let deep: object = { type: 'string' };
  for (let i = 0; i < SCHEMA_LIMITS.depth + 2; i++) deep = { type: 'array', items: deep };
  assert.equal(checkSchema({ type: 'object', properties: { a: deep } })?.reason, 'too_deep');
  assert.equal(checkSchema({ type: 'object', properties: Object.fromEntries(Array.from({ length: SCHEMA_LIMITS.nodes + 1 }, (_, i) => ['p' + i, { type: 'string' }])) })?.reason, 'too_large');
  // format과 pattern은 받되 검사하지 않는다: 페이지가 준 정규식을 돌리지 않는다.
  const loose = { type: 'object', properties: { a: { type: 'string', pattern: '(a+)+$', format: 'email' } } };
  assert.equal(checkSchema(loose), null);
  assert.equal(validate(loose, { a: 'a'.repeat(40) + '!' }), null);

  const ok = { title: 't', widgets: [{ kind: 'table', sparql: 'SELECT * WHERE { ?s ?p ?o }' }] };
  assert.equal(validate(SCHEMA, ok), null);
  for (const [value, path] of [[{ title: 't' }, '/widgets'], [{ ...ok, extra: 1 }, '/extra'], [{ title: 1, widgets: [] }, '/title'], [{ title: 't', widgets: [{ kind: 'map', sparql: '' }] }, '/widgets/0/kind'],
    [{ title: 't', widgets: [{ kind: 'table' }] }, '/widgets/0/sparql'], [{ title: 't', widgets: {} }, '/widgets'], [[], '/'], [null, '/']]) assert.equal(validate(SCHEMA, value), path, JSON.stringify(value));
  const rich = { type: 'object', $defs: { n: { type: ['integer', 'null'], minimum: 1, maximum: 3 } }, properties: { n: { $ref: '#/$defs/n' }, s: { type: 'string', minLength: 2, maxLength: 3 }, a: { type: 'array', minItems: 1, maxItems: 2, items: { anyOf: [{ const: 'x' }, { type: 'number', exclusiveMinimum: 0 }] } },
    o: { oneOf: [{ type: 'string' }, { type: 'string', maxLength: 1 }] }, all: { allOf: [{ type: 'object', required: ['p'] }, { type: 'object', properties: { p: { type: 'boolean' } } }] }, map: { type: 'object', additionalProperties: { type: 'integer' } } } };
  assert.equal(checkSchema(rich), null);
  assert.equal(validate(rich, { n: null, s: '한글', a: ['x', 0.5], o: 'ab', all: { p: true }, map: { k: 1 } }), null);
  for (const [value, path] of [[{ n: 4 }, '/n'], [{ n: 1.5 }, '/n'], [{ s: 'a' }, '/s'], [{ s: '네글자다' }, '/s'], [{ a: [] }, '/a'], [{ a: ['x', 'x', 'x'] }, '/a'], [{ a: [0] }, '/a/0'], [{ o: 'a' }, '/o'], [{ all: {} }, '/all/p'], [{ all: { p: 1 } }, '/all/p'], [{ map: { k: 'v' } }, '/map/k']])
    assert.equal(validate(rich, value), path, JSON.stringify(value));
  // 자기를 가리키며 값을 먹지 않는 스키마: 멈추고 틀렸다고 한다.
  const loop = { type: 'object', $defs: { a: { $ref: '#/$defs/b' }, b: { anyOf: [{ $ref: '#/$defs/a' }] } }, properties: { x: { $ref: '#/$defs/a' } } };
  assert.equal(checkSchema(loop), null);
  assert.equal(validate(loop, { x: 1 }), '/x');
  // 자기를 품는 스키마(나무)는 된다.
  const tree = { type: 'object', $defs: { node: { type: 'object', properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#/$defs/node' } } }, required: ['name', 'children'], additionalProperties: false } }, properties: { root: { $ref: '#/$defs/node' } }, required: ['root'] };
  assert.equal(validate(tree, { root: { name: 'a', children: [{ name: 'b', children: [] }] } }), null);
  assert.equal(validate(tree, { root: { name: 'a', children: [{ name: 'b' }] } }), '/root/children/0/children');

  // echo의 답: 언제나 같고, 스키마에 맞는다.
  for (const s of [SCHEMA, rich, tree]) { assert.equal(validate(s, JSON.parse(JSON.stringify(sample(s)))), null); assert.deepEqual(sample(s), sample(s)); }
  assert.deepEqual(JSON.parse(JSON.stringify(sample(SCHEMA))), { title: 'echo', widgets: [{ kind: 'table', sparql: 'echo' }] });
  assert.equal(Object.getPrototypeOf(sample({ type: 'object', properties: JSON.parse('{"__proto__":{"type":"string"}}') })), null);
  assert.throws(() => sample({ type: 'object', $defs: { a: { $ref: '#/$defs/a' } }, properties: { x: { $ref: '#/$defs/a' } } }));
  // 제약을 뺀 스키마: 구조와 이름은 그대로, 속성 이름이 낱말과 같아도 남는다.
  assert.deepEqual(withoutConstraints({ type: 'object', properties: { maxLength: { type: 'string', maxLength: 3, enum: ['minimum'] }, n: { type: 'integer', minimum: 1 }, a: { type: 'array', minItems: 1, items: { type: 'string', pattern: 'x', format: 'date' } } }, required: ['maxLength'] }),
    { type: 'object', properties: { maxLength: { type: 'string', enum: ['minimum'] }, n: { type: 'integer' }, a: { type: 'array', items: { type: 'string' } } }, required: ['maxLength'] });
  assert.ok(MODEL_NAME.test('anthropic/claude-haiku-5.5') && MODEL_NAME.test('llama3.2:3b'));
  for (const bad of ['', '-rf', '--model', 'a b', 'a;b', 'a$(b)', '../x y', 'a\nb', 'x'.repeat(129), '한글']) assert.equal(MODEL_NAME.test(bad), false, bad);
});

test('off by default: the /v1/llm addresses do not exist and the llm:run scope is not offered', async (t) => {
  const s = await server(t);
  assert.equal(s.llm, false);
  assert.deepEqual(SCOPES, ['graph:read', 'db:schema', 'db:sample', 'llm:run', 'metrics:write']);
  // llm:run을 청하면 거절한다. 터미널에 아무것도 뜨지 않는다.
  for (const scopes of [['llm:run'], ['graph:read', 'llm:run']]) {
    const asked = await call(s.port, 'POST', '/v1/pair', { origin: DEV, body: { scopes, client: 'c'.repeat(43) } });
    assert.deepEqual([asked.status, asked.json], [400, { error: 'scopes', allowed: ['graph:read', 'metrics:write'] }]);
  }
  assert.equal(s.events.length, 0);
  const token = await tokenFor(s, ['graph:read']);
  for (const [method, path] of [['GET', '/v1/llm'], ['POST', '/v1/llm/run'], ['POST', '/v1/llm/cancel'], ['GET', '/v1/llm/run']]) {
    for (const auth of [{}, { token }]) {
      const r = await call(s.port, method, path, { origin: DEV, ...auth, ...(method === 'POST' ? { body: ASK } : {}) });
      assert.deepEqual([r.status, r.json], [404, { error: 'not_found' }], `${method} ${path}`);
    }
  }
  assert.equal((await call(s.port, 'GET', '/v1/status', { origin: DEV, token })).json.llm, false);
});

test('on: only a token with llm:run reaches it, and that scope reaches nothing else', async (t) => {
  resetConfig();
  const s = await server(t, { llm: { echo: true } });
  assert.equal(s.llm, true);
  assert.equal((await call(s.port, 'GET', '/v1/status', { origin: DEV })).json.dbHelper, undefined);
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP ? 'wsl' : 'linux';
  const explicit = (await call(s.port, 'GET', '/v1/status?dbPlatform=' + platform, { origin: DEV })).json;
  assert.equal(explicit.dbPlatform, platform);
  assert.equal(explicit.dbHelper, true);
  const reader = await tokenFor(s, ['graph:read']);
  // 터미널에는 범위가 보인다.
  const token = await tokenFor(s, ['llm:run']);
  assert.deepEqual(s.events.findLast((e) => e.type === 'code')?.scopes, ['llm:run']);
  for (const [method, path, body] of [['GET', '/v1/llm'], ['POST', '/v1/llm/run', ASK], ['POST', '/v1/llm/cancel', {}]] as const) {
    // 토큰 없음, 틀린 토큰, 출처 없는 요청, 다른 출처에서 쓴 토큰: 401. 범위 없는 토큰: 403.
    for (const who of [{ origin: DEV }, { origin: DEV, token: token.slice(0, -1) + (token.at(-1) === 'A' ? 'B' : 'A') }, { token }, { origin: OTHER, token }])
      assert.deepEqual([(await call(s.port, method, path, { ...who, body })).status, (await call(s.port, method, path, { ...who, body })).json], [401, { error: 'token' }], `${method} ${path}`);
    const r = await call(s.port, method, path, { origin: DEV, token: reader, body });
    assert.deepEqual([r.status, r.json], [403, { error: 'scope', needs: 'llm:run' }], `${method} ${path}`);
    assert.equal((await call(s.port, method, path, { origin: 'https://evil.example', token, body })).status, 403);
    assert.equal((await call(s.port, method, path, { origin: DEV, token, body, headers: { host: 'evil.example' } })).status, 421);
  }
  assert.equal((await call(s.port, 'GET', '/v1/llm/run', { origin: DEV, token })).status, 405);
  // llm:run만 받은 토큰은 그래프도 DB도 읽지 못한다.
  for (const [method, path, body] of [['POST', '/v1/query', { query: 'SELECT * WHERE { ?s ?p ?o }' }], ['GET', '/v1/model'], ['GET', '/v1/loads'], ['GET', '/v1/db/schema'], ['POST', '/v1/db/sample', { table: 't' }]] as const)
    assert.equal((await call(s.port, method, path, { origin: DEV, token, body })).status, 403, path);
  const status = (await call(s.port, 'GET', '/v1/status', { origin: DEV, token })).json;
  assert.deepEqual([status.llm, status.scopes], [true, ['llm:run']]);

  // 목록: 드라이버마다 상태가, 그리고 한도가 온다. 키도 주소도 없다.
  const list = await call(s.port, 'GET', '/v1/llm', { origin: DEV, token });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.drivers.map((d) => d.id), ['codex', 'claude-code', 'chatgpt', 'anthropic', 'openai', 'gemini', 'openrouter', 'ollama', 'echo']);
  assert.deepEqual(list.json.drivers.at(-1), { id: 'echo', label: 'Echo (가짜 답)', kind: 'test', installed: true, signedIn: true, models: ['echo'], defaultModel: 'echo', detail: '스키마에 맞는 고정 답을 돌려줍니다. AI를 부르지 않습니다.', ready: true });
  assert.deepEqual(list.json.drivers.find((d) => d.id === 'anthropic'), { id: 'anthropic', label: 'Anthropic API 키', kind: 'api-key', installed: true, signedIn: false, models: [], defaultModel: null, detail: 'axioth llm key set anthropic --model <모델>로 키를 넣으세요.', ready: false, reason: 'signed_out' });
  assert.deepEqual(list.json.limits, { concurrent: 1, perHour: 60, remaining: 60, busy: false, timeoutMs: { default: 120_000, min: 1000, max: 600_000 }, maxTokens: { default: 6000, min: 1, max: 32_000 } });
  assert.equal(list.json.default, 'echo');

  // 실행: 스키마에 맞는 JSON 하나.
  const run = await call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body: { ...ASK, id: 'run-0001' } });
  assert.equal(run.status, 200);
  assert.deepEqual({ ...run.json, ms: 0 }, { ok: true, data: { title: 'echo', widgets: [{ kind: 'table', sparql: 'echo' }] }, usage: { inputTokens: 9, outputTokens: 16 }, driver: 'echo', model: 'echo', ms: 0, id: 'run-0001' });
  assert.equal(validate(SCHEMA, run.json.data), null);
  assert.equal(run.headers['access-control-allow-origin'], DEV);
  // 준비되지 않은 드라이버: 이름으로 알린다.
  const none = await call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body: { ...ASK, driver: 'anthropic' } });
  assert.deepEqual([none.status, none.json.ok, none.json.error, none.json.reason], [409, false, 'signed_out', 'signed_out']);
  // 준비되지 않은 이유의 이름은 준비되지 않은 것에만 붙는다. chatgpt는 이 컴퓨터의 화면에 따로 켜야 한다(--llm-chatgpt-origin).
  assert.deepEqual(list.json.drivers.map((d) => d.reason), ['not_found', 'not_found', 'origin_not_allowed', ...Array(4).fill('signed_out'), 'not_running', undefined]);
  // 기록에는 글도 답도 없다. 드라이버와 결과와 걸린 시간만.
  const text = s.logs.join('\n');
  assert.match(text, /llm http:\/\/127\.0\.0\.1:3178 echo echo ok \d+ms/);
  assert.match(text, /llm http:\/\/127\.0\.0\.1:3178 anthropic - signed_out \d+ms/);
  for (const secret of ['SYSTEM-PROMPT-TEXT', 'USER-QUESTION-TEXT', 'sparql', token]) assert.ok(!text.includes(secret), secret);
});

test('only one shape of request runs: text, a schema, and names from the list', async (t) => {
  const proc = processDriver('proc');
  const s = await server(t, { llm: { echo: true, drivers: [proc] } });
  const token = await tokenFor(s);
  const run = (body: object) => call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body });
  for (const [change, field] of [
    // 드라이버는 목록의 이름만. 경로도 명령도 아니다.
    [{ driver: 'sh' }, 'driver'], [{ driver: '/bin/sh' }, 'driver'], [{ driver: '../echo' }, 'driver'], [{ driver: ['echo'] }, 'driver'], [{ driver: undefined }, 'driver'], [{ driver: 'constructor' }, 'driver'], [{ driver: '__proto__' }, 'driver'],
    // 모델은 글자가 제한되고, 그 드라이버의 목록에 있어야 한다.
    [{ model: '--dangerously-skip-permissions' }, 'model'], [{ model: 'a; rm -rf ~' }, 'model'], [{ model: '$(id)' }, 'model'], [{ model: 5 }, 'model'], [{ model: 'gpt-unknown' }, 'model'],
    [{ system: 5 }, 'system'], [{ system: undefined }, 'system'], [{ user: '' }, 'user'], [{ user: ['a'] }, 'user'],
    [{ schema: undefined }, 'schema'], [{ schema: 'object' }, 'schema'], [{ schema: { type: 'array' } }, 'schema'], [{ schema: { type: 'object', not: {} } }, 'schema'],
    [{ maxTokens: 0 }, 'maxTokens'], [{ maxTokens: 32_001 }, 'maxTokens'], [{ maxTokens: '10' }, 'maxTokens'], [{ timeoutMs: 999 }, 'timeoutMs'], [{ timeoutMs: 600_001 }, 'timeoutMs'], [{ timeoutMs: 1.5e3 + 0.5 }, 'timeoutMs'],
    [{ stream: true }, 'stream'], [{ id: 'short' }, 'id'], [{ id: 'has space in it' }, 'id'],
    // 모르는 이름은 받지 않는다: 실행 파일, 인자, 작업 폴더, 환경 변수, 주소를 정할 자리가 없다.
    [{ command: 'sh' }, 'unknown'], [{ args: ['-c', 'id'] }, 'unknown'], [{ cwd: '/' }, 'unknown'], [{ env: { PATH: '/tmp' } }, 'unknown'], [{ url: 'http://example.com' }, 'unknown'], [{ baseUrl: 'http://example.com' }, 'unknown'], [{ tools: [] }, 'unknown'],
  ] as const) {
    const r = await run({ ...ASK, ...change });
    assert.deepEqual([r.status, r.json.ok, r.json.error, r.json.field], [400, false, 'request', field], JSON.stringify(change));
  }
  assert.deepEqual((await run({ ...ASK, model: 'gpt-unknown' })).json.allowed, ['echo']);
  assert.deepEqual((await run({ ...ASK, driver: 'nope' })).json.allowed, ['codex', 'claude-code', 'chatgpt', 'anthropic', 'openai', 'gemini', 'openrouter', 'ollama', 'echo', 'proc']);
  assert.deepEqual((await run({ ...ASK, schema: { type: 'object', not: {} } })).json, { ok: false, error: 'request', field: 'schema', reason: 'unsupported', path: '/not' });
  // 본문은 JSON 객체여야 하고, 서버의 크기 상한이 그대로 걸린다.
  assert.equal((await call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body: '[]' })).status, 400);
  assert.equal((await call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body: JSON.stringify(ASK), headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await run({ ...ASK, user: 'x'.repeat(MAX_BODY) })).status, 413);
  assert.equal((await run({ ...ASK, user: 'x'.repeat(MAX_BODY - 2000) })).status, 200);
  // 틀린 요청은 실행으로 세지 않는다.
  assert.equal((await call(s.port, 'GET', '/v1/llm', { origin: DEV, token })).json.limits.remaining, 59);

  // 프로그램을 실행하는 드라이버: 페이지의 글은 표준 입력으로만 가고, 인자에는 목록에 있는 모델 이름만 들어간다.
  // 빈 임시 폴더에서, 고른 환경 변수만 받아 돈다. 끝나면 폴더가 없다.
  process.env.AXIOTH_TEST_SECRET = 'must-not-leak';
  t.after(() => { delete process.env.AXIOTH_TEST_SECRET; });
  const injected = '"; touch /tmp/axioth-pwned; --model x $(id) `id`';
  const r = await run({ driver: 'proc', model: 'm-1', system: injected, user: injected, schema: REPORT });
  assert.equal(r.status, 200, r.text);
  const { data } = r.json;
  assert.ok(data && typeof data === 'object' && 'report' in data);
  const { report } = data;
  assert.ok(report && typeof report === 'object');
  assert.ok('argv' in report && 'stdin' in report && 'files' in report);
  assert.ok('cwd' in report && typeof report.cwd === 'string');
  assert.ok('env' in report && Array.isArray(report.env) && report.env.every((name: unknown) => typeof name === 'string'));
  assert.deepEqual(report.argv, ['--model', 'm-1']);
  assert.equal(report.stdin, `${injected}\n${injected}`);
  assert.deepEqual(report.files, []);
  assert.match(report.cwd, /axioth-llm-/);
  assert.notEqual(report.cwd, process.cwd());
  assert.ok(report.env.every((k: string) => [...PASSED_ENV, RUN_MARK].includes(k)), report.env.join(' '));
  assert.ok(!report.env.includes('AXIOTH_TEST_SECRET') && !report.env.includes('AXIOTH_CONFIG_DIR'));
  assert.equal(existsSync((proc.seen.at(-1) ?? assert.fail()).dir), false);
  assert.equal(existsSync('/tmp/axioth-pwned'), false);
  // 없는 프로그램은 not_installed.
  await assert.rejects(runCommand({ file: 'axioth-no-such-program-xyz', args: [] }), (e) => e instanceof LlmError && e.code === 'not_installed');
});

test('limits: one at a time, and an hourly ceiling', async (t) => {
  let clock = Date.parse('2026-12-24T00:00:00Z');
  const gates: Array<() => void> = [];
  /** 놓아줄 때까지 끝나지 않는 드라이버. */
  const slow: Driver = { id: 'slow', label: 'slow', kind: 'test', detect: async () => ({ installed: true, signedIn: true, models: [], defaultModel: null }),
    run: ({ signal }) => new Promise((resolve, reject) => { gates.push(() => resolve({ text: '{"title":"t","widgets":[]}' })); signal.addEventListener('abort', () => reject(signal.reason)); }) };
  const s = await server(t, { llm: { echo: true, perHour: 3, drivers: [slow], now: () => clock } });
  const token = await tokenFor(s), other = await tokenFor(s, ['llm:run'], OTHER);
  const run = (body: object, who = { origin: DEV, token }) => call(s.port, 'POST', '/v1/llm/run', { ...who, body });
  const limits = async () => (await call(s.port, 'GET', '/v1/llm', { origin: DEV, token })).json.limits;

  // 동시 1건: 하나가 도는 동안에는 같은 페이지도 다른 출처의 페이지도 429 busy. 줄을 서지 않는다.
  const first = run({ ...ASK, driver: 'slow' });
  await until(() => gates.length === 1, '첫 실행이 드라이버에 닿는다');
  assert.equal((await limits()).busy, true);
  for (const who of [{ origin: DEV, token }, { origin: OTHER, token: other }]) {
    const r = await run(ASK, who);
    assert.deepEqual([r.status, r.json], [429, { ok: false, error: 'busy' }]);
  }
  gates[0]();
  assert.deepEqual((await first).json.data, { title: 't', widgets: [] });
  assert.deepEqual([(await limits()).busy, (await limits()).remaining], [false, 2]);

  // 시간당 상한: 지난 한 시간에 3번. 넘으면 429와 기다릴 시간. 틀린 답으로 끝난 실행도 센다.
  clock += 10 * 60_000;
  assert.equal((await run(ASK)).status, 200);
  clock += 10 * 60_000;
  const bad = run({ ...ASK, driver: 'slow', schema: { type: 'object', required: ['nope'] } });
  await until(() => gates.length === 2, '둘째 실행');
  gates[1]();
  assert.deepEqual([(await bad).status, (await bad).json.error, (await bad).json.detail, (await bad).json.path], [502, 'bad_output', 'schema', '/nope']);
  const over = await run(ASK, { origin: OTHER, token: other });
  assert.deepEqual([over.status, over.json], [429, { ok: false, error: 'rate_limited', retryAfter: 40 * 60, perHour: 3 }]);
  assert.equal((await limits()).remaining, 0);
  // 가장 오래된 실행이 한 시간을 지나면 한 자리가 난다.
  clock += 40 * 60_000 + 1;
  assert.equal((await limits()).remaining, 1);
  assert.equal((await run(ASK)).status, 200);
  assert.equal((await run(ASK)).json.error, 'rate_limited');
  assert.equal(LLM_LIMITS.perHour.default, 60);
});

test('cancel, timeout and a closed connection end the child process and remove its folder', async (t) => {
  const hang = processDriver('hang', { hang: true });
  const s = await server(t, { llm: { drivers: [hang] } });
  const token = await tokenFor(s), other = await tokenFor(s, ['llm:run'], OTHER);
  const cancel = (who: CallOptions, body = {}) => call(s.port, 'POST', '/v1/llm/cancel', { ...who, body });
  const begin = async (body = {}) => {
    const before = hang.seen.length;
    const pending = call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body: { driver: 'hang', system: '', user: 'u', schema: REPORT, ...body } });
    await until(() => hang.seen.length > before, '프로세스가 뜬다');
    const { pid, dir } = hang.seen.at(-1) ?? assert.fail();
    // 그 프로그램이 띄운 프로세스(손자)도 함께 끝나야 한다.
    await until(() => existsSync(join(dir, 'grandchild.pid')) && readFileSync(join(dir, 'grandchild.pid'), 'utf8') !== '', '손자 프로세스가 뜬다');
    const grandchild = Number(readFileSync(join(dir, 'grandchild.pid'), 'utf8'));
    assert.ok(alive(pid) && alive(grandchild) && existsSync(dir));
    return { pending, pid, grandchild, dir };
  };
  const gone = async ({ pid, grandchild, dir }: SpawnRecord & { grandchild: number }) => { await until(() => !alive(pid) && !alive(grandchild) && !existsSync(dir), '프로세스와 손자가 끝나고 폴더가 지워진다'); };

  // 1. 취소. 다른 토큰은 끊지 못하고, 실행이 있는지도 모른다. 다른 id로도 끊기지 않는다.
  const a = await begin({ id: 'run-aaaa-1' });
  assert.deepEqual((await cancel({ origin: OTHER, token: other })).json, { ok: true, cancelled: false });
  assert.deepEqual((await cancel({ origin: DEV, token }, { id: 'run-bbbb-2' })).json, { ok: true, cancelled: false });
  assert.equal((await cancel({ origin: DEV, token }, { id: 'no' })).status, 400);
  assert.ok(alive(a.pid));
  assert.deepEqual((await cancel({ origin: DEV, token }, { id: 'run-aaaa-1' })).json, { ok: true, cancelled: true });
  const cancelled = await a.pending;
  assert.deepEqual([cancelled.status, cancelled.json.ok, cancelled.json.error, cancelled.json.id], [LLM_ERRORS.cancelled, false, 'cancelled', 'run-aaaa-1']);
  // 프로세스는 SIGTERM을 무시하지만 SIGKILL로 끝난다. 그때까지 다음 실행은 받지 않는다(busy).
  const during = await call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body: { driver: 'hang', system: '', user: 'u', schema: REPORT } });
  if (alive(a.pid)) assert.equal(during.json.error, 'busy');
  else await cancel({ origin: DEV, token });
  await gone(a);
  await until(async () => !(await call(s.port, 'GET', '/v1/llm', { origin: DEV, token })).json.limits.busy, '자리가 빈다');
  assert.deepEqual((await cancel({ origin: DEV, token })).json, { ok: true, cancelled: false });

  // 2. 시간 초과.
  const b = await begin({ timeoutMs: 1000 });
  const timed = await b.pending;
  assert.deepEqual([timed.status, timed.json.error], [504, 'timeout']);
  await gone(b);
  await until(async () => !(await call(s.port, 'GET', '/v1/llm', { origin: DEV, token })).json.limits.busy, '자리가 빈다');

  // 3. 페이지가 연결을 끊는다(탭을 닫는다, fetch를 중단한다).
  const c = await begin();
  c.pending.catch(() => {});
  c.pending.abort();
  await gone(c);
  await until(async () => !(await call(s.port, 'GET', '/v1/llm', { origin: DEV, token })).json.limits.busy, '자리가 빈다');

  // 4. 서버를 닫는다(Ctrl+C).
  const d = await begin();
  d.pending.catch(() => {});
  await s.close();
  assert.ok(!alive(d.pid) && !existsSync(d.dir));
  await until(() => !alive(d.grandchild), '손자 프로세스가 끝난다');
  assert.match(s.logs.join('\n'), /llm http:\/\/127\.0\.0\.1:3178 hang - cancelled \d+ms/);
  assert.match(s.logs.join('\n'), /llm http:\/\/127\.0\.0\.1:3178 hang - timeout \d+ms/);
});

/** 가짜 제공자: 받은 요청을 적어 두고, 정해 준 답을 한다. */
type UpstreamRequest = {
  method?: string, url?: string, headers: import('node:http').IncomingHttpHeaders,
  body: { messages: { content: string }[], model: string, max_tokens?: number, max_completion_tokens?: number,
    response_format: { json_schema: { schema: { properties: { title: { minLength: number } } } } } }
};
async function fakeUpstream(t: TestContext, answer: (req: UpstreamRequest, count: number) => { status?: number, headers?: import('node:http').OutgoingHttpHeaders, body: unknown }) {
  const seen: UpstreamRequest[] = [];
  const srv = createHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
    const a = await answer(seen[seen.length - 1], seen.length);
    res.writeHead(a.status ?? 200, { 'content-type': 'application/json', ...(a.headers ?? {}) });
    res.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {}));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }));
  return { url: `http://127.0.0.1:${portOf(srv)}`, seen };
}
const ANSWER = { title: '판매', widgets: [{ kind: 'chart', sparql: 'SELECT ?x WHERE { ?x a ?y }' }] };

test('API key drivers: the key stays on this computer and goes only into the request header', async (t) => {
  const KEYS = { anthropic: 'sk-ant-TEST-KEY-0123456789', openai: 'sk-TEST-OPENAI-0123456789', gemini: 'AIza-TEST-GEMINI-0123456789', openrouter: 'sk-or-TEST-0123456789' };
  resetConfig();
  let mode = 'ok';
  const stray = await fakeUpstream(t, () => ({ body: {} }));
  const reply = (wire: string) => (req: UpstreamRequest) => {
    if (mode === '401') return { status: 401, body: { error: { message: `Incorrect API key provided: ${Object.values(KEYS).join(' ')}` } } };
    if (mode === '429') return { status: 429, headers: { 'retry-after': '17' }, body: { error: { message: 'rate limit' } } };
    if (mode === '402') return { status: 402, body: {} };
    if (mode === '500') return { status: 500, body: { error: { message: `boom ${req.body.messages.at(-1)?.content}` } } };
    if (mode === 'redirect') return { status: 307, headers: { location: `${stray.url}/steal` }, body: {} };
    if (mode === 'garbage') return { body: 'not json at all' };
    const text = mode === 'wrong' ? '{"title":5,"widgets":[]}' : mode === 'prose' ? 'Here is your JSON: {}' : JSON.stringify(ANSWER);
    if (wire === 'messages') return { body: { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text }], stop_reason: mode === 'cut' ? 'max_tokens' : mode === 'refusal' ? 'refusal' : 'end_turn', usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output_tokens: 20 } } };
    return { body: { choices: [{ finish_reason: mode === 'cut' ? 'length' : 'stop', message: { content: text, ...(mode === 'refusal' ? { refusal: 'no' } : {}) } }], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 90 } } } };
  };
  const ups = { anthropic: await fakeUpstream(t, reply('messages')), openai: await fakeUpstream(t, reply('chat')), gemini: await fakeUpstream(t, reply('chat')), openrouter: await fakeUpstream(t, reply('chat')) };
  const s = await server(t, { llm: { endpoints: Object.fromEntries(Object.entries(ups).map(([k, v]) => [k, `${v.url}/v1/x`])) } });
  const token = await tokenFor(s);
  const run = (body: object) => call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body: { system: 'SYS', user: 'USER-QUESTION', schema: { ...SCHEMA, properties: { ...SCHEMA.properties, title: { type: 'string', minLength: 1 } } }, maxTokens: 777, ...body } });
  const list = async () => Object.fromEntries((await call(s.port, 'GET', '/v1/llm', { origin: DEV, token })).json.drivers.map((d) => [d.id, d]));

  // 키가 없으면 준비되지 않았다. 환경 변수의 키는 쓰지 않는다(사용자가 이 명령으로 넣은 것만).
  process.env.ANTHROPIC_API_KEY = 'sk-ant-ENV-MUST-NOT-BE-USED';
  process.env.OPENAI_API_KEY = 'sk-ENV-MUST-NOT-BE-USED';
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY; });
  assert.equal((await run({ driver: 'anthropic' })).json.error, 'signed_out');
  assert.equal(ups.anthropic.seen.length, 0);

  // 키를 넣는다: 설정 폴더의 llm.json, 나만 읽는 파일.
  const file = await saveKey('anthropic', KEYS.anthropic, ['claude-haiku-5-5', 'claude-sonnet-5-6']);
  await saveKey('openai', KEYS.openai, ['gpt-test']);
  await saveKey('openrouter', KEYS.openrouter, ['anthropic/claude-haiku-5.5']);
  await saveKey('gemini', KEYS.gemini, ['gemini-test']);
  assert.equal(file, join(CONFIG, 'llm.json'));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  await assert.rejects(saveKey('openai', 'k'.repeat(20), []), /--model/);
  await assert.rejects(saveKey('openai', 'k'.repeat(20), ['--evil']), /모델 이름/);
  await new Promise((r) => setTimeout(r, 10));
  await until(async () => (await list()).anthropic.ready, '키를 읽는다');
  const l = await list();
  assert.deepEqual([l.anthropic.models, l.anthropic.defaultModel, l.openai.models, l.openrouter.ready, l.ollama.ready], [['claude-haiku-5-5', 'claude-sonnet-5-6'], 'claude-haiku-5-5', ['gpt-test'], true, false]);

  // Anthropic: Messages API의 꼴. 키는 x-api-key 머리에. 스키마에서 이 API가 받지 않는 제약(minLength)은 빼고 보낸다.
  const a = await run({ driver: 'anthropic', model: 'claude-sonnet-5-6' });
  assert.deepEqual([a.status, a.json.data, a.json.usage, a.json.model], [200, ANSWER, { inputTokens: 105, outputTokens: 20, cachedInputTokens: 90 }, 'claude-sonnet-5-6']);
  const sent = ups.anthropic.seen[0];
  assert.deepEqual([sent.method, sent.url, sent.headers['x-api-key'], sent.headers['anthropic-version'], sent.headers.authorization, sent.headers.origin], ['POST', '/v1/x', KEYS.anthropic, '2026-10-21', undefined, undefined]);
  assert.deepEqual(sent.body, { model: 'claude-sonnet-5-6', max_tokens: 777, system: 'SYS', messages: [{ role: 'user', content: 'USER-QUESTION' }], output_config: { format: { type: 'json_schema', schema: SCHEMA } } });
  // OpenAI와 OpenRouter: chat/completions의 꼴. 키는 Authorization 머리에. 출력 상한의 이름이 다르다.
  const o = await run({ driver: 'openai' });
  assert.deepEqual([o.status, o.json.data, o.json.usage, o.json.model], [200, ANSWER, { inputTokens: 100, outputTokens: 20, cachedInputTokens: 90 }, 'gpt-test']);
  assert.deepEqual([ups.openai.seen[0].headers.authorization, ups.openai.seen[0].body.max_completion_tokens, ups.openai.seen[0].body.max_tokens, ups.openai.seen[0].body.model], [`Bearer ${KEYS.openai}`, 777, undefined, 'gpt-test']);
  assert.deepEqual(ups.openai.seen[0].body.messages, [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'USER-QUESTION' }]);
  assert.deepEqual(Object.keys(ups.openai.seen[0].body.response_format.json_schema), ['name', 'strict', 'schema']);
  assert.equal(ups.openai.seen[0].body.response_format.json_schema.schema.properties.title.minLength, 1);
  const r = await run({ driver: 'openrouter' });
  assert.deepEqual([r.status, ups.openrouter.seen[0].headers.authorization, ups.openrouter.seen[0].body.max_tokens, ups.openrouter.seen[0].body.model], [200, `Bearer ${KEYS.openrouter}`, 777, 'anthropic/claude-haiku-5.5']);
  // Gemini: Google이 따로 둔 OpenAI 꼴의 주소. 목록에는 구독 로그인이 아니라 키로만 지원하는 이유가 붙는다.
  const g = await run({ driver: 'gemini' });
  assert.deepEqual([g.status, g.json.data, ups.gemini.seen[0].headers.authorization, ups.gemini.seen[0].body.max_tokens, ups.gemini.seen[0].body.model], [200, ANSWER, `Bearer ${KEYS.gemini}`, 777, 'gemini-test']);
  assert.match(l.gemini.notice ?? assert.fail(), /Gemini CLI의 Google 로그인은 Google의 약관이 다른 프로그램에서 쓰는 것을 금지해/);
  assert.equal(l.openai.notice, undefined);
  // 사용자가 적지 않은 모델은 고를 수 없다.
  assert.deepEqual([(await run({ driver: 'openai', model: 'gpt-other' })).status, (await run({ driver: 'openai', model: 'gpt-other' })).json.allowed], [400, ['gpt-test']]);

  // 실패의 이름. 제공자가 보낸 오류 글(키가 되비칠 수 있다)은 싣지 않고 상태만 싣는다.
  const all = [a, o, g, r];
  for (const [m, status, error, extra] of [['401', 409, 'signed_out', { reason: 'signed_out', upstreamStatus: 401 }], ['429', 429, 'upstream_limit', { upstreamStatus: 429, retryAfter: 17 }], ['402', 429, 'upstream_limit', { upstreamStatus: 402 }],
    ['500', 502, 'upstream_error', { upstreamStatus: 500 }], ['garbage', 502, 'bad_output', { detail: 'not_json' }], ['wrong', 502, 'bad_output', { detail: 'schema', path: '/title' }], ['prose', 502, 'bad_output', { detail: 'not_json' }],
    ['cut', 502, 'bad_output', { detail: 'truncated' }], ['refusal', 502, 'bad_output', { detail: 'refusal' }], ['redirect', 502, 'upstream_error', { detail: 'network' }]] as const) {
    mode = m;
    for (const driver of Object.keys(PROVIDERS)) {
      const f = await run({ driver });
      all.push(f);
      const { ms, model, ...rest } = f.json;
      assert.deepEqual([f.status, rest], [status, { ok: false, error, ...extra, driver }], `${driver} ${m}: ${f.text}`);
    }
  }
  mode = 'ok';
  // 다른 주소로 가라는 응답을 따라가지 않았다: 키가 그 주소에 닿지 않았다.
  assert.equal(stray.seen.length, 0);
  // 키는 어느 응답에도, 터미널의 기록에도, 목록에도 없다. 환경 변수의 키는 어디에도 쓰이지 않았다.
  all.push(await call(s.port, 'GET', '/v1/llm', { origin: DEV, token }), await call(s.port, 'GET', '/v1/status', { origin: DEV, token }));
  const everything = all.map((x) => x.text).join('\n') + s.logs.join('\n') + JSON.stringify(s.events);
  for (const key of [...Object.values(KEYS), 'TEST-KEY', 'MUST-NOT-BE-USED', 'Incorrect API key']) assert.ok(!everything.includes(key), key);
  assert.ok(!JSON.stringify(Object.values(ups).map((u) => u.seen)).includes('MUST-NOT-BE-USED'));
  for (const text of ['USER-QUESTION', 'SYS', '판매']) assert.ok(!s.logs.join('\n').includes(text), text);
  // 키를 지우면 다시 준비되지 않은 상태다.
  const { removeKey } = await import('../src/serve/llm/settings.mjs');
  assert.equal(await removeKey('anthropic'), true);
  assert.equal(await removeKey('anthropic'), false);
  assert.deepEqual(Object.keys((await readLlmSettings()).keys).sort(), ['gemini', 'openai', 'openrouter']);
  // 고정한 주소: 표에 적힌 https 주소뿐이다.
  assert.deepEqual(Object.values(PROVIDERS).map((p) => p.url), ['https://api.anthropic.com/v1/messages', 'https://api.openai.com/v1/chat/completions', 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', 'https://openrouter.ai/api/v1/chat/completions']);
  assert.deepEqual(builtinDrivers().map((d) => d.id), ['codex', 'claude-code', 'chatgpt', 'anthropic', 'openai', 'gemini', 'openrouter', 'ollama']);
  // 드라이버를 직접 불러도 키 없이는 요청이 나가지 않는다.
  const lone = apiKeyDriver('anthropic', { settings: async () => ({ keys: {} }), url: `${stray.url}/x` });
  await assert.rejects(lone.run({ model: 'm', system: '', user: 'u', schema: SCHEMA, maxTokens: 1, signal: new AbortController().signal }), (e) => e instanceof LlmError && e.code === 'signed_out');
  assert.equal(stray.seen.length, 0);
});

test('Ollama driver: the local server is found, its models are the list, and the schema goes in format', async (t) => {
  resetConfig();
  let mode = 'ok';
  const up = await fakeUpstream(t, (req) => {
    if (req.url === '/api/tags') return { body: { models: [{ name: 'llama3.2:3b' }, { name: 'qwen2.5-coder:7b' }, { name: 'bad name; rm' }, { nope: 1 }] } };
    if (mode === '404') return { status: 404, body: { error: 'model not found' } };
    return { body: { model: req.body.model, message: { role: 'assistant', content: mode === 'wrong' ? '{"title":"t"}' : JSON.stringify(ANSWER) }, done: true, done_reason: mode === 'cut' ? 'length' : 'stop', prompt_eval_count: 42, eval_count: 7 } };
  });
  const s = await server(t, { llm: { endpoints: { ollama: up.url } } });
  const token = await tokenFor(s);
  const run = (body: object) => call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token, body: { driver: 'ollama', system: 'SYS', user: 'Q', schema: SCHEMA, maxTokens: 300, ...body } });
  const d = (await call(s.port, 'GET', '/v1/llm', { origin: DEV, token })).json;
  // 모델 이름으로 쓸 수 없는 것은 목록에 넣지 않는다.
  assert.deepEqual(d.drivers.find((x) => x.id === 'ollama'), { id: 'ollama', label: 'Ollama (로컬 모델)', kind: 'local', installed: true, signedIn: true, models: ['llama3.2:3b', 'qwen2.5-coder:7b'], defaultModel: 'llama3.2:3b', ready: true });
  assert.equal(d.default, 'ollama');
  const ok = await run({ model: 'qwen2.5-coder:7b' });
  assert.deepEqual([ok.status, ok.json.data, ok.json.usage, ok.json.model], [200, ANSWER, { inputTokens: 42, outputTokens: 7 }, 'qwen2.5-coder:7b']);
  const sent = up.seen.find((x) => x.url === '/api/chat') ?? assert.fail();
  assert.deepEqual(sent.body, { model: 'qwen2.5-coder:7b', stream: false, format: SCHEMA, options: { num_predict: 300 }, messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'Q' }] });
  assert.equal((await run({})).json.model, 'llama3.2:3b');
  assert.equal((await run({ model: 'not-pulled' })).status, 400);
  for (const [m, error, extra] of [['wrong', 'bad_output', { detail: 'schema', path: '/widgets' }], ['cut', 'bad_output', { detail: 'truncated' }], ['404', 'upstream_error', { upstreamStatus: 404 }]] as const) {
    mode = m;
    const { ms, ...rest } = (await run({})).json;
    assert.deepEqual(rest, { ok: false, error, ...extra, driver: 'ollama', model: 'llama3.2:3b' });
  }
  // 떠 있지 않으면 없는 것으로 알리고, 실행은 not_installed.
  const off = await server(t, { llm: { endpoints: { ollama: 'http://127.0.0.1:9' } } });
  const offToken = await tokenFor(off);
  const gone = (await call(off.port, 'GET', '/v1/llm', { origin: DEV, token: offToken })).json;
  assert.deepEqual([gone.drivers.find((x) => x.id === 'ollama')?.installed, gone.default], [false, null]);
  const r = await call(off.port, 'POST', '/v1/llm/run', { origin: DEV, token: offToken, body: { driver: 'ollama', system: '', user: 'Q', schema: SCHEMA } });
  assert.deepEqual([r.status, r.json.error], [409, 'not_installed']);
  // OLLAMA_HOST의 여러 꼴.
  assert.deepEqual(['', '0.0.0.0', '127.0.0.1:11435', 'http://gpu-box:11434', 'https://ollama.example', 'ftp://x', 'not a url'].map((v) => ollamaUrl(v)),
    ['http://127.0.0.1:11434', 'http://127.0.0.1:11434', 'http://127.0.0.1:11435', 'http://gpu-box:11434', 'https://ollama.example', 'http://127.0.0.1:11434', 'http://127.0.0.1:11434']);
});

test('the runner on its own: a driver that throws or lies is contained', async () => {
  // 잘못된 드라이버가 목록에 숫자를 섞어 보낸 경우도 검사한다.
  const models = () => Object.assign(['a', 'bad name'], { 2: 5 });
  const mk = (run: Driver['run'], detect: Driver['detect'] = async () => ({ installed: true, signedIn: true, models: models(), defaultModel: 'zzz' })) => createLlm({ drivers: [{ id: 'x', label: 'x', kind: 'test', detect, run }] });
  const ask = { driver: 'x', system: '', user: 'u', schema: SCHEMA };
  const session = {};
  // 드라이버가 던진 모르는 예외: 내용은 밖에 나가지 않는다.
  let r = await mk(async () => { throw new Error('secret path /home/user/.config key=abc'); }).run(session, ask);
  assert.deepEqual([r.status, { ...r.body, ms: 0 }], [502, { ok: false, error: 'upstream_error', driver: 'x', model: null, ms: 0 }]);
  // 모르는 이름의 LlmError도 upstream_error가 된다.
  r = await mk(async () => { throw Object.assign(new LlmError('upstream_error'), { code: 'made_up', message: 'made_up' }); }).run(session, ask);
  assert.ok(!r.body.ok);
  assert.equal(r.body.error, 'upstream_error');
  // 한도 오류에 붙은 재설정 시각은 그대로 간다.
  r = await mk(async () => { throw new LlmError('upstream_limit', { resetsAt: '2026-12-24T14:30:00.000Z' }); }).run(session, ask);
  assert.ok(!r.body.ok);
  assert.deepEqual([r.status, r.body.error, r.body.resetsAt], [429, 'upstream_limit', '2026-12-24T14:30:00.000Z']);
  // 너무 큰 답, 빈 답.
  r = await mk(async () => ({ text: JSON.stringify({ title: 'x'.repeat(LLM_LIMITS.outputBytes), widgets: [] }) })).run(session, ask);
  assert.ok(!r.body.ok);
  assert.deepEqual([r.body.error, r.body.detail], ['bad_output', 'too_large']);
  r = await mk(async () => ({})).run(session, ask);
  assert.ok(!r.body.ok);
  assert.deepEqual([r.body.error, r.body.detail], ['bad_output', 'empty']);
  // 드라이버가 알려 준 목록에서 모델 이름으로 쓸 수 없는 것은 빠지고, 목록에 없는 기본값은 버린다.
  const llm = mk(async ({ model }) => ({ data: { title: String(model), widgets: [] } }));
  assert.deepEqual((await llm.describe()).drivers[0].models, ['a']);
  const result = await llm.run(session, ask);
  assert.ok(result.body.ok);
  assert.equal(result.body.model, null);
  assert.equal((await llm.run(session, { ...ask, model: 'bad name' })).status, 400);
  // 상태를 묻다 실패한 드라이버는 없는 것으로 본다.
  r = await mk(async () => ({}), async () => { throw new Error('x'); }).run(session, ask);
  assert.ok(!r.body.ok);
  assert.deepEqual([r.status, r.body.error], [409, 'not_installed']);
  // 문지기: 범위를 주지 않으면 전부, 주면 그것만.
  assert.equal((await gatekeeper({ origins: [DEV], port: 1, scopes: ['graph:read'] }).request(DEV, { scopes: ['llm:run'], client: 'c'.repeat(43) })).status, 400);
  assert.equal((await gatekeeper({ origins: [DEV], port: 1 }).request(DEV, { scopes: ['llm:run'], client: 'c'.repeat(43) })).status, 202);
});

test('the commands: axioth llm keeps the key out of the screen, and axioth serve --llm says what it opened', async (t) => {
  const { project, env } = sandbox(t);
  const run = (args: string[], input?: string) => new Promise<{ code: number | null, out: string, err: string }>((resolve) => {
    const c = spawn(process.execPath, [bin, ...args], { cwd: project, env: { ...env, PATH: NO_PATH, OLLAMA_HOST: '127.0.0.1:9' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => resolve({ code, out, err }));
    c.stdin.end(input ?? '');
  });
  // 명령이 이 컴퓨터의 진짜 codex와 claude를 찾지 못하게, PATH를 빈 곳으로 돌린다.
  const NO_PATH = join(env.AXIOTH_CONFIG_DIR, 'no-bin');
  const KEY = 'sk-or-CLI-TEST-KEY-0123456789';
  // 키는 표준 입력으로. 모델을 적어야 한다.
  assert.match((await run(['llm', 'key', 'set', 'openrouter'], KEY)).err, /--model/);
  assert.match((await run(['llm', 'key', 'set', 'nope', '--model', 'm'], KEY)).err, /제공자: anthropic, openai, gemini, openrouter/);
  assert.match((await run(['llm', 'key', 'set', 'openrouter', '--model', 'm'], 'two words')).err, /키로 볼 수 없는/);
  const set = await run(['llm', 'key', 'set', 'openrouter', '--model', 'anthropic/claude-haiku-5.5'], KEY + '\n');
  assert.equal(set.code, 0, set.err);
  const file = join(env.AXIOTH_CONFIG_DIR, 'llm.json');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).keys.openrouter.key, KEY);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal((await run(['llm', 'use', 'openrouter', '--model', 'anthropic/claude-haiku-5.5'])).code, 0);
  assert.match((await run(['llm', 'use', 'sh'])).err, /드라이버: codex, claude-code, chatgpt, anthropic, openai, gemini, openrouter, ollama/);
  const status = await run(['llm']);
  assert.match(status.out, /openrouter   준비됨 .*← 먼저 씀/);
  assert.match(status.out, /anthropic    키 없음/);
  assert.match(status.out, /codex        없음 /);
  assert.match(status.out, /claude-code  없음 /);
  assert.match(status.out, /ollama       없음/);
  const test1 = await run(['llm', 'test', '--driver', 'echo']);
  assert.deepEqual([test1.code, JSON.parse(test1.out.slice(test1.out.indexOf('{')))], [0, { color: 'echo', reason: 'echo' }]);
  const removed = await run(['llm', 'key', 'remove', 'openrouter']);
  for (const r of [set, status, test1, removed]) assert.ok(!(r.out + r.err).includes(KEY) && !(r.out + r.err).includes('CLI-TEST'));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { keys: {} });

  // serve: 옵션.
  assert.match((await run(['serve', '--llm-echo'])).err, /--llm과 함께/);
  assert.match((await run(['serve', '--llm', '--llm-hourly', '0'])).err, /--llm-hourly는 1에서 1000/);
  const help = (await run(['serve', '--help'])).out;
  assert.match(help, /--llm  +LLM 실행을 켠다\. 켜지 않으면 \/v1\/llm 주소가 없다\(404\)/);
  // 띄우면 켜졌는지 꺼졌는지를 말하고, 짝짓기 때 범위의 뜻이 터미널에 보인다.
  const start = (args: string[]) => {
    const child = spawn(process.execPath, [bin, 'serve', ...args], { cwd: project, env: { ...env, PATH: NO_PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill('SIGKILL'));
    const screen = { child, out: '' };
    child.stdout.on('data', (d) => { screen.out += d; });
    const waitFor = async (pattern: RegExp) => { for (let i = 0; i < 400 && !pattern.test(screen.out); i++) await new Promise((r) => setTimeout(r, 25)); assert.match(screen.out, pattern); return screen.out.match(pattern) ?? assert.fail(); };
    return Object.assign(screen, { until: waitFor });
  };
  const offScreen = start(['--port', String(20000 + Math.floor(Math.random() * 2000))]);
  await offScreen.until(/LLM 실행   꺼짐 \(--llm으로 켭니다\)/);
  const on = start(['--port', String(22000 + Math.floor(Math.random() * 2000)), '--allow-origin', DEV, '--llm', '--llm-echo', '--llm-hourly', '5']);
  const port = Number((await on.until(/axioth serve: http:\/\/127\.0\.0\.1:(\d+)/))[1]);
  await on.until(/LLM 실행   켜짐 \(한 번에 하나, 한 시간에 5번까지, 가짜 드라이버 echo 포함\)/);
  await on.until(/chatgpt +http:\/\/127\.0\.0\.1:3178에서는 쓸 수 없습니다.*--llm-chatgpt-origin http:\/\/127\.0\.0\.1:3178로 켭니다/);
  const asked = await call(port, 'POST', '/v1/pair', { origin: DEV, body: { scopes: ['llm:run'], client: 'c'.repeat(43) } });
  assert.equal(asked.status, 202);
  await on.until(/범위   llm:run  내 AI에 요청 보내기\(이 페이지가 보낸 글이 내 AI로 가고, 내 계정의 사용량을 씁니다\)/);
  await on.until(/이 출처의 페이지가 위 범위를 씁니다\./);
});

test('the MCP token and the paired page tokens do not open each other', async (t) => {
  const s = await server(t, { llm: { echo: true } });
  const { token: mcp } = await localToken();
  const llm = await tokenFor(s, ['llm:run']), graph = await tokenFor(s, ['graph:read'], OTHER);
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  // 둘 다 살아 있다: 각자의 길에서는 통한다.
  assert.deepEqual([(await call(s.port, 'POST', '/mcp', { token: mcp, body: ping })).json, (await call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token: llm, body: ASK })).status, (await call(s.port, 'GET', '/v1/loads', { origin: OTHER, token: graph })).status], [{ jsonrpc: '2.0', id: 1, result: {} }, 200, 200]);
  // 페이지가 받은 토큰으로는 /mcp가 열리지 않는다: 출처를 떼어도(401), 붙여도(403).
  for (const [origin, token] of [[DEV, llm], [OTHER, graph]]) {
    assert.deepEqual([(await call(s.port, 'POST', '/mcp', { token, body: ping })).status, (await call(s.port, 'POST', '/mcp', { origin, token, body: ping })).status], [401, 403]);
  }
  // MCP 토큰으로는 LLM을 실행하거나 상태를 보거나 끊을 수 없다. 출처가 있든 없든.
  for (const origin of [undefined, DEV, OTHER]) for (const [method, path, body] of [['POST', '/v1/llm/run', ASK], ['GET', '/v1/llm'], ['POST', '/v1/llm/cancel', {}], ['GET', '/v1/loads']] as const) {
    const r = await call(s.port, method, path, { origin, token: mcp, body });
    assert.deepEqual([r.status, r.json.error], [401, 'token'], `${method} ${path} ${origin}`);
  }
  // 페이지끼리도 제 범위만: graph:read로는 LLM이, llm:run으로는 그래프가 열리지 않는다.
  assert.deepEqual([(await call(s.port, 'POST', '/v1/llm/run', { origin: OTHER, token: graph, body: ASK })).status, (await call(s.port, 'GET', '/v1/loads', { origin: DEV, token: llm })).status], [403, 403]);
  // MCP에는 LLM을 부르는 도구가 없다.
  const tools = (await call(s.port, 'POST', '/mcp', { token: mcp, body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } })).json.result.tools.map((x) => x.name);
  assert.equal(tools.length, 16);
  assert.ok(!tools.some((x) => /llm|prompt/.test(x)));
});
