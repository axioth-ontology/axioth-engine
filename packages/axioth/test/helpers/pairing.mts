// 테스트에서 페이지 노릇을 한다. 짝짓기 자체는 페이지가 쓰는 공개 함수(@axioth/core/pairing의 pairWithLocal) 그대로다:
// 여기서는 브라우저가 해 주는 일(요청에 Origin 붙이기)을 대신하고, 오간 것을 적어 둘 뿐이다.
import { PairingError, pairWithLocal } from '@axioth/core/pairing';

export interface PagePairOptions {
  call: (port: number, method: string, path: string, options: { origin: string, body?: string, headers: Record<string, string> }) =>
    Promise<{ status: number, json: Record<string, unknown> | null, text: string }>;
  origin: string;
  port: number;
  scopes: string[];
  codes: () => string | undefined | Promise<string | undefined>;
}
export interface Exchange {
  path: string, host: string, request: { proof?: string } | null, status: number, json: Record<string, unknown> | null, text: string
}
/**
 *   call: 머리를 마음대로 줄 수 있는 HTTP 요청. port: 페이지가 부르는 포트. codes: 사람이 적는 코드. 더 적을 것이 없으면 undefined(그만둔다).
 *   asked, redeemed: 서버의 두 답(마지막 것). proof: 페이지가 마지막에 낸 증명. 서버의 증명이 틀렸거나 버전이 다르면 던진다(페이지가 토큰을 얻지 못한 것이다).
 */
export async function pagePair({ call, origin, port, scopes, codes }: PagePairOptions) {
  const exchanges: Exchange[] = [];
  let code: string | undefined;
  const fetch: typeof globalThis.fetch = async (url, init = {}) => {
    if (init.body != null && typeof init.body !== 'string') throw new TypeError('Expected text');
    const u = new URL(typeof url === 'string' || url instanceof URL ? url : url.url), authorization = new Headers(init.headers ?? {}).get('authorization');
    const r = await call(Number(u.port), init.method ?? 'GET', u.pathname + u.search, { origin, ...(init.body != null ? { body: init.body } : {}), headers: authorization !== null ? { authorization } : {} });
    exchanges.push({ path: u.pathname, host: u.host, request: init.body ? JSON.parse(init.body) : null, status: r.status, json: r.json, text: r.text });
    return Object.assign(new Response(null, { status: r.status }), { json: async () => { if (r.json === null) throw new Error('not json'); return r.json; } });
  };
  const last = (path: string) => exchanges.findLast((x) => x.path === path);
  const seen = () => ({ code, asked: last('/v1/pair'), redeemed: last('/v1/pair/token'), proof: last('/v1/pair/token')?.request?.proof, exchanges });
  try {
    const session = await pairWithLocal({ port, scopes, origin, fetch, readCode: async () => { code = await codes(); if (code === undefined) throw new PairingError('stopped', '더 적을 코드가 없다'); return code; } });
    return { token: session.token, session, ...seen() };
  } catch (e) {
    // 가짜 서버를 알아챈 것은 시험이 따로 본다. 그 밖(거절, 틀린 코드)은 오간 것과 함께 돌려준다.
    if (!(e instanceof PairingError) || ['server', 'version'].includes(e.reason)) throw e;
    return { error: e, ...seen() };
  }
}
