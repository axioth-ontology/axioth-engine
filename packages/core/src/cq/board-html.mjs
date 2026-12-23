// 질문 보드의 HTML 문서를 만든다. 파일을 읽지 않는 순수 함수라서 브라우저에서도 돈다.
// 스타일(board.css)과 그리는 스크립트(board-client.js)의 글은 부르는 쪽이 넘긴다: 명령줄은 파일에서 읽고(board.mjs), 사이트는 빌드할 때 읽어 넘긴다.
import { changeRows } from './report.mjs';
import { TEXT } from './text.mjs';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/**
 * 보드가 그릴 데이터. 분석 결과에서 화면에 필요한 것만 추리고 문구를 붙인다.
 * @param {ReturnType<import('./analyze.mjs').analyze>} result
 * scope: 설정에 적은 범위 문서의 글 { purpose, scope, users }.
 * @param {{title?: string, lang?: string, queries?: Record<string,string>, areas?: string[], changes?: object, publicMatches?: object, scope?: {purpose?: string, scope?: string, users?: string | string[]}, generatedAt?: string}} options
 *   areas: 지도에서 영역을 놓을 순서. changes: compare()의 결과. publicMatches: publicMatches()의 결과
 */
export function boardData(result, { title, lang = 'ko', queries = {}, areas = [], changes, publicMatches, scope, generatedAt = new Date().toISOString().slice(0, 10) }) {
  const t = TEXT[lang] || TEXT.en;
  return {
    title: title || t.board, lang, generatedAt, text: t, areas, publicMatches,
    changes: changes && { since: changes.since, answerable: changes.answerable, any: changes.any, rows: changeRows(changes, t), opened: changes.questions.opened, regressed: changes.questions.regressed },
    summary: result.summary, toBuild: result.toBuild, problems: result.problems, concepts: result.concepts,
    scope: scope && (scope.purpose || scope.scope || scope.users) ? scope : undefined,
    glossary: result.glossary || [], quality: result.quality || [], suggestions: (result.suggestions || []).slice(0, 30).map((s) => ({ question: s.question, suggestedFor: s.suggestedFor, near: s.near })), suggestionsTotal: (result.suggestions || []).length,
    questions: result.questions.map((q) => ({
      id: q.id, title: q.title, question: q.question, status: q.status, layer: q.layer, askedBy: q.askedBy, area: q.area === undefined ? [] : [].concat(q.area), reason: q.reason,
      buildsOn: q.buildsOn, shape: q.shape, expected: q.expected && { description: q.expected.description, values: q.expected.values },
      uses: q.uses, missing: q.missing, reached: q.reached, asks: q.asks || [], priority: q.priority, query: q.file ? queries[q.file] : undefined,
    })),
    terms: result.terms.map((x) => ({ name: x.name, kind: x.kind, label: x.labels[lang] || x.labels[''] || x.labels.en, coverage: x.coverage, direct: x.direct, reached: x.reached, answers: x.answers, shapes: x.shapes, parents: x.parents })),
  };
}

/**
 * 파일 하나짜리 HTML 문서. css는 board-tokens.css와 board.css를 이은 글, client는 board-client.js의 글이다.
 * @param {ReturnType<typeof boardData>} data
 * @param {{css: string, client: string}} parts
 */
export function documentFromData(data, { css, client }) {
  const lang = data.lang;
  // 스크립트는 모듈로도 쓰이므로 export가 붙어 있다. 문서 안에 넣을 때는 뗀다.
  const script = `${client.replace(/^export function /m, 'function ')}\nrenderBoard(document.getElementById('app'), JSON.parse(document.getElementById('data').textContent), { remember: true });`;
  // </script>와 <!-- 가 글 안에 있어도 문서가 깨지지 않게 한다.
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="${esc(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(data.title)}</title>
<style>${css}</style>
</head>
<body>
<div id="app"></div>
<script type="application/json" id="data">${json}</script>
<script>${script}</script>
</body>
</html>
`;
}

/**
 * @param {ReturnType<import('./analyze.mjs').analyze>} result
 * @param {Parameters<typeof boardData>[1] & {css: string, client: string}} options
 */
export function boardDocument(result, { css, client, ...options }) {
  return documentFromData(boardData(result, options), { css, client });
}
