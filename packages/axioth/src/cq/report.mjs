// 분석 결과를 터미널 글과 마크다운으로 적는다.
import { TEXT, fill, problemText } from './text.mjs';

const untouched = (result) => result.terms.filter((t) => t.coverage === 'none' && t.kind !== 'annotationProperty');

function summaryLines(result, t) {
  const s = result.summary;
  return [
    `${fill(t.summaryQuestions, { n: s.questions })}: ${t.status.answerable} ${s.answerable} · ${t.status.pending} ${s.pending} · ${t.status.held} ${s.held}`,
    `${fill(t.summaryTerms, { n: s.terms })}: ${['direct', 'reached', 'answer', 'above', 'guard', 'data', 'none'].map((k) => `${t.coverage[k]} ${s[k]}`).join(' · ')}`,
  ];
}

export function textReport(result, lang = 'ko') {
  const t = TEXT[lang] || TEXT.en;
  const out = [...summaryLines(result, t), ''];
  out.push(t.toBuild);
  if (!result.toBuild.length) out.push(`  ${t.toBuildNone}`);
  const width = Math.min(44, Math.max(0, ...result.toBuild.map((b) => b.terms.join(', ').length)));
  for (const b of result.toBuild) {
    out.push(`  ${b.terms.join(', ').padEnd(width)}  ${fill(t.nQuestions, { n: b.questions.length })}  ${b.questions.join(' ')}`);
    if (b.opens.length) out.push(`  ${''.padEnd(width)}  → ${t.opens}: ${b.opens.join(' ')}`);
  }
  const names = (title, xs) => {
    out.push('', `${title} ${xs.length}`);
    const cls = xs.filter((x) => x.kind === 'class').map((x) => x.name), props = xs.filter((x) => x.kind !== 'class').map((x) => x.name);
    if (cls.length) out.push(`  ${t.classes}: ${cls.join(', ')}`);
    if (props.length) out.push(`  ${t.properties}: ${props.join(', ')}`);
  };
  const dataOnly = result.terms.filter((x) => x.coverage === 'data' && x.kind !== 'annotationProperty');
  if (dataOnly.length) names(t.dataOnly, dataOnly);
  const none = untouched(result);
  names(t.untouched, none);
  if (!none.length) out.push(`  ${t.untouchedNone}`);
  out.push('', t.tabs.problems);
  if (!result.problems.length) out.push(`  ${t.noProblems}`);
  const mark = { error: '✗', warn: '!', note: '·' };
  for (const p of result.problems) out.push(`  ${mark[p.level]} ${problemText(t, p)}`);
  return out.join('\n');
}

export function markdownReport(result, lang = 'ko') {
  const t = TEXT[lang] || TEXT.en;
  const out = [...summaryLines(result, t).map((l) => `- ${l}`), '', `## ${t.toBuild}`, ''];
  if (!result.toBuild.length) out.push(t.toBuildNone);
  else {
    out.push(`| ${t.term} | ${t.needs} | | ${t.opens} |`, '| --- | --- | ---: | --- |');
    for (const b of result.toBuild) out.push(`| ${b.terms.join(', ')} | ${b.questions.join(' · ')} | ${b.questions.length} | ${b.opens.join(' · ')} |`);
  }
  const dataOnly = result.terms.filter((x) => x.coverage === 'data' && x.kind !== 'annotationProperty');
  if (dataOnly.length) out.push('', `## ${t.dataOnly} (${dataOnly.length})`, '', t.dataOnlyNote, '', dataOnly.map((x) => x.name).join(', '));
  const none = untouched(result);
  out.push('', `## ${t.untouched} (${none.length})`, '');
  if (!none.length) out.push(t.untouchedNone);
  else {
    out.push(`| ${t.term} | ${t.kind} |`, '| --- | --- |');
    for (const x of none) out.push(`| ${x.name} | ${t.kindName[x.kind]} |`);
  }
  if (result.problems.length) {
    out.push('', `## ${t.tabs.problems}`, '');
    for (const p of result.problems) out.push(`- **${t.level[p.level]}** ${problemText(t, p)}`);
  }
  return out.join('\n');
}
