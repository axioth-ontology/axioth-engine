// 질문 보드: 분석 결과를 파일 하나짜리 HTML로 만든다. 바깥 자원을 부르지 않으므로 어디에 올려도, 인터넷 없이도 열린다.
import { readFile } from 'node:fs/promises';
import { changeRows } from './report.mjs';
import { TEXT } from './text.mjs';

const here = (name) => new URL(name, import.meta.url);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/**
 * @param {ReturnType<import('./analyze.mjs').analyze>} result
 * @param {{title?: string, lang?: string, queries?: Record<string,string>, areas?: string[], changes?: object, generatedAt?: string}} options  areas: 지도에서 영역을 놓을 순서. changes: compare()의 결과
 */
export async function boardHtml(result, { title, lang = 'ko', queries = {}, areas = [], changes, generatedAt = new Date().toISOString().slice(0, 10) } = {}) {
  const t = TEXT[lang] || TEXT.en;
  const [css, client] = await Promise.all([readFile(here('./board.css'), 'utf8'), readFile(here('./board-client.js'), 'utf8')]);
  const data = {
    title: title || t.board, lang, generatedAt, text: t, areas,
    changes: changes && { since: changes.since, answerable: changes.answerable, any: changes.any, rows: changeRows(changes, t), opened: changes.questions.opened, regressed: changes.questions.regressed },
    summary: result.summary, toBuild: result.toBuild, problems: result.problems, concepts: result.concepts,
    questions: result.questions.map((q) => ({
      id: q.id, title: q.title, question: q.question, status: q.status, layer: q.layer, askedBy: q.askedBy, area: q.area === undefined ? [] : [].concat(q.area), reason: q.reason,
      buildsOn: q.buildsOn, shape: q.shape, expected: q.expected && { description: q.expected.description, values: q.expected.values },
      uses: q.uses, missing: q.missing, reached: q.reached, query: q.file ? queries[q.file] : undefined,
    })),
    terms: result.terms.map((x) => ({ name: x.name, kind: x.kind, label: x.labels[lang] || x.labels[''] || x.labels.en, coverage: x.coverage, direct: x.direct, reached: x.reached, answers: x.answers, shapes: x.shapes, parents: x.parents })),
  };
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
<script>${client}</script>
</body>
</html>
`;
}
