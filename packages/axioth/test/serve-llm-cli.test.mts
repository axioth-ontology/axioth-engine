// 이 컴퓨터의 명령줄 도구를 실행하는 드라이버(Codex, Claude Code)를 시험한다. 진짜 도구는 실행하지 않는다:
// codex와 claude라는 이름의 가짜 실행 파일을 만들어, 받은 인자·표준 입력·작업 폴더·환경 변수를 적게 하고 정해 준 출력을 내게 한다.
// 보는 것: 인자가 코드에 적힌 그대로인지, 페이지의 글이 인자에 섞이지 않는지(Claude Code의 스키마는 값 하나로 들어가는 예외다),
// 없음·로그아웃·한도·없는 모델·깨진 출력·시간 초과가 올바른 이름이 되는지, 임시 폴더가 지워지는지.
// 가짜의 출력은 실측(experiments/byo-llm)에서 본 꼴이다. 한도와 로그아웃의 꼴은 재지 못해 어림이다.
import './helpers/guard.mjs';
import { type TestContext, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ServerEvent, startServer } from '../src/commands/serve.mjs';
import { CLAUDE_NOTICE, readClaude } from '../src/serve/llm/drivers/claude-code.mjs';
import { errorFromText } from '../src/serve/llm/drivers/cli.mjs';
import { CODEX_ARGS, CODEX_NOTICE, readCodex } from '../src/serve/llm/drivers/codex.mjs';
import { REGISTRY } from '../src/serve/llm/drivers/index.mjs';
import { PASSED_ENV, RUN_MARK } from '../src/serve/llm/process.mjs';
import { ANSWER_MODELS, NO_BOX, fakeRuntime } from './helpers/fake-codex.mjs';
import { sandbox } from './helpers/loads.mjs';
import { pagePair } from './helpers/pairing.mjs';
import type { CallOptions, HttpResult } from './serve-llm.test.mjs';
import { LlmError } from '../src/serve/llm/driver.mjs';

const DEV = 'http://127.0.0.1:3178';
const CONFIG = mkdtempSync(join(tmpdir(), 'axioth-llm-cli-cfg-'));
process.env.AXIOTH_CONFIG_DIR = CONFIG;
process.on('exit', () => rmSync(CONFIG, { recursive: true, force: true }));
const posix = process.platform !== 'win32';
// 임시 폴더를 이 파일의 것으로 둔다: 실행이 끝난 뒤 남은 것이 없는지 센다.
const TMP = mkdtempSync(join(tmpdir(), 'axioth-llm-cli-tmp-'));
process.env.TMPDIR = TMP;
process.on('exit', () => rmSync(TMP, { recursive: true, force: true }));
const leftFolders = () => readdirSync(TMP).filter((n) => n.startsWith('axioth-llm-'));
/** codex는 격리(bubblewrap)를 만들 수 있는 곳에서만 돈다. */
const TOOLS: ('codex' | 'claude-code')[] = NO_BOX ? ['claude-code'] : ['codex', 'claude-code'];
/** 명령줄에 이 글이 든 프로세스가 살아 있는가(격리 안의 프로세스는 번호가 달라 이름으로 찾는다). */
const running = (text: string) => execFileSync('ps', ['-Aww', '-o', 'args=']).toString().split('\n').some((l) => l.includes(text));

function call<Path extends string>(port: number, method: string, path: Path, { origin, token, body }: CallOptions = {}) {
  return new Promise<HttpResult<Path>>((resolve, reject) => {
    const text = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...(origin ? { origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(text !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {}) } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(data); } catch {} resolve({ status: res.statusCode ?? assert.fail(), json, text: data }); });
    });
    req.on('error', reject);
    req.end(text ?? undefined);
  });
}

/** 실측에서 본 Claude Code의 결과 줄(식별자는 지웠다). */
const CLAUDE_RESULT = { type: 'result', subtype: 'success', is_error: false, api_error_status: null, duration_ms: 3786, duration_api_ms: 3083, num_turns: 2, stop_reason: 'tool_use', terminal_reason: 'completed', session_id: '00000000-0000-0000-0000-000000000000',
  usage: { input_tokens: 2, cache_creation_input_tokens: 375, cache_read_input_tokens: 867, output_tokens: 616 } };
