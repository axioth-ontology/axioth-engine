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
//   3. 도구를 끈다(OFF): 모델에게 파일이나 명령에 닿는 도구가 주어지지 않는다.
// 2와 3은 codex가 지키는 것이라 판이 바뀌면 달라질 수 있다. 그래서 시험(test/serve-llm-codex.test.mjs가 진짜 codex로 본다)을 지난 판만 실행한다(VERIFIED).
// 격리를 만들 수 없거나(Linux가 아니다, bubblewrap이 없다) 확인하지 않은 판이면 "쓸 수 없음"과 그 이유를 돌려주고 실행하지 않는다.
// 그 밖에: --ignore-user-config, --ephemeral(세션을 남기지 않음), --skip-git-repo-check(빈 폴더에서 돈다).
// 환경 변수의 API 키(OPENAI_API_KEY)는 넘기지 않는다: 사용자가 그 도구에 로그인한 자격으로만 돈다.
// 모델은 정하지 않는다(도구의 기본값). 쓸 수 있는 모델이 계정마다 달라 목록을 코드에 적지 않았다.
// 알아 둘 것(실측): 이 도구는 60토큰쯤의 글에도 입력 약 14,000토큰을 쓴다(자체 문맥). 응답의 usage에 그대로 나온다.
import { closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { LlmError } from '../driver.mjs';
import { BWRAP, isolated } from '../isolate.mjs';
import { runCommand } from '../process.mjs';
import { errorFromText, jsonLines, probe } from './cli.mjs';

/** 진짜 codex로 격리 시험을 지난 판. 새 판은 AXIOTH_TEST_CODEX=<그 판의 codex>로 test/serve-llm-codex.test.mjs를 돌려 통과한 뒤에 더한다. */
export const VERIFIED = ['0.178.0'];
/** 끄는 기능들. 남는 도구는 message_user(글만 낸다) 하나다. */
const OFF = ['shell_tool', 'unified_exec', 'view_image', 'multi_agent', 'goals', 'apps', 'plugins', 'hooks', 'browser_use', 'computer_use', 'image_generation', 'memories', 'sleep_tool', 'code_mode_host', 'tool_suggest'];
/** 어디도 읽지 못하고, 작업 폴더만 읽는다. 허락을 물을 사람이 없으므로 샌드박스 밖의 실행은 언제나 거절된다. */
const PROFILE = ['-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'default_permissions="axioth"',
  '-c', 'permissions.axioth={filesystem={":root"="deny",":workspace_roots"={"."="read"}}}'];
export const CODEX_ARGS = ['exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', ...PROFILE, ...OFF.flatMap((f) => ['--disable', f]), '--output-schema', '/work/schema.json', '--json', '-'];

/** 격리 안의 자리들. */
const BIN = '/opt/codex/bin/codex', INNER_BWRAP = '/opt/codex/codex-resources/bwrap', HOME = '/home/user', CODEX_HOME = `${HOME}/.codex`, CERTS = '/etc/ssl/certs/ca-certificates.crt';
/** 배포판마다의 공인 인증서 묶음. */
const CA_BUNDLES = [CERTS, '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem'];
/** codex가 로그인을 갱신하는 주소. 격리 안에서는 닿지 않게 한다. */
const LOGIN_HOST = 'auth.openai.com';
const TARGETS = { x64: 'x86_64-unknown-linux-musl', arm64: 'aarch64-unknown-linux-musl' };

const isElf = (file) => {
  const fd = openSync(file, 'r');
  try { const b = Buffer.alloc(4); readSync(fd, b, 0, 4, 0); return b.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])); } finally { closeSync(fd); }
};
/**
 * 깔린 codex에서 진짜 실행 파일과, 그 곁에 함께 온 bubblewrap을 찾는다(codex가 제 샌드박스를 만드는 데 쓴다).
 * npm으로 깐 것은 PATH의 것이 node 스크립트이고, 진짜 실행 파일은 플랫폼 꾸러미 안에 있다(그 스크립트가 찾는 방식 그대로다).
 * @returns {{ exe: string, inner?: string, read: [string, string][], write?: [string, string][], versions: string[] } | null} 아는 꼴이 아니면 null
 */
