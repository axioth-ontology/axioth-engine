import type { Driver } from '../serve/llm/driver.mjs';

// axioth llm: axioth serve --llm이 실행할 "내 AI"의 설정. 무엇이 준비됐는지 보고, API 키를 이 컴퓨터에 넣고, 먼저 쓸 것을 고르고, 한 번 불러 본다.
// 키는 설정 폴더의 llm.json(나만 읽는 파일)에만 둔다. 이 명령은 Workspace를 부르지 않는다.
import { parseArgs } from 'node:util';
import { openBrowser } from '../browser.mjs';
import { ask, tty } from '../prompt.mjs';
import { safe } from '../screen.mjs';
import { chatgptAuth, chatgptFile, isRenewing, needsLogin, readChatgpt, renewed, USAGE_URL } from '../serve/llm/chatgpt-auth.mjs';
import { createMemories, nameOf, rememberedFile } from '../serve/remember.mjs';
import { PROVIDERS } from '../serve/llm/drivers/api-key.mjs';
import { builtinDrivers } from '../serve/llm/drivers/index.mjs';
import { createLlm } from '../serve/llm/runner.mjs';
import { checkModels, llmFile, readLlmSettings, removeKey, saveDefault, saveKey } from '../serve/llm/settings.mjs';
import { findRoot } from '../project.mjs';
import { MODEL_NAME, TERMINAL } from '../serve/llm/driver.mjs';

type LoginOptions = {
  auth?: Pick<ReturnType<typeof chatgptAuth>, 'login' | 'logout'>;
  open?: (url: string) => Promise<boolean>;
};

const isProvider = (name: string): name is keyof typeof PROVIDERS => Object.hasOwn(PROVIDERS, name);
const PROVIDER_NAMES = Object.keys(PROVIDERS).join(', ');

export const HELP = `axioth llm <명령> [옵션]

  axioth llm                          쓸 수 있는 AI와 그 상태(준비됨, 없음, 로그인 안 됨, 키 없음)
                                      이 컴퓨터에 깔린 Codex와 Claude Code는 로그인해 두었으면 바로 준비된 것으로 나온다
  axioth llm login chatgpt            Codex 없이 ChatGPT 계정으로 로그인한다. 브라우저에서 허락하면 내 ChatGPT 요금제로 돈다
      --new                           저장된 계정 말고 새 계정(또는 다른 워크스페이스)으로 로그인한다
      --account <번호>                저장된 계정이 여럿일 때 고른다. 번호는 axioth llm에 보인다
      --no-browser                    브라우저를 열지 않고 주소만 보인다(이 컴퓨터의 브라우저로 열어야 한다). 이 컴퓨터를 여럿이 함께 쓰면 이것이 가장 안전하다
  axioth llm logout chatgpt           ChatGPT 로그인을 해지하고 이 컴퓨터의 토큰을 지운다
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
  axioth llm browsers                 코드 없이 다시 연결할 수 있게 기억된 브라우저
  axioth llm browsers forget <이름>   하나를 끊는다. 떠 있는 axioth serve에도 바로 통하고, 돌던 실행도 멈춘다
      --all                           모두 끊는다

키와 설정은 이 컴퓨터의 설정 폴더(llm.json, ChatGPT 로그인은 chatgpt.json. 나만 읽는 파일)에 둔다. 브라우저에도 Axioth의 서버에도 가지 않는다.
페이지가 이 AI를 쓰게 하려면 axioth serve --llm으로 띄운다. 켜지 않으면 페이지는 AI에 닿지 못한다.`;

const stateText = (d: { ready: boolean; installed: boolean; signedIn: boolean; kind: string }) => (d.ready ? '준비됨' : !d.installed ? '없음' : !d.signedIn ? (d.kind === 'api-key' ? '키 없음' : '로그인 안 됨') : '모델 없음');

/** 로그인 파일의 권한을 되돌렸다고 알린다. */
const onLoose = (line: string) => console.error(line);

async function status(drivers: Driver[]) {
  const llm = createLlm({ drivers, preferred: async () => (await readLlmSettings()).default });
  const info = await llm.describe();
  for (const d of info.drivers) {
    console.log(`${d.id.padEnd(12)} ${stateText(d).padEnd(8)} ${d.label}${d.id === info.default ? '  ← 먼저 씀' : ''}`);
    if (d.models.length) console.log(`${' '.repeat(22)}모델: ${d.models.slice(0, 12).join(', ')}${d.models.length > 12 ? ` 외 ${d.models.length - 12}개` : ''}${d.defaultModel ? ` (기본 ${d.defaultModel})` : ''}`);
    if (d.detail && !d.ready) console.log(`${' '.repeat(22)}${d.detail}`);
    if (d.notice && (d.ready || d.kind !== 'cli')) console.log(`${' '.repeat(22)}${d.notice}`);
    const hint = drivers.find((x) => x.id === d.id)?.origins?.hint;
    if (hint && d.ready) console.log(`${' '.repeat(22)}${hint}`);
  }
  const { accounts, session } = await readChatgpt({ onLoose });
  if (accounts.length) {
    console.log('\nChatGPT 계정');
    accounts.forEach((a, i) => console.log(`  ${i + 1}  ${safe(a.email ?? '(이메일 없음)')}${a.clientId === session?.clientId ? '  로그인됨' : ''}`));
  }
  console.log(`\n설정 파일  ${llmFile()}`);
  return 0;
}

