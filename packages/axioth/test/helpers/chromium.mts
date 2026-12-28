// 진짜 Chromium을 개발자 도구 프로토콜로 몬다. 새 의존성을 들이지 않으려고 쓰는 만큼만 직접 적었다(Node 22의 WebSocket).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REAL_HOME } from './guard.mjs';

/** 이 컴퓨터의 Chromium: AXIOTH_TEST_CHROME, 알려진 자리, Playwright가 받아 둔 것. 없으면 null. */
export function findChromium() {
  const known = [process.env.AXIOTH_TEST_CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  const cache = join(REAL_HOME, '.cache', 'ms-playwright');
  try {
    for (const dir of readdirSync(cache).filter((d) => d.startsWith('chromium')).sort().reverse())
      for (const inside of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell', 'chrome-linux64/chrome', 'chrome-linux/chrome']) known.push(join(cache, dir, inside));
  } catch {}
  return known.find((f) => f && existsSync(f)) ?? null;
}

/** 빈 프로필로 띄운다. open(url)이 새 탭 하나를 연다. */
export async function chromium(t: import('node:test').TestContext, file: string) {
  const profile = mkdtempSync(join(tmpdir(), 'axioth-chrome-'));
  const child = spawn(file, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', 'about:blank'], { cwd: profile, env: { PATH: process.env.PATH, HOME: profile }, stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise((r) => child.once('exit', r));
  t.after(async () => { child.kill('SIGKILL'); await exited; rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const url = await new Promise<string>((resolve, reject) => {
    let err = '';
    const timer = setTimeout(() => reject(new Error('Chromium이 뜨지 않았다: ' + err.slice(-500))), 30_000);
    child.stderr.on('data', (d) => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) { clearTimeout(timer); resolve(m[1]); } });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('Chromium이 끝났다: ' + err.slice(-500))); });
  });
  type Event = { method: string, sessionId: string };
  type Listener = (event: Event) => void;
  interface Results<Value = unknown> {
    'Target.createTarget': { targetId: string };
    'Target.attachToTarget': { sessionId: string };
    'Page.enable': object;
    'Page.navigate': object;
    'Page.reload': object;
    'Target.closeTarget': { success: boolean };
    'Runtime.evaluate': { exceptionDetails?: { exception?: { description?: string }, text: string }, result: { value: Value } };
  }
  const socket = new WebSocket(url), waiting = new Map<number, (data: string) => void>(), listeners = new Set<Listener>();
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('Chromium에 붙지 못했다')); });
  t.after(() => socket.close());
  let next = 0;
  socket.onmessage = ({ data }) => {
    const m: Event & { id?: number } = JSON.parse(data);
    if (m.id) {
      const receive = waiting.get(m.id);
      if (!receive) throw new Error('Unexpected CDP response');
      waiting.delete(m.id);
      receive(data);
    } else for (const l of listeners) l(m);
  };
  const cdp = <K extends keyof Results, Value = unknown>(method: K, params: object = {}, sessionId?: string) => new Promise<Results<Value>[K]>((resolve, reject) => {
    const id = ++next;
    waiting.set(id, (data) => {
      const reply: { error: { message: string } } | { result: Results<Value>[K] } = JSON.parse(data);
      if ('error' in reply) reject(new Error(reply.error.message));
      else resolve(reply.result);
    });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return {
    async open(address: string) {
      const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
      await cdp('Page.enable', {}, sessionId);
      const load = async (work: () => Promise<unknown>) => {
        let l: Listener | undefined;
        const loaded = new Promise((resolve) => { l = (m) => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') resolve(undefined); }; listeners.add(l); });
        await work(); await loaded; if (l) listeners.delete(l);
      };
      await load(() => cdp('Page.navigate', { url: address }, sessionId));
      return {
        reload: () => load(() => cdp('Page.reload', {}, sessionId)),
        close: () => cdp('Target.closeTarget', { targetId }),
        /** 페이지 안에서 함수를 돌리고 값을 받는다. @param {Function} fn @param {...unknown} args */
        async run<A extends unknown[], R>(fn: (...args: A) => R, ...args: A): Promise<Awaited<R>> {
          const r = await cdp<'Runtime.evaluate', Awaited<R>>('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
          return r.result.value;
        },
      };
    },
  };
}