export function codexRuntime(file) {
  try {
    let exe = realpathSync(file);
    if (basename(exe) === 'codex.js') exe = join(dirname(createRequire(exe).resolve(`@openai/codex-linux-${process.arch}/package.json`)), 'vendor', TARGETS[process.arch], 'bin', 'codex');
    const inner = join(dirname(exe), '..', 'codex-resources', 'bwrap');
    return isElf(exe) && existsSync(inner) ? { exe: BIN, inner: INNER_BWRAP, read: [[exe, BIN], [inner, INNER_BWRAP]], versions: VERIFIED } : null;
  } catch { return null; }
}
export const CODEX_NOTICE = '내 컴퓨터에 깔린 Codex를 내가 직접 로그인한 계정으로 실행합니다. Axioth는 로그인 정보를 읽거나 보내지 않고, 사용량은 내 ChatGPT 요금제(또는 내 OpenAI 계정)에서 나갑니다.';

/** 실행 결과(표준 출력의 JSONL)에서 답을 읽는다: item.completed(agent_message)가 답, turn.completed가 사용량, error와 turn.failed가 실패다. */
export function readCodex({ code, stdout }) {
  const lines = jsonLines(stdout);
  const failed = lines.findLast((l) => l.type === 'turn.failed') ?? lines.findLast((l) => l.type === 'error');
  if (failed || code !== 0) throw errorFromText(failed?.error?.message ?? failed?.message ?? '', undefined);
  const message = lines.findLast((l) => l.type === 'item.completed' && l.item?.type === 'agent_message');
  if (typeof message?.item?.text !== 'string') throw new LlmError('bad_output', { detail: 'empty' });
  const u = lines.findLast((l) => l.type === 'turn.completed')?.usage ?? {};
  return { text: message.item.text, usage: { ...(Number.isFinite(u.input_tokens) ? { inputTokens: u.input_tokens } : {}), ...(Number.isFinite(u.output_tokens) ? { outputTokens: u.output_tokens } : {}),
    ...(Number.isFinite(u.cached_input_tokens) && u.cached_input_tokens > 0 ? { cachedInputTokens: u.cached_input_tokens } : {}) } };
}

const unusable = (detail) => ({ installed: false, signedIn: false, models: [], defaultModel: null, detail });

/**
 * @param {{ file: string | null, runtime?: typeof codexRuntime, bwrap?: string | null, args?: string[] }} options
 *   file: 시작할 때 정한 실행 파일의 절대 경로(없으면 null). 나머지는 시험용이다: runtime(가짜 실행 파일을 격리 안에 붙이는 법), bwrap(격리를 만드는 프로그램), args(가짜 모델 서버를 가리키는 설정을 더하거나 막는 겹을 하나씩 뺀 인자).
 * @returns {import('../driver.mjs').Driver}
 */
