import type { EngineOptions } from './native-process.mjs';
type SyncOptions = Pick<EngineOptions, 'cwd' | 'lines' | 'memory'> & { input?: string };
export interface EngineRequest { file: string; args: string[]; options: SyncOptions; port: import('node:worker_threads').MessagePort; flag: Int32Array }
export type EngineReply = { ok: true; text: string } | { ok: false; error: string };

// runEngine을 기다리지 않는 꼴로. spawnSync를 쓰지 않는 까닭: 우리가 강제로 끝나면 그것이 띄운 엔진이 남는다(지킴이에게 번호를 알릴 틈이 없다).
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';

export function syncEngine() {
  const worker = new Worker(new URL('./native-worker.mjs', import.meta.url));
  worker.unref();
  return {
    run(file: string, args: string[], options: SyncOptions): string {
      const { port1, port2 } = new MessageChannel();
      const flag = new Int32Array(new SharedArrayBuffer(4));
      worker.postMessage({ file, args, options, port: port2, flag }, [port2]);
      Atomics.wait(flag, 0, 0);
      const reply = receiveMessageOnPort(port1);
      if (!reply) throw new Error('저장소 프로세스의 응답이 없습니다.');
      const answer: EngineReply = reply.message;
      port1.close();
      if (!answer.ok) throw new Error(answer.error);
      return answer.text;
    },
    close: () => worker.terminate(),
  };
}
