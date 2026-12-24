// 드라이버의 등록부. 여기 적힌 것만 실행된다. 한 줄이 플랫폼 하나이고, 순서가 페이지가 고르는 순서다(준비된 것 가운데 맨 위).
// 새 플랫폼은 드라이버 파일 하나(drivers/<이름>.mjs)와 아래 REGISTRY의 한 줄로 더한다. 드라이버의 꼴과 지킬 것은 ../driver.mjs에 있다.
// Codex(ChatGPT 요금제)와 Claude Code(구독)는 다음 PR에서 맨 앞에 더한다. 둘 다 ../process.mjs의 runCommand로 실행한다.
import { readLlmSettings } from '../settings.mjs';
import { PROVIDERS, apiKeyDriver } from './api-key.mjs';
import { echoDriver } from './echo.mjs';
import { ollamaDriver } from './ollama.mjs';

/**
 * @typedef {{ settings: typeof readLlmSettings, endpoints: Record<string, string> }} DriverContext
 *   settings: llm.json을 읽는 함수. endpoints: 드라이버가 부를 주소를 바꾼다(시험용: 가짜 HTTP 서버).
 * @type {{ id: string, optIn?: string, make: (context: DriverContext) => import('../driver.mjs').Driver }[]}
 *   optIn: 이 이름의 옵션을 켰을 때만 목록에 넣는다.
 */
export const REGISTRY = [
  ...Object.keys(PROVIDERS).map((id) => ({ id, make: ({ settings, endpoints }) => apiKeyDriver(id, { settings, ...(endpoints[id] ? { url: endpoints[id] } : {}) }) })),
  { id: 'ollama', make: ({ endpoints }) => ollamaDriver(endpoints.ollama ? { url: endpoints.ollama } : {}) },
  { id: 'echo', optIn: 'echo', make: () => echoDriver() },
];

/**
 * @param {{ echo?: boolean, endpoints?: Record<string, string>, settings?: typeof readLlmSettings }} [options] echo: 가짜 드라이버를 목록에 넣는다
 * @returns {import('../driver.mjs').Driver[]}
 */
export function builtinDrivers({ endpoints = {}, settings = readLlmSettings, ...options } = {}) {
  return REGISTRY.filter((entry) => !entry.optIn || options[entry.optIn]).map((entry) => entry.make({ settings, endpoints }));
}
