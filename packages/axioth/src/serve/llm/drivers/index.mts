import type { Driver } from '../driver.mjs';
import type { ProviderSettings } from './api-key.mjs';
import type { CodexOptions } from './codex.mjs';

export interface BuiltinOptions {
  endpoints?: Record<string, string>;
  commands?: Record<string, string>;
  codex?: Partial<CodexOptions>;
  chatgpt?: Parameters<typeof chatgptDriver>[0];
  root?: string;
  settings?: ProviderSettings;
  echo?: boolean;
}
interface Entry {
  id: string;
  optIn?: 'echo';
  make: (options: Required<Omit<BuiltinOptions, 'echo' | 'root'>> & Pick<BuiltinOptions, 'root'>) => Driver;
}
// 드라이버의 등록부. 여기 적힌 것만 실행된다. 한 줄이 플랫폼 하나이고, 순서가 페이지가 고르는 순서다(준비된 것 가운데 맨 위).
// 새 플랫폼은 드라이버 파일 하나(drivers/<이름>.mjs)와 아래 REGISTRY의 한 줄로 더한다. 드라이버의 꼴과 지킬 것은 ../driver.mjs에 있다.
// 이 컴퓨터에 깔린 도구(Codex, Claude Code)가 앞에 온다: 사용자가 이미 로그인해 둔 것이 있으면 키를 넣지 않고 쓴다. 둘 다 ../process.mjs의 runCommand로 실행한다.
import { findCommand, safePath } from '../find-command.mjs';
import { readLlmSettings } from '../settings.mjs';
import { PROVIDERS, apiKeyDriver } from './api-key.mjs';
import { chatgptDriver } from './chatgpt.mjs';
import { claudeCodeDriver } from './claude-code.mjs';
import { codexDriver } from './codex.mjs';
import { echoDriver } from './echo.mjs';
import { ollamaDriver } from './ollama.mjs';

/**
 * @typedef {{ settings: typeof readLlmSettings, endpoints: Record<string, string>, commands: Record<string, string>, codex: object, chatgpt: object, root?: string }} DriverContext
 *   settings: llm.json을 읽는 함수. endpoints: 드라이버가 부를 주소를 바꾼다(시험용: 가짜 HTTP 서버). commands: 드라이버가 실행할 파일을 바꾼다(시험용: 가짜 실행 파일).
 *   codex, chatgpt: 그 드라이버의 시험용 선택. root: 프로젝트 폴더. 그 안의 실행 파일은 쓰지 않는다. 실행 파일의 절대 경로는 드라이버를 만들 때 한 번 정한다.
 * @type {{ id: string, optIn?: string, make: (context: DriverContext) => import('../driver.mjs').Driver }[]}
 *   optIn: 이 이름의 옵션을 켰을 때만 목록에 넣는다.
 */
export const REGISTRY: Entry[] = [
  { id: 'codex', make: ({ commands, codex, root }) => codexDriver({ file: commands.codex ?? findCommand('codex', { root }), ...codex }) },
  { id: 'claude-code', make: ({ commands, root }) => claudeCodeDriver({ file: commands['claude-code'] ?? findCommand('claude', { root }), path: safePath(root) }) },
  { id: 'chatgpt', make: ({ chatgpt }) => chatgptDriver(chatgpt) },
  ...Object.keys(PROVIDERS).map((id): Entry => ({ id, make: ({ settings, endpoints }) => apiKeyDriver(id, { settings, ...(endpoints[id] ? { url: endpoints[id] } : {}) }) })),
  { id: 'ollama', make: ({ endpoints }) => ollamaDriver(endpoints.ollama ? { url: endpoints.ollama } : {}) },
  { id: 'echo', optIn: 'echo', make: () => echoDriver() },
];

/**
 * @param {{ echo?: boolean, endpoints?: Record<string, string>, commands?: Record<string, string>, codex?: object, chatgpt?: object, root?: string, settings?: typeof readLlmSettings }} [options] echo: 가짜 드라이버를 목록에 넣는다
 * @returns {import('../driver.mjs').Driver[]}
 */
export function builtinDrivers({ endpoints = {}, commands = {}, codex = {}, chatgpt = {}, root, settings = readLlmSettings, ...options }: BuiltinOptions = {}) {
  return REGISTRY.filter((entry) => !entry.optIn || options[entry.optIn]).map((entry) => entry.make({ settings, endpoints, commands, codex, chatgpt, root }));
}
