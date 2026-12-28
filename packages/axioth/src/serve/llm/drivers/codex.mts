import type { Driver, DriverStatus } from '../driver.mjs';
import type { CommandResult, CommandOptions } from '../process.mjs';

export interface CodexRuntime {
  exe: string;
  inner?: string;
  read: string[][];
  write?: string[][];
  versions: string[];
}
export interface CodexOptions {
  file: string | null;
  runtime?: (file: string) => CodexRuntime | null;
  bwrap?: string | null;
  args?: string[];
  watch?: (() => CommandOptions['watch']) | null;
}
interface CatalogModel extends Record<string, unknown> { slug: string, priority: number }
// Codex 드라이버. 사용자가 이 컴퓨터에 깔고 직접 로그인한 codex를 그대로 실행한다(codex exec). ChatGPT 요금제로 로그인했으면 그 요금제의 사용량을 쓴다.
// Axioth는 로그인 정보를 읽지 않고, 그 프로그램을 고치지 않는다.
//
// 인자는 여기 적힌 그대로다(실측: experiments/byo-llm). 페이지의 글이 들어가는 자리:
//   시스템 글과 사용자 글   표준 입력(이 도구는 시스템 글을 따로 받지 않아, 둘을 이어 넘긴다)
//   스키마                  작업 폴더의 파일(--output-schema)
//
// 모델이 무엇을 시켜도 이 컴퓨터의 파일이 답에 들어올 수 없어야 한다. codex는 명령을 실행하고 파일을 읽는 도구를 가진 에이전트이고,
// 제 샌드박스(--sandbox read-only)는 쓰기만 막는다: 읽기는 디스크 전체가 열려 있다. 그래서 세 겹으로 막는다.
//   1. 운영체제의 격리(../isolate.mjs): codex가 보는 파일은 codex 자신, 이 실행의 작업 폴더, 로그인 파일(auth.json), 인증서 묶음, 이름 풀이 설정뿐이다.
//      모두 읽기만 되고, 그 밖의 파일은 없다. 셸도 없다. codex가 새 도구를 갖게 되어도 이 겹은 그대로다. 사용자의 AGENTS.md, 설정, 훅, 기억도 여기서 빠진다.
//   2. 권한 프로필(PROFILE): 1에 어쩔 수 없이 남는 로그인 파일을, codex가 제 도구와 명령에 거는 샌드박스에서 거부한다. 작업 폴더만 읽힌다.
//   3. 도구를 끈다(OFF와 모델 목록): 모델에게 파일, 명령, 하위 에이전트에 닿는 도구가 주어지지 않는다. 남는 것은 request_user_input(답할 사람이 없는 물음) 하나다.
//      기능을 끄는 것(--disable)만으로는 모자란다. codex는 모델마다 딸린 정보(models.json)를 보고 도구를 더하고, 요즘 모델은 거기서 exec, spawn_agent, apply_patch를 켠다.
//      그래서 codex 자신이 가진 목록을 받아 그 칸들을 비우고, 실행할 모델 하나만 담아 돌려준다(model_catalog_json). 이 목록을 주면 codex는 서버의 목록을 받지 않는다.
//      그래도 도구를 쓴 사건이 출력에 보이면 그 자리에서 실행을 끊는다(watchCodex).
// 2와 3은 codex가 지키는 것이라 판이 바뀌면 달라질 수 있다. 그래서 시험(test/serve-llm-codex.test.mjs가 진짜 codex로 본다)을 지난 판만 실행한다(VERIFIED).
// 격리를 만들 수 없거나(Linux가 아니다, bubblewrap이 없다) 확인하지 않은 판이면 "쓸 수 없음"과 그 이유를 돌려주고 실행하지 않는다.
// 그 밖에: --ignore-user-config, --ephemeral(세션을 남기지 않음), --skip-git-repo-check(빈 폴더에서 돈다).
// 환경 변수의 API 키(OPENAI_API_KEY)는 넘기지 않는다: 사용자가 그 도구에 로그인한 자격으로만 돈다.
// 모델 이름은 코드에 적지 않았다. codex가 가진 목록에서 읽고, 계정에 보이는 것으로 좁힌다(selectable).
// 알아 둘 것(실측): 이 도구는 짧은 글에도 입력 수천에서 만 몇천 토큰을 쓴다(자체 문맥. experiments/byo-llm). 응답의 usage에 그대로 나온다.
import { closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { LlmError, MODEL_NAME } from '../driver.mjs';
import { BWRAP, isolated } from '../isolate.mjs';
import { runCommand } from '../process.mjs';
import { errorFromText, jsonLines, probe } from './cli.mjs';

/** 진짜 codex로 격리 시험을 지난 판. 새 판은 AXIOTH_TEST_CODEX=<그 판의 codex>로 test/serve-llm-codex.test.mjs를 돌려 통과한 뒤에 더한다. */
export const VERIFIED = ['0.178.0'];
/** 끄는 기능들. 모델에 딸린 정보가 켜는 도구는 이것으로 꺼지지 않는다(tame). */
const OFF = ['shell_tool', 'unified_exec', 'view_image', 'multi_agent', 'goals', 'apps', 'plugins', 'hooks', 'browser_use', 'computer_use', 'image_generation', 'memories', 'sleep_tool', 'code_mode_host', 'tool_suggest'];
/** 어디도 읽지 못하고, 작업 폴더만 읽는다. 허락을 물을 사람이 없으므로 샌드박스 밖의 실행은 언제나 거절된다. */
const PROFILE = ['-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'default_permissions="axioth"',
  '-c', 'permissions.axioth={filesystem={":root"="deny",":workspace_roots"={"."="read"}}}'];
/** 도구를 비운 모델 목록과, 하위 에이전트를 끄는 설정(둘 다 codex의 공식 설정이다). */
const CATALOG = '/opt/codex/models.json', TAMED = ['-c', `model_catalog_json="${CATALOG}"`, '-c', 'agents.enabled=false'];
/** codex가 실행마다 보내는 사용 통계를 끈다: ab.chatgpt.com의 수치와, ChatGPT 로그인일 때 chatgpt.com의 사건 기록(실측). */
const NO_STATS = ['-c', 'analytics.enabled=false'];
export const CODEX_ARGS = ['exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', ...PROFILE, ...TAMED, ...NO_STATS, ...OFF.flatMap((f) => ['--disable', f]), '--output-schema', '/work/schema.json', '--json', '-'];

/** 격리 안의 자리들. */
const BIN = '/opt/codex/bin/codex', INNER_BWRAP = '/opt/codex/codex-resources/bwrap', HOME = '/home/user', CODEX_HOME = `${HOME}/.codex`, CERTS = '/etc/ssl/certs/ca-certificates.crt';
/** 배포판마다의 공인 인증서 묶음. */
const CA_BUNDLES = [CERTS, '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem'];
/** codex가 로그인을 갱신하는 주소. 격리 안에서는 닿지 않게 한다. */
const LOGIN_HOST = 'auth.openai.com';
/**
 * 로그인을 갱신하러 갈 주소를 이것으로 바꾼다. http가 아니라서 codex가 요청을 만들다가 실패한다: 어디에도 연결하지 않고, 갱신 토큰이 나가지 않는다
 * (127.0.0.1의 닫힌 포트로 두면, 그 포트를 듣는 프로그램이 있을 때 토큰을 평문으로 받는다). 실패의 글에 이 주소가 실려, 로그인이 만료된 것임을 알아본다.
 */
export const NO_RENEWAL = 'axioth-no-login-renewal:/';
const TARGETS: Record<string, string> = { x64: 'x86_64-unknown-linux-musl', arm64: 'aarch64-unknown-linux-musl' };

const isElf = (file: string) => {
  const fd = openSync(file, 'r');
  try { const b = Buffer.alloc(4); readSync(fd, b, 0, 4, 0); return b.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])); } finally { closeSync(fd); }
};
/**
 * 깔린 codex에서 진짜 실행 파일과, 그 곁에 함께 온 bubblewrap을 찾는다(codex가 제 샌드박스를 만드는 데 쓴다).
 * npm으로 깐 것은 PATH의 것이 node 스크립트이고, 진짜 실행 파일은 플랫폼 꾸러미 안에 있다(그 스크립트가 찾는 방식 그대로다).
 * @returns {{ exe: string, inner?: string, read: [string, string][], write?: [string, string][], versions: string[] } | null} 아는 꼴이 아니면 null
 */
