import type { Driver, DriverStatus, DriverResult, LlmErrorExtra } from './driver.mjs';
import type { LoginOptions } from './login.mjs';
import type { LlmSettings } from './settings.mjs';

export interface LlmOptions extends Pick<LoginOptions, 'approve' | 'root'> {
  drivers: Driver[];
  perHour?: number;
  preferred?: () => Promise<LlmSettings['default']>;
  now?: () => number;
  log?: (line: string) => void;
}
type Status = Omit<DriverStatus, 'account'> & {
  account?: ReturnType<typeof accountState>;
  ready: boolean;
  login?: boolean;
  defaultModel: string | null;
};
type Stop = 'cancelled' | 'timeout';
interface Slot { session: object, id: string | null, abort: (why: Stop) => void, settled: Promise<void> }
interface RunInfo { driver: string, model: string | null, ms: number, id?: string }
interface FailureDetails extends Partial<RunInfo>, Omit<LlmErrorExtra, 'reason'> {
  reason?: string;
  field?: string;
  allowed?: string[];
  perHour?: number;
  min?: number;
  max?: number;
  default?: number;
}
type Failure = FailureDetails & { ok: false, error: keyof typeof LLM_ERRORS | 'request', data?: never, usage?: never };
type Success = RunInfo & { ok: true, data: unknown, usage?: DriverResult['usage'], error?: never, reason?: never, detail?: never };
export type LlmResponse = { status: number, body: Failure | Success };

import { accountState, isAccount, logins } from './login.mjs';
// LLM 실행의 문지기. 페이지가 보낸 요청의 꼴을 보고, 한도를 지키고, 드라이버를 부르고, 답을 스키마에 대 본 뒤 돌려준다.
//
// 페이지가 정할 수 있는 것은 여섯 가지뿐이다: 드라이버 이름, 모델 이름, 시스템 글, 사용자 글, 스키마, 한도 안의 수(maxTokens, timeoutMs).
// 실행 파일, 인자, 작업 폴더, 환경 변수, 부를 주소는 정하지 못한다. 그래프와 DB에도 닿지 않는다: 이 모듈은 그 둘을 알지 못한다.
// 뜻을 모른다: 프롬프트도 기능 이름도 이 프로그램에 들어 있지 않다. 글 하나를 받아 JSON 하나를 돌려줄 뿐이다.
//
// 한도
//   동시 1건       이미 돌고 있으면 429 busy. 줄을 세우지 않는다(잊힌 요청이 뒤늦게 사용량을 쓰지 않게)
//   시간당 상한    지난 한 시간에 드라이버를 부른 수(기본 60). 넘으면 429 rate_limited와 retryAfter. 실패한 실행도 센다(사용량을 썼을 수 있다)
//   시간 제한      실행 하나에 timeoutMs(기본 120초, 최대 600초). 넘기면 드라이버를 끊고 504 timeout
//   본문 크기      서버의 요청 본문 상한(256KB)이 그대로 걸린다
import { LLM_ERRORS, LlmError, MODEL_NAME, REASONS, TERMINAL } from './driver.mjs';
import { parseSchema, validate } from './schema.mjs';

export const LLM_LIMITS = {
  concurrent: 1,
  perHour: { default: 60, max: 1000 },
  timeoutMs: { default: 120_000, min: 1000, max: 600_000 },
  maxTokens: { default: 6000, min: 1, max: 32_000 },
  /** 드라이버가 낸 답(글)의 크기 상한(바이트). */
  outputBytes: 1024 * 1024,
  /** 드라이버의 상태(설치, 로그인, 모델 목록)를 다시 묻지 않고 쓰는 시간(ms). */
  detectCacheMs: 5000,
  detectTimeoutMs: 5000,
};
const FIELDS = new Set(['driver', 'model', 'system', 'user', 'schema', 'maxTokens', 'timeoutMs', 'stream', 'id']);
const RUN_ID = /^[A-Za-z0-9_-]{8,64}$/;
const HOUR = 3600_000;

const refuse = (status: number, error: Failure['error'], extra: FailureDetails = {}): { status: number, body: Failure } => ({ status, body: { ok: false as const, error, ...extra } });

