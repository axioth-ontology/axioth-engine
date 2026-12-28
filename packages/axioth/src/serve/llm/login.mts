import type { Driver, DriverStatus } from './driver.mjs';

interface LoginSession { origin: string, expires: number }
interface Job {
  session: LoginSession;
  id: string;
  control: AbortController;
  state: string;
  running: boolean;
  work?: Promise<void>;
}
export interface LoginOptions {
  byId: Map<string, Driver>;
  refresh: (driver: Driver, renewed?: boolean) => Promise<{ account?: DriverStatus['account'] | 'missing' }>;
  approve?: (message: string, signal: AbortSignal) => Promise<boolean>;
  root?: string;
}
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { confirmDesktop } from '../confirm.mjs';
import { runCommand } from './process.mjs';
import { pickEnv } from './drivers/cli.mjs';
import { safePath } from './find-command.mjs';

const commands = new Map([['codex', ['login']], ['claude-code', ['auth', 'login', '--claudeai']]]);
export const isAccount = (driver: Driver) => commands.has(driver.id);
export function accountState(status: DriverStatus) {
  if (status.account && ['ready', 'expired', 'api_key', 'permission', 'signed_out', 'failed'].includes(status.account)) return status.account;
  if (status.reason === 'not_found') return 'missing';
  if (status.reason === 'no_isolation') return 'permission';
  return 'failed';
}

// One outstanding login. Only the exact session that started it can observe or cancel it.
export function logins({ byId, refresh, approve = confirmDesktop, root }: LoginOptions) {
  let job: Job | undefined;
  const result = (job: Job, status = 200) => ({ status, body: { id: job.id, state: job.state } });
  function stopLogin(session?: object) {
    if (job && (!session || job.session === session) && job.state === 'pending') job.control.abort();
  }
  async function perform(task: Job, driver: Driver) {
    const { signal } = task.control;
    const state = await refresh(driver);
    if (state.account === 'ready') return 'ready';
    if (!state.account || !['signed_out', 'expired'].includes(state.account)) return 'failed';
    signal.throwIfAborted();
    if (!await approve(`Allow ${task.session.origin} to open official ${driver.id} sign-in?\nContinue only if you clicked Sign in.`, signal)) return 'cancelled';
    signal.throwIfAborted();
    const env = pickEnv(['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', driver.id === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']);
    if (driver.id === 'codex' && existsSync('/usr/bin/gio')) env.BROWSER = '/usr/bin/gio open';
    const args = commands.get(driver.id);
    if (!driver.file || !args) return 'failed';
    const response = await runCommand({ file: driver.file, args, signal, maxOutput: 65536, env: { ...env, PATH: safePath(root) } });
    if (response.code !== 0) return /cancelled|canceled|denied|access_denied/i.test(response.stdout + response.stderr) ? 'cancelled' : 'failed';
    signal.throwIfAborted();
    return (await refresh(driver, true)).account === 'ready' ? 'ready' : 'failed';
  }
  return {
    stopLogin,
    async closeLogin() { stopLogin(); await job?.work; },
    login(session: LoginSession, action: string, input: Record<string, unknown>) {
      if (!input || Object.keys(input).length !== 1) return { status: 400, body: { error: 'request' } };
      if (action) {
        if (!job || job.session !== session || job.id !== input.id) return { status: 404, body: { error: 'not_found' } };
        if (action === '/cancel') stopLogin(session);
        return result(job);
      }
      const driver = typeof input.driver === 'string' && byId.get(input.driver);
      if (!driver || !isAccount(driver) || !driver.file) return { status: 400, body: { error: 'driver' } };
      if (job?.running) return { status: 409, body: { error: 'busy' } };
      const control = new AbortController();
      const task: Job = job = { session, id: randomUUID(), control, state: 'pending', running: true };
      const timer = setTimeout(() => control.abort('expired'), Math.min(300000, Math.max(1, session.expires - Date.now())));
      control.signal.addEventListener('abort', () => { task.state = control.signal.reason === 'expired' ? 'expired' : 'cancelled'; });
      task.work = perform(task, driver).catch(() => 'failed').then(state => {
        if (!control.signal.aborted) task.state = state;
        clearTimeout(timer);
        task.running = false;
      });
      return result(task, 202);
    },
  };
}
