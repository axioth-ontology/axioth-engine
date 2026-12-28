// A scheduler invokes one local load. Never relay database errors, mapping
// names, project paths, SQL or row values to scheduler logs.
import { parseArgs } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { findRoot, isHome } from '../project.mjs';
import load from './load.mjs';

const transient = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', '57P03', '08001']);

export async function connectWithRetry<T>(open: () => T | Promise<T>, retries: number, sleep: (ms: number) => unknown = wait) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await open();
    } catch (error) {
      if (attempt >= retries || !(typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && transient.has(error.code))) throw error;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

export default async function refresh(argv: string[]) {
  const started = Date.now();
  const report = { stage: 'settings', attempts: 0, switched: false };
  let code = 1;
  try {
    const { values } = parseArgs({ args: argv, options: {
      db: { type: 'string' }, timeout: { type: 'string' }, retries: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
      console.log('axioth refresh [--db <이름>] [--timeout <SQL 초>] [--retries <0~3>]\n프로젝트 루트의 로컬 매핑으로 한 번 적재하고 JSON 한 줄로 결과를 출력합니다. 기본 접속 재시도는 1회입니다.');
      return 0;
    }
    const retries = values.retries ?? '1';
    if (!/^[0-3]$/.test(retries) || (await findRoot()) !== process.cwd() || await isHome(process.cwd())) throw Error();
    const args = [];
    if (values.db !== undefined) args.push('--db=' + values.db);
    if (values.timeout !== undefined) args.push('--timeout=' + values.timeout);
    code = await load(args, { report, connect: open => connectWithRetry(open, Number(retries)) });
  } catch {
    // Only the stage and switch flag may leave this process.
  }
  console.log(JSON.stringify({ ...report, ok: code === 0, durationMs: Date.now() - started }));
  return code;
}
