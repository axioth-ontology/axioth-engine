// 페이지가 하는 짝짓기를 그대로 한다: 시험용이자, 페이지 쪽 구현의 본보기다.
// 서버의 코드(src/serve/security.mjs)를 가져다 쓰지 않고 브라우저에 있는 것(WebCrypto의 PBKDF2와 HMAC)만으로 계산한다.
// 그래서 이 파일의 계산이 서버와 맞으면, 브라우저의 페이지도 같은 계산으로 맞는다.
const { subtle } = globalThis.crypto;
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const utf8 = (text) => new TextEncoder().encode(text);

/** 페이지가 받아들이는 가장 작은 반복 수. 이보다 작게 부르는 서버는 가짜로 본다(증명을 엿보고 코드를 싸게 맞춰 보려는 것일 수 있다). */
export const MIN_ITERATIONS = 600_000;

/** 사람이 적은 코드를 정해진 꼴로: 대문자로, 코드의 글자(2-9, I와 O를 뺀 A-Z)만 남긴다. */
export const normalize = (code) => String(code).toUpperCase().replace(/[^2-9A-HJ-NP-Z]/g, '');

async function keyOf(code, salt, iterations) {
  const material = await subtle.importKey('raw', utf8(normalize(code)), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: Buffer.from(salt, 'base64url'), iterations }, material, 256);
  return subtle.importKey('raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
const proofOf = async (key, text) => b64url(await subtle.sign('HMAC', key, utf8(text)));

/**
 * @param {{ call: (method: string, path: string, body: object) => Promise<{ status: number, json: any }>, origin: string, authority: string, scopes: string[],
 *   readCode: (asked: object) => Promise<string> | string, minIterations?: number }} options
 *   call: 페이지가 부른 주소로 요청을 보낸다. authority: 그 주소("127.0.0.1:<포트>"). 서버가 알려 주는 값이 아니라 페이지가 스스로 부른 주소여야 한다.
 *   readCode: 사람이 터미널에서 읽어 페이지에 적는 코드.
 * @returns {Promise<{ asked: object, redeemed?: object, token?: string, code?: string, proof?: string }>} 서버의 증명이 틀리면 던진다
 */
export async function pagePair({ call, origin, authority, scopes, readCode, minIterations = MIN_ITERATIONS }) {
  const client = b64url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  const asked = await call('POST', '/v1/pair', { scopes, client });
  if (asked.status !== 202) return { asked };
  const { request, server, salt, kdf } = asked.json;
  // 약한 계산을 시키는 서버는 믿지 않는다.
  if (kdf?.name !== 'PBKDF2' || kdf?.hash !== 'SHA-256' || !(kdf.iterations >= minIterations)) throw new Error('kdf');
  const code = await readCode(asked);
  const key = await keyOf(code, salt, kdf.iterations);
  const transcript = ['axioth-pair/1', origin, authority, request, client, server, asked.json.scopes.join(' ')].join('\n');
  const proof = await proofOf(key, 'client\n' + transcript);
  const redeemed = await call('POST', '/v1/pair/token', { request, proof });
  if (redeemed.status !== 200) return { asked, redeemed, code, proof };
  // 답한 쪽이 코드를 아는 진짜 서버인지 확인한 뒤에야 토큰을 쓴다.
  if (redeemed.json.proof !== await proofOf(key, 'server\n' + transcript + '\n' + redeemed.json.token)) throw new Error('server proof');
  return { asked, redeemed, token: redeemed.json.token, code, proof };
}
