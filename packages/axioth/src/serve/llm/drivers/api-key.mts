import type { Driver, DriverRun, DriverResult } from '../driver.mjs';
import type { LlmSettings } from '../settings.mjs';

export type ProviderSettings = () => Promise<{ keys: Record<string, Pick<LlmSettings['keys'][string], 'key' | 'models'>> }>;
interface Provider { label: string, url: string, wire: 'chat' | 'messages', tokens?: string, notice?: string }
interface ProviderReply {
  stop_reason?: string;
  content?: { type: string, text?: string }[];
  choices?: { finish_reason?: string, message?: { refusal?: unknown, content?: string } }[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}
interface Wire {
  headers: (key: string) => Record<string, string>;
  body: (run: DriverRun, provider: Provider) => object;
  read: (body: ProviderReply) => DriverResult;
}
// API 키 드라이버. 사용자가 이 컴퓨터에 넣어 둔 키(axioth llm key set)로 제공자의 API를 직접 부른다. 사용량은 그 키의 주인에게 청구된다.
//   - 키는 설정 폴더의 llm.json(0600)에서 읽어 요청의 머리에만 싣는다. 응답에도, 기록에도, 오류에도 싣지 않는다.
//   - 부르는 주소는 아래 표에 고정돼 있다. 페이지는 주소를 정하지 못한다. 다른 주소로 옮겨 가라는 응답(redirect)은 따르지 않는다(키가 따라가지 않게).
//   - 모델은 사용자가 키를 넣을 때 적은 것만 고를 수 있다.
//   - 제공자가 보낸 오류 글은 밖으로 내지 않는다(키의 일부나 보낸 글이 되비칠 수 있다). HTTP 상태만 싣는다.
import { LlmError, readLimited, retryAfter } from '../driver.mjs';
import { withoutConstraints } from '../schema.mjs';

/**
 * wire: 주고받는 꼴. messages = Anthropic Messages API(output_config.format), chat = OpenAI 꼴의 chat/completions(response_format).
 * tokens: 출력 상한을 싣는 이름. notice: 연결 화면에 보일 한 줄(이 길로만 지원하는 이유 등).
 */
export const PROVIDERS: Record<string, Provider> = {
  anthropic: { label: 'Anthropic API 키', url: 'https://api.anthropic.com/v1/messages', wire: 'messages' },
  openai: { label: 'OpenAI API 키', url: 'https://api.openai.com/v1/chat/completions', wire: 'chat', tokens: 'max_completion_tokens' },
  // Google은 OpenAI 꼴의 주소를 따로 둔다. Gemini CLI의 Google 로그인을 다른 프로그램이 쓰는 것은 그 약관이 금지하므로, Gemini는 API 키로만 부른다.
  gemini: { label: 'Google Gemini API 키', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', wire: 'chat', tokens: 'max_tokens',
    notice: 'Gemini CLI의 Google 로그인은 Google의 약관이 다른 프로그램에서 쓰는 것을 금지해, Gemini는 API 키로만 지원합니다.' },
  openrouter: { label: 'OpenRouter API 키', url: 'https://openrouter.ai/api/v1/chat/completions', wire: 'chat', tokens: 'max_tokens' },
};
const MAX_RESPONSE = 4 * 1024 * 1024;

const WIRES: Record<Provider['wire'], Wire> = {
  messages: {
    headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2026-10-21' }),
    // 이 API의 구조화 출력은 길이·범위·개수 제약을 받지 않는다. 빼고 보내고, 받은 답은 runner가 원래 스키마로 검사한다.
    body: ({ model, system, user, schema, maxTokens }) => ({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }], output_config: { format: { type: 'json_schema', schema: withoutConstraints(schema) } } }),
    read(body) {
      if (body?.stop_reason === 'max_tokens') throw new LlmError('bad_output', { detail: 'truncated' });
      if (body?.stop_reason === 'refusal') throw new LlmError('bad_output', { detail: 'refusal' });
      if (body?.stop_reason !== 'end_turn') throw new LlmError('bad_output', { detail: 'stopped' });
      const text = (Array.isArray(body.content) ? body.content : []).findLast((b) => b?.type === 'text')?.text;
      if (typeof text !== 'string') throw new LlmError('bad_output', { detail: 'empty' });
      const u = body.usage ?? {};
      const cached = typeof u.cache_read_input_tokens === 'number' && Number.isFinite(u.cache_read_input_tokens) ? u.cache_read_input_tokens : 0;
      return { text, usage: { ...(typeof u.input_tokens === 'number' && Number.isFinite(u.input_tokens) ? { inputTokens: u.input_tokens + cached + (typeof u.cache_creation_input_tokens === 'number' && Number.isFinite(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0) } : {}),
        ...(Number.isFinite(u.output_tokens) ? { outputTokens: u.output_tokens } : {}), ...(cached ? { cachedInputTokens: cached } : {}) } };
    },
  },
  chat: {
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    body: ({ model, system, user, schema, maxTokens }, p) => ({ model, [p.tokens ?? 'max_tokens']: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema } } }),
    read(body) {
      const choice = body?.choices?.[0];
      if (choice?.finish_reason === 'length') throw new LlmError('bad_output', { detail: 'truncated' });
      if (choice?.message?.refusal || choice?.finish_reason === 'content_filter') throw new LlmError('bad_output', { detail: 'refusal' });
      if (typeof choice?.message?.content !== 'string') throw new LlmError('bad_output', { detail: 'empty' });
      const u = body.usage ?? {};
      const cached = u.prompt_tokens_details?.cached_tokens;
      return { text: choice.message.content, usage: { ...(Number.isFinite(u.prompt_tokens) ? { inputTokens: u.prompt_tokens } : {}), ...(Number.isFinite(u.completion_tokens) ? { outputTokens: u.completion_tokens } : {}),
        ...(cached !== undefined && Number.isFinite(cached) && cached > 0 ? { cachedInputTokens: cached } : {}) } };
    },
  },
};

