// Codex 드라이버. 사용자가 이 컴퓨터에 깔고 직접 로그인한 codex를 그대로 실행한다(codex exec). ChatGPT 요금제로 로그인했으면 그 요금제의 사용량을 쓴다.
// Axioth는 로그인 정보를 읽지 않고, 그 프로그램을 고치지 않는다.
//
// 인자는 여기 적힌 그대로다(실측: experiments/byo-llm). 페이지의 글이 들어가는 자리:
//   시스템 글과 사용자 글   표준 입력(이 도구는 시스템 글을 따로 받지 않아, 둘을 이어 넘긴다)
//   스키마                  임시 폴더의 파일(--output-schema)
// 손을 뗀다: --sandbox read-only(모델이 시킨 명령이 쓰지 못한다), --ignore-user-config(사용자 설정의 MCP 등을 읽지 않는다. 로그인은 그대로 쓴다),
//   --ephemeral(세션을 남기지 않음), --skip-git-repo-check(빈 임시 폴더에서 돈다).
// 환경 변수의 API 키(OPENAI_API_KEY)는 넘기지 않는다: 사용자가 그 도구에 로그인한 자격으로만 돈다.
// 모델은 정하지 않는다(도구의 기본값). 쓸 수 있는 모델이 계정마다 달라 목록을 코드에 적지 않았다.
// 알아 둘 것(실측): 이 도구는 60토큰쯤의 글에도 입력 약 14,000토큰을 쓴다(자체 문맥). 응답의 usage에 그대로 나온다.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LlmError } from '../driver.mjs';
import { runCommand } from '../process.mjs';
import { errorFromText, jsonLines, pickEnv, probe } from './cli.mjs';

/** PATH에서 찾을 이름. 페이지는 바꾸지 못한다. */
const FILE = 'codex';
const ENV = ['CODEX_HOME'];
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

/**
 * @param {{ file?: string }} [options] file: 실행할 파일(시험용. 없으면 PATH의 codex)
 * @returns {import('../driver.mjs').Driver}
 */
export function codexDriver({ file = FILE } = {}) {
  const env = () => pickEnv(ENV);
  return {
    id: 'codex', label: 'Codex (내 ChatGPT 요금제)', kind: 'cli', notice: CODEX_NOTICE,
    // 감지 규칙: codex --version이 되면 깔려 있고, codex login status가 0으로 끝나며 "Logged in"을 내면 로그인한 것이다.
    async detect() {
      const [version, login] = await Promise.all([probe(file, ['--version'], env()), probe(file, ['login', 'status'], env())]);
      if (!version || version.code !== 0) return { installed: false, signedIn: false, models: [], defaultModel: null, detail: 'Codex를 찾지 못했습니다. 설치한 뒤 터미널에서 codex login을 실행하세요.' };
      const signedIn = login?.code === 0 && /^Logged in/m.test(login.stdout + login.stderr);
      return { installed: true, signedIn, models: [], defaultModel: null, ...(signedIn ? {} : { detail: 'Codex에 로그인하지 않았습니다. 터미널에서 codex login을 실행하세요.' }) };
    },
    async run({ system, user, schema, signal }) {
      const r = await runCommand({
        file, input: system ? `${system}\n\n${user}` : user, signal, env: env(),
        prepare: (dir) => writeFile(join(dir, 'schema.json'), JSON.stringify(schema), { mode: 0o600 }),
        args: (dir) => ['exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--sandbox', 'read-only', '--output-schema', join(dir, 'schema.json'), '--json', '-'],
      });
      return readCodex(r);
    },
  };
}
