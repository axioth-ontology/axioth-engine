// axioth llm: axioth serve --llm이 실행할 "내 AI"의 설정. 무엇이 준비됐는지 보고, API 키를 이 컴퓨터에 넣고, 먼저 쓸 것을 고르고, 한 번 불러 본다.
// 키는 설정 폴더의 llm.json(나만 읽는 파일)에만 둔다. 이 명령은 Workspace를 부르지 않는다.
import { parseArgs } from 'node:util';
import { ask, tty } from '../prompt.mjs';
import { PROVIDERS } from '../serve/llm/drivers/api-key.mjs';
import { builtinDrivers } from '../serve/llm/drivers/index.mjs';
import { createLlm } from '../serve/llm/runner.mjs';
import { checkModels, llmFile, readLlmSettings, removeKey, saveDefault, saveKey } from '../serve/llm/settings.mjs';
import { findRoot } from '../project.mjs';
import { MODEL_NAME } from '../serve/llm/driver.mjs';

const PROVIDER_NAMES = Object.keys(PROVIDERS).join(', ');

export const HELP = `axioth llm <명령> [옵션]

  axioth llm                          쓸 수 있는 AI와 그 상태(준비됨, 없음, 로그인 안 됨, 키 없음)
                                      이 컴퓨터에 깔린 Codex와 Claude Code는 로그인해 두었으면 바로 준비된 것으로 나온다
  axioth llm key set <제공자>         API 키를 이 컴퓨터에 넣는다. 제공자: ${PROVIDER_NAMES}
      --model <모델>                  이 키로 쓸 모델. 여러 번 쓸 수 있다. 페이지는 여기 적은 모델만 고를 수 있다
                                      키는 묻는 말에 답하거나 표준 입력으로 준다(명령줄에 적지 않는다: 기록에 남는다)
  axioth llm key remove <제공자>      넣어 둔 키를 지운다
  axioth llm use <드라이버>           먼저 쓸 AI를 고른다. 준비된 것이 여럿일 때 페이지가 이것부터 쓴다
      --model <모델>                  그 AI에서 먼저 쓸 모델
  axioth llm test                     스키마가 있는 짧은 질문 하나를 보내 본다. 내 계정의 사용량을 한 번 쓴다(echo는 쓰지 않는다)
      --driver <드라이버>             부를 AI. 없으면 준비된 것 가운데 맨 위
      --model <모델>
      --echo                          가짜 드라이버 echo를 목록에 넣는다

키와 설정은 이 컴퓨터의 설정 폴더(llm.json, 나만 읽는 파일)에 둔다. 브라우저에도 Axioth의 서버에도 가지 않는다.
페이지가 이 AI를 쓰게 하려면 axioth serve --llm으로 띄운다. 켜지 않으면 페이지는 AI에 닿지 못한다.`;

const stateText = (d) => (d.ready ? '준비됨' : !d.installed ? '없음' : !d.signedIn ? (d.kind === 'api-key' ? '키 없음' : '로그인 안 됨') : '모델 없음');

async function status(drivers) {
  const llm = createLlm({ drivers, preferred: async () => (await readLlmSettings()).default });
  const info = await llm.describe();
  for (const d of info.drivers) {
    console.log(`${d.id.padEnd(12)} ${stateText(d).padEnd(8)} ${d.label}${d.id === info.default ? '  ← 먼저 씀' : ''}`);
    if (d.models.length) console.log(`${' '.repeat(22)}모델: ${d.models.slice(0, 12).join(', ')}${d.models.length > 12 ? ` 외 ${d.models.length - 12}개` : ''}${d.defaultModel ? ` (기본 ${d.defaultModel})` : ''}`);
    if (d.detail && !d.ready) console.log(`${' '.repeat(22)}${d.detail}`);
    if (d.notice && (d.ready || d.kind !== 'cli')) console.log(`${' '.repeat(22)}${d.notice}`);
  }
  console.log(`\n설정 파일  ${llmFile()}`);
  return 0;
}