/**
 * @param {keyof typeof PROVIDERS} provider
 * @param {{ settings: () => Promise<{ keys: Record<string, { key: string, models: string[] }> }>, url?: string, fetch?: typeof fetch }} options
 *   settings: llm.json을 읽는 함수. url: 부를 주소(시험용. 없으면 위 표의 주소)
 * @returns {import('../driver.mjs').Driver}
 */
export function apiKeyDriver(provider: string, { settings, url, fetch: fetchFn = fetch }: { settings: ProviderSettings, url?: string, fetch?: typeof fetch }): Driver {
  const p = PROVIDERS[provider], wire = WIRES[p.wire];
  const saved = async () => (await settings()).keys[provider] ?? null;
  return {
    id: provider, label: p.label, kind: 'api-key', needsModel: true, ...(p.notice ? { notice: p.notice } : {}),
    async detect() {
      const k = await saved();
      // 키가 통하는지는 여기서 제공자에게 묻지 않는다(목록을 볼 때마다 바깥으로 요청이 나가지 않게). 거절되면 실행이 signed_out으로 끝난다.
      if (!k) return { installed: true, signedIn: false, models: [], defaultModel: null, detail: `axioth llm key set ${provider} --model <모델>로 키를 넣으세요.` };
      return { installed: true, signedIn: true, models: k.models, defaultModel: k.models[0] ?? null };
    },
    async run(run) {
      const k = await saved();
      if (!k) throw new LlmError('signed_out');
      let r;
      try {
        r = await fetchFn(url ?? p.url, { method: 'POST', signal: run.signal, redirect: 'error', headers: { 'content-type': 'application/json', ...wire.headers(k.key) }, body: JSON.stringify(wire.body(run, p)) });
      } catch (e) {
        if (run.signal.aborted) throw e;
        throw new LlmError('upstream_error', { detail: 'network' });
      }
      if (r.status === 401 || r.status === 403) throw new LlmError('signed_out', { upstreamStatus: r.status });
      // 402: 크레딧이 없다(OpenRouter). 한도와 같은 뜻으로 본다.
      if (r.status === 429 || r.status === 402) throw new LlmError('upstream_limit', { upstreamStatus: r.status, ...(retryAfter(r) ? { retryAfter: retryAfter(r) } : {}) });
      if (!r.ok) throw new LlmError('upstream_error', { upstreamStatus: r.status });
      let body: ProviderReply;
      try { body = JSON.parse(await readLimited(r, MAX_RESPONSE)); } catch (e) { if (e instanceof LlmError || run.signal.aborted) throw e; throw new LlmError('bad_output', { detail: 'not_json' }); }
      return wire.read(body);
    },
  };
}
