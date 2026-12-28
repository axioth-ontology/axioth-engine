import type { Driver } from '../driver.mjs';
import type { ChatgptOptions } from '../chatgpt-auth.mjs';

interface Output { type: string, content?: { type: string, text?: string }[] }
interface StreamEvent {
  type: string;
  delta?: unknown;
  output_index?: number;
  code?: string;
  error?: { code?: string };
  response?: {
    error?: { code?: string };
    incomplete_details?: { reason?: string };
    output?: Output[];
    usage?: { input_tokens?: number, output_tokens?: number, input_tokens_details?: { cached_tokens?: number } };
  };
}
// ChatGPT 바로 로그인 드라이버. Codex를 깔지 않아도, axioth llm login chatgpt로 로그인한 ChatGPT 계정의 요금제로 OpenAI의 Responses API를 부른다.
//   - 로그인, 토큰의 보관과 갱신은 ../chatgpt-auth.mjs가 맡는다. 토큰은 요청의 머리에만 실린다.
//   - 이 길에는 도구를 싣지 않는다. 글 하나를 보내 글 하나를 받는다.
//   - OpenAI의 문서는 이 길에서 JSON 스키마 출력(text.format)이 되는지 적지 않았다. 그래서 스키마를 글로 알려 주고, 받은 답을 runner가 스키마에 대 본다.
//   - 이 길은 max_output_tokens를 받지 않는다(문서의 Preview limitations). maxTokens는 쓰이지 않고, 긴 답은 timeoutMs와 크기 상한이 막는다.
//   - 약관(3.1)은 사용자가 연결한 앱의 일에만 요금제를 쓰라고 한다. 그래서 Axioth의 사이트와 터미널의 시험이 보낸 것만 실행한다. 이 컴퓨터에서 띄운 화면(Workspace를 개발하는 사람)은 axioth serve의 --llm-chatgpt-origin으로 그 주소를 적었을 때만 받는다. --allow-origin으로 더한 것은 받지 않는다.
import { DEFAULT_ORIGINS } from '../../security.mjs';
import { chatgptAuth, CHATGPT_ENDPOINTS, planAllowed, readChatgpt, USAGE_URL } from '../chatgpt-auth.mjs';
import { LlmError, TERMINAL, readLimited, retryAfter } from '../driver.mjs';

export const CHATGPT_NOTICE = `내가 직접 로그인한 ChatGPT 계정으로 이 컴퓨터에서 OpenAI를 부릅니다. 로그인 토큰은 이 컴퓨터에만 있고, 사용량은 내 ChatGPT 요금제에서 나갑니다. 사용량과 한도: ${USAGE_URL}`;
const MAX_STREAM = 32 * 1024 * 1024, MAX_TEXT = 1024 * 1024;
/** 사건 하나의 크기 상한(글자). JSON.parse는 끊을 수 없으므로, 서버를 오래 멈출 만큼 큰 것은 읽지 않는다. 가장 큰 사건(response.completed)에는 답(1MB까지)과 보낸 글(256KB까지)이 이스케이프된 채로 든다. */
const MAX_EVENT = 8 * 1024 * 1024;
/** 다시 로그인하라고 보이는 시간. 지나면 한 번 더 써 본다: 서버의 일시적인 문제였으면 저절로 풀린다. */
const REJECTED_MS = 10 * 60_000;
const MODELS_MS = 24 * 3600_000, MODELS_RETRY_MS = 60_000;

/** 이 컴퓨터에서 띄운 화면의 출처인가. */
export function localOrigin(origin: string) {
  try { const u = new URL(origin); return u.origin === origin && u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname); } catch { return false; }
}
/** 요금제를 쓰게 할 출처인가. 터미널의 axioth llm test도 된다. pages: --llm-chatgpt-origin으로 적은, 이 컴퓨터의 출처 */
export const originAllowed = (origin: string | undefined, pages: string[] = []) => origin !== undefined && (origin === TERMINAL || DEFAULT_ORIGINS.includes(origin) || (localOrigin(origin) && pages.includes(origin)));
const originDetail = (origin: string) => (localOrigin(origin)
  ? `이 컴퓨터에서 띄운 화면에서 ChatGPT 로그인을 쓰려면 axioth serve를 --llm --llm-chatgpt-origin ${origin}로 다시 띄우세요. Axioth의 화면일 때만 켭니다.`
  : 'ChatGPT 로그인은 Axioth의 화면에서만 쓸 수 있습니다. 다른 AI를 고르세요.');
const ORIGIN_HINT = '이 컴퓨터에서 띄운 화면(Workspace 개발용)에서 쓰려면: axioth serve --llm --llm-chatgpt-origin http://localhost:<포트>';

