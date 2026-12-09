// 질문 보드 계산의 테스트. 도서관 예제(test/fixtures/library)로 확인한다.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { analyze } from '../src/cq/analyze.mjs';
import { boardHtml } from '../src/cq/board.mjs';
import { loadProject } from '../src/cq/load.mjs';
import { markdownReport, textReport } from '../src/cq/report.mjs';
import { termsInSparql } from '../src/cq/sparql-terms.mjs';

const root = fileURLToPath(new URL('./fixtures/library/', import.meta.url));
const config = { root, questions: 'questions.json', queries: 'queries', ontology: ['library.ttl'], shapes: ['sh*.ttl'], data: ['sample-data.ttl'] };
const project = await loadProject(config);
const result = analyze(project);
const term = (name) => result.terms.find((t) => t.name === name);
const question = (id) => result.questions.find((q) => q.id === id);

test('질의 글에서 용어를 뽑는다: 주석과 문자열 안의 것은 세지 않는다', () => {
  const found = termsInSparql(`PREFIX ex: <https://e.org/>
    # ex:InComment 는 주석이다
    SELECT ?x WHERE { ?x a ex:Book ; ex:title ?t ; <https://e.org/full#iri> ?y . FILTER(?t != "ex:InString" && ?y < 3) }`);
  assert.deepEqual([...found].sort(), ['https://e.org/Book', 'https://e.org/full#iri', 'https://e.org/title']);
});

test('접두어 선언이 없는 글은 넘겨받은 접두어로 푼다', () => {
  assert.deepEqual([...termsInSparql('SELECT $this WHERE { $this ex:shelfCode ?a }', { ex: 'https://e.org/' })], ['https://e.org/shelfCode']);
});

test('질문을 세 상태로 나눈다', () => {
  const s = result.summary;
  assert.deepEqual([s.questions, s.answerable, s.pending, s.held], [8, 4, 3, 1]);
  assert.equal(question('H1').status, 'held');
  assert.equal(question('Q4').status, 'pending');
});

test('질의는 쓰는데 온톨로지에 없는 용어를 찾고, 같은 질문들이 쓰는 용어를 묶는다', () => {
  assert.deepEqual(question('Q4').missing, ['Reservation', 'reservedBy']);
  assert.deepEqual(result.toBuild.map((b) => [b.terms, b.questions]), [
    [['Reservation', 'reservedBy'], ['Q4', 'Q5', 'Q6']],
    [['Fine', 'forReservation'], ['Q6']],
  ]);
});

test('많이 쓰이는 묶음부터 만들 때 열리는 질문을 계산한다', () => {
  assert.deepEqual(result.toBuild.map((b) => b.opens), [['Q4', 'Q5'], ['Q6']]);
});

test('상위 클래스를 묻는 질문은 하위 클래스에 닿는다', () => {
  assert.equal(term('Item').coverage, 'direct');
  assert.equal(term('Book').coverage, 'direct'); // Q7의 제약이 책을 대상으로 한다
  assert.equal(term('Magazine').coverage, 'reached');
});

test('속성 체인, 역관계, 값으로 정의한 클래스를 따라간다', () => {
  assert.equal(term('hasLoan').coverage, 'reached'); // borrowed의 체인
  assert.equal(term('borrowedBy').coverage, 'reached'); // borrowed의 역
  assert.equal(term('overdue').coverage, 'reached'); // OverdueLoan의 정의
  assert.equal(term('loanOf').coverage, 'direct'); // Q5가 직접 쓴다
});

test('쓰이는 용어의 상위 클래스는 안 닿는 것으로 세지 않는다', () => {
  assert.equal(term('Loan').coverage, 'above');
});

test('제약에서만 쓰는 용어와 어디에도 닿지 않는 용어를 가른다', () => {
  assert.equal(term('shelfCode').coverage, 'guard');
  assert.deepEqual(result.terms.filter((t) => t.coverage === 'none').map((t) => t.name), ['Staff']);
});

test('질문은 없는데 데이터에는 나오는 용어를 따로 가른다', () => {
  assert.deepEqual(result.terms.filter((t) => t.coverage === 'data').map((t) => t.name), ['Author', 'writtenBy']);
  assert.equal(term('Item').coverage, 'direct'); // 데이터에도 나오지만 질문이 쓰면 질문이 먼저다
});

test('제약으로 답하는 질문은 그 제약이 쓰는 용어를 쓴다. 제약의 꼬리표(코드)는 용어가 아니다', () => {
  assert.deepEqual(question('Q7').uses, ['Book', 'title']);
  assert.deepEqual(question('Q7').missing, []);
});