export function codexRuntime(file: string) {
  try {
    let exe = realpathSync(file);
    if (basename(exe) === 'codex.js') exe = join(dirname(createRequire(exe).resolve(`@openai/codex-linux-${process.arch}/package.json`)), 'vendor', TARGETS[process.arch], 'bin', 'codex');
    const inner = join(dirname(exe), '..', 'codex-resources', 'bwrap');
    return isElf(exe) && existsSync(inner) ? { exe: BIN, inner: INNER_BWRAP, read: [[exe, BIN], [inner, INNER_BWRAP]], versions: VERIFIED } : null;
  } catch { return null; }
}
export const CODEX_NOTICE = '내 컴퓨터에 깔린 Codex를 내가 직접 로그인한 계정으로 실행합니다. Axioth는 로그인 정보를 읽거나 보내지 않고, 사용량은 내 ChatGPT 요금제(또는 내 OpenAI 계정)에서 나갑니다.';

/** 모델에 딸린 정보에서 도구를 켜는 칸을 비운다. */
const tame = ({ multi_agent_version, multi_agent_reasoning_effort, ...m }: CatalogModel) => ({ ...m, visibility: 'list', shell_type: 'disabled', apply_patch_tool_type: null, tool_mode: 'direct', experimental_supported_tools: [],
  supports_search_tool: false, node_repl_disabled: true, input_modalities: ['text'], upgrade: null });

