export interface LlmSettings {
  default?: { driver: string, model?: string };
  keys: Record<string, { key: string, models: string[], savedAt: string }>;
}
// LLM 설정(llm.json). DB 연결(connections.json)과 같은 설정 폴더에, 나만 읽는 파일(0600)로 둔다.
// API 키는 여기에만 있다: 브라우저로 내려가지 않고, Workspace로 올라가지 않고, 기록에 남지 않는다.
//   { "default": { "driver": "anthropic", "model": "…" }, "keys": { "anthropic": { "key": "…", "models": ["…"], "savedAt": "…" } } }
import { join } from 'node:path';
import { configDir, readJson, writeSecret } from '../../config.mjs';
import { MODEL_NAME } from './driver.mjs';

const FILE = 'llm.json';
export const llmFile = () => join(configDir(), FILE);

/** @returns {Promise<{ default?: { driver: string, model?: string }, keys: Record<string, { key: string, models: string[], savedAt: string }> }>} */
export async function readLlmSettings() {
  const s: { keys?: Record<string, { key?: unknown, models?: unknown[], savedAt?: unknown }>, default?: { driver?: unknown, model?: unknown } } = (await readJson(llmFile())) ?? {};
  const keys: LlmSettings['keys'] = {};
  // 손으로 고친 파일도 읽으므로, 꼴이 맞는 것만 쓴다.
  for (const [name, v] of Object.entries(s.keys && typeof s.keys === 'object' ? s.keys : {}))
    if (v && typeof v.key === 'string' && v.key) keys[name] = { key: v.key, models: (Array.isArray(v.models) ? v.models : []).filter((m): m is string => typeof m === 'string' && MODEL_NAME.test(m)), savedAt: String(v.savedAt ?? '') };
  const d = s.default && typeof s.default.driver === 'string' ? { driver: s.default.driver, ...(typeof s.default.model === 'string' && MODEL_NAME.test(s.default.model) ? { model: s.default.model } : {}) } : undefined;
  return { ...(d ? { default: d } : {}), keys };
}

async function update(change: (s: LlmSettings) => void) {
  const s = await readLlmSettings();
  change(s);
  return writeSecret(FILE, s);
}

export function checkModels(models: string[]) {
  if (!models.length) throw new Error('쓸 모델을 --model로 하나 이상 적으세요. 페이지는 여기 적은 모델만 고를 수 있습니다.');
  for (const m of models) if (!MODEL_NAME.test(m)) throw new Error(`모델 이름으로 쓸 수 없는 글입니다: ${m}`);
  return [...new Set(models)];
}

export const saveKey = (provider: string, key: string, models: string[]) => update((s) => { s.keys[provider] = { key, models: checkModels(models), savedAt: new Date().toISOString() }; });
export async function removeKey(provider: string) {
  let had = false;
  await update((s) => { had = Object.hasOwn(s.keys, provider); delete s.keys[provider]; if (had && s.default?.driver === provider) delete s.default; });
  return had;
}
export const saveDefault = (driver: string, model?: string | null) => update((s) => { s.default = { driver, ...(model ? { model } : {}) }; });
