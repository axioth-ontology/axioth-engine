import type { CommandOptions } from '../process.mjs';

interface CliEvent {
  type: string;
  item?: { type: string, id?: string, text?: unknown };
  error?: { message?: unknown };
  message?: unknown;
  result?: unknown;
  is_error?: boolean;
  api_error_status?: number;
  rate_limit_info?: { resetsAt?: number };
  structured_output?: unknown;
  usage?: Record<string, number>;
}
// 이 컴퓨터에 깔린 명령줄 도구를 실행하는 드라이버들이 함께 쓰는 것. 실행은 모두 ../process.mjs의 runCommand를 지난다.
import { LlmError } from '../driver.mjs';
import { runCommand } from '../process.mjs';

/** 감지에 쓰는 명령(버전, 로그인 상태) 하나의 시간 제한(ms). */
export const PROBE_MS = 4000;

/**
 * 감지용 명령을 한 번 실행한다. 프로그램이 없거나 시간이 넘으면 null.
 * @param {string} file @param {string[] | ((dir: string) => string[])} args 고정한 인자
 * @param {{ env?: Record<string, string>, signal?: AbortSignal, maxOutput?: number }} [options] maxOutput: 받을 출력의 크기. signal: 물음을 거두면(서버를 닫는다) 꺼진다
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string } | null>}
 */
export async function probe(file: string, args: CommandOptions["args"], { env = {}, signal, maxOutput = 64 * 1024 }: Pick<CommandOptions, "env" | "signal" | "maxOutput"> = {}) {
  const limit = AbortSignal.timeout(PROBE_MS);
  try { return await runCommand({ file, args, env, signal: signal ? AbortSignal.any([signal, limit]) : limit, maxOutput }); } catch { return null; }
}

/** 이 터미널의 환경 변수 가운데 이름을 적은 것만 고른다(그 도구가 제 로그인을 찾는 데 쓰는 것). */
export const pickEnv = (names: string[]) => Object.fromEntries(names.filter((n) => process.env[n]).map((n) => [n, process.env[n]]));

/** 줄마다 JSON인 출력을 읽는다. JSON이 아닌 줄은 건너뛴다. */
export function jsonLines(text: string): CliEvent[] {
  const out: CliEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const v = JSON.parse(line); if (v && typeof v === 'object') out.push(v); } catch { /* 도구가 찍은 다른 글 */ }
  }
  return out;
}

/** 도구가 낸 실패의 글에서 이름을 고른다. 글 자체는 밖으로 내지 않는다(보낸 글이나 계정이 되비칠 수 있다). 한도와 로그아웃의 실제 글은 재지 못해, 낱말로 어림한다. */
export function errorFromText(text: unknown, status?: number) {
  const t = String(text ?? '');
  if (status === 401 || status === 403 || /not logged in|logged out|please (log|sign) ?in|run .{0,20}login|could not be refreshed|unauthori[sz]ed|authentication/i.test(t)) return new LlmError('signed_out', Number.isInteger(status) ? { upstreamStatus: status } : {});
  if (status === 429 || /usage limit|rate limit|quota|too many requests/i.test(t)) return new LlmError('upstream_limit', Number.isInteger(status) ? { upstreamStatus: status } : {});
  return new LlmError('upstream_error', Number.isInteger(status) ? { upstreamStatus: status } : { detail: 'cli' });
}
