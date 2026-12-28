// 공개 온톨로지와 견주기: 내 용어와 "만들 개념"의 이름으로, 같은 이름을 정의한 공개 온톨로지의 용어를 Axioth에 묻는다.
// 이 도구에서 네트워크를 쓰는 유일한 곳이고, 켰을 때만 부른다. 보내는 것은 용어의 끝 이름, 영어 라벨, 종류(클래스·속성)뿐이다.
// 네임스페이스, 정의, 질문, 질의, 데이터는 보내지 않는다.

import type { Analysis } from './analyze.mjs';

export interface PublicCandidate {
  prefix: string;
  ontology: string;
  slug: string;
  iri: string;
  label: string;
  comment: string | null;
}
type Candidate = Omit<PublicCandidate, 'ontology' | 'label'> & { name: string; label?: string | null };
type Match = { iri: string; candidates: Candidate[] };
type LookupResponse = { ok: boolean; status?: number; json(): Promise<{ matches?: Match[] }> } | { ok: false; status: number };
type Lookup = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<LookupResponse>;

export const PUBLIC_ENDPOINT = 'https://www.axioth.com/api/v1/align';
const LATIN = /^[\x20-\x7e]+$/;

/** 견줄 이름들. 주석 속성은 뺀다. 아직 없는 용어는 질의가 클래스로 쓴 것만 클래스로 본다. */
export function namesToMatch(result: Analysis) {
  const ghosts = new Set(result.concepts.nodes.filter((n) => n.coverage === 'missing').map((n) => n.name));
  const out = result.terms.filter((t) => t.kind !== 'annotationProperty').map((t) => {
    const label = t.labels?.en || t.labels?.[''] || t.name;
    return { iri: t.name, label: LATIN.test(label) ? label : t.name, kind: t.kind === 'class' ? 'class' : 'property' };
  });
  for (const name of new Set(result.toBuild.flatMap((b) => b.terms))) out.push({ iri: name, label: name, kind: ghosts.has(name) ? 'class' : 'property' });
  return out;
}

/**
 * @param {ReturnType<import('./analyze.mjs').analyze>} result
 * @param {{endpoint?: string, fetch?: typeof fetch}} [options]
 * @returns {Promise<{sent: number, matches: Record<string, {prefix: string, ontology: string, slug: string, iri: string, label: string, comment: string | null}[]>}>}
 */
export async function publicMatches(result: Analysis, { endpoint = PUBLIC_ENDPOINT, fetch: send = globalThis.fetch }: { endpoint?: string; fetch?: Lookup } = {}) {
  const names = namesToMatch(result);
  const matches: Record<string, PublicCandidate[]> = {};
  for (let i = 0; i < names.length; i += 300) {
    const answer = await send(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ terms: names.slice(i, i + 300) }) });
    if (!answer.ok) throw new Error(`${endpoint}: ${answer.status}`);
    for (const m of (await answer.json()).matches || []) {
      matches[m.iri] = m.candidates.map((c) => ({
        prefix: c.prefix, ontology: c.name, slug: c.slug, iri: c.iri,
        // 라벨에 마크업이 든 온톨로지가 있다. 글자만 남긴다.
        label: String(c.label || '').replace(/<[^>]*>/g, '').trim() || c.iri.replace(/^.*[#/]/, ''),
        comment: c.comment,
      }));
    }
  }
  return { sent: names.length, matches };
}
