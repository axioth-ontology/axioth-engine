// 분석 결과를 터미널 글과 마크다운으로 적는다.
import { TEXT, type BoardText as Labels, fill, problemText } from './text.mjs';

import type { Analysis, Changes } from './compare.mjs';
import type { publicMatches } from './public-terms.mjs';

export type Matches = Awaited<ReturnType<typeof publicMatches>>;
export interface ScopeText { purpose?: string; scope?: string; users?: string | string[] }
type Candidates = Matches['matches'][string];
type PublicRow = [string, Candidates];
type Question = Analysis['questions'][number];
export interface DocumentOptions { title?: string; changes?: Changes; found?: Matches; scope?: ScopeText }

export const labelsFor = (lang: string): Labels => {
  const labels: Record<string, Labels> = TEXT;
  return labels[lang] || TEXT.en;
};
const lookup = (labels: Record<string, string>, key: string) => labels[key];
const untouched = (result: Analysis) => result.terms.filter((t) => t.coverage === 'none' && t.kind !== 'annotationProperty');

function summaryLines(result: Analysis, t: Labels) {
  const s = result.summary;
  return [
    `${fill(t.summaryQuestions, { n: s.questions })}: ${t.status.answerable} ${s.answerable} · ${t.status.pending} ${s.pending} · ${t.status.held} ${s.held}`,
    `${fill(t.summaryTerms, { n: s.terms })}: ${(['direct', 'reached', 'answer', 'above', 'guard', 'data', 'none'] as const).map((k) => `${t.coverage[k]} ${s[k]}`).join(' · ')}`,
  ];
}

/** 바뀐 것을 [제목, 항목들] 줄로 편다. 터미널, 마크다운, 보드가 같은 순서로 보여 준다. */
export function changeRows(changes: Changes, t: Labels) {
  const c = changes, k = t.change;
  const rows: [string, string[]][] = [
    [k.opened, c.questions.opened], [k.regressed, c.questions.regressed], [k.held, c.questions.held], [k.added, c.questions.added], [k.removed, c.questions.removed],
    [k.resolved, c.toBuild.resolved], [k.newMissing, c.toBuild.added], [k.termsAdded, c.terms.added], [k.termsRemoved, c.terms.removed],
    [k.untouchedAdded, c.untouched.added], [k.untouchedRemoved, c.untouched.removed],
    [k.problemsAdded, c.problems.added.map((p) => problemText(t, p))], [k.problemsResolved, c.problems.resolved.map((p) => problemText(t, p))],
  ];
  return rows.filter(([, xs]) => xs.length);
}
const changeTitle = (changes: Changes, t: Labels) => `${fill(t.changesSince, { date: changes.since || '?' })}: ${t.status.answerable} ${changes.answerable.before} → ${changes.answerable.after}`;

/** 공개 용어가 있는 이름을 [이름, 후보들] 줄로 편다. 만들 개념을 먼저, 그다음 내 용어. */
export function publicRows(result: Analysis, found: Matches) {
  const building = new Set(result.toBuild.flatMap((b) => b.terms));
  const names = Object.keys(found.matches).sort((a, b) => a.localeCompare(b));
  return { toBuild: names.filter((n) => building.has(n)).map((n): PublicRow => [n, found.matches[n]]), mine: names.filter((n) => !building.has(n)).map((n): PublicRow => [n, found.matches[n]]) };
}
const candidateText = (cs: Candidates) => cs.map((c) => `${c.prefix}:${c.label}`).join(', ');

