// 터미널에서 묻기. 터미널이 아니면(파이프, CI) 표준 입력 전체를 답으로 읽는다.
import { wash } from './screen.mjs';

export const tty = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

/** 물음이 나오기 전에 친 글자를 읽어 버린다. 터미널의 버퍼에 있던 것이 다 들어올 만큼만 기다린다. */
async function discardTyped(stdin: typeof process.stdin) {
  let cancelled = false;
  const drop = (chunk: unknown) => { cancelled ||= String(chunk).includes('\u0003'); };
  stdin.setRawMode(true);
  stdin.on('data', drop);
  stdin.resume();
  await new Promise((done) => setTimeout(done, 100));
  stdin.off('data', drop);
  if (cancelled) { stdin.setRawMode(false); stdin.pause(); throw new Error('Cancelled.'); }
}

/**
 * @param {string} question
 * @param {{ hidden?: boolean, fresh?: boolean }} [options] hidden: 비밀번호처럼 친 글자를 보이지 않는다. fresh: 물음을 보기 전에 친 것은 답으로 받지 않는다
 */
export async function ask(question: string, { hidden = false, fresh = false } = {}) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    let text = '';
    for await (const chunk of stdin) text += chunk;
    return text.trim();
  }
  if (fresh) await discardTyped(stdin);
  stdout.write(wash(question));
  return new Promise<string>((resolve, reject) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stdout.write('\n');
      err ? reject(err) : resolve(value.trim());
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('Cancelled.'));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') {
          value += ch;
          if (!hidden) stdout.write(ch);
        }
      }
    };
    stdin.on('data', onData);
  });
}
