// SPARQL 글에서 쓰인 IRI를 뽑는다. 질의를 실행하지 않고 글만 읽는다.
// 완전한 문법 해석기는 아니다: 주석과 문자열을 지운 뒤 <IRI>와 접두어:이름 꼴을 찾는다.
// 변수로만 가리키는 용어(?p), 문자열을 이어 만든 IRI(IRI(CONCAT(...)))는 찾지 못한다.

/** 주석(#…)과 문자열을 지운다. <…> 안의 #은 IRI의 일부이므로 남긴다. */
function strip(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '<') {
      // IRI는 공백 없이 >로 닫힌다. 아니면 비교 연산자다.
      const m = /^<[^<>"{}|^`\\\s]*>/.exec(text.slice(i));
      if (m) { out += m[0]; i += m[0].length - 1; continue; }
    }
    if (c === '"' || c === "'") {
      const long = text.startsWith(c.repeat(3), i);
      const quote = long ? c.repeat(3) : c;
      let j = i + quote.length;
      while (j < text.length && !text.startsWith(quote, j)) j += text[j] === '\\' ? 2 : 1;
      i = j + quote.length - 1;
      out += '""';
      continue;
    }
    if (c === '#') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    out += c;
  }
  return out;
}

/**
 * @param {string} text SPARQL 글
 * @param {Record<string,string>} [defaults] 글에 PREFIX 선언이 없을 때 쓸 접두어 (SHACL 파일의 접두어 등)
 * @returns {Set<string>} 쓰인 IRI
 */
export function termsInSparql(text, defaults = {}) {
  const clean = strip(text);
  const prefixes = { ...defaults };
  for (const m of clean.matchAll(/\bPREFIX\s+([A-Za-z][\w.-]*)?:\s*<([^>]*)>/gi)) prefixes[m[1] || ''] = m[2];
  const body = clean.replace(/\b(PREFIX\s+([A-Za-z][\w.-]*)?:\s*<[^>]*>|BASE\s*<[^>]*>)/gi, ' ');
  const out = new Set();
  for (const m of body.matchAll(/<([^<>\s]+)>/g)) if (/^[a-z][a-z0-9+.-]*:/i.test(m[1])) out.add(m[1]);
  // 접두어:이름. 앞이 글자·숫자·?·$·: 이면 변수나 다른 토큰의 일부다.
  for (const m of body.replace(/<[^<>\s]*>/g, ' ').matchAll(/(?<![\w?$:.-])([A-Za-z][\w.-]*)?:([A-Za-z_0-9][\w.-]*)/g)) {
    const ns = prefixes[m[1] || ''];
    if (ns === undefined) continue;
    out.add(ns + m[2].replace(/\.+$/, ''));
  }
  return out;
}