/** codex debug models --bundled의 출력을 읽는다: codex가 사용자에게 보이는 모델들, codex가 매긴 순서로(맨 앞이 기본값이다). 아는 꼴이 아니면 빈 목록. */
function readCatalog(text: string): CatalogModel[] {
  try {
    const { models }: { models: CatalogModel[] } = JSON.parse(text);
    return models.filter((m) => m?.visibility === 'list' && typeof m.slug === 'string' && MODEL_NAME.test(m.slug)).sort((a, b) => a.priority - b.priority);
  } catch { return []; }
}

/**
 * 고를 수 있는 모델의 이름. ChatGPT 로그인이면 계정마다 보이는 모델이 다르다: codex가 받아 둔 목록(models_cache.json)이 있으면 거기 보이는 것만, 그 순서로 남긴다.
 * 그 파일에서는 이름, 보임, 순서만 쓴다. 없거나 읽지 못하면 codex가 가진 목록 그대로다.
 */
async function selectable(catalog: CatalogModel[], chatgpt: boolean) {
  if (!chatgpt) return catalog.filter((m) => m.supported_in_api !== false).map((m) => m.slug);
  const all = catalog.map((m) => m.slug);
  try {
    const mine = readCatalog(await readFile(join(codexHome(), 'models_cache.json'), 'utf8')).map((m) => m.slug).filter((s) => all.includes(s));
    return mine.length ? mine : all;
  } catch { return all; }
}
const codexHome = () => process.env.CODEX_HOME || join(homedir(), '.codex');

