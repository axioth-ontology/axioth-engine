// 드라이버: 사용자의 AI 하나를 부르는 방법. axioth serve의 LLM 실행은 드라이버를 고르고, 한도를 지키고, 답을 스키마에 대 보는 일만 한다(runner.mjs).
// 드라이버는 코드에 적힌 목록(drivers/index.mjs)에서만 나온다. 페이지는 그 이름과 모델 이름을 고를 뿐, 실행 파일도 주소도 인자도 정하지 못한다.
//
// 새 플랫폼을 더하는 법(Codex, Claude Code가 이 자리에 꽂힌다): 드라이버 파일 하나와 등록부의 한 줄이다.
//   1. 아래 Driver 꼴의 객체를 만드는 모듈을 drivers/에 둔다. detect가 그 플랫폼의 감지 규칙이다(깔려 있는가, 로그인했는가, 어떤 모델이 있는가).
//   2. 프로그램을 실행하는 드라이버는 process.mjs의 runCommand만 쓴다: 셸 없이, 고정한 인자로, 빈 임시 폴더에서, 고른 환경 변수만 넘겨 실행하고, 취소되면 끝낸다.
//      실행 파일은 find-command.mjs로 찾는다(프로젝트 폴더 안의 것은 쓰지 않는다). 모델이 부를 도구를 가진 프로그램이면 isolate.mjs로 가둔다:
//      그 프로그램의 설정으로 도구를 끄는 것만으로는 판이 바뀔 때 다시 열린다.
//      페이지의 글(system, user, schema)은 인자가 아니라 표준 입력이나 그 임시 폴더의 파일로 넘긴다. 인자에 들어가도 되는 페이지 입력은 모델 이름뿐이다(runner가 목록에 있는 이름만 넘긴다).
//   3. 실패는 LlmError로 던진다. 그 밖의 예외는 runner가 upstream_error로 바꾸고 내용을 밖에 내지 않는다.
//   4. drivers/index.mjs의 등록부(REGISTRY)에 한 줄을 더한다. 등록부의 순서가 페이지가 고르는 순서다.
//   구독 로그인을 다른 프로그램에서 쓰는 것을 약관이 금지한 플랫폼은 프로그램을 실행하는 드라이버로 넣지 않는다. API 키 드라이버로 넣고 notice에 이유를 적는다(Gemini가 그렇다).

/**
 * @typedef {object} DriverStatus
 * @property {'ready'|'api_key'|'expired'|'signed_out'|'permission'|'failed'} [account] CLI 계정 인증 상태
 * @property {boolean} installed  쓸 수 있는 상태로 이 컴퓨터에 있는가(프로그램이 깔려 있다, 로컬 서버가 떠 있다)
 * @property {boolean} signedIn   자격이 있는가(로그인했다, 키를 넣었다). 자격이 필요 없으면 true
 * @property {string[]} models    고를 수 있는 모델. 페이지가 보낸 모델 이름은 이 목록에 있어야 한다
 * @property {string | null} [defaultModel]  모델을 적지 않았을 때 쓸 것. null이면 드라이버(그 도구)의 기본값에 맡긴다
 * @property {typeof REASONS[number]} [reason]  준비되지 않은 이유의 이름. 맞는 것이 없으면(모델이 없다, 감지가 답하지 않는다) 적지 않는다. 로그인하지 않은 것은 runner가 채운다
 * @property {string} [detail]    사람에게 보일 한 줄(무엇을 하면 준비되는지). 비밀값을 넣지 않는다
 *
 * @typedef {object} DriverRun
 * @property {string | null} model  고른 모델(목록에 있는 이름) 또는 null(드라이버의 기본값)
 * @property {string} system
 * @property {string} user
 * @property {object} schema       checkSchema를 지난 JSON 스키마
 * @property {number} maxTokens
 * @property {AbortSignal} signal  취소나 시간 초과면 꺼진다. 드라이버는 하던 일(요청, 자식 프로세스)을 끝내야 한다
 *
 * @typedef {object} DriverResult
 * @property {string} [text]   모델이 낸 글(JSON 하나여야 한다). runner가 읽고 스키마에 대 본다
 * @property {unknown} [data]  이미 읽은 값. text 대신 줄 수 있다
 * @property {{ inputTokens?: number, outputTokens?: number, cachedInputTokens?: number }} [usage]
 *   도구가 붙이는 자체 문맥까지 센 수다(실측: codex exec는 짧은 글에 입력 7,872토큰을 보고했다). 페이지가 사용자에게 보일 수 있게 그대로 돌려준다
 *
 * @typedef {object} Driver
 * @property {string} id      이름. 영문 소문자, 숫자, 줄표
 * @property {string} label   사람에게 보일 이름
 * @property {'cli' | 'local' | 'api-key' | 'test'} kind  cli: 내가 로그인한 구독으로 돈다(이 컴퓨터의 도구, ChatGPT 로그인)
 * @property {boolean} [experimental]  약관 확인 전인 길(화면이 따로 동의를 받는다)
 * @property {string} [notice]         연결 화면에 보일 한 줄: 누구의 자격으로 어디서 실행되는지, 이 길로만 지원하는 이유 같은 것
 * @property {boolean} [needsModel]    모델 목록이 비면 쓸 수 없는가
 * @property {{ allowed: (origin: string) => boolean, detail: (origin: string) => string, hint?: string }} [origins]  약관이 쓰는 곳을 정한 드라이버: 이 출처의 글을 실행해도 되는가, 안 되면 보일 한 줄. hint는 터미널(axioth llm)에만 보인다. 목록과 실행 모두 runner가 이것으로 막는다
 * @property {string | null} [file]    실행할 파일의 절대 경로(시작할 때 정한다. 없으면 null). 터미널에만 보이고 페이지에는 가지 않는다
 * @property {(context?: { signal?: AbortSignal }) => Promise<DriverStatus>} detect  signal: 시간이 넘거나 서버를 닫으면 꺼진다. 띄운 프로세스를 끝내야 한다
 * @property {(run: DriverRun) => Promise<DriverResult>} run
 */