export default async function llm(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    model: { type: 'string', multiple: true }, driver: { type: 'string' }, echo: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  const [command = 'status', ...rest] = positionals;
  const drivers = builtinDrivers({ echo: Boolean(values.echo) || values.driver === 'echo', root: await findRoot() });
  // 도중에 끊으면(Ctrl+C, 터미널을 닫음) process의 'exit'를 지나게 한다: 거기서 띄운 도구를 끝낸다(serve/llm/process.mjs).
  for (const [name, number] of Object.entries({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 })) process.once(name, () => process.exit(128 + number));
  const known = drivers.map((d) => d.id);

  if (command === 'status') return status(drivers);

  if (command === 'key') {
    const [action, provider] = rest;
    if (!['set', 'remove'].includes(action) || !Object.hasOwn(PROVIDERS, provider ?? '')) throw new Error(`axioth llm key set|remove <제공자>. 제공자: ${PROVIDER_NAMES}`);
    if (action === 'remove') {
      console.log((await removeKey(provider)) ? `${provider}의 키를 지웠습니다.` : `${provider}의 키가 없습니다.`);
      return 0;
    }
    const models = checkModels(values.model ?? []);
    const key = await ask(tty() ? `${PROVIDERS[provider].label}: ` : '', { hidden: true });
    // 키는 머리에 실린다: 줄바꿈이나 빈칸이 섞인 값은 키가 아니다.
    if (!key || !/^[\x21-\x7e]{8,512}$/.test(key)) throw new Error('키가 비었거나 키로 볼 수 없는 글입니다.');
    const file = await saveKey(provider, key, models);
    console.log(`${provider}의 키를 넣었습니다(${file}, 나만 읽는 파일). 모델: ${models.join(', ')}`);
    console.log('키가 통하는지는 axioth llm test --driver ' + provider + '로 확인합니다(사용량을 한 번 씁니다).');
    return 0;
  }

  if (command === 'use') {
    const [driver] = rest;
    if (!known.includes(driver ?? '')) throw new Error(`axioth llm use <드라이버>. 드라이버: ${known.join(', ')}`);
    const model = values.model?.[0];
    if (model !== undefined && !MODEL_NAME.test(model)) throw new Error(`모델 이름으로 쓸 수 없는 글입니다: ${model}`);
    await saveDefault(driver, model);
    console.log(`먼저 쓸 AI: ${driver}${model ? ` (${model})` : ''}. 준비되지 않았으면 준비된 다른 것이 쓰입니다.`);
    return 0;
  }

  if (command === 'test') {
    const runner = createLlm({ drivers, preferred: async () => (await readLlmSettings()).default });
    const info = await runner.describe();
    const driver = values.driver ?? info.default;
    if (!driver) { await status(drivers); throw new Error('준비된 AI가 없습니다.'); }
    if (!known.includes(driver)) throw new Error(`그런 드라이버가 없습니다: ${driver}. 드라이버: ${known.join(', ')}`);
    // 고정한 짧은 질문. 답은 스키마에 맞는 JSON 하나여야 한다.
    const r = await runner.run({}, {
      driver, ...(values.model?.[0] ? { model: values.model[0] } : {}), maxTokens: 400, timeoutMs: 120_000,
      system: 'Reply only with JSON that matches the given schema.',
      user: 'Name one primary color and say in one short sentence why it is called primary.',
      schema: { type: 'object', properties: { color: { type: 'string' }, reason: { type: 'string' } }, required: ['color', 'reason'], additionalProperties: false },
    }, { origin: 'axioth-llm-test' });
    if (!r.body.ok) {
      console.error(`실패: ${r.body.error}${r.body.detail ? ` (${r.body.detail})` : ''}${r.body.upstreamStatus ? ` HTTP ${r.body.upstreamStatus}` : ''} · ${driver}`);
      return 1;
    }
    console.log(`${r.body.driver}${r.body.model ? ` · ${r.body.model}` : ''} · ${r.body.ms}ms${r.body.usage ? ` · 입력 ${r.body.usage.inputTokens ?? '?'} 출력 ${r.body.usage.outputTokens ?? '?'} 토큰` : ''}`);
    console.log(JSON.stringify(r.body.data, null, 2));
    return 0;
  }

  throw new Error(`모르는 명령입니다: ${command}\n\n${HELP}`);
}