/** 실패를 우리 이름으로. 서버가 보낸 글은 싣지 않는다. @param {string | null} code @param {number} [status] 흐름이 열린 뒤의 실패에는 없다 */
export function failure(code: string | null, status?: number, extra: LlmError['extra'] = {}) {
  const make = (name: LlmError['code'], detail?: string) => new LlmError(name, { ...(detail ? { detail } : {}), ...(status ? { upstreamStatus: status } : {}), ...extra });
  if (code === 'subscription_sharing_usage_limit_exceeded') return make('upstream_limit', 'chatgpt_usage_limit');
  if (code === 'subscription_sharing_user_not_eligible') return make('upstream_error', 'plan_not_eligible');
  if (code === 'subscription_sharing_invalid_user' || status === 401) return make('signed_out');
  if (status === 429 || code === 'rate_limit_exceeded') return make('upstream_limit');
  if (['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable'].includes(code ?? '') || status === 503) return make('upstream_error', 'try_later');
  if (['subscription_sharing_unsupported_capability', 'subscription_sharing_route_not_supported'].includes(code ?? '')) return make('upstream_error', 'unsupported');
  if (status === 403) return make('upstream_error', 'not_permitted');
  return make('upstream_error');
}

/** 서버가 흘려보내는 사건(SSE)을 하나씩. */
async function* events(response: Response): AsyncGenerator<StreamEvent> {
  const decoder = new TextDecoder();
  // 끝나지 않은 줄은 조각으로 모아 두고 끝날 때 한 번만 잇는다: 조각이 올 때마다 이으면 줄이 길수록 느려진다(제곱).
  let parts: string[] = [], waiting = 0, held = 0, size = 0, data: string[] = [];
  const tooLarge = () => new LlmError('bad_output', { detail: 'too_large' });
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_STREAM) throw tooLarge();
    const lines = decoder.decode(chunk, { stream: true }).split('\n'), tail = lines.pop() ?? '';
    if (lines.length) { lines[0] = parts.join('') + lines[0]; parts = []; waiting = 0; }
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      held = line ? held + line.length : 0;
      if (held > MAX_EVENT) throw tooLarge();
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      else if (!line && data.length) {
        const whole = data.join('\n');
        data = [];
        let event: StreamEvent | null = null;
        try { event = JSON.parse(whole); } catch { /* [DONE] 같은, JSON이 아닌 줄 */ }
        if (event && typeof event === 'object') yield event;
      }
    }
    if (tail) { parts.push(tail); waiting += tail.length; }
    if (held + waiting > MAX_EVENT) throw tooLarge();
  }
}

const messageText = (output: Output[] | undefined) => {
  const last = (Array.isArray(output) ? output : []).findLast((i) => i?.type === 'message');
  const parts = Array.isArray(last?.content) ? last.content : [];
  if (parts.some((p) => p?.type === 'refusal')) throw new LlmError('bad_output', { detail: 'refusal' });
  return parts.filter((p) => p?.type === 'output_text' && typeof p.text === 'string').map((p) => p.text).join('');
};

/** 흐름을 끝까지 읽는다. response.completed가 와야만 답이다. */
export async function readStream(response: Response) {
  /** 조각으로 온 글. 항목(output_index)마다 따로 모은다. @type {Map<number, string>} */
  const pieces = new Map<number, string>();
  let length = 0;
  for await (const e of events(response)) {
    if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') {
      length += e.delta.length;
      if (length > MAX_TEXT) throw new LlmError('bad_output', { detail: 'too_large' });
      const i = Number(e.output_index) || 0;
      pieces.set(i, (pieces.get(i) ?? '') + e.delta);
    } else if (e.type === 'response.failed') throw failure(typeof e.response?.error?.code === 'string' ? e.response.error.code : null);
    else if (e.type === 'error') throw failure([e.code, e.error?.code].find((c) => typeof c === 'string') ?? null);
    else if (e.type === 'response.incomplete') {
      const why = e.response?.incomplete_details?.reason;
      throw new LlmError('bad_output', { detail: why === 'max_output_tokens' ? 'truncated' : why === 'content_filter' ? 'refusal' : 'stopped' });
    } else if (e.type === 'response.completed') {
      const answer = messageText(e.response?.output) || (pieces.get(Math.max(...pieces.keys())) ?? '');
      if (!answer) throw new LlmError('bad_output', { detail: 'empty' });
      const u = e.response?.usage ?? {}, cached = u.input_tokens_details?.cached_tokens;
      return { text: unfence(answer), usage: { ...(Number.isFinite(u.input_tokens) ? { inputTokens: u.input_tokens } : {}), ...(Number.isFinite(u.output_tokens) ? { outputTokens: u.output_tokens } : {}), ...(cached !== undefined && cached > 0 ? { cachedInputTokens: cached } : {}) } };
    }
  }
  throw new LlmError('upstream_error', { detail: 'interrupted' });
}

/** 답 전체를 감싼 코드 울타리(```json … ```)만 벗긴다. 정규식으로 하면 줄바꿈이 많은 답에서 되짚느라 서버가 몇 분씩 멈춘다. */
function unfence(answer: string) {
  const t = answer.trim(), first = t.indexOf('\n'), last = t.lastIndexOf('\n');
  return first !== last && ['```', '```json'].includes(t.slice(0, first).trimEnd()) && t.slice(last + 1).trimStart() === '```' ? t.slice(first + 1, last) : answer;
}