/** axioth llm login|logout chatgpt. 토큰은 화면에 내지 않는다. */
async function chatgptLogin(command: string, values: { new?: boolean; account?: string; 'no-browser'?: boolean }, { auth = chatgptAuth({ onLoose }), open = openBrowser }: LoginOptions = {}) {
  if (command === 'logout') {
    const done = await auth.logout();
    if (done === 'none') console.log('ChatGPT에 로그인돼 있지 않습니다.');
    else if (done === 'revoked') console.log('ChatGPT 로그인을 해지하고 이 컴퓨터의 토큰을 지웠습니다.');
    else console.error(`이 컴퓨터의 토큰은 지웠지만, OpenAI에서 해지됐는지 확인하지 못했습니다. ChatGPT의 설정에서 Axioth의 연결을 끊으세요: ${USAGE_URL}`);
    return done === 'unconfirmed' ? 1 : 0;
  }
  const { accounts, session } = await readChatgpt({ onLoose });
  if (values.new && values.account !== undefined) throw new Error('--new와 --account는 함께 쓰지 않습니다.');
  const picked = values.account === undefined ? 0 : Number(values.account) - 1;
  if (values.account !== undefined && !accounts[picked]) throw new Error(`그런 번호의 계정이 없습니다: ${values.account}. axioth llm으로 번호를 보세요.`);
  const account = values.new ? null : accounts[picked] ?? null;
  // 살아 있는 로그인을 말없이 덮지 않는다: 덮으면 해지할 길이 없어진다.
  if (session && (!needsLogin(session) || account?.clientId !== session.clientId)) {
    const current = safe(accounts.find((a) => a.clientId === session.clientId)?.email ?? '저장된 계정');
    if (account?.clientId === session.clientId) { console.log(`이미 ChatGPT에 로그인돼 있습니다: ${current}`); return 0; }
    throw new Error(`이미 ${current}로 로그인돼 있습니다. 계정을 바꾸려면 먼저 axioth llm logout chatgpt를 실행하세요.`);
  }
  console.log('Continue with ChatGPT');
  console.log('Axioth의 AI 기능이 내 ChatGPT 요금제를 쓰도록 허락합니다. 비밀번호는 ChatGPT의 화면에만 입력합니다.');
  const who = await auth.login({ account, consent: Boolean(session), open: async (url: string, startUrl: string) => {
    // 브라우저를 여는 명령의 인자는 다른 사용자도 볼 수 있다: 진짜 주소는 이 터미널에만 보인다.
    const opened = !values['no-browser'] && (await open(startUrl));
    console.log(`${opened ? '브라우저를 열었습니다. 열리지 않았으면' : '이 컴퓨터의 브라우저에서'} 이 주소를 여세요:\n\n${url}\n\n기다리는 중입니다. 그만두려면 Ctrl+C.`);
  } });
  console.log(`로그인했습니다${who.email ? `: ${safe(who.email)}` : ''} (${chatgptFile()}, 나만 읽는 파일)`);
  if (!who.oldRevoked) console.error(`전에 받은 로그인이 OpenAI에서 해지됐는지 확인하지 못했습니다. 연결을 살펴보는 곳: ${USAGE_URL}`);
  if (!who.plan) { console.error('ChatGPT 요금제를 쓰는 것은 허락되지 않아 아직 쓸 수 없습니다. axioth llm login chatgpt를 다시 실행해 허락하거나, API 키(axioth llm key set)를 쓰세요.'); return 1; }
  console.log(`이제 Axioth의 AI 요청이 내 ChatGPT 요금제를 씁니다. 사용량을 보거나 한도를 정하는 곳: ${USAGE_URL}`);
  if (!who.models.length) console.log('쓸 수 있는 모델의 목록은 아직 받지 못했습니다. axioth llm으로 다시 확인하세요.');
  return 0;
}