const RATE_EVENT = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: 1798088400, rateLimitType: 'five_hour', utilization: 0.98 } };

/**
 * 가짜 실행 파일 둘을 만든다. 저마다 불릴 때마다 받은 것을 calls.jsonl에 적고, mode 파일에 적힌 대로 답한다.
 * answer 파일의 글이 "모델의 답"이다.
 */
function fakes(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-fake-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 확장자 없는 스크립트의 꼴을 여기서 정한다: 임시 폴더가 "type": "module"인 저장소 안이어도 같게 읽힌다.
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
  const common = `
const fs = require('fs'), path = require('path');
const here = __dirname, argv = process.argv.slice(2);
const mode = fs.readFileSync(path.join(here, 'mode'), 'utf8').trim();
const answer = fs.readFileSync(path.join(here, 'answer'), 'utf8');
const files = Object.fromEntries(fs.readdirSync('.').map((f) => [f, fs.readFileSync(f, 'utf8')]));
const record = (stdin) => fs.appendFileSync(path.join(here, 'calls.jsonl'), JSON.stringify({ tool: path.basename(__filename), argv, stdin, cwd: process.cwd(), folder: process.env.AXIOTH_LLM_RUN, files, env: Object.keys(process.env).sort(), pid: process.pid }) + '\\n');
const out = (o) => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\\n');
const withStdin = (then) => { let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => { record(s); then(s); }); };
`;
  writeFileSync(join(dir, 'claude'), `#!${process.execPath}
${common}
if (argv[0] === '--version') { out('9.9.9 (Claude Code)'); process.exit(0); }
if (argv[0] === 'auth') { if (mode === 'signed-out') { out({ loggedIn: false, authMethod: 'none' }); process.exit(1); } out({ loggedIn: true, authMethod: 'claude.ai' }); process.exit(0); }
withStdin(() => {
  if (mode === 'hang') return setInterval(() => {}, 1000);
  if (mode === 'garbage') { out('Segmentation fault (not really)'); process.exit(0); }
  if (mode === 'old') { process.stderr.write("error: unknown option '--restricted'\\n"); process.exit(1); }
  out({ type: 'system', subtype: 'init', tools: ['StructuredOutput'], mcp_servers: [] });
  out('a line that is not JSON');
  out(${JSON.stringify(RATE_EVENT)});
  const base = ${JSON.stringify(CLAUDE_RESULT)};
  if (mode === 'badmodel') { out({ ...base, is_error: true, terminal_reason: 'api_error', api_error_status: 404, result: "There's an issue with the selected model. SECRET-ECHO " + argv.join(' '), usage: {} }); process.exit(1); }
  if (mode === 'limit') { out({ ...base, is_error: true, terminal_reason: 'api_error', api_error_status: 429, result: 'Usage limit reached', usage: {} }); process.exit(1); }
  if (mode === 'logout') { out({ ...base, is_error: true, terminal_reason: 'api_error', api_error_status: 401, result: 'Invalid API key · Please run /login', usage: {} }); process.exit(1); }
  if (mode === 'text') { out({ ...base, result: answer }); process.exit(0); }
  out({ ...base, result: answer, structured_output: JSON.parse(answer) });
});
`);
  writeFileSync(join(dir, 'codex'), `#!${process.execPath}
${common}
if (argv[0] === '--version') { out('codex-cli 9.9.9'); process.exit(0); }
${ANSWER_MODELS}
if (argv[0] === 'login') { if (mode === 'signed-out') { out('Not logged in'); process.exit(1); } out('Logged in using ChatGPT'); process.exit(0); }
withStdin(() => {
  process.stderr.write('WARNING: This thread is configured to ask a human for approval.\\n');
  if (mode === 'hang') return setInterval(() => {}, 1000);
  if (mode === 'garbage') { out('panicked at something'); process.exit(0); }
  out({ type: 'thread.started', thread_id: '00000000' });
  out({ type: 'turn.started' });
  const fail = (message) => { out({ type: 'error', message }); out({ type: 'turn.failed', error: { message } }); process.exit(1); };
  if (mode === 'badmodel') return fail("The 'x' model is not supported when using Codex with a ChatGPT account. SECRET-ECHO " + argv.join(' '));
  if (mode === 'limit') return fail("You've hit your usage limit. Try again later.");
  if (mode === 'logout') return fail('Not logged in. Please run codex login.');
  out({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: answer, phase: 'final_answer' } });
  out({ type: 'turn.completed', usage: { input_tokens: 14291, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 235, reasoning_output_tokens: 0 } });
});
`);
  for (const f of ['claude', 'codex']) chmodSync(join(dir, f), 0o755);
  const set = (mode: string, answer?: unknown) => { writeFileSync(join(dir, 'mode'), mode); if (answer !== undefined) writeFileSync(join(dir, 'answer'), typeof answer === 'string' ? answer : JSON.stringify(answer)); };
  set('ok', ANSWER);
  writeFileSync(join(dir, 'calls.jsonl'), '');
  const calls = (): Array<{ argv: string[], tool: string, stdin: string, cwd: string, folder: string, files: Record<string, string>, env: string[], pid: number }> => readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { dir, commands: { codex: join(dir, 'codex'), 'claude-code': join(dir, 'claude') }, set, calls };
}

