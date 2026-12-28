import type { Driver } from '../driver.mjs';
// Ollama 드라이버. 이 컴퓨터에서 도는 로컬 모델을 부른다(/api/chat의 format에 JSON 스키마). 글이 이 컴퓨터를 떠나지 않는다.
// 주소는 Ollama의 관례대로 OLLAMA_HOST 환경 변수를 따르고, 없으면 127.0.0.1:11434다. 페이지는 주소를 정하지 못한다.
import { LlmError, MODEL_NAME, readLimited } from '../driver.mjs';

export const OLLAMA_DEFAULT = 'http://127.0.0.1:11434';
const MAX_RESPONSE = 4 * 1024 * 1024;

/** OLLAMA_HOST의 여러 꼴("호스트", "호스트:포트", "http://호스트:포트", 듣는 주소 0.0.0.0)을 부를 주소로. 읽을 수 없으면 기본 주소. */
export function ollamaUrl(value?: string) {
  if (!value) return OLLAMA_DEFAULT;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(value) ? value : `http://${value}`);
    if (!['http:', 'https:'].includes(u.protocol)) return OLLAMA_DEFAULT;
    if (u.hostname === '0.0.0.0' || u.hostname === '[::]') u.hostname = '127.0.0.1';
    if (!u.port && u.protocol === 'http:' && !/:\d+$/.test(value.replace(/\/.*$/, '').replace(/^[a-z]+:\/\//i, ''))) u.port = '11434';
    return u.origin;
  } catch { return OLLAMA_DEFAULT; }
}

/**
 * @param {{ url?: string, fetch?: typeof fetch }} [options] url: 부를 주소(시험용. 없으면 OLLAMA_HOST)
 * @returns {import('../driver.mjs').Driver}
 */
export function ollamaDriver({ url = ollamaUrl(process.env.OLLAMA_HOST), fetch: fetchFn = fetch }: { url?: string, fetch?: typeof fetch } = {}): Driver {
  return {
    id: 'ollama', label: 'Ollama (로컬 모델)', kind: 'local', needsModel: true,
    async detect({ signal } = {}) {
      try {
        const r = await fetchFn(`${url}/api/tags`, { signal: AbortSignal.any([AbortSignal.timeout(1500), ...(signal ? [signal] : [])]), redirect: 'error' });
        if (!r.ok) throw new Error('status');
        const body: { models?: { name: string }[] } = JSON.parse(await readLimited(r, MAX_RESPONSE));
        const models = (Array.isArray(body.models) ? body.models : []).map((m) => m?.name).filter((n) => typeof n === 'string' && MODEL_NAME.test(n)).slice(0, 200);
        return { installed: true, signedIn: true, models, defaultModel: models[0] ?? null, ...(models.length ? {} : { detail: '내려받은 모델이 없습니다. ollama pull <모델>로 받으세요.' }) };
      } catch {
        return { installed: false, signedIn: true, models: [], defaultModel: null, reason: 'not_running', detail: 'Ollama가 떠 있지 않습니다. ollama serve를 실행하세요.' };
      }
    },
    async run({ model, system, user, schema, maxTokens, signal }) {
      let r;
      try {
        r = await fetchFn(`${url}/api/chat`, { method: 'POST', signal, redirect: 'error', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model, stream: false, format: schema, options: { num_predict: maxTokens }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
      } catch (e) {
        if (signal.aborted) throw e;
        throw new LlmError('not_installed', { reason: 'not_running' });
      }
      if (!r.ok) throw new LlmError('upstream_error', { upstreamStatus: r.status });
      let body: { done_reason?: string, message?: { content?: string }, prompt_eval_count?: number, eval_count?: number };
      try { body = JSON.parse(await readLimited(r, MAX_RESPONSE)); } catch (e) { if (e instanceof LlmError || signal.aborted) throw e; throw new LlmError('bad_output', { detail: 'not_json' }); }
      if (body?.done_reason === 'length') throw new LlmError('bad_output', { detail: 'truncated' });
      if (typeof body?.message?.content !== 'string') throw new LlmError('bad_output', { detail: 'empty' });
      return { text: body.message.content, usage: { ...(Number.isFinite(body.prompt_eval_count) ? { inputTokens: body.prompt_eval_count } : {}), ...(Number.isFinite(body.eval_count) ? { outputTokens: body.eval_count } : {}) } };
    },
  };
}