/** 실행할 파일들이 감지할 때 본 그것인지 대 보는 값: 링크를 푼 경로, 장치, inode, 크기, 고친 시각과 바뀐 시각. */
function identity(rt: CodexRuntime) {
  return [rt.exe, rt.inner].filter((name): name is string => Boolean(name)).map((inBox) => {
    const file = realpathSync(rt.read.find(([, at]) => at === inBox)?.[0] ?? inBox), s = statSync(file, { bigint: true });
    return [file, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('|');
  }).join('\n');
}
const sameFiles = (rt: CodexRuntime, seen: string) => { try { return identity(rt) === seen; } catch { return false; } };

const failure = (text: unknown) => String(text ?? '').includes(NO_RENEWAL) ? new LlmError('signed_out') : errorFromText(text, undefined);
/** 답을 내는 데 쓰이는 사건들. tool_call은 도구를 부른 것이고(없는 도구라 거절된 것도 이것이다), 그 밖의 것(command_execution, file_change, mcp_tool_call, collab_tool_call, web_search와 새로 생길 것)은 도구가 돈 것이다. */
const HARMLESS = new Set(['agent_message', 'reasoning', 'error', 'todo_list']);
/** 도구를 부르는 것을 몇 번까지 봐 주는가. 부를 때마다 모델에 요청이 하나 더 간다. 모델이 한두 번 헛부르고 제대로 답하는 것은 살린다. */
export const TOOL_CALLS = 2;
/**
 * 실행 하나를 지켜보는 함수를 만든다. 출력의 한 줄을 보고, 끊어야 하면 그 까닭을 돌려준다.
 *   도구가 돈 사건: 있어서는 안 된다. 하위 에이전트라면 두는 만큼 사용량이 불어난다. 바로 끊는다.
 *   도구를 부른 사건: 도구가 없어도 거듭 부르게 하면 사용량이 불어난다. TOOL_CALLS번을 넘으면 끊는다.
 *   막아 둔 갱신: 로그인이 만료됐다. codex는 여러 번 다시 해 보지만(실측 16초) 될 일이 아니다.
 */
export function watchCodex() {
  const calls = new Set();
  return (line: string) => {
    const [e] = jsonLines(line), type = e?.item?.type;
    if (type === 'tool_call') calls.add(e.item?.id);
    if (calls.size > TOOL_CALLS || (/^item\./.test(e?.type) && type !== 'tool_call' && !HARMLESS.has(type ?? ''))) return new LlmError('upstream_error', { detail: 'tool_blocked' });
    if (e?.type === 'error' && String(e.message).includes(NO_RENEWAL)) return new LlmError('signed_out');
  };
}

/** 실행 결과(표준 출력의 JSONL)에서 답을 읽는다: item.completed(agent_message)가 답, turn.completed가 사용량, error와 turn.failed가 실패다. */
export function readCodex({ code, stdout }: Pick<CommandResult, 'code' | 'stdout'>) {
  const lines = jsonLines(stdout);
  const failed = lines.findLast((l) => l.type === 'turn.failed') ?? lines.findLast((l) => l.type === 'error');
  if (failed || code !== 0) throw failure(failed?.error?.message ?? failed?.message);
  const message = lines.findLast((l) => l.type === 'item.completed' && l.item?.type === 'agent_message');
  if (typeof message?.item?.text !== 'string') throw new LlmError('bad_output', { detail: 'empty' });
  const u = lines.findLast((l) => l.type === 'turn.completed')?.usage ?? {};
  return { text: message.item.text, usage: { ...(Number.isFinite(u.input_tokens) ? { inputTokens: u.input_tokens } : {}), ...(Number.isFinite(u.output_tokens) ? { outputTokens: u.output_tokens } : {}),
    ...(Number.isFinite(u.cached_input_tokens) && u.cached_input_tokens > 0 ? { cachedInputTokens: u.cached_input_tokens } : {}) } };
}

/** 모델 목록은 모델마다 딸린 지시문까지 담아 1MB쯤이다. */
const CATALOG_BYTES = 16 * 1024 * 1024;
const CHANGED = '확인한 뒤에 Codex의 실행 파일이 바뀌어 실행하지 않았습니다. 잠시 뒤 다시 하세요.';
const unusable = (reason: DriverStatus['reason'], detail: string) => ({ installed: false, signedIn: false, models: [], defaultModel: null, reason, detail });

/**
 * @param {{ file: string | null, runtime?: typeof codexRuntime, bwrap?: string | null, args?: string[], watch?: typeof watchCodex | null }} options
 *   file: 시작할 때 정한 실행 파일의 절대 경로(없으면 null). 나머지는 시험용이다: runtime(가짜 실행 파일을 격리 안에 붙이는 법), bwrap(격리를 만드는 프로그램), args(가짜 모델 서버를 가리키는 설정을 더하거나 막는 겹을 하나씩 뺀 인자), watch(도구 사건에서 끊지 않게).
 * @returns {import('../driver.mjs').Driver}
 */
export function codexDriver({ file, runtime = codexRuntime, bwrap = BWRAP, args = CODEX_ARGS, watch = watchCodex }: CodexOptions): Driver {
  /** 감지가 확인한 것: 실행 파일들의 정체와, 그 실행 파일이 가진 모델 목록. 실행은 이것과 같은 파일일 때만 한다. */
  let checked: { files: string, catalog: CatalogModel[] } | null = null;
  /**
   * 격리 안에서 codex를 실행하는 인자. dir: 이 실행의 임시 폴더. 그 안의 work가 격리 안의 작업 폴더(/work)가 된다.
   * 바깥에 쓸 수 있는 자리는 하나도 없다. 로그인 파일도 읽기만 되게 붙인다(여기서 읽지는 않는다. 자리만 알려 준다).
   * 로그인의 갱신은 격리 안에서 하지 못하게 막는다: 갱신하면 옛 토큰이 무효가 되는데 새 토큰을 사용자의 파일에 적을 수 없어(실측: EBUSY), 사용자의 로그인이 풀린다.
   * 갱신할 때가 지났으면 실행이 signed_out으로 끝나고, 사용자가 터미널에서 codex를 한 번 쓰면 codex가 스스로 갱신한다.
   */
  const boxed = (rt: CodexRuntime, dir: string, argv: string[], files: Record<string, string> = {}, catalog?: ReturnType<typeof tame>[]) => {
    mkdirSync(join(dir, 'work'), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'work', name), text, { mode: 0o600 });
    writeFileSync(join(dir, 'hosts'), `127.0.0.1 localhost\n0.0.0.0 ${LOGIN_HOST}\n`);
    if (catalog) writeFileSync(join(dir, 'models.json'), JSON.stringify({ models: catalog }));
    const login = join(codexHome(), 'auth.json');
    const ca = CA_BUNDLES.find((p) => existsSync(p));
    return isolated({
      read: [...rt.read, [join(dir, 'work'), '/work'], [join(dir, 'hosts'), '/etc/hosts'], ...(catalog ? [[join(dir, 'models.json'), CATALOG]] : []), ...(existsSync('/etc/resolv.conf') ? [[realpathSync('/etc/resolv.conf'), '/etc/resolv.conf']] : []),
        ...(ca ? [[realpathSync(ca), CERTS]] : []), ...(existsSync(login) ? [[realpathSync(login), `${CODEX_HOME}/auth.json`]] : [])],
      write: rt.write, dirs: [CODEX_HOME], cwd: '/work',
      env: { HOME, CODEX_HOME, PATH: '/nonexistent', LANG: 'C.UTF-8', SSL_CERT_FILE: CERTS, CODEX_REFRESH_TOKEN_URL_OVERRIDE: NO_RENEWAL }, command: [rt.exe, ...argv],
    });
  };
  // codex의 샌드박스(권한 프로필)는 격리 안에서 격리를 한 번 더 만든다. 바깥 것은 되고 안쪽 것은 막는 컴퓨터가 있어(Ubuntu의 AppArmor 규칙), 판을 물을 때 안쪽까지 만들어 본다.
  const nested = (rt: CodexRuntime) => rt.inner ? { ...rt, exe: rt.inner } : rt;
  const NESTED_ARGS = ['--unshare-user', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--'];
  return {
    id: 'codex', label: 'Codex (내 ChatGPT 요금제)', kind: 'cli', notice: CODEX_NOTICE, file,
    // 감지 규칙: 격리 안에서 codex --version이 확인한 판을 내면 쓸 수 있고, codex login status가 0으로 끝나며 "Logged in"(ChatGPT)이나 "API key configured"(사용자가 codex에 넣은 API 키)를 내면 로그인한 것이다.
    // 실행과 같은 격리 안에서 묻는다: 격리를 만들 수 없는 컴퓨터는 여기서 걸린다.
    async detect({ signal } = {}) {
      if (!file || !existsSync(file)) return unusable('not_found', 'Codex를 찾지 못했습니다. 설치하고 터미널에서 codex login을 실행한 뒤 다시 띄우세요.');
      if (process.platform !== 'linux') return unusable('unsupported_os', '이 운영체제에서는 Codex를 쓸 수 없습니다. 내 파일이 읽히지 않게 가두는 방법을 Linux(WSL 포함)에서만 확인했습니다. OpenAI API 키는 쓸 수 있습니다.');
      if (!bwrap) return unusable('no_isolation', 'Codex를 가둘 bubblewrap이 없어 쓸 수 없습니다. 배포판의 bubblewrap 꾸러미를 설치하세요(/usr/bin/bwrap).');
      const rt = runtime(file);
      if (!rt) return unusable('unsupported_version', '깔린 Codex의 꼴을 알지 못해 쓸 수 없습니다. npm으로 설치한 Codex(@openai/codex)에서 확인했습니다.');
      let files;
      try { files = identity(rt); } catch { return unusable('unsupported_version', '깔린 Codex를 읽지 못해 쓸 수 없습니다.'); }
      const ask = (it: CodexRuntime, argv: string[], maxOutput?: number) => probe(bwrap, (dir) => boxed(it, dir, argv), { signal, maxOutput });
      const [version, login, bundled] = await Promise.all([ask(nested(rt), [...(rt.inner ? [...NESTED_ARGS, rt.exe] : []), '--version']), ask(rt, ['login', 'status']), ask(rt, ['debug', 'models', '--bundled'], CATALOG_BYTES)]);
      const v = version?.code === 0 ? /^codex-cli (\S+)\s*$/m.exec(version.stdout)?.[1] : undefined;
      if (!v) return unusable('no_isolation', 'Codex를 가둔 채로 실행하지 못해 쓸 수 없습니다. 이 컴퓨터가 bubblewrap의 격리(사용자 이름 공간)를 막고 있을 수 있습니다(Ubuntu의 AppArmor 등).');
      if (!rt.versions.includes(v)) return unusable('unsupported_version', `Codex ${v.slice(0, 40)}은 내 파일이 읽히지 않는지 확인하지 않은 판이라 쓰지 않습니다. 확인한 판: ${rt.versions.join(', ')}. OpenAI API 키는 쓸 수 있습니다.`);
      const catalog = bundled?.code === 0 ? readCatalog(bundled.stdout) : [];
      if (!catalog.length) return unusable('unsupported_version', 'Codex의 모델 목록을 읽지 못해 쓸 수 없습니다. 이 목록으로 모델의 도구를 끕니다.');
      if (!sameFiles(rt, files)) return unusable('unsupported_version', CHANGED);
      checked = { files, catalog };
      const text = login ? login.stdout + login.stderr : '';
      const account = /API key/i.test(text) ? 'api_key'
        : /expired/i.test(text) ? 'expired'
          : /permission denied|EACCES/i.test(text) ? 'permission'
            : login?.code === 0 && /^\s*Logged in (using|with) ChatGPT/im.test(text) ? 'ready'
              : /not logged in/i.test(text) ? 'signed_out' : 'failed';
      const signedIn = account === 'ready' || (account === 'api_key' && login?.code === 0);
      const models = signedIn ? await selectable(catalog, /^\s*Logged in/m.test(text)) : [];
      return { installed: true, signedIn, account, models, defaultModel: models[0] ?? null, ...(signedIn ? {} : { detail: 'Codex에 로그인하지 않았습니다. 터미널에서 codex login을 실행하세요(로그인이 파일이 아니라 운영체제의 열쇠고리에 있으면 쓸 수 없습니다).' }) };
    },
    async run({ model, system, user, schema, signal }) {
      const rt = file && bwrap ? runtime(file) : null, chosen = checked?.catalog.find((m) => m.slug === model);
      if (!bwrap || !rt || !checked || !chosen) throw new LlmError('not_installed', { reason: file && existsSync(file) ? 'unsupported_version' : 'not_found' });
      // 감지하고 나서 실행 파일이 바뀌었으면(그 사이의 업데이트, 링크 바꿔치기) 확인하지 않은 것이다. 다음 감지가 새 파일을 본다.
      if (!sameFiles(rt, checked.files)) throw new LlmError('not_installed', { reason: 'unsupported_version', detail: CHANGED });
      try { return readCodex(await runCommand({
        file: bwrap, watch: watch?.(), input: system ? `${system}\n\n${user}` : user, signal,
        // 모델 이름은 codex가 가진 목록에 있는 것뿐이고, 따옴표가 들어갈 수 없다(MODEL_NAME).
        args: (dir) => boxed(rt, dir, [args[0], '-c', `model="${chosen.slug}"`, ...args.slice(1)], { 'schema.json': JSON.stringify(schema) }, [tame(chosen)]),
      })); } catch (e) {
        // 격리 안에서는 로그인을 갱신하지 않으므로, 만료된 것도 여기로 온다. 사용자가 터미널에서 codex를 한 번 쓰면 풀린다.
        if (e instanceof LlmError && e.code === 'signed_out') e.extra.detail = 'run_codex_once';
        throw e;
      }
    },
  };
}
