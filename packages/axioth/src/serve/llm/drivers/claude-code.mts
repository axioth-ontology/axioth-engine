import type { Driver, DriverStatus } from '../driver.mjs';
import type { CommandResult } from '../process.mjs';
// Claude Code 드라이버. 사용자가 이 컴퓨터에 깔고 직접 로그인한 claude를 그대로 실행한다(claude -p).
// Axioth는 로그인 정보를 읽지 않고, 로그인 화면을 띄우지 않고, 그 프로그램을 고치지 않는다. 사용량은 사용자의 Claude 요금제에서 나간다.
//
// 인자는 여기 적힌 그대로다(실측: experiments/byo-llm). 페이지의 글이 들어가는 자리:
//   사용자 글   표준 입력
//   시스템 글   임시 폴더의 파일(--system-prompt-file). 기본 프롬프트를 바꾼다
//   스키마      --json-schema의 값 하나. 이 도구가 파일로 받지 않는다. JSON으로 다시 쓴 글이라 '{'로 시작하고(옵션으로 읽히지 않는다), 셸을 거치지 않는다.
//               인자는 같은 컴퓨터의 다른 계정이 프로세스 목록(ps)에서 볼 수 있다: 스키마의 이름과 설명이 드러난다. 글은 드러나지 않는다
//   모델        --model의 값. runner가 아래 목록에 있는 이름만 넘긴다
// 손을 뗀다: --tools ""(내장 도구 없음), --strict-mcp-config(MCP 없음), --disable-slash-commands, --no-session-persistence(세션을 남기지 않음),
//   --restricted(사용자·프로젝트 설정 파일을 읽지 않는다: 사용자의 훅이 돌지 않는다. 실측에서 이 옵션 없이는 SessionStart 훅이 돌았다).
// 환경 변수의 API 키(ANTHROPIC_API_KEY)는 넘기지 않는다: 사용자가 그 도구에 로그인한 자격으로만 돈다.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LlmError } from '../driver.mjs';
import { runCommand } from '../process.mjs';
import { withoutConstraints } from '../schema.mjs';
import { errorFromText, jsonLines, pickEnv, probe } from './cli.mjs';

const ENV = ['CLAUDE_CONFIG_DIR'];
/** 이 도구가 받는 모델의 별명. 적지 않으면 sonnet을 쓴다(도구의 기본 모델에 맡기면 사용자가 평소 쓰는 더 비싼 모델로 돌 수 있다). */
const MODELS = ['sonnet', 'haiku', 'opus'];
/** 인자 하나의 길이 한도 안에 드는 스키마의 크기(바이트). Linux는 인자 하나에 128KB까지다. */
const MAX_SCHEMA_ARG = 100_000;
export const CLAUDE_NOTICE = '내 컴퓨터에 깔린 Claude Code를 내가 직접 로그인한 계정으로 실행합니다. Axioth는 로그인 정보를 읽거나 보내지 않고, 사용량은 내 Claude 요금제에서 나갑니다.';

