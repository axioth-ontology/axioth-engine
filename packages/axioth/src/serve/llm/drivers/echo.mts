import type { Driver } from '../driver.mjs';
// 가짜 드라이버. 어디에도 묻지 않고, 받은 스키마에 맞는 값 하나를 언제나 같게 돌려준다.
// 연결과 화면을 실제 AI 없이 맞춰 보는 데 쓴다. axioth serve --llm-echo로 켰을 때만 목록에 나온다(페이지가 진짜 AI 대신 이것을 고르지 않게).
import { LlmError } from '../driver.mjs';
import { sample } from '../schema.mjs';

/** @returns {import('../driver.mjs').Driver} */
export function echoDriver(): Driver {
  return {
    id: 'echo', label: 'Echo (가짜 답)', kind: 'test',
    detect: async () => ({ installed: true, signedIn: true, models: ['echo'], defaultModel: 'echo', detail: '스키마에 맞는 고정 답을 돌려줍니다. AI를 부르지 않습니다.' }),
    async run({ system, user, schema, signal }) {
      signal.throwIfAborted();
      let data;
      try { data = sample(schema); } catch { throw new LlmError('bad_output', { detail: 'schema' }); }
      // 토큰 수는 흉내다: 글자 수를 4로 나눈 값.
      return { data, usage: { inputTokens: Math.ceil((system.length + user.length) / 4), outputTokens: Math.ceil(JSON.stringify(data).length / 4) } };
    },
  };
}