/**
 * @param {{ endpoints?: object, limits?: object, fetch?: typeof fetch, now?: () => number, pages?: string[], onLoose?: (line: string) => void }} [options]
 *   pages: 요금제를 쓰게 할, 이 컴퓨터에서 띄운 화면의 출처(--llm-chatgpt-origin). onLoose: 로그인 파일의 권한이 넓혀져 있던 것을 알린다. 나머지는 시험용
 * @returns {import('../driver.mjs').Driver}
 */
export function chatgptDriver({ endpoints, limits, fetch: fetchFn = fetch, now = Date.now, pages = [], onLoose }: ChatgptOptions & { pages?: string[] } = {}): Driver {
  const auth = chatgptAuth({ endpoints, limits, fetch: fetchFn, now, onLoose });
  const url = { ...CHATGPT_ENDPOINTS, ...endpoints }.responses;
  let nextTry = 0;
  return {
    id: 'chatgpt', label: 'ChatGPT 로그인 (내 ChatGPT 요금제)', kind: 'cli', needsModel: true, experimental: true, notice: CHATGPT_NOTICE,
    origins: { allowed: (origin) => originAllowed(origin, pages), detail: originDetail, hint: ORIGIN_HINT },
    async detect({ signal } = {}) {
      const no = (detail?: string) => ({ installed: true, signedIn: false, models: [], defaultModel: null, detail });
      let session;
      try { ({ session } = await readChatgpt({ onLoose })); } catch { return no('저장된 ChatGPT 로그인을 읽을 수 없습니다. 터미널에서 axioth llm을 실행하면 이유가 나옵니다.'); }
      if (!session) return no('axioth llm login chatgpt로 ChatGPT에 로그인하세요.');
      if (!planAllowed(session)) return no('ChatGPT 요금제를 쓰는 것이 허락되지 않았습니다. axioth llm login chatgpt로 다시 로그인해 허락하세요.');
      if (session.rejectedAt && Math.abs(now() - session.rejectedAt) < REJECTED_MS) return no('OpenAI가 이 로그인을 거절했습니다. axioth llm login chatgpt로 다시 로그인하세요. OpenAI의 일시적인 문제였다면 10분 안에 다시 준비됨으로 바뀝니다.');
      let { models } = session;
      // 목록은 하루에 한 번 새로 받는다. 저장된 목록이 있으면 이 일로 토큰을 갱신하지는 않는다(상태를 보는 것뿐이므로).
      if (now() - session.modelsAt > MODELS_MS && now() >= nextTry && (!models.length || session.expiresAt > now())) {
        nextTry = now() + MODELS_RETRY_MS;
        try { models = await auth.updateModels(models.length ? session : await auth.session(), signal); } catch (e) { if (e instanceof LlmError && e.code === 'signed_out') return no(e.extra.detail); }
      }
      return { installed: true, signedIn: true, models, defaultModel: models[0] ?? null, ...(models.length ? {} : { detail: '이 계정이 쓸 수 있는 모델의 목록을 받지 못했습니다. 잠시 뒤 다시 보세요.' }) };
    },
    async run({ model, system, user, schema, signal }) {
      const body = JSON.stringify({
        model, store: false, stream: true,
        instructions: `${system}\n\nReply with exactly one JSON object that matches this JSON Schema. No other text and no code fences.\n${JSON.stringify(schema)}`,
        input: [{ role: 'user', content: user }],
      });
      const send = async (token: string) => {
        signal.throwIfAborted();
        try { return await fetchFn(url, { method: 'POST', signal, redirect: 'error', headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${token}` }, body }); } catch (e) {
          if (signal.aborted) throw e;
          throw new LlmError('upstream_error', { detail: 'network' });
        }
      };
      let { accessToken, rejectedAt } = await auth.session();
      let r = await send(accessToken);
      if (r.status === 401) {
        // 만료 전인데 거절됐다: 연결을 끊었거나 시계가 어긋났다. 한 번만 갱신해 다시 보낸다. 갱신이 거절되면 signed_out이 된다.
        await r.body?.cancel();
        ({ accessToken, rejectedAt } = await auth.session({ stale: accessToken }));
        r = await send(accessToken);
      }
      try {
        if (r.ok) {
          const answer = await readStream(r);
          if (rejectedAt) await auth.rejected(accessToken, false).catch(() => {});
          return answer;
        }
        let code: unknown = null;
        try { code = JSON.parse(await readLimited(r, 64 * 1024))?.error?.code; } catch { /* {"detail": …}나 글일 수 있다. 상태만 본다 */ }
        throw failure(typeof code === 'string' ? code : null, r.status, retryAfter(r) ? { retryAfter: retryAfter(r) } : {});
      } catch (e) {
        // 갱신한 뒤에도 401이거나, 서버가 이 사용자를 받지 않는다고 했다. 한도, 권한, 서버의 고장, 끊김은 여기 오지 않는다.
        if (e instanceof LlmError && e.code === 'signed_out') await auth.rejected(accessToken, true).catch(() => {});
        if (e instanceof LlmError || signal.aborted) throw e;
        throw new LlmError('upstream_error', { detail: 'interrupted' });
      }
    },
  };
}