export function textReport(result: Analysis, lang = 'ko', changes?: Changes, found?: Matches) {
  const t = labelsFor(lang);
  const out = [...summaryLines(result, t), ''];
  if (changes) {
    out.push(changeTitle(changes, t));
    if (!changes.any) out.push(`  ${t.changesNone}`);
    for (const [title, xs] of changeRows(changes, t)) out.push(`  ${title}: ${xs.join(xs.some((x) => x.includes(' ')) ? ' / ' : ' ')}`);
    out.push('');
  }
  out.push(t.toBuild);
  if (!result.toBuild.length) out.push(`  ${t.toBuildNone}`);
  const width = Math.min(44, Math.max(0, ...result.toBuild.map((b) => b.terms.join(', ').length)));
  for (const b of result.toBuild) {
    out.push(`  ${b.terms.join(', ').padEnd(width)}  ${fill(t.nQuestions, { n: b.questions.length })}  ${b.questions.join(' ')}`);
    if (b.opens.length) out.push(`  ${''.padEnd(width)}  → ${t.opens}: ${b.opens.join(' ')}`);
  }
  const names = (title: string, xs: Analysis['terms']) => {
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
  if (found) {
    const rows = publicRows(result, found);
    out.push('', `${t.publicTerms}: ${fill(t.publicNote, { sent: found.sent, found: rows.toBuild.length + rows.mine.length })}`);
    for (const [title, xs] of [[t.publicToBuild, rows.toBuild], [t.publicMine, rows.mine]] as const) {
      if (!xs.length) continue;
      out.push(`  ${title} ${xs.length}`);
      const w = Math.min(28, Math.max(...xs.map(([n]) => n.length)));
      for (const [n, cs] of xs) out.push(`    ${n.padEnd(w)}  ${candidateText(cs)}`);
    }
  }
  out.push('', t.tabs.problems);
  if (!result.problems.length) out.push(`  ${t.noProblems}`);
  const mark = { error: '✗', warn: '!', note: '·' };
  for (const p of result.problems) out.push(`  ${lookup(mark, p.level)} ${problemText(t, p)}`);
  return out.join('\n');
}

/**
 * 질문 목록까지 담은 문서. 손으로 쓰던 질문 표(채택·준비 중·범위 밖, 필요한 개념)를 대신한다.
 * 질문을 상태로 나누고, 답할 수 있는 질문은 층으로 묶는다. 그 뒤에 markdownReport의 내용(만들 개념, 닿지 않는 용어 등)이 온다.
 */
export function documentReport(result: Analysis, lang = 'ko', { title, changes, found, scope }: DocumentOptions = {}) {
  const t = labelsFor(lang);
  const cell = (x: unknown) => String(x ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
  const list = (xs: unknown) => new Array<unknown>().concat(xs ?? []).join(', ');
  const sentence = (q: Question) => q.question || q.title || '';
  const table = (head: readonly string[], rows: unknown[][]) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`), ''];
  const of = (status: Question['status']) => result.questions.filter((q) => q.status === status);
  const who = t.byAsker[0].toUpperCase() + t.byAsker.slice(1), where = t.byArea[0].toUpperCase() + t.byArea.slice(1);
  const out = [`# ${title || t.board}`, '', `${t.made} ${result.generatedAt || new Date().toISOString().slice(0, 10)}. ${t.generatedNote}`, ''];

  const answerable = of('answerable');
  out.push(`## ${t.status.answerable} (${answerable.length})`, '');
  const layers = [...new Set(answerable.map((q) => q.layer))];
  for (const layer of layers) {
    const qs = answerable.filter((q) => q.layer === layer);
    if (layers.length > 1 || layer) out.push(`### ${layer ? lookup(t.layer, layer) || layer : t.noLayer} (${qs.length})`, '');
    out.push(...table(['ID', t.tabs.questions, who, where], qs.map((q) => [q.id, sentence(q), list(q.askedBy), list(q.area)])));
  }
  const pending = of('pending');
  if (pending.length) out.push(`## ${t.status.pending} (${pending.length})`, '', ...table(['ID', t.tabs.questions, who, where, t.missing], pending.map((q) => [q.id, sentence(q), list(q.askedBy), list(q.area), list(q.missing)])));
  const held = of('held');
  if (held.length) out.push(`## ${t.status.held} (${held.length})`, '', ...table(['ID', t.tabs.questions, who, t.reason], held.map((q) => [q.id, sentence(q), list(q.askedBy), q.reason])));
  // 범위: 설정에 적은 글, 가장자리, 사전 용어집 (ADR 0013). 답하지 않는 질문은 바로 위의 "범위 밖" 표다.
  const texts = scope ? ([['purpose', t.purpose], ['scope', t.scopeText], ['users', t.users]] as const).filter(([k]) => scope[k]) : [];
  if (texts.length) out.splice(4, 0, `## ${t.scopeDoc}`, '', ...texts.map(([k, name]) => `- **${name}**: ${list(scope?.[k])}`), '');
  const edge = (result.glossary || []).filter((g) => g.edge);
  if (edge.length) out.push(`## ${t.edge} (${edge.length})`, '', t.edgeNote, '', ...table(t.edgeHead, edge.map((g) => [g.name, lookup(t.edgeWhy, String(g.edge)), list(g.questions.length ? g.questions : g.held)])));
  const gloss = (result.glossary || []).filter((g) => g.questions.length);
  if (gloss.length) out.push(`## ${t.glossary}`, '', t.glossaryNote, '', ...table(t.glossaryHead, gloss.map((g) => [g.defined ? g.name : `${g.name} (${t.askMissing})`, g.questions.length, g.top ? lookup(t.priority, g.top) : '', g.questions.join(' ')])));
  if (result.suggestions?.length) out.push(`## ${t.suggestions} (${result.suggestions.length})`, '', t.suggestionsNote, '', ...table([t.glossaryHead[0], t.tabs.questions], result.suggestions.map((s) => [s.suggestedFor, s.question])));
  if (result.quality?.length) out.push(`## ${t.quality} (${result.quality.length})`, '', t.qualityNote, '', ...result.quality.map((x) => `- ${x.id}: ${fill(lookup(t.qualityCode, x.code) || x.code, { detail: x.detail })}`), '');
  // 요약 두 줄은 문서 머리 아래로 옮기고, 나머지 절은 그대로 잇는다.
  const [summary, ...rest] = markdownReport(result, lang, changes, found).split('\n\n');
  out.splice(4, 0, summary, '');
  return [...out, rest.join('\n\n')].join('\n');
}

export function markdownReport(result: Analysis, lang = 'ko', changes?: Changes, found?: Matches) {
  const t = labelsFor(lang);
  const out = [...summaryLines(result, t).map((l) => `- ${l}`), ''];
  if (changes) {
    out.push(`## ${t.changes}`, '', changeTitle(changes, t), '');
    if (!changes.any) out.push(t.changesNone);
    for (const [title, xs] of changeRows(changes, t)) out.push(`- **${title}** (${xs.length}): ${xs.join(xs.some((x) => x.includes(' ')) ? ' / ' : ', ')}`);
    out.push('');
  }
  out.push(`## ${t.toBuild}`, '');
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
    for (const x of none) out.push(`| ${x.name} | ${lookup(t.kindName, x.kind)} |`);
  }
  if (found) {
    const rows = publicRows(result, found);
    out.push('', `## ${t.publicTerms}`, '', fill(t.publicNote, { sent: found.sent, found: rows.toBuild.length + rows.mine.length }));
    for (const [title, xs] of [[t.publicToBuild, rows.toBuild], [t.publicMine, rows.mine]] as const) {
      if (!xs.length) continue;
      out.push('', `### ${title} (${xs.length})`, '', `| ${t.myTerm} | ${t.candidates} |`, '| --- | --- |');
      for (const [n, cs] of xs) out.push(`| ${n} | ${cs.map((c) => `${c.prefix}:${c.label} (${c.ontology})`).join('<br>')} |`);
    }
  }
  if (result.problems.length) {
    out.push('', `## ${t.tabs.problems}`, '');
    for (const p of result.problems) out.push(`- **${lookup(t.level, p.level)}** ${problemText(t, p)}`);
  }
  return out.join('\n');
}
