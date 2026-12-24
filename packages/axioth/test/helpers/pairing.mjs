// 테스트에서 페이지 노릇을 한다. 짝짓기 자체는 페이지가 쓰는 공개 함수(@axioth/core/pairing의 pairWithLocal) 그대로다:
// 여기서는 브라우저가 해 주는 일(요청에 Origin 붙이기)을 대신하고, 오간 것을 적어 둘 뿐이다.
import { PairingError, pairWithLocal } from '@axioth/core/pairing';

/**
 * @param {{ call: (port: number, method: string, path: string, options: { origin: string, body?: string, headers?: object }) => Promise<{ status: number, json: any, text: string }>,
 *   origin: string, port: number, scopes: string[], codes: () => string | undefined | Promise<string | undefined> }} options
 *   call: 머리를 마음대로 줄 수 있는 HTTP 요청. port: 페이지가 부르는 포트. codes: 사람이 적는 코드. 더 적을 것이 없으면 undefined(그만둔다).
 * @returns {Promise<{ token?: string, session?: object, error?: PairingError, code?: string, asked?: object, redeemed?: object, proof?: string, exchanges: object[] }>}
 *   asked, redeemed: 서버의 두 답(마지막 것). proof: 페이지가 마지막에 낸 증명. 서버의 증명이 틀렸거나 버전이 다르면 던진다(페이지가 토큰을 얻지 못한 것이다).
 */
export async function pagePair({ call, origin, port, scopes, codes }) {
  const exchanges = [];
  let code;
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const r = await call(Number(u.port), init.method ?? 'GET', u.pathname + u.search, { origin, ...(init.body !== undefined ? { body: init.body } : {}), headers: new Headers(init.headers ?? {}).has('authorization') ? { authorization: new Headers(init.headers).get('authorization') } : {} });
    exchanges.push({ path: u.pathname, host: u.host, request: init.body ? JSON.parse(init.body) : null, status: r.status, json: r.json, text: r.text });
    return { status: r.status, json: async () => { if (r.json === null) throw new Error('not json'); return r.json; } };
  };
  const last = (path) => exchanges.findLast((x) => x.path === path);
  const seen = () => ({ code, asked: last('/v1/pair'), redeemed: last('/v1/pair/token'), proof: last('/v1/pair/token')?.request.proof, exchanges });
  try {
    const session = await pairWithLocal({ port, scopes, origin, fetch, readCode: async () => { code = await codes(); if (code === undefined) throw new PairingError('stopped', '더 적을 코드가 없다'); return code; } });
    return { token: session.token, session, ...seen() };
  } catch (e) {
    // 가짜 서버를 알아챈 것은 시험이 따로 본다. 그 밖(거절, 틀린 코드)은 오간 것과 함께 돌려준다.
    if (!(e instanceof PairingError) || ['server', 'version'].includes(e.reason)) throw e;
    return { error: e, ...seen() };
  }
}