const SCHEMA = { type: 'object', properties: { title: { type: 'string', minLength: 1 }, widgets: { type: 'array', maxItems: 4, items: { type: 'object', properties: { kind: { enum: ['table', 'chart'] }, sparql: { type: 'string' } }, required: ['kind', 'sparql'], additionalProperties: false } } }, required: ['title', 'widgets'], additionalProperties: false };
/** 제약(minLength, maxItems)을 뺀 것. Claude Code에는 이것이 간다. */
const LOOSE = { type: 'object', properties: { title: { type: 'string' }, widgets: { type: 'array', items: SCHEMA.properties.widgets.items } }, required: ['title', 'widgets'], additionalProperties: false };
const ANSWER = { title: '판매', widgets: [{ kind: 'chart', sparql: 'SELECT ?x WHERE { ?x a ?y }' }] };
// 셸과 옵션으로 읽힐 만한 글. 어느 것도 인자가 되어서는 안 된다.
const SYSTEM = 'SYSTEM-TEXT --dangerously-skip-permissions "; touch /tmp/axioth-cli-pwned; $(id) `id`';
const USER = '--model evil\nUSER-TEXT -c sandbox_mode="danger-full-access" && rm -rf ~';

async function server(t: TestContext, llm: { commands: Record<string, string> }) {
  const { project } = sandbox(t);
  const events: ServerEvent[] = [], logs: string[] = [];
  const s = await startServer({ root: project, port: 0, origins: [DEV], notify: (e) => events.push(e), log: (line: string) => logs.push(line), llm: { codex: { runtime: fakeRuntime }, ...llm } });
  t.after(() => s.close());
  const paired = await pagePair({ call, origin: DEV, port: s.port, scopes: ['llm:run'], codes: () => events.findLast((e) => e.type === 'code')?.code });
  assert.ok('token' in paired && paired.token);
  const run = (body: object) => call(s.port, 'POST', '/v1/llm/run', { origin: DEV, token: paired.token, body: { system: SYSTEM, user: USER, schema: SCHEMA, ...body } });
  const list = async () => (await call(s.port, 'GET', '/v1/llm', { origin: DEV, token: paired.token })).json;
  return { ...s, logs, run, list, token: paired.token };
}

test('the registry lists the local tools first, each with a line about whose login runs where', () => {
  assert.deepEqual(REGISTRY.map((e) => e.id), ['codex', 'claude-code', 'chatgpt', 'anthropic', 'openai', 'gemini', 'openrouter', 'ollama', 'echo']);
  for (const notice of [CLAUDE_NOTICE, CODEX_NOTICE]) assert.match(notice, /내 컴퓨터에 깔린 .+를 내가 직접 로그인한 계정으로 실행합니다\. Axioth는 로그인 정보를 읽거나 보내지 않고/);
});