test('확인할 것을 알린다', () => {
  const codes = result.problems.map((p) => [p.level, p.code, p.id ?? p.detail]);
  assert.deepEqual(codes, [['note', 'queryNotListed', 'extra.rq']]);
  const broken = analyze({ ...project, questions: [
    { id: 'A', file: 'none.rq' }, { id: 'A', file: 'q1.rq' }, { id: 'B', shape: 'S-99' }, { id: 'C', file: 'q2.rq', buildsOn: ['Z'] },
    { id: 'D', file: 'q4.rq' }, { id: 'E', file: 'q1.rq', implemented: false }, { id: 'F' },
  ] });
  const got = broken.problems.filter((p) => p.code !== 'queryNotListed').map((p) => `${p.level} ${p.code} ${p.id}`).sort();
  assert.deepEqual(got, ['error buildsOnUnknown C', 'error duplicateId A', 'error queryFileMissing A', 'error shapeMissing B', 'note pendingButComplete E', 'warn answerableButMissing D', 'warn noQuery F']);
  assert.equal(broken.summary.errors, 4);
});

test('범위 밖 질문은 용어 쓰임에 세지 않는다', () => {
  const held = analyze({ ...project, questions: [{ id: 'H', file: 'q1.rq', status: 'held', reason: 'x' }] });
  // Item은 제약(S-02)에 남고, 질문으로만 닿던 Magazine은 닿지 않게 된다.
  assert.equal(held.terms.find((t) => t.name === 'Item').coverage, 'guard');
  assert.equal(held.terms.find((t) => t.name === 'Magazine').coverage, 'none');
});

test('글과 마크다운 보고서에 요약과 만들 개념이 들어간다', () => {
  const text = textReport(result, 'ko');
  assert.match(text, /질문 8개: 답할 수 있음 4 · 준비 중 3 · 범위 밖 1/);
  assert.match(text, /Reservation, reservedBy\s+질문 3개\s+Q4 Q5 Q6/);
  assert.match(markdownReport(result, 'en'), /\| Fine, forReservation \| Q6 \| 1 \| Q6 \|/);
});

test('보드는 바깥 자원 없이 열리는 파일 하나다. 글 안의 태그가 문서를 깨지 않는다', async () => {
  const nasty = analyze({ ...project, questions: [{ id: 'X', title: '</script><script>alert(1)</script>', file: 'q1.rq' }] });
  const html = await boardHtml(nasty, { title: 'A <b> & "c"', lang: 'en', queries: project.queries });
  assert.match(html, /<title>A &lt;b&gt; &amp; &quot;c&quot;<\/title>/);
  assert.equal(html.split('</script>').length - 1, 2); // 데이터와 스크립트, 둘뿐
  assert.doesNotMatch(html, /(src|href)="https?:(?!\/\/www\.axioth\.com)/);
  const data = JSON.parse(html.match(/<script type="application\/json" id="data">(.*?)<\/script>/s)[1]);
  assert.equal(data.questions[0].title, '</script><script>alert(1)</script>');
  assert.deepEqual(data.questions[0].area, []); // 영역이 없으면 빈 배열
});

test('보드에 지도가 쓸 영역과 순서가 들어간다', async () => {
  const html = await boardHtml(result, { areas: ['대출', '예약'] });
  const data = JSON.parse(html.match(/<script type="application\/json" id="data">(.*?)<\/script>/s)[1]);
  assert.deepEqual(data.areas, ['대출', '예약']);
  assert.deepEqual(data.questions.find((q) => q.id === 'Q5').area, ['예약', '소장 자료']); // 여러 영역에 걸친 질문
  assert.deepEqual(data.questions.find((q) => q.id === 'Q2').area, ['대출']); // 글자 하나로 적어도 배열로
});

test('명령줄: 오류가 없으면 0, 있으면 1로 끝난다', async () => {
  const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
  const run = promisify(execFile);
  const args = ['cq', '--questions', root + 'questions.json', '--queries', root + 'queries', '--ontology', root + 'library.ttl', '--shapes', root + 'shapes.ttl'];
  const ok = await run(process.execPath, [bin, ...args, '--json']);
  assert.equal(JSON.parse(ok.stdout).summary.answerable, 4);
  await assert.rejects(run(process.execPath, [bin, 'cq', '--questions', root + 'questions.json', '--ontology', root + 'missing.ttl']), (e) => e.code === 1 && /axioth:/.test(e.stderr));
  assert.ok((await readFile(root + 'questions.json', 'utf8')).length > 0);
});
