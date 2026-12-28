// 기다리지 않고 답해야 하는 곳(CQ 실행: GraphStore의 view)을 위해, 다른 스레드에서 엔진을 실행하고 부른 스레드를 깨운다.
import { parentPort } from 'node:worker_threads';
import { runEngine } from './native-process.mjs';

if (!parentPort) throw new Error('저장소 작업 스레드가 아닙니다.');
parentPort.on('message', async ({ file, args, options, port, flag }: import("./native-sync.mjs").EngineRequest) => {
  try { port.postMessage({ ok: true, text: await runEngine(file, args, options) }); } catch (e) { port.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e) }); }
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