test('reading what the tools print: the answer, the usage, and failures by name', () => {
  const line = (o: unknown) => JSON.stringify(o);
  // Claude Code: 줄마다 JSON, 마지막 result 줄. 한 덩어리(--output-format json)도 읽는다.
  const ok = { ...CLAUDE_RESULT, result: JSON.stringify(ANSWER), structured_output: ANSWER };
  const expect = { data: ANSWER, usage: { inputTokens: 1244, outputTokens: 616, cachedInputTokens: 867 } };
  assert.deepEqual(readClaude({ code: 0, stdout: [line({ type: 'system', subtype: 'init' }), 'noise', line(ok)].join('\n') + '\n' }), expect);
  assert.deepEqual(readClaude({ code: 0, stdout: line(ok) }), expect);
  assert.deepEqual(readClaude({ code: 0, stdout: line({ ...CLAUDE_RESULT, result: '{"a":1}' }) }).text, '{"a":1}');
  // subtype이 success여도 is_error나 종료 코드가 실패를 말한다.
  const failure = (o: object, code = 1, extra: object[] = []) => { try { readClaude({ code, stdout: [...extra.map(line), line({ ...CLAUDE_RESULT, ...o })].join('\n') }); } catch (e) { assert.ok(e instanceof LlmError); return [e.code, e.extra]; } return null; };
  assert.deepEqual(failure({ is_error: true, api_error_status: 404, result: 'model issue' }), ['upstream_error', { upstreamStatus: 404 }]);
  assert.deepEqual(failure({ is_error: true, api_error_status: 401, result: 'x' }), ['signed_out', { upstreamStatus: 401 }]);
  assert.deepEqual(failure({ is_error: true, api_error_status: 429, result: 'x' }, 1, [RATE_EVENT]), ['upstream_limit', { upstreamStatus: 429, resetsAt: '2026-12-24T05:00:00.000Z' }]);
  assert.deepEqual(failure({ is_error: true, api_error_status: null, result: 'Claude usage limit reached' }), ['upstream_limit', {}]);
  assert.deepEqual(failure({ result: JSON.stringify(ANSWER), structured_output: ANSWER }, 1), ['upstream_error', { detail: 'cli' }]);
  assert.throws(() => readClaude({ code: 0, stdout: 'nothing useful' }), (e) => e instanceof LlmError && e.code === 'upstream_error');
  assert.throws(() => readClaude({ code: 0, stdout: line({ ...CLAUDE_RESULT }) }), (e) => e instanceof LlmError && e.code === 'bad_output' && e.extra.detail === 'empty');

  // Codex: JSONL의 사건들.
  const events = [{ type: 'thread.started' }, { type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: '{"a":1}' } }, { type: 'turn.completed', usage: { input_tokens: 14291, cached_input_tokens: 12000, output_tokens: 235 } }];
  assert.deepEqual(readCodex({ code: 0, stdout: events.map(line).join('\n') }), { text: '{"a":1}', usage: { inputTokens: 14291, outputTokens: 235, cachedInputTokens: 12000 } });
  const codexFailure = (message: string, code = 1) => { try { readCodex({ code, stdout: [line({ type: 'error', message }), line({ type: 'turn.failed', error: { message } })].join('\n') }); } catch (e) { assert.ok(e instanceof LlmError); return [e.code, e.extra]; } return null; };
  assert.deepEqual(codexFailure("The 'x' model is not supported when using Codex with a ChatGPT account."), ['upstream_error', { detail: 'cli' }]);
  assert.deepEqual(codexFailure("You've hit your usage limit."), ['upstream_limit', {}]);
  assert.deepEqual(codexFailure('Not logged in'), ['signed_out', {}]);
  assert.deepEqual(codexFailure('Your access token could not be refreshed. Please log out and sign in again.'), ['signed_out', {}]);
  assert.throws(() => readCodex({ code: 0, stdout: line({ type: 'turn.completed', usage: {} }) }), (e) => e instanceof LlmError && e.code === 'bad_output');
  assert.throws(() => readCodex({ code: 2, stdout: '' }), (e) => e instanceof LlmError && e.code === 'upstream_error');
  // 실패의 글은 이름을 고르는 데만 쓰인다.
  assert.deepEqual(Object.keys(errorFromText('secret text with rate limit', undefined).extra), []);
});