/** 실행 결과(표준 출력)에서 답을 읽는다. 출력은 줄마다 JSON이고 마지막 result 줄이 결과다(--output-format json의 한 덩어리도 같은 꼴이다). */
export function readClaude({ code, stdout }: Pick<CommandResult, 'code' | 'stdout'>) {
  const lines = jsonLines(stdout);
  const result = lines.findLast((l) => l.type === 'result') ?? (lines.length === 1 && 'is_error' in lines[0] ? lines[0] : null);
  if (!result) throw errorFromText(stdout.slice(0, 2000) , undefined);
  // subtype은 실패에도 "success"로 온다(실측). is_error와 종료 코드를 본다.
  if (result.is_error || code !== 0) {
    const err = errorFromText(result.result, Number.isInteger(result.api_error_status) ? result.api_error_status : undefined);
    // 한도의 상태가 사건으로 함께 온다. 재설정 시각(초)이 있으면 싣는다.
    const reset = lines.findLast((l) => l.type === 'rate_limit_event')?.rate_limit_info?.resetsAt;
    if (err.code === 'upstream_limit' && typeof reset === 'number' && Number.isFinite(reset)) err.extra.resetsAt = new Date(reset * 1000).toISOString();
    throw err;
  }
  const u = result.usage ?? {};
  const cached = Number.isFinite(u.cache_read_input_tokens) ? u.cache_read_input_tokens : 0;
  const usage = { ...(Number.isFinite(u.input_tokens) ? { inputTokens: u.input_tokens + cached + (Number.isFinite(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0) } : {}),
    ...(Number.isFinite(u.output_tokens) ? { outputTokens: u.output_tokens } : {}), ...(cached ? { cachedInputTokens: cached } : {}) };
  if (result.structured_output !== undefined && result.structured_output !== null) return { data: result.structured_output, usage };
  if (typeof result.result === 'string') return { text: result.result, usage };
  throw new LlmError('bad_output', { detail: 'empty' });
}

/**
 * @param {{ file: string | null, path?: string }} options file: 시작할 때 정한 실행 파일의 절대 경로(없으면 null). path: 그 프로그램에 넘길 PATH(프로젝트의 자리를 뺀 것)
 * @returns {import('../driver.mjs').Driver}
 */
export function claudeCodeDriver({ file, path = process.env.PATH ?? '' }: { file: string | null, path?: string }): Driver {
  const env = () => ({ ...pickEnv(ENV), PATH: path });
  return {
    id: 'claude-code', label: 'Claude Code (내 Claude 요금제)', kind: 'cli', notice: CLAUDE_NOTICE, file,
    // 감지 규칙: claude --version이 되면 깔려 있고, claude auth status가 loggedIn: true를 내면 로그인한 것이다.
    async detect({ signal } = {}) {
      const missing: DriverStatus = { installed: false, signedIn: false, models: [], defaultModel: null, reason: 'not_found', detail: 'Claude Code를 찾지 못했습니다. 설치하고 터미널에서 claude를 실행해 로그인한 뒤 다시 띄우세요.' };
      if (!file) return missing;
      const [version, auth] = await Promise.all([probe(file, ['--version'], { env: env(), signal }), probe(file, ['auth', 'status'], { env: env(), signal })]);
      if (!version || version.code !== 0) return missing;
      let state: { loginExpiresAt?: string, loggedIn?: boolean, authMethod?: string } | undefined;
      try { state = JSON.parse(auth?.stdout ?? ''); } catch { /* 로그인 상태를 읽지 못했다 */ }
      const account = Date.parse(state?.loginExpiresAt ?? '') <= Date.now() ? 'expired'
        : state?.loggedIn === false ? 'signed_out'
          : state?.authMethod === 'claude.ai' && state.loggedIn && auth?.code === 0 ? 'ready'
            : ['api_key', 'api_key_helper', 'third_party', 'oauth_token'].includes(state?.authMethod ?? '') ? 'api_key'
              : /permission denied|EACCES/i.test(auth?.stderr ?? '') ? 'permission' : 'failed';
      const signedIn = account === 'ready';
      return { installed: true, signedIn, account, models: MODELS, defaultModel: MODELS[0], ...(signedIn ? {} : { detail: 'Claude Code에 로그인하지 않았습니다. 터미널에서 claude를 실행해 로그인하세요.' }) };
    },
    async run({ model, system, user, schema, signal }) {
      if (!file) throw new LlmError('not_installed', { reason: 'not_found' });
      const sent = JSON.stringify(withoutConstraints(schema));
      if (Buffer.byteLength(sent) > MAX_SCHEMA_ARG) throw new LlmError('upstream_error', { detail: 'schema_too_large' });
      const r = await runCommand({
        file, input: user, signal, env: env(),
        prepare: (dir) => writeFile(join(dir, 'system.txt'), system, { mode: 0o600 }),
        args: (dir) => ['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
          '--system-prompt-file', join(dir, 'system.txt'), '--json-schema', sent, ...(model ? ['--model', model] : [])],
      });
      return readClaude(r);
    },
  };
}
