// 진짜 codex가 모델 서버 말고 어디로 가려 하는지를 본다. 바깥으로 나가는 길이 없는 네트워크 안에서(outside가 만든다) 이 파일이 가짜 모델 서버와 이름 서버를 띄우고,
// 드라이버를 그대로 한 번 실행한 뒤 물어 온 이름과 길이 없어 나가지 못한 연결의 수를 표준 출력에 적는다. codex는 끝나기 전에 밀린 통계를 내보내므로, 실행이 끝났으면 다 본 것이다.
import { spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { CODEX_ARGS, codexDriver } from '../../src/serve/llm/drivers/codex.mjs';
import { BWRAP } from '../../src/serve/llm/isolate.mjs';
import { createLlm } from '../../src/serve/llm/runner.mjs';

const SELF = fileURLToPath(import.meta.url);
/**
 * 이 파일을 새 네트워크 안에서 실행한다. 안에는 127.0.0.1뿐이고, 이름은 모두 여기의 이름 서버에 묻게 된다.
 * 겹이 둘이다: 바깥 것은 그 네트워크에서만 관리자라 53번 포트를 아무나 열게 하고, 안의 것은 보통 사용자로 돌아온다(드라이버의 격리는 관리자로는 만들어지지 않는다).
 * @param {{ codex: string, codexHome: string, resolv: string, args?: string[] }} o resolv: "nameserver 127.0.0.1"을 적은 파일
 * @returns {{ status: number, names: string[], unrouted: number, requests: string[] }}
 */
export function outside({ codex, codexHome, resolv, args = CODEX_ARGS }: { codex: string, codexHome: string, resolv: string, args?: readonly string[] }): {
  status: number, body?: unknown, names: string[], unrouted: number, requests: string[]
} {
  if (!BWRAP) throw new Error('Missing bubblewrap');
  const r = spawnSync(BWRAP, ['--unshare-user', '--uid', '0', '--gid', '0', '--unshare-net', '--die-with-parent', '--cap-add', 'ALL', '--dev-bind', '/', '/', '--ro-bind', resolv, realpathSync('/etc/resolv.conf'),
    '--', '/bin/sh', '-ec', 'echo 0 > /proc/sys/net/ipv4/ip_unprivileged_port_start; exec "$@"', 'sh',
    BWRAP, '--unshare-user', '--uid', '1000', '--gid', '1000', '--cap-drop', 'ALL', '--die-with-parent', '--dev-bind', '/', '/', '--', process.execPath, SELF, JSON.stringify({ codex, args })],
  { encoding: 'utf8', env: { ...process.env, CODEX_HOME: codexHome }, timeout: 120_000 });
  if (r.status !== 0) throw new Error(`${r.error ?? ''}${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** 이 네트워크에서 길이 없어 나가지 못한 것의 수(이름을 묻지 않고 주소로 바로 가려 한 것도 여기서 보인다). */
function noRoutes() {
  const [names, values] = readFileSync('/proc/net/snmp', 'utf8').split('\n').filter((l) => l.startsWith('Ip:')).map((l) => l.split(' '));
  const v6 = /^Ip6OutNoRoutes\s+(\d+)/m.exec(readFileSync('/proc/net/snmp6', 'utf8'))?.[1] ?? 0;
  return Number(values[names.indexOf('OutNoRoutes')]) + Number(v6);
}

if (process.argv[1] === SELF) {
  const { codex, args }: { codex: string, args: string[] } = JSON.parse(process.argv[2]), names = new Set<string>(), requests: string[] = [];
  const dns = createSocket('udp4');
  dns.on('message', (q, from) => {
    const labels = [];
    for (let i = 12; q[i]; i += q[i] + 1) labels.push(q.toString('latin1', i + 1, i + 1 + q[i]));
    names.add(labels.join('.').toLowerCase());
    // 없는 이름이라고 답한다(NXDOMAIN).
    const a = Buffer.from(q); a[2] |= 0x80; a[3] = 0x83;
    dns.send(a, from.port, from.address);
  });
  await new Promise<void>((r) => dns.bind(53, '127.0.0.1', r));
  const srv = createServer(async (req, res) => {
    for await (const _ of req);
    if (!req.url) throw new Error("Missing request URL");
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const e of [{ type: 'response.created', response: { id: 'r' } },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: '{"report":"x"}' }] } },
      { type: 'response.completed', response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const address = srv.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const provider = `model_providers.fake={name="fake",base_url="http://127.0.0.1:${address.port}/v1",wire_api="responses",requires_openai_auth=true,supports_websockets=false}`;
  const llm = createLlm({ drivers: [codexDriver({ file: codex, args: [args[0], '-c', 'model_provider="fake"', '-c', provider, ...args.slice(1)] })] });
  const before = noRoutes();
  const { status, body } = await llm.run({}, { driver: 'codex', system: '', user: 'u', schema: { type: 'object', properties: { report: { type: 'string' } }, required: ['report'], additionalProperties: false } });
  process.stdout.write(JSON.stringify({ status, ...(status === 200 ? {} : { body }), names: [...names].sort(), unrouted: noRoutes() - before, requests }), () => process.exit(0));
}