/**
 * @param {{ drivers: import('./driver.mjs').Driver[], perHour?: number, preferred?: () => Promise<{ driver: string, model?: string } | undefined>, now?: () => number, log?: (line: string) => void }} options
 *   preferred: 사용자가 axioth llm use로 고른 드라이버와 모델. 목록의 맨 앞에 온다.
 */
export function createLlm({ drivers, approve, root, perHour = LLM_LIMITS.perHour.default, preferred = async () => undefined, now = Date.now, log = () => {} }: LlmOptions) {
  const byId = new Map(drivers.map((d) => [d.id, d]));
  /** 지난 한 시간에 드라이버를 부른 시각들. */
  let starts: number[] = [];
  /** 지금 도는 실행. @type {{ session: object, id: string | null, abort: (why: 'cancelled' | 'timeout') => void, settled: Promise<void> } | null} */
  let active: Slot | null = null;
  const cache = new Map<string, { at: number, value: Status }>();
  const recent = () => { const t = now(); starts = starts.filter((x) => t - x < HOUR); return starts; };

  /** 드라이버마다 지금 묻고 있는 감지 하나. 함께 온 요청은 이것을 같이 기다린다(요청마다 프로세스를 띄우지 않는다). @type {Map<string, { value: Promise<object>, settled: Promise<void>, control: AbortController }>} */
  const detecting = new Map<string, { value: Promise<Status>, settled: Promise<void>, control: AbortController }>();
  let closing = false;

  async function detect(driver: Driver, signal: AbortController) {
    let s: DriverStatus, timer: NodeJS.Timeout | undefined;
    const work = Promise.resolve().then(() => driver.detect({ signal: signal.signal }));
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), LLM_LIMITS.detectTimeoutMs); signal.signal.addEventListener('abort', () => reject(new Error('closing')), { once: true }); });
    late.catch(() => {});
    try { s = await Promise.race([work, late]); } catch { s = { installed: false, signedIn: false, models: [] }; signal.abort(); } finally { clearTimeout(timer); }
    const models = (Array.isArray(s?.models) ? s.models : []).filter((m) => typeof m === 'string' && MODEL_NAME.test(m));
    const pick = await preferred().catch(() => undefined);
    const wanted = pick?.driver === driver.id && pick.model && models.includes(pick.model) ? pick.model : null;
    const defaultModel = wanted ?? (typeof s?.defaultModel === 'string' && models.includes(s.defaultModel) ? s.defaultModel : null);
    const installed = Boolean(s?.installed), signedIn = Boolean(s?.signedIn);
    const value: Status = { installed, signedIn, models, defaultModel, ...(typeof s?.detail === 'string' ? { detail: s.detail.slice(0, 300) } : {}),
      ready: installed && signedIn && (!driver.needsModel || models.length > 0) };
    if (isAccount(driver) && 'file' in driver) {
      value.account = accountState(s);
      value.login = Boolean(driver.file && process.platform === 'linux');
    }
    const reason = value.ready ? null : value.installed && !value.signedIn ? 'signed_out' : s?.reason;
    if (reason && REASONS.includes(reason)) value.reason = reason;
    cache.set(driver.id, { at: now(), value });
    return { value, work };
  }

  async function status(driver: Driver): Promise<Status> {
    const hit = cache.get(driver.id);
    if (hit && now() - hit.at < LLM_LIMITS.detectCacheMs) return hit.value;
    const running = detecting.get(driver.id);
    if (running) return running.value;
    if (closing) return { installed: false, signedIn: false, models: [], defaultModel: null, ready: false };
    const control = new AbortController();
    const asked = detect(driver, control);
    // 답은 시간 제한이 지나면 나오지만, 자리는 그 감지가 정말로 끝난 뒤에 비운다(끝나지 않은 프로세스 위에 또 띄우지 않는다).
    const settled = asked.then(({ work }) => work).then(() => {}, () => {}).then(() => { detecting.delete(driver.id); });
    const entry = { value: asked.then((r) => r.value), settled, control };
    detecting.set(driver.id, entry);
    return entry.value;
  }

  const barred = (driver: Driver, origin: string): driver is Driver & Required<Pick<Driver, "origins">> => Boolean(driver.origins && !driver.origins.allowed(origin));
  /** 이 출처에서 본 상태. 실행할 수 없는 출처에는 준비됐다고도, 고를 모델이 있다고도 하지 않는다. */
  async function statusFor(driver: Driver, origin: string): Promise<Status> {
    const s = await status(driver);
    if (expired.has(driver.id) && s.account === 'ready') return { ...s, account: 'expired', ready: false, signedIn: false };
    if (origin !== TERMINAL && s.account === 'api_key') return { ...s, signedIn: false, ready: false, models: [], defaultModel: null };
    return barred(driver, origin) ? { ...s, models: [], defaultModel: null, ready: false, reason: 'origin_not_allowed', detail: driver.origins.detail(origin) } : s;
  }

  const expired = new Set<string>();
  async function refresh(driver: Driver, renewed = false) {
    cache.delete(driver.id);
    if (renewed) expired.delete(driver.id);
    return statusFor(driver, TERMINAL);
  }
  const login = logins({ byId, refresh, approve, root });
  return {
    login: login.login,
    stopLogin: login.stopLogin,
    /**
     * GET /v1/llm: 쓸 수 있는 드라이버와 상태, 한도.
     * @param {{ origin?: string }} [context] origin: 묻는 페이지의 출처. 없으면 터미널이다
     */
    async describe({ origin = TERMINAL } = {}) {
      const pick = await preferred().catch(() => undefined);
      const ordered = [...drivers].sort((a, b) => Number(b.id === pick?.driver) - Number(a.id === pick?.driver));
      const list = await Promise.all(ordered.map(async (d) => ({ id: d.id, label: d.label, kind: d.kind, ...(d.experimental ? { experimental: true } : {}), ...(d.notice ? { notice: d.notice } : {}), ...(await statusFor(d, origin)) })));
      return { drivers: list, default: list.find((d) => d.ready)?.id ?? null,
        limits: { concurrent: LLM_LIMITS.concurrent, perHour, remaining: Math.max(perHour - recent().length, 0), busy: active !== null, timeoutMs: LLM_LIMITS.timeoutMs, maxTokens: LLM_LIMITS.maxTokens } };
    },

    /**
     * POST /v1/llm/run. 언제나 { status, body }를 돌려준다(던지지 않는다).
     * @param {object} session 이 요청의 토큰(취소는 실행을 시작한 토큰만 할 수 있다)
     * @param {object} input 요청 본문
     * @param {{ signal?: AbortSignal, origin?: string }} [context] signal: 페이지가 연결을 끊으면 꺼진다
     */
    async run(session: object, input: Record<string, unknown>, { signal, origin = '-' }: { signal?: AbortSignal, origin?: string } = {}): Promise<LlmResponse> {
      // 1. 꼴: 아는 이름만, 정한 형만. 모르는 이름이 하나라도 있으면 받지 않는다.
      const unknown = Object.keys(input).filter((k) => !FIELDS.has(k));
      if (unknown.length) return refuse(400, 'request', { field: 'unknown', allowed: [...FIELDS] });
      const { driver: driverId, model, system, user, stream, id = null } = input;
      const maxTokens = input.maxTokens ?? LLM_LIMITS.maxTokens.default, timeoutMs = input.timeoutMs ?? LLM_LIMITS.timeoutMs.default;
      const driver = typeof driverId === 'string' && byId.get(driverId);
      if (!driver) return refuse(400, 'request', { field: 'driver', allowed: [...byId.keys()] });
      if (model !== undefined && (typeof model !== 'string' || !MODEL_NAME.test(model))) return refuse(400, 'request', { field: 'model' });
      if (typeof system !== 'string') return refuse(400, 'request', { field: 'system' });
      if (typeof user !== 'string' || !user) return refuse(400, 'request', { field: 'user' });
      const { schema, problem } = parseSchema(input.schema);
      if (problem) return refuse(400, 'request', { field: 'schema', ...problem });
      if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < LLM_LIMITS.maxTokens.min || maxTokens > LLM_LIMITS.maxTokens.max) return refuse(400, 'request', { field: 'maxTokens', ...LLM_LIMITS.maxTokens });
      if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < LLM_LIMITS.timeoutMs.min || timeoutMs > LLM_LIMITS.timeoutMs.max) return refuse(400, 'request', { field: 'timeoutMs', ...LLM_LIMITS.timeoutMs });
      // 답을 조각으로 흘려보내는 것은 아직 없다(Workspace의 기능은 쓰지 않는다). 조용히 무시하지 않고 거절한다.
      if (stream !== undefined && stream !== false) return refuse(400, 'request', { field: 'stream' });
      if (id !== null && (typeof id !== 'string' || !RUN_ID.test(id))) return refuse(400, 'request', { field: 'id' });

      // 2. 한도. 자리를 잡는 것까지 기다림 없이 한다(동시에 온 둘이 함께 들어가지 못하게). 닫는 중이면 새로 시작하지 않는다.
      if (closing) return refuse(LLM_ERRORS.closing, 'closing');
      if (active) return refuse(429, 'busy');
      if (recent().length >= perHour) return refuse(429, 'rate_limited', { retryAfter: Math.max(Math.ceil((starts[0] + HOUR - now()) / 1000), 1), perHour });
      const started = now();
      const control = new AbortController();
      let why: Stop | null = null, release: () => void;
      const slot: Slot = { session, id, abort: (reason) => { if (!why) { why = reason; control.abort(new LlmError(reason)); } }, settled: new Promise<void>((r) => { release = r; }) };
      active = slot;
      let used = model ?? null, outcome = 'ok', work = null;
      const onGone = () => slot.abort('cancelled');
      const timer = setTimeout(() => slot.abort('timeout'), timeoutMs);
      try {
        if (signal?.aborted) onGone();
        signal?.addEventListener('abort', onGone, { once: true });
        const stopped = new Promise<never>((_, reject) => { control.signal.addEventListener('abort', () => reject(control.signal.reason), { once: true }); });
        stopped.catch(() => {});
        if (barred(driver, origin)) throw new LlmError('not_installed', { reason: 'origin_not_allowed', detail: driver.origins.detail(origin) });
        // 3. 드라이버가 준비됐는가, 모델이 그 드라이버가 알려 준 목록에 있는가.
        const s = await Promise.race([isAccount(driver) && origin !== '-' && origin !== TERMINAL ? refresh(driver, true) : status(driver), stopped]);
        if (origin !== TERMINAL && origin !== '-' && s.account === 'api_key') throw new LlmError('signed_out');
        const lack = { ...(s.reason ? { reason: s.reason } : {}), ...(s.detail ? { detail: s.detail } : {}) };
        if (!s.installed) throw new LlmError('not_installed', lack);
        if (!s.signedIn) throw new LlmError('signed_out', lack);
        if (model !== undefined && !s.models.includes(model)) { outcome = 'refused'; return refuse(400, 'request', { field: 'model', allowed: s.models }); }
        used = model ?? s.defaultModel;
        if (driver.needsModel && !used) throw new LlmError('not_installed', lack);
        // 4. 부른다. 여기서부터 사용량을 쓸 수 있으므로 센다.
        starts.push(now());
        work = driver.run({ model: used, system, user, schema, maxTokens, signal: control.signal });
        const result = await Promise.race([work, stopped]);
        // 5. 답: JSON 하나, 스키마에 맞아야 한다. 맞지 않는 답은 돌려주지 않는다.
        let data = result?.data;
        if (typeof result?.text === 'string') {
          if (Buffer.byteLength(result.text) > LLM_LIMITS.outputBytes) throw new LlmError('bad_output', { detail: 'too_large' });
          try { data = JSON.parse(result.text); } catch { throw new LlmError('bad_output', { detail: 'not_json' }); }
        } else if (data === undefined) throw new LlmError('bad_output', { detail: 'empty' });
        // 드라이버가 이미 읽어 준 값도 같은 상한을 지난다.
        if (typeof result?.text !== 'string' && Buffer.byteLength(JSON.stringify(data)) > LLM_LIMITS.outputBytes) throw new LlmError('bad_output', { detail: 'too_large' });
        const wrong = validate(schema, data);
        if (wrong !== null) throw new LlmError('bad_output', { detail: 'schema', path: wrong });
        const usage: NonNullable<DriverResult['usage']> = {};
        for (const k of ['inputTokens', 'outputTokens', 'cachedInputTokens'] as const) {
          const count = result.usage?.[k];
          if (typeof count === 'number' && Number.isFinite(count) && count >= 0) usage[k] = count;
        }
        return { status: 200, body: { ok: true as const, data, ...(Object.keys(usage).length ? { usage } : {}), driver: driver.id, model: used, ms: now() - started, ...(id ? { id } : {}) } };
      } catch (e) {
        // 끊은 것이 우리면(취소, 시간 초과) 드라이버가 무엇을 던졌든 그 이름으로 답한다. 모르는 예외의 내용은 밖에 내지 않는다.
        const err = why ? new LlmError(why) : e instanceof LlmError && Object.hasOwn(LLM_ERRORS, e.code) ? e : new LlmError('upstream_error');
        outcome = err.code;
        // 실행하다 로그인이 풀린 것을 알았다: 기억해 둔 '준비됨'을 버려, 바로 다음 목록부터 그렇게 보이게 한다.
        if (outcome === 'signed_out') {
          if (cache.get(driver.id)?.value.account === 'ready') expired.add(driver.id);
          cache.delete(driver.id);
        }
        const { detail, upstreamStatus, retryAfter, resetsAt, path } = err.extra;
        const reason = err.code === 'signed_out' ? 'signed_out' : err.code === 'not_installed' && err.extra.reason && REASONS.includes(err.extra.reason) ? err.extra.reason : null;
        return refuse(LLM_ERRORS[err.code], err.code, { ...(reason ? { reason } : {}), ...(typeof detail === 'string' ? { detail: detail.slice(0, 300) } : {}), ...(Number.isInteger(upstreamStatus) ? { upstreamStatus } : {}),
          ...(Number.isFinite(retryAfter) ? { retryAfter } : {}), ...(typeof resetsAt === 'string' ? { resetsAt } : {}), ...(typeof path === 'string' ? { path: path.slice(0, 300) } : {}),
          driver: driver.id, model: used, ms: now() - started, ...(id ? { id } : {}) });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onGone);
        // 기록: 시각, 출처, 드라이버, 모델, 결과, 걸린 시간. 글과 답은 남기지 않는다.
        log(`${new Date(now()).toISOString()} llm ${origin} ${driver.id} ${used ?? '-'} ${outcome} ${now() - started}ms`);
        // 자리는 드라이버가 정말로 끝난 뒤에 비운다(끊으라는 말을 듣고도 아직 도는 프로세스가 있는 동안 다음 것을 띄우지 않는다).
        const done = () => { if (active === slot) active = null; release(); };
        if (work) work.then(done, done); else done();
      }
    },

    /**
     * POST /v1/llm/cancel { id? }: 이 토큰이 시작한, 지금 도는 실행을 끊는다. id를 주면 그 실행일 때만.
     * 다른 토큰의 실행은 있는지도 알려 주지 않는다.
     */
    cancel(session: object, input: Record<string, unknown>) {
      const id = input.id ?? null;
      if (id !== null && (typeof id !== 'string' || !RUN_ID.test(id))) return refuse(400, 'request', { field: 'id' });
      const mine = active && active.session === session && (id === null || active.id === id);
      if (mine) active?.abort('cancelled');
      return { status: 200, body: { ok: true as const, cancelled: Boolean(mine) } };
    },

    /** 서버를 닫을 때: 새 실행을 받지 않고, 도는 실행과 감지를 끊고, 드라이버가 끝날 때까지 기다린다(자식 프로세스를 남기지 않는다). */
    async close() {
      closing = true;
      const slot = active, asked = [...detecting.values()];
      slot?.abort('cancelled');
      for (const d of asked) d.control.abort();
      await Promise.all([login.closeLogin(), slot?.settled, ...asked.map((d) => d.settled)]);
    },
  };
}