/** axioth llm browsers [forget <이름>|--all] */
async function browsers([action, ...names]: string[], all: boolean) {
  const memories = createMemories({ onNotice: (line: string) => console.error(line) });
  const day = (t: number) => new Date(t).toLocaleString('sv-SE').slice(0, 16);
  if (action === undefined && !all) {
    const list = await memories.list();
    if (!list.length) { console.log('기억된 브라우저가 없습니다.'); return 0; }
    for (const m of list) {
      console.log(`${nameOf(m.id)}  ${safe(m.origin)}  ${safe(m.label)}`);
      console.log(`          기억한 때 ${day(m.createdAt)}, 마지막 연결 ${day(m.usedAt)}, ${day(m.expiresAt)}까지`);
    }
    console.log('\n끊으려면 axioth llm browsers forget <이름>, 모두 끊으려면 --all');
    return 0;
  }
  if (action !== 'forget' || (all ? names.length : names.length !== 1)) throw new Error('axioth llm browsers, axioth llm browsers forget <이름>, axioth llm browsers forget --all');
  const failed = () => { throw new Error(`기억을 지우지 못했습니다. 다시 실행하거나, 파일을 직접 지우세요: ${rememberedFile()}`); };
  if (all) {
    const gone = await memories.forget().catch(failed);
    console.log(gone.length ? `기억된 브라우저 ${gone.length}개를 모두 끊었습니다.` : '기억된 브라우저가 없습니다.');
    return 0;
  }
  const found = (await memories.list()).filter((m) => names[0].length >= 4 && m.id.startsWith(names[0]));
  if (found.length !== 1) throw new Error(`${found.length ? '그 이름으로 시작하는 브라우저가 여럿입니다' : '그런 이름의 브라우저가 없습니다'}: ${names[0]}. axioth llm browsers로 이름을 보세요.`);
  await memories.forget([found[0].id]).catch(failed);
  console.log(`끊었습니다: ${nameOf(found[0].id)}  ${safe(found[0].origin)}  ${safe(found[0].label)}. 다시 연결하려면 코드가 필요합니다.`);
  return 0;
}

/** @param chatgpt 시험용 */
export default async function llm(argv: string[], chatgpt?: LoginOptions) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    model: { type: 'string', multiple: true }, driver: { type: 'string' }, echo: { type: 'boolean' }, all: { type: 'boolean' }, new: { type: 'boolean' }, account: { type: 'string' }, 'no-browser': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  const [command = 'status', ...rest] = positionals;
  // AI를 찾기 전에 한다: 끊는 명령은 바로 끝나야 한다.
  if (command === 'browsers') return browsers(rest, Boolean(values.all));
  const drivers = builtinDrivers({ echo: Boolean(values.echo) || values.driver === 'echo', root: await findRoot(), chatgpt: { onLoose } });
  // 도중에 끊으면(Ctrl+C, 터미널을 닫음) process의 'exit'를 지나게 한다: 거기서 띄운 도구를 끝낸다(serve/llm/process.mjs).
  // ChatGPT의 로그인을 갱신하는 중이면 그것만 마치고 나간다: 새 토큰을 저장하기 전에 끝나면 로그인을 잃는다.
  const stop = new AbortController();
  for (const [name, number] of Object.entries({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 })) process.on(name, () => {
    if (isRenewing() && !stop.signal.aborted) console.error('ChatGPT 로그인을 갱신하는 중입니다. 저장하고 끝냅니다.');
    stop.abort();
    renewed().then(() => process.exit(128 + number));
  });
  const known = drivers.map((d) => d.id);

  if (command === 'status') return status(drivers);

  if (command === 'login' || command === 'logout') {
    if (rest.length !== 1 || rest[0] !== 'chatgpt') throw new Error(`axioth llm ${command} chatgpt. 로그인으로 쓰는 AI는 chatgpt뿐입니다(Codex와 Claude Code는 그 프로그램에서 로그인합니다).`);
    return chatgptLogin(command, values, chatgpt).catch((e) => { throw e.extra?.detail === 'login_busy' ? new Error('다른 axioth가 ChatGPT 로그인을 고치고 있습니다. 잠시 뒤 다시 실행하세요.') : e; });
  }

  if (command === 'key') {
    const [action, provider] = rest;
    if (!['set', 'remove'].includes(action) || !isProvider(provider)) throw new Error(`axioth llm key set|remove <제공자>. 제공자: ${PROVIDER_NAMES}`);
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
    }, { origin: TERMINAL, signal: stop.signal });
    if (!r.body.ok) {
      const detail = 'detail' in r.body && r.body.detail;
      const upstreamStatus = 'upstreamStatus' in r.body && r.body.upstreamStatus;
      console.error(`실패: ${r.body.error}${detail ? ` (${detail})` : ''}${upstreamStatus ? ` HTTP ${upstreamStatus}` : ''} · ${driver}`);
      return 1;
    }
    console.log(`${r.body.driver}${r.body.model ? ` · ${r.body.model}` : ''} · ${r.body.ms}ms${r.body.usage ? ` · 입력 ${r.body.usage.inputTokens ?? '?'} 출력 ${r.body.usage.outputTokens ?? '?'} 토큰` : ''}`);
    console.log(JSON.stringify(r.body.data, null, 2));
    return 0;
  }

  throw new Error(`모르는 명령입니다: ${command}\n\n${HELP}`);
}