export function codexDriver({ file, runtime = codexRuntime, bwrap = BWRAP, args = CODEX_ARGS }) {
  /**
   * 격리 안에서 codex를 실행하는 인자. dir: 이 실행의 임시 폴더. 그 안의 work가 격리 안의 작업 폴더(/work)가 된다.
   * 바깥에 쓸 수 있는 자리는 하나도 없다. 로그인 파일도 읽기만 되게 붙인다(여기서 읽지는 않는다. 자리만 알려 준다).
   * 로그인의 갱신은 격리 안에서 하지 못하게 막는다: 갱신하면 옛 토큰이 무효가 되는데 새 토큰을 사용자의 파일에 적을 수 없어(실측: EBUSY), 사용자의 로그인이 풀린다.
   * 갱신할 때가 지났으면 실행이 signed_out으로 끝나고, 사용자가 터미널에서 codex를 한 번 쓰면 codex가 스스로 갱신한다.
   */
  const boxed = (rt, dir, argv, files = {}) => {
    mkdirSync(join(dir, 'work'), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'work', name), text, { mode: 0o600 });
    writeFileSync(join(dir, 'hosts'), `127.0.0.1 localhost\n0.0.0.0 ${LOGIN_HOST}\n`);
    const login = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');
    const ca = CA_BUNDLES.find((p) => existsSync(p));
    return isolated({
      read: [...rt.read, [join(dir, 'work'), '/work'], [join(dir, 'hosts'), '/etc/hosts'], ...(existsSync('/etc/resolv.conf') ? [[realpathSync('/etc/resolv.conf'), '/etc/resolv.conf']] : []),
        ...(ca ? [[realpathSync(ca), CERTS]] : []), ...(existsSync(login) ? [[realpathSync(login), `${CODEX_HOME}/auth.json`]] : [])],
      write: rt.write, dirs: [CODEX_HOME], cwd: '/work',
      env: { HOME, CODEX_HOME, PATH: '/nonexistent', LANG: 'C.UTF-8', SSL_CERT_FILE: CERTS, CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'http://127.0.0.1:9/' }, command: [rt.exe, ...argv],
    });
  };
  // codex의 샌드박스(권한 프로필)는 격리 안에서 격리를 한 번 더 만든다. 바깥 것은 되고 안쪽 것은 막는 컴퓨터가 있어(Ubuntu의 AppArmor 규칙), 판을 물을 때 안쪽까지 만들어 본다.
  const nested = (rt) => rt.inner ? { ...rt, exe: rt.inner } : rt;
  const NESTED_ARGS = ['--unshare-user', '--unshare-pid', '--unshare-net', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--'];
  return {
    id: 'codex', label: 'Codex (내 ChatGPT 요금제)', kind: 'cli', notice: CODEX_NOTICE, file,
    // 감지 규칙: 격리 안에서 codex --version이 확인한 판을 내면 쓸 수 있고, codex login status가 0으로 끝나며 "Logged in"(ChatGPT)이나 "API key configured"(사용자가 codex에 넣은 API 키)를 내면 로그인한 것이다.
    // 실행과 같은 격리 안에서 묻는다: 격리를 만들 수 없는 컴퓨터는 여기서 걸린다.
    async detect({ signal } = {}) {
      if (!file) return unusable('Codex를 찾지 못했습니다. 설치하고 터미널에서 codex login을 실행한 뒤 다시 띄우세요.');
      if (process.platform !== 'linux') return unusable('이 운영체제에서는 Codex를 쓸 수 없습니다. 내 파일이 읽히지 않게 가두는 방법을 Linux(WSL 포함)에서만 확인했습니다. OpenAI API 키는 쓸 수 있습니다.');
      if (!bwrap) return unusable('Codex를 가둘 bubblewrap이 없어 쓸 수 없습니다. 배포판의 bubblewrap 꾸러미를 설치하세요(/usr/bin/bwrap).');
      const rt = runtime(file);
      if (!rt) return unusable('깔린 Codex의 꼴을 알지 못해 쓸 수 없습니다. npm으로 설치한 Codex(@openai/codex)에서 확인했습니다.');
      const ask = (it, argv) => probe(bwrap, (dir) => boxed(it, dir, argv), { signal });
      const [version, login] = await Promise.all([ask(nested(rt), [...(rt.inner ? [...NESTED_ARGS, rt.exe] : []), '--version']), ask(rt, ['login', 'status'])]);
      const v = version?.code === 0 ? /^codex-cli (\S+)\s*$/m.exec(version.stdout)?.[1] : undefined;
      if (!v) return unusable('Codex를 가둔 채로 실행하지 못해 쓸 수 없습니다. 이 컴퓨터가 bubblewrap의 격리(사용자 이름 공간)를 막고 있을 수 있습니다(Ubuntu의 AppArmor 등).');
      if (!rt.versions.includes(v)) return unusable(`Codex ${v.slice(0, 40)}은 내 파일이 읽히지 않는지 확인하지 않은 판이라 쓰지 않습니다. 확인한 판: ${rt.versions.join(', ')}. OpenAI API 키는 쓸 수 있습니다.`);
      const signedIn = login?.code === 0 && /^\s*(Logged in|API key configured)/m.test(login.stdout + login.stderr);
      return { installed: true, signedIn, models: [], defaultModel: null, ...(signedIn ? {} : { detail: 'Codex에 로그인하지 않았습니다. 터미널에서 codex login을 실행하세요(로그인이 파일이 아니라 운영체제의 열쇠고리에 있으면 쓸 수 없습니다).' }) };
    },
    async run({ system, user, schema, signal }) {
      const rt = file && bwrap ? runtime(file) : null;
      if (!rt) throw new LlmError('not_installed');
      const r = await runCommand({
        file: bwrap, input: system ? `${system}\n\n${user}` : user, signal,
        args: (dir) => boxed(rt, dir, args, { 'schema.json': JSON.stringify(schema) }),
      });
      try { return readCodex(r); } catch (e) {
        // 격리 안에서는 로그인을 갱신하지 않으므로, 만료된 것도 여기로 온다. 사용자가 터미널에서 codex를 한 번 쓰면 풀린다.
        if (e instanceof LlmError && e.code === 'signed_out') e.extra.detail = 'run_codex_once';
        throw e;
      }
    },
  };
}