test('Codex and Claude Code run with fixed arguments; the page\'s text goes in by stdin and files, never as arguments', { skip: posix ? false : '가짜 실행 파일은 POSIX에서만 만든다' }, async (t) => {
  const fake = fakes(t);
  process.env.OPENAI_API_KEY = 'sk-ENV-OPENAI-MUST-NOT-PASS';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-ENV-MUST-NOT-PASS';
  process.env.CODEX_HOME = join(fake.dir, 'codex-home');
  mkdirSync(process.env.CODEX_HOME);
  t.after(() => { delete process.env.OPENAI_API_KEY; delete process.env.ANTHROPIC_API_KEY; delete process.env.CODEX_HOME; });
  const s = await server(t, { commands: fake.commands });

  // 목록: 깔려 있고 로그인했다. 감지는 --version과 로그인 상태 명령뿐이다(모델을 부르지 않는다).
  const l = await s.list();
  assert.deepEqual(l.drivers[1], { account: 'ready', login: process.platform === 'linux', id: 'claude-code', label: 'Claude Code (내 Claude 요금제)', kind: 'cli', notice: CLAUDE_NOTICE, installed: true, signedIn: true, models: ['sonnet', 'haiku', 'opus'], defaultModel: 'sonnet', ready: true });
  if (!NO_BOX) assert.deepEqual(l.drivers[0], { account: 'ready', login: true, id: 'codex', label: 'Codex (내 ChatGPT 요금제)', kind: 'cli', notice: CODEX_NOTICE, installed: true, signedIn: true, models: ['m-first', 'm-second', 'm-third'], defaultModel: 'm-first', ready: true });
  assert.equal(l.default, TOOLS[0]);
  assert.deepEqual(fake.calls(), []);
  assert.equal(l.drivers[1].experimental, undefined);

  // Codex: 격리 안에서 돈다. 작업 폴더는 언제나 /work이고, 환경 변수는 바깥의 것이 하나도 없다.
  if (!NO_BOX) {
    const c = await s.run({ driver: 'codex' });
    assert.deepEqual([c.status, c.json.data, c.json.usage, c.json.model], [200, ANSWER, { inputTokens: 14291, outputTokens: 235 }, 'm-first'], c.text);
    const codex = fake.calls().at(-1) ?? assert.fail();
    const argv = (model: string) => ['exec', '-c', `model="${model}"`, ...CODEX_ARGS.slice(1)];
    assert.deepEqual(codex.argv, argv('m-first'));
    assert.equal(codex.argv[codex.argv.indexOf('analytics.enabled=false') - 1], '-c');
    assert.equal(codex.stdin, `${SYSTEM}\n\n${USER}`);
    assert.equal(codex.cwd, '/work');
    assert.deepEqual(codex.files, { 'schema.json': JSON.stringify(SCHEMA) });
    assert.deepEqual(codex.env.filter((n) => n !== 'PWD'), ['CODEX_HOME', 'CODEX_REFRESH_TOKEN_URL_OVERRIDE', 'HOME', 'LANG', 'PATH', 'SSL_CERT_FILE']);
    // 모델은 목록에 있는 것만 고른다. 숨은 모델은 목록에 없다.
    const second = await s.run({ driver: 'codex', model: 'm-second' });
    assert.deepEqual([second.status, second.json.model, (fake.calls().at(-1) ?? assert.fail()).argv], [200, 'm-second', argv('m-second')], second.text);
    for (const model of ['gpt-x', 'm-hidden']) { const r = await s.run({ driver: 'codex', model }); assert.deepEqual([r.status, r.json.allowed], [400, ['m-first', 'm-second', 'm-third']]); }
  }

  // Claude Code.
  const k = await s.run({ driver: 'claude-code', model: 'haiku' });
  assert.deepEqual([k.status, k.json.data, k.json.usage, k.json.model], [200, ANSWER, { inputTokens: 1244, outputTokens: 616, cachedInputTokens: 867 }, 'haiku'], k.text);
  const claude = fake.calls().at(-1) ?? assert.fail();
  assert.deepEqual(claude.argv, ['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
    '--system-prompt-file', join(claude.cwd, 'system.txt'), '--json-schema', JSON.stringify(LOOSE), '--model', 'haiku']);
  assert.equal(claude.stdin, USER);
  assert.deepEqual(claude.files, { 'system.txt': SYSTEM });
  // 모델을 적지 않으면 sonnet. 목록에 없는 모델은 거절.
  assert.equal((await s.run({ driver: 'claude-code' })).json.model, 'sonnet');
  assert.deepEqual((fake.calls().at(-1) ?? assert.fail()).argv.slice(-2), ['--model', 'sonnet']);
  assert.equal((await s.run({ driver: 'claude-code', model: 'claude-fable-5-2' })).status, 400);
  // 구조화 출력이 없고 글만 온 경우에도 읽는다.
  fake.set('text');
  assert.deepEqual((await s.run({ driver: 'claude-code' })).json.data, ANSWER);
  fake.set('ok');

  // 두 도구 모두: 페이지의 글은 어느 인자에도 없다. 빈 임시 폴더에서 돌고, 끝나면 폴더가 없다. 환경 변수는 고른 것만.
  for (const call of fake.calls()) {
    for (const arg of call.argv) for (const text of ['SYSTEM-TEXT', 'USER-TEXT', 'dangerously', 'danger-full-access', 'evil', 'touch', '$(id)']) assert.ok(!arg.includes(text), `${call.tool}: ${arg}`);
    assert.ok(!call.env.includes('OPENAI_API_KEY') && !call.env.includes('ANTHROPIC_API_KEY') && !call.env.includes('AXIOTH_CONFIG_DIR'));
    if (call.tool === 'codex') continue;
    assert.match(call.cwd, /axioth-llm-/);
    assert.ok(call.env.every((key) => [...PASSED_ENV, 'CLAUDE_CONFIG_DIR', RUN_MARK].includes(key)), call.env.join(' '));
  }
  assert.deepEqual(leftFolders(), []);
  assert.equal(existsSync('/tmp/axioth-cli-pwned'), false);

  // 실패의 이름. 도구가 낸 글(인자를 되비치게 했다)은 응답에 없다.
  const texts = [];
  for (const [mode, expected] of [['badmodel', { codex: [502, 'upstream_error', { detail: 'cli' }], 'claude-code': [502, 'upstream_error', { upstreamStatus: 404 }] }],
    ['limit', { codex: [429, 'upstream_limit', {}], 'claude-code': [429, 'upstream_limit', { upstreamStatus: 429, resetsAt: '2026-12-24T05:00:00.000Z' }] }],
    ['logout', { codex: [409, 'signed_out', { reason: 'signed_out', detail: 'run_codex_once' }], 'claude-code': [409, 'signed_out', { reason: 'signed_out', upstreamStatus: 401 }] }],
    ['garbage', { codex: [502, 'bad_output', { detail: 'empty' }], 'claude-code': [502, 'upstream_error', { detail: 'cli' }] }]] as const) {
    fake.set(mode);
    for (const driver of TOOLS) {
      const r = await s.run({ driver });
      texts.push(r.text);
      const { ms, model, ok, error, driver: d, ...extra } = r.json;
      assert.deepEqual([r.status, error, extra], expected[driver], `${driver} ${mode}: ${r.text}`);
    }
  }
  // 옛 판(--restricted를 모르는 claude): 실패로 끝난다.
  fake.set('old');
  assert.equal((await s.run({ driver: 'claude-code' })).json.error, 'upstream_error');
  // 스키마에 맞지 않는 답은 돌려주지 않는다(제약은 도구에 보내지 않았지만 여기서 검사한다).
  fake.set('ok', { title: '', widgets: [] });
  for (const driver of TOOLS) { const r = await s.run({ driver }); texts.push(r.text); assert.deepEqual([r.json.error, r.json.detail, r.json.path], ['bad_output', 'schema', '/title'], driver); }
  fake.set('ok', 'I cannot answer that.');
  if (!NO_BOX) assert.deepEqual([(await s.run({ driver: 'codex' })).json.error, (await s.run({ driver: 'codex' })).json.detail], ['bad_output', 'not_json']);
  for (const text of texts) for (const secret of ['SECRET-ECHO', 'SYSTEM-TEXT', 'USER-TEXT', 'MUST-NOT-PASS']) assert.ok(!text.includes(secret), text);
  for (const secret of ['SYSTEM-TEXT', 'USER-TEXT', '판매']) assert.ok(!s.logs.join('\n').includes(secret));

  // 시간 초과와 취소: 프로세스가 끝나고 폴더가 지워진다.
  fake.set('hang', ANSWER);
  const idle = async () => { for (let i = 0; i < 200 && (await s.list()).limits.busy; i++) await new Promise((x) => setTimeout(x, 25)); };
  for (const driver of TOOLS) {
    const r = await s.run({ driver, timeoutMs: 1000 });
    assert.deepEqual([r.status, r.json.error], [504, 'timeout'], driver);
    await idle();
    assert.deepEqual(leftFolders(), []);
    assert.equal(running(fake.dir), false);
  }
  const pending = s.run({ driver: TOOLS[0] });
  const before = fake.calls().length;
  for (let i = 0; i < 400 && fake.calls().length === before; i++) await new Promise((x) => setTimeout(x, 25));
  assert.deepEqual((await call(s.port, 'POST', '/v1/llm/cancel', { origin: DEV, token: s.token, body: {} })).json, { ok: true, cancelled: true });
  assert.equal((await pending).json.error, 'cancelled');
  await idle();
  assert.deepEqual(leftFolders(), []);
  assert.equal(running(fake.dir), false);
});

