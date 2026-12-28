// 결과를 파일로 흘려 쓴다. 실패하면 부른 쪽이 그 파일이나 폴더를 지우므로, 닫힌 것을 확인한 뒤에 돌려준다:
// destroy()는 바로 돌아오지만 파일은 그 뒤에 열릴 수 있다. 기다리지 않고 지우면, 지운 자리에 파일이 다시 생긴다.
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';

/**
 * 파일을 열어 fill에 write를 준다. fill이 끝나면 다 쓰고 닫은 뒤에, 실패하면 닫은 뒤에 그 실패를 돌려준다. 만들다 만 파일은 부른 쪽이 지운다.
 * @template T
 * @param {string} path
 * @param {(write: (text: string) => Promise<void>) => Promise<T>} fill
 * @returns {Promise<T>} 쓰지 못하면(디스크가 찼다, 권한이 없다) 그 오류를 던진다. 매핑이나 데이터베이스의 실패와 가릴 수 있게 writing을 붙인다
 */
export async function writeOut<T>(path: string, fill: (write: (text: string) => Promise<void>) => Promise<T>) {
  const stream = createWriteStream(path);
  let failed: Error | null = null;
  stream.on('error', (e) => { failed = Object.assign(e, { writing: true }); });
  const closed = new Promise<void>((done) => { stream.once('close', done); });
  try {
    const result = await fill(async (text) => {
      if (failed) throw failed;
      if (!stream.write(text)) await once(stream, 'drain');
    });
    stream.end();
    await closed;
    if (failed) throw failed;
    return result;
  } catch (e) {
    stream.destroy();
    await closed;
    throw e;
  }
}