/** 준비되지 않은 이유의 이름. 목록과, 409 not_installed·signed_out의 응답에 실린다. */
export const REASONS = /** @type {const} */ ([
  'not_found',            // 프로그램을 찾지 못했다
  'unsupported_version',  // 깔려 있지만 안전한지 확인하지 않은 판이거나 꼴이다
  'unsupported_os',       // 이 운영체제에서는 쓸 수 없다
  'no_isolation',         // 프로그램을 가둘 수 없다(bubblewrap이 없거나 막혀 있다)
  'not_running',          // 로컬 서버가 떠 있지 않다
  'signed_out',           // 로그인하지 않았다, 키가 없다, 요금제를 쓰는 것을 허락하지 않았다
  'origin_not_allowed',   // 이 페이지의 출처에서는 쓸 수 없는 드라이버다
]);
/** axioth llm 명령이 스스로 부를 때의 출처. */
export const TERMINAL = 'axioth-llm-test';

/** 실패의 이름. 페이지는 HTTP 상태가 아니라 이 이름으로 갈라 본다. */
export const LLM_ERRORS = {
  bad_output: 502,       // 답이 JSON이 아니거나 스키마에 맞지 않는다. 잘렸거나 모델이 거절했다
  upstream_error: 502,   // 제공자나 도구가 실패했다
  upstream_limit: 429,   // 제공자의 사용 한도에 걸렸다. 알면 resetsAt(ISO 시각)이나 retryAfter(초)가 붙는다
  not_installed: 409,    // 도구가 없다(로컬 서버가 떠 있지 않다). 있지만 안전하게 실행할 수 없는 것도 이것이고, detail이 이유다
  signed_out: 409,       // 로그인이 풀렸다, 키가 없거나 거절됐다
  cancelled: 499,        // 페이지가 끊었다(/v1/llm/cancel이나 연결을 닫음)
  timeout: 504,          // 실행의 제한 시간을 넘겼다
  busy: 429,             // 이미 하나가 돌고 있다(동시 1건)
  closing: 503,          // 서버를 닫는 중이다
  rate_limited: 429,     // 이 프로그램의 시간당 상한을 넘겼다. retryAfter(초)가 붙는다
};

export class LlmError extends Error {
  /**
   * @param {keyof typeof LLM_ERRORS} code
   * @param {{ detail?: string, reason?: typeof REASONS[number], upstreamStatus?: number, retryAfter?: number, resetsAt?: string, path?: string }} [extra]
   *   detail: 정해 둔 짧은 낱말(truncated, refusal, not_json, schema, too_large …). 제공자가 보낸 글을 그대로 싣지 않는다(키나 프롬프트가 되비칠 수 있다).
   */
  constructor(code, extra = {}) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
}

/** 모델 이름에 쓸 수 있는 글자. 프로그램을 실행하는 드라이버에서는 인자에 들어가는 단 하나의 페이지 입력이다: 줄표로 시작할 수 없다(옵션으로 읽히지 않게). */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

/** 응답 본문을 정한 크기까지만 읽어 글로 돌려준다. 넘치면 던진다. */
export async function readLimited(response, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) throw new LlmError('bad_output', { detail: 'too_large' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Retry-After 머리(초)를 수로. 날짜 꼴이나 터무니없는 값은 버린다. */
export const retryAfter = (response) => {
  const n = Number(response.headers.get('retry-after'));
  return Number.isFinite(n) && n > 0 && n <= 86_400 ? Math.ceil(n) : undefined;
};