test('a tool that is missing or signed out is listed as such and does not run', { skip: posix ? false : '가짜 실행 파일은 POSIX에서만 만든다' }, async (t) => {
  // 없음.
  const none = await server(t, { commands: { codex: '/nonexistent/axioth-test/codex', 'claude-code': '/nonexistent/axioth-test/claude' } });
  const n = await none.list();
  assert.deepEqual(n.drivers.slice(0, 2).map((d) => [d.id, d.installed, d.signedIn, d.ready, d.detail]), [
    ['codex', false, false, false, 'Codex를 찾지 못했습니다. 설치하고 터미널에서 codex login을 실행한 뒤 다시 띄우세요.'],
    ['claude-code', false, false, false, 'Claude Code를 찾지 못했습니다. 설치하고 터미널에서 claude를 실행해 로그인한 뒤 다시 띄우세요.']]);
  assert.equal(n.default, null);
  for (const driver of TOOLS) { const r = await none.run({ driver }); assert.deepEqual([r.status, r.json.error, r.json.reason], [409, 'not_installed', 'not_found'], driver); }
  // 로그아웃.
  const fake = fakes(t);
  fake.set('signed-out');
  const out = await server(t, { commands: fake.commands });
  const o = await out.list();
  const state = (d: HttpResult<'/v1/llm'>['json']['drivers'][number]) => [d.id, d.installed, d.signedIn, d.ready, d.detail];
  if (!NO_BOX) assert.deepEqual(state(o.drivers[0]), ['codex', true, false, false, 'Codex에 로그인하지 않았습니다. 터미널에서 codex login을 실행하세요(로그인이 파일이 아니라 운영체제의 열쇠고리에 있으면 쓸 수 없습니다).']);
  assert.deepEqual(state(o.drivers[1]), ['claude-code', true, false, false, 'Claude Code에 로그인하지 않았습니다. 터미널에서 claude를 실행해 로그인하세요.']);
  for (const driver of TOOLS) { const r = await out.run({ driver }); assert.deepEqual([r.status, r.json.error], [409, 'signed_out'], driver); }
  // 감지만 했다: 실행(표준 입력을 읽는 호출)은 한 번도 없었다.
  assert.deepEqual(fake.calls(), []);
});
