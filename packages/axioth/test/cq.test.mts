// 질문 보드 계산의 테스트. 도서관 예제(test/fixtures/library)로 확인한다.
import './helpers/guard.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { analyze } from '@axioth/core/cq/analyze.mjs';
import { boardHtml } from '../src/cq/board.mjs';
import { compare } from '@axioth/core/cq/compare.mjs';
import { loadProject } from '../src/cq/load.mjs';
import { namesToMatch, publicMatches } from '@axioth/core/cq/public-terms.mjs';
import { documentReport, markdownReport, textReport } from '@axioth/core/cq/report.mjs';
import { loadData, loadOntology, loadShapes } from '@axioth/core/cq/ontology.mjs';
import { relationsInSparql, termsInSparql } from '@axioth/core/cq/sparql-terms.mjs';
import { asTurtle, questionsFromQueries, questionsFromText } from '@axioth/core/cq/formats.mjs';
import { judge, lint } from '@axioth/core/cq/scope.mjs';

function present<T>(value: T | undefined | null): T {
  assert.ok(value != null);
  return value;
}
const root = fileURLToPath(new URL('./fixtures/library/', import.meta.url));
const config = { root, questions: 'questions.json', queries: 'queries', ontology: ['library.ttl'], shapes: ['sh*.ttl'], data: ['sample-data.ttl'] };
const project = await loadProject(config);
const result = analyze(project);
const term = (name: string) => present(result.terms.find((t) => t.name === name));
const question = (id: string) => present(result.questions.find((q) => q.id === id));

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

test('질의의 트리플 패턴을 읽는다: 역경로, 순서 경로, 선택 경로, 빈 노드', () => {
  const { relations, classes } = relationsInSparql(`PREFIX ex: <https://e.org/>
    SELECT ?m (COUNT(?i) AS ?n) WHERE {
      ?m a ex:Member ; ex:borrowed ?i , ?j .
      ?i a ex:Book ; ex:title ?t .
      ?l a ex:Loan ; ex:loanOf/ex:partOf ?s ; ^ex:hasLoan ?m .
      OPTIONAL { ?i ex:writtenBy [ a ex:Author ; ex:name ?name ] }
      FILTER(?t != "x" && EXISTS { ?i ex:hidden true })
      VALUES ?z { ex:A ex:B }
      ?r a ex:Reservation ; ex:reservedBy|ex:heldBy ?m .
    } ORDER BY ?m`);
  const short = (x: string | null) => (x ? x.split('/').pop() : '?');
  const got = relations.map((r) => `${short(r.from)} ${short(r.property)} ${short(r.to)}`).sort();
  assert.deepEqual(got, ['Author name ?', 'Book title ?', 'Book writtenBy Author', 'Loan loanOf ?', 'Member borrowed ?', 'Member borrowed Book', 'Member hasLoan Loan', 'Reservation heldBy Member', 'Reservation reservedBy Member']);
  assert.deepEqual([...classes].map(short).sort(), ['Author', 'Book', 'Loan', 'Member', 'Reservation']);
});

test('개념 지도: 클래스의 계층과, 클래스에 붙는 속성을 네 군데서 모은다', () => {
  const { nodes, relations } = result.concepts;
  const node = (name: string) => present(nodes.find((n) => n.name === name));
  assert.deepEqual(node('Book').parents, ['Item']);
  assert.deepEqual(node('OverdueLoan').parents, ['Loan']);
  // 온톨로지에 없는 클래스는 질의가 ?x a 로 쓴 것만 점이 된다.
  assert.deepEqual(nodes.filter((n) => n.coverage === 'missing').map((n) => [n.name, n.questions]), [['Fine', ['Q6']], ['Reservation', ['Q4', 'Q5', 'Q6']]]);
  const rel = (from: string, property: string) => present(relations.find((r) => r.from === from && r.property === property));
  // 한 질의는 한쪽만 알고(Q5, Q6) 다른 질의가 양쪽을 알면(Q4) 하나로 합친다.
  assert.deepEqual(rel('Reservation', 'reservedBy'), { from: 'Reservation', to: 'Member', property: 'reservedBy', missing: true, sources: ['query'], questions: ['Q4', 'Q5', 'Q6'] });
  assert.equal(rel('Member', 'borrowed').to, null); // 질의가 목적어 쪽 클래스를 매지 않았다
  assert.deepEqual(rel('Book', 'writtenBy').sources, ['data']); // 예시 데이터에서 읽었다
  assert.equal(rel('Fine', 'forReservation').to, 'Reservation');
});

test('제약과 정의역·치역 선언에서도 클래스 사이의 연결을 읽는다', () => {
  const ttl = `@prefix ex: <https://e.org/> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix sh: <http://www.w3.org/ns/shacl#> .
    ex:A a owl:Class . ex:B a owl:Class . ex:p a owl:ObjectProperty ; rdfs:domain ex:A ; rdfs:range ex:B . ex:q a owl:ObjectProperty .`;
  const shapesTtl = `@prefix ex: <https://e.org/> . @prefix sh: <http://www.w3.org/ns/shacl#> .
    ex:S a sh:NodeShape ; sh:targetClass ex:B ; sh:property [ sh:path ex:q ; sh:class ex:A ] .`;
  const ontology = loadOntology([{ name: 'o.ttl', text: ttl }]);
  const shapes = loadShapes([{ name: 's.ttl', text: shapesTtl }], termsInSparql);
  const got = analyze({ questions: [], queries: {}, ontology, shapes }).concepts.relations.map((r) => `${r.from} ${r.property} ${r.to} ${r.sources}`);
  assert.deepEqual(got, ['A p B ontology', 'B q A shape']);
});

test('R2RML 매핑에서 클래스 사이의 연결을 읽는다', () => {
  const { relations } = loadData([{ name: 'm.ttl', text: `@prefix rr: <http://www.w3.org/ns/r2rml#> . @prefix ex: <https://e.org/> .
    ex:Loans a rr:TriplesMap ; rr:subjectMap [ rr:template "l/{id}" ; rr:class ex:Loan ] ;
      rr:predicateObjectMap [ rr:predicate ex:loanOf ; rr:objectMap [ rr:parentTriplesMap ex:Items ] ] .
    ex:Items a rr:TriplesMap ; rr:subjectMap [ rr:template "i/{id}" ; rr:class ex:Item ] .` }]);
  assert.deepEqual(relations, [{ from: 'https://e.org/Loan', property: 'https://e.org/loanOf', to: 'https://e.org/Item' }]);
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
  assert.equal(present(held.terms.find((t) => t.name === 'Item')).coverage, 'guard');
  assert.equal(present(held.terms.find((t) => t.name === 'Magazine')).coverage, 'none');
});

test('글과 마크다운 보고서에 요약과 만들 개념이 들어간다', () => {
  const text = textReport(result, 'ko');
  assert.match(text, /질문 8개: 답할 수 있음 4 · 준비 중 3 · 범위 밖 1/);
  assert.match(text, /Reservation, reservedBy\s+질문 3개\s+Q4 Q5 Q6/);
  assert.match(markdownReport(result, 'en'), /\| Fine, forReservation \| Q6 \| 1 \| Q6 \|/);
});

test('문서: 질문을 상태와 층으로 나눈 표를 만든다', () => {
  const doc = documentReport({ generatedAt: '2026-12-09', ...result }, 'ko', { title: '도서관 질문' });
  assert.match(doc, /^# 도서관 질문\n\n만든 때 2026-12-09\. 이 문서는 .*생성했습니다/);
  assert.match(doc, /## 답할 수 있음 \(4\)\n\n### 모델: .* \(1\)\n\n\| ID \| 질문 \| 묻는 사람 \| 영역 \|\n\| --- \| --- \| --- \| --- \|\n\| Q1 \| 도서관이 가진 자료에는 어떤 것이 있는가\? \| 사서 \| 소장 자료 \|/);
  assert.match(doc, /## 준비 중 \(3\)\n\n\| ID \| 질문 \| 묻는 사람 \| 영역 \| 아직 없는 용어 \|\n.*\n\| Q4 \| 이 자료를 예약한 회원은 누구인가\? \| 회원 \| 예약 \| Reservation, reservedBy \|/);
  assert.match(doc, /\| Q5 \| .* \| 사서 \| 예약, 소장 자료 \| Reservation, reservedBy \|/); // 여러 영역
  assert.match(doc, /## 범위 밖 \(1\)\n\n\| ID \| 질문 \| 묻는 사람 \| 뺀 이유 \|\n.*\n\| H1 \| .* \| 관리자 \| 인사 관리는 이 온톨로지의 범위 밖이다\. \|/);
  assert.match(doc, /## 만들 개념\n\n\| 용어 \|/); // 뒤에 계산한 절이 이어진다
  // 칸 안의 세로줄은 표를 깨지 않게 막는다.
  const odd = documentReport(analyze({ ...project, questions: [{ id: 'X', question: 'a | b', file: 'q1.rq' }] }), 'en');
  assert.match(odd, /\| X \| a \\\| b \|/);
});

test('보드는 바깥 자원 없이 열리는 파일 하나다. 글 안의 태그가 문서를 깨지 않는다', async () => {
  const nasty = analyze({ ...project, questions: [{ id: 'X', title: '</script><script>alert(1)</script>', file: 'q1.rq' }] });
  const html = await boardHtml(nasty, { title: 'A <b> & "c"', lang: 'en', queries: project.queries });
  assert.match(html, /<title>A &lt;b&gt; &amp; &quot;c&quot;<\/title>/);
  assert.equal(html.split('</script>').length - 1, 2); // 데이터와 스크립트, 둘뿐
  assert.doesNotMatch(html, /(src|href)="https?:(?!\/\/www\.axioth\.com)/);
  const data = JSON.parse(present(html.match(/<script type="application\/json" id="data">(.*?)<\/script>/s))[1]);
  assert.equal(data.questions[0].title, '</script><script>alert(1)</script>');
  assert.deepEqual(data.questions[0].area, []); // 영역이 없으면 빈 배열
});

test('보드에 지도가 쓸 영역과 순서가 들어간다', async () => {
  const html = await boardHtml(result, { areas: ['대출', '예약'] });
  const data = JSON.parse(present(html.match(/<script type="application\/json" id="data">(.*?)<\/script>/s))[1]);
  assert.deepEqual(data.areas, ['대출', '예약']);
  assert.deepEqual(present(data.questions.find((q: { id: string }) => q.id === 'Q5')).area, ['예약', '소장 자료']); // 여러 영역에 걸친 질문
  assert.deepEqual(present(data.questions.find((q: { id: string }) => q.id === 'Q2')).area, ['대출']); // 글자 하나로 적어도 배열로
});

test('두 시점을 견준다: 열린 질문, 깨진 질문, 생긴 용어', async () => {
  // 지난번: 예약 개념이 없었다(지금의 도서관 예제). 이번: Reservation과 reservedBy를 정의하고 Q4를 답할 수 있게 올렸는데, Q2가 깨졌다.
  const ttl = project.ontology;
  const more = loadOntology([{ name: 'library.ttl', text: await readFile(root + 'library.ttl', 'utf8') }, { name: 'more.ttl', text: `@prefix ex: <https://example.org/library/> . @prefix owl: <http://www.w3.org/2002/07/owl#> .
    ex:Reservation a owl:Class . ex:reservedBy a owl:ObjectProperty .` }]);
  const questions = project.questions.map<import('@axioth/core/cq/analyze.mjs').Question>((q) => (q.id === 'Q4' ? { ...q, implemented: true } : q.id === 'Q2' ? { ...q, implemented: false } : q)).filter((q) => q.id !== 'H1').concat([{ id: 'Q9', title: '새 질문', file: 'q1.rq' }]);
  const after = analyze({ ...project, ontology: more, questions });
  const changes = compare({ generatedAt: '2026-12-01', ...analyze({ ...project, ontology: ttl }) }, after);
  assert.deepEqual(changes.questions, { opened: ['Q4'], regressed: ['Q2'], held: [], added: ['Q9'], removed: ['H1'] });
  assert.deepEqual(changes.terms, { added: ['Reservation', 'reservedBy'], removed: [] });
  assert.deepEqual(changes.toBuild, { resolved: ['Reservation', 'reservedBy'], added: [] });
  assert.deepEqual(changes.answerable, { before: 4, after: 5 });
  assert.equal(changes.any, true);
  assert.equal(compare(result, result).any, false);
  assert.match(textReport(after, 'ko', changes), /지난번\(2026-12-01\)과 견줌: 답할 수 있음 4 → 5\n  새로 답할 수 있게 된 질문: Q4\n  답할 수 없게 된 질문: Q2/);
  assert.match(markdownReport(after, 'en', changes), /\*\*Questions that became answerable\*\* \(1\): Q4/);
  const html = await boardHtml(after, { changes });
  assert.deepEqual(JSON.parse(present(html.match(/<script type="application\/json" id="data">(.*?)<\/script>/s))[1]).changes.regressed, ['Q2']);
});

test('공개 온톨로지와 견주기: 이름, 영어 라벨, 종류만 보낸다', async () => {
  const names = namesToMatch(result);
  assert.deepEqual(names.find((n) => n.iri === 'Book'), { iri: 'Book', label: 'Book', kind: 'class' });
  assert.deepEqual(names.find((n) => n.iri === 'borrowed'), { iri: 'borrowed', label: 'borrowed', kind: 'property' });
  // 아직 없는 용어도 견준다. 질의가 클래스로 쓴 것은 클래스, 나머지는 속성.
  assert.deepEqual(names.filter((n) => ['Reservation', 'reservedBy'].includes(n.iri)), [{ iri: 'Reservation', label: 'Reservation', kind: 'class' }, { iri: 'reservedBy', label: 'reservedBy', kind: 'property' }]);
  let sent: { url: string, body: { terms: typeof names } } | undefined;
  const fake = async (url: string, init: { body: string }) => {
    sent = { url, body: JSON.parse(init.body) };
    return { ok: true, json: async () => ({ matches: [{ iri: 'Reservation', candidates: [{ prefix: 'ex', name: 'Example', slug: 'ex', iri: 'https://e.org/Reservation', label: '<a href="x">Reservation</a>', comment: 'A booking.' }] }] }) };
  };
  const found = await publicMatches(result, { endpoint: 'https://example.test/align', fetch: fake });
  assert.ok(sent);
  assert.equal(sent.url, 'https://example.test/align');
  assert.deepEqual(Object.keys(sent.body), ['terms']); // 네임스페이스도, 다른 어떤 것도 보내지 않는다
  assert.ok(sent.body.terms.every((t) => Object.keys(t).join() === 'iri,label,kind' && !/[/#:]/.test(t.iri)));
  assert.equal(found.sent, names.length);
  assert.deepEqual(found.matches.Reservation, [{ prefix: 'ex', ontology: 'Example', slug: 'ex', iri: 'https://e.org/Reservation', label: 'Reservation', comment: 'A booking.' }]);
  assert.match(textReport(result, 'ko', undefined, found), /만들 개념 가운데 공개 용어가 있는 것 1\n    Reservation  ex:Reservation/);
  assert.match(markdownReport(result, 'en', undefined, found), /\| Reservation \| ex:Reservation \(Example\) \|/);
  const html = await boardHtml(result, { publicMatches: found });
  assert.equal(JSON.parse(present(html.match(/<script type="application\/json" id="data">(.*?)<\/script>/s))[1]).publicMatches.matches.Reservation[0].slug, 'ex');
  await assert.rejects(publicMatches(result, { fetch: async () => ({ ok: false, status: 429 }) }), /429/);
});

test('명령줄: 오류가 없으면 0, 있으면 1로 끝난다', async () => {
  const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
  const run = promisify(execFile);
  const args = ['cq', '--questions', root + 'questions.json', '--queries', root + 'queries', '--ontology', root + 'library.ttl', '--shapes', root + 'shapes.ttl'];
  const ok = await run(process.execPath, [bin, ...args, '--json']);
  assert.equal(JSON.parse(ok.stdout).summary.answerable, 4);
  await assert.rejects(run(process.execPath, [bin, 'cq', '--questions', root + 'questions.json', '--ontology', root + 'missing.ttl']), (e) => e instanceof Error && 'code' in e && e.code === 1 && 'stderr' in e && typeof e.stderr === 'string' && /axioth:/.test(e.stderr));
  assert.ok((await readFile(root + 'questions.json', 'utf8')).length > 0);
});

// ---- ADR 0013: 전제, 범위, 품질, 제안 ----
const EX = 'https://example.org/t/';
const small = loadOntology([{ name: 't.ttl', text: `@prefix ex: <${EX}> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
ex: a owl:Ontology .
ex:Item a owl:Class ; rdfs:label "자료"@ko . ex:Book a owl:Class ; rdfs:subClassOf ex:Item . ex:Member a owl:Class ; rdfs:label "회원"@ko . ex:Shelf a owl:Class ; rdfs:label "서가"@ko .
ex:borrowed a owl:ObjectProperty ; rdfs:label "빌린 자료"@ko ; rdfs:domain ex:Member ; rdfs:range ex:Item .
ex:storedOn a owl:ObjectProperty ; rdfs:label "놓인 서가"@ko ; rdfs:domain ex:Item ; rdfs:range ex:Shelf .
ex:nickname a owl:DatatypeProperty ; rdfs:label "별명"@ko ; rdfs:domain ex:Member .
ex:loose a owl:ObjectProperty .` }]);
const scoped = (questions: Parameters<typeof analyze>[0]['questions'], extra: Partial<Parameters<typeof analyze>[0]> = {}) => analyze({ questions, queries: {}, ontology: small, ...extra });

test('전제: 질의 없이 적은 길에서 무엇이 있고 없는지, 속성이 두 클래스를 잇는지 판정한다', () => {
  const r = scoped([{ id: 'A', implemented: false, asks: [
    { from: 'Member', via: 'borrowed', to: 'Book' }, { from: 'Shelf', via: 'borrowed', to: 'Item' }, { from: 'Member', via: 'reserved', to: 'Item' }, { from: 'Member', via: 'loose', to: 'Item' }, { from: 'Author' },
  ] }]);
  const asks = r.questions[0].asks.map((a) => [a.via, a.link, a.missing.join()]);
  // Book은 Item의 하위이므로 borrowed의 치역에 맞는다. Shelf는 정의역이 아니다. reserved와 Author는 없다. loose는 무엇을 잇는지 모른다.
  assert.deepEqual(asks, [['borrowed', 'linked', ''], ['borrowed', 'unlinked', ''], ['reserved', null, 'reserved'], ['loose', 'unknown', ''], [null, null, 'Author']]);
  assert.deepEqual(r.questions[0].missing, ['Author', 'reserved']);
  assert.deepEqual(r.problems.map((p) => `${p.level} ${p.code} ${p.detail}`), ['note askUnlinked Shelf → borrowed → Item']);
  assert.equal(r.problems.some((p) => p.code === 'noQuery'), false);
});

test('전제: 속성의 선언이 하위 클래스에 있어도, 상위 클래스로 물으면 이어진 것으로 본다', () => {
  // storedOn의 정의역은 Item이다. Book(하위)으로 물어도, borrowed(치역 Item)를 Book으로 물어도 맞는다.
  const r = scoped([{ id: 'A', asks: [{ from: 'Book', via: 'storedOn', to: 'Shelf' }, { from: 'Member', via: 'borrowed', to: 'Book' }] }]);
  assert.deepEqual(r.questions[0].asks.map((a) => a.link), ['linked', 'linked']);
  const up = judge([{ from: 'p:Item', via: 'p:isbn', to: null }], { defined: new Set(['p:Item', 'p:Book', 'p:isbn']), links: [{ from: 'p:Book', property: 'p:isbn', to: null }], parentsOf: new Map([['p:Book', ['p:Item']]]) });
  assert.equal(up[0].link, 'linked');
});

test('전제: 제약으로 답하는 질문은 그 제약이 보는 클래스와 속성을 전제한다', () => {
  assert.deepEqual(question('Q7').asks.map((a) => [a.from, a.via, a.link]), [['Book', 'title', 'linked']]);
});

test('전제: 변수의 클래스를 적지 않은 질의에서도 쓰는 속성은 전제로 남는다', () => {
  const r = analyze({ questions: [{ id: 'A', file: 'a.rq' }], queries: { 'a.rq': `PREFIX ex: <${EX}> SELECT ?x WHERE { ?m ex:borrowed ?x . ?x ex:storedOn ?s }` }, ontology: small });
  assert.deepEqual(r.questions[0].asks.map((a) => [a.from, a.via, a.to, a.link]), [[null, 'borrowed', null, null], [null, 'storedOn', null, null]]);
});

test('전제: 질의가 있으면 질의에서 읽고, 적어 둔 전제가 질의와 다르면 알린다', () => {
  assert.deepEqual(question('Q2').asks.map((a) => [a.from, a.via, a.to, a.link]), [['Member', 'borrowed', null, 'unknown']]);
  assert.deepEqual(present(question('Q4').asks.find((a) => a.via === 'reservedBy')).missing, ['Reservation', 'reservedBy']);
  const drift = analyze({ ...project, questions: [{ id: 'Q2', file: 'q2.rq', asks: [{ from: 'Member', via: 'borrowed', to: 'Magazine' }] }] });
  assert.deepEqual(drift.problems.filter((p) => p.code === 'asksDiffer').map((p) => p.detail), ['Magazine']);
});

test('범위: 용어마다 전제하는 질문과 가장 높은 우선순위를 세고, 가장자리를 가른다', () => {
  const g = (name: string) => present(result.glossary.find((x) => x.name === name));
  assert.equal(g('Member').top, 'must');
  assert.deepEqual([g('Staff').edge, g('Staff').held], ['held-only', ['H1']]);
  const r = scoped([
    { id: 'A', priority: 'must', asks: [{ from: 'Member', via: 'borrowed', to: 'Item' }] },
    { id: 'B', priority: 'could', asks: [{ from: 'Item', via: 'storedOn', to: 'Shelf' }] },
    { id: 'C', priority: 'could', asks: [{ from: 'Member', via: 'nickname' }] },
  ]);
  assert.deepEqual(r.glossary.filter((x) => x.edge).map((x) => `${x.name} ${x.edge}`).sort(), ['Shelf single-could', 'nickname single-could', 'storedOn single-could']);
  assert.deepEqual(r.glossary.slice(0, 2).map((x) => `${x.name} ${x.questions.length}`), ['Item 2', 'Member 2']); // 많이 전제된 것이 앞에 온다
  const kept = scoped([{ id: 'B', priority: 'could', asks: [{ from: 'Item', via: 'storedOn', to: 'Shelf' }] }], { ignore: ['Shelf'] });
  assert.equal(present(kept.glossary.find((x) => x.name === 'Shelf')).edge, null);
});

test('품질: 긴 질문, 둘을 묻는 질문, 넓은 말, 확인할 수 없는 꼴, 겹치는 질문을 표시한다', () => {
  const codes = (qs: Parameters<typeof lint>[0], names?: Set<string>) => lint(qs, names).map((x) => `${x.id} ${x.code}${x.detail ? ' ' + x.detail : ''}`);
  assert.deepEqual(codes([{ id: 'A', question: '이 회원은 어떤 자료를 빌렸는가?' }]), []);
  assert.deepEqual(codes([{ id: 'A', question: '이 회원이 빌린 자료는 무엇인가, 그리고 그 자료는 어느 서가에 있는가?' }]), ['A twoQuestions']);
  assert.deepEqual(codes([{ id: 'A', question: '이 자료를 예약한 회원은 누구이고, 그리고 예약은 언제 만료되는가?' }]), ['A twoQuestions']);
  assert.deepEqual(codes([{ id: 'A', question: '누가 언제 이 자료를 빌렸는가?' }, { id: 'B', question: '어떤 회원이 어떤 자료를 빌리고 반납했는가?' }]), []);
  assert.deepEqual(codes([{ id: 'A', question: '회원과 관련된 정보는 무엇인가?' }]), ['A vagueTerm 정보, 관련']);
  assert.deepEqual(codes([{ id: 'A', question: '회원과 관련된 정보는 무엇인가?' }], new Set(['정보'])), ['A vagueTerm 관련']);
  assert.deepEqual(codes([{ id: 'A', question: '왜 연체가 늘어나는가?' }]), ['A notCheckable']);
  assert.deepEqual(codes([{ id: 'A', question: 'Which items did this member borrow and which shelf holds them?' }]), ['A twoQuestions']);
  assert.deepEqual(codes([{ id: 'A', question: 'Which books did this member borrow last month?' }, { id: 'B', question: 'Which books did this member borrow last month' }]), ['B nearDuplicate A']);
  // 기대 답은 그것을 적는 프로젝트에서만 본다.
  assert.deepEqual(codes([{ id: 'A', question: '도서관이 가진 자료에는 어떤 것이 있는가?', file: 'q1.rq' }]), []);
  assert.deepEqual(codes([{ id: 'A', question: '도서관이 가진 자료에는 어떤 것이 있는가?', file: 'q1.rq' }, { id: 'B', question: '어떤 책이 있는가?', file: 'q2.rq', expected: {} }]), ['A noExpected']);
  assert.equal(codes([{ id: 'A', question: '가'.repeat(61) + '?' }])[0], 'A longQuestion 62');
  // 예시 도서관: 기대 답을 적지 않은 답할 수 있는 질문만 걸린다.
  assert.deepEqual(result.quality.map((x) => `${x.id} ${x.code}`), ['Q2 noExpected', 'Q3 noExpected', 'Q7 noExpected']);
});

test('제안: 어떤 질문도 닿지 않는 용어에 질문을 하나씩 만든다. 빼기로 한 용어는 건너뛴다', () => {
  // 책만 묻는 질문 하나. 책의 상위인 자료는 닿은 것으로 보고, 나머지는 어떤 질문도 닿지 않는다.
  const r = scoped([{ id: 'A', asks: [{ from: 'Book' }] }], { ignore: ['loose'] });
  assert.deepEqual(r.suggestions.map((s) => `${s.suggestedFor}: ${s.question}`), [
    'borrowed: 이 회원의 빌린 자료는 어떤 자료인가?', 'Member: 어떤 회원이 있는가?',
    'Shelf: 어떤 서가가 있는가?', 'storedOn: 이 자료의 놓인 서가는 어떤 서가인가?', 'nickname: 이 회원의 별명은 무엇인가?',
  ]);
  // 질문이 닿은 자료(Item)와 바로 이어진 것이 앞에 온다. 별명은 회원에만 붙어 있어 한 걸음 더 멀다.
  assert.deepEqual(r.suggestions.map((s) => !!s.near), [true, true, true, true, false]);
  assert.deepEqual(r.suggestions[3].asks, [{ from: 'Item', via: 'storedOn', to: 'Shelf' }]);
  assert.ok(r.suggestions.every((s) => s.implemented === false && s.priority === 'could'));
  // 제안을 그대로 질문으로 받으면 그 용어들이 닿는다.
  const taken = scoped([{ id: 'A', asks: [{ from: 'Book' }] }, ...r.suggestions], { ignore: ['loose'] });
  assert.deepEqual(taken.suggestions, []);
  const en = scoped([], { lang: 'en' });
  assert.ok(present(en.suggestions.find((s) => s.suggestedFor === 'Shelf')).question.startsWith('Which '));
});

test('명령줄: --suggest가 제안 질문을 질문 파일과 같은 꼴로 쓴다', async () => {
  const { mkdtemp } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const out = join(await mkdtemp(join(tmpdir(), 'axioth-')), 's.json');
  const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
  const run = promisify(execFile);
  await run(process.execPath, [bin, 'cq', '--questions', root + 'questions.json', '--ontology', root + 'library.ttl', '--queries', root + 'queries', '--shapes', root + 'shapes.ttl', '--data', root + 'sample-data.ttl', '--suggest', out]);
  const written: typeof result.suggestions = JSON.parse(await readFile(out, 'utf8'));
  assert.ok(written.length > 0 && written.every((q) => q.id && q.question && Array.isArray(q.asks)));
  // 직원(Staff)은 범위 밖 질문(H1)이 이미 다루므로 제안하지 않는다.
  assert.deepEqual(written.map((q) => q.suggestedFor), ['Author', 'writtenBy']);
});

// ---- 일반화: 다른 방식으로 쓴 프로젝트 ----
test('온톨로지 수준으로 묻는 질의(SPARQL-OWL)에서도 길을 읽는다. 선언하지 않은 rdfs:, owl: 접두어는 기본값으로 푼다', () => {
  const q = `PREFIX : <${EX}> SELECT * WHERE { ?eater rdfs:subClassOf :Animal , [ a owl:Restriction ; owl:onProperty :eats ; owl:someValuesFrom ?eaten ] . ?eaten rdfs:subClassOf :Plant . }`;
  const rel = relationsInSparql(q).relations.map((r) => [r.from, r.property, r.to].map((x) => x && x.replace(EX, '')));
  assert.deepEqual(rel, [['Animal', 'eats', 'Plant']]);
  const fixed = relationsInSparql(`PREFIX : <${EX}> SELECT * WHERE { :Lion rdfs:subClassOf [ owl:onProperty :eats ; owl:someValuesFrom :Impala ] }`).relations;
  assert.deepEqual(fixed.map((r) => [r.from, r.to].map((x) => present(x).replace(EX, ''))), [['Lion', 'Impala']]);
});

test('제한으로만 적은 연결(정의역·치역 없음)과 schema.org 방식의 정의역도 연결로 읽는다', () => {
  const o = loadOntology([{ name: 'r.ttl', text: `@prefix ex: <${EX}> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix schema: <https://schema.org/> .
ex: a owl:Ontology . ex:Animal a owl:Class . ex:Plant a owl:Class . ex:Rock a owl:Class . ex:eats a owl:ObjectProperty . ex:near a owl:ObjectProperty ; schema:domainIncludes ex:Rock ; schema:rangeIncludes ex:Plant .
ex:Herbivore a owl:Class ; rdfs:subClassOf ex:Animal , [ a owl:Restriction ; owl:onProperty ex:eats ; owl:someValuesFrom ex:Plant ] .
ex:Omnivore a owl:Class ; owl:equivalentClass [ owl:intersectionOf ( ex:Animal [ a owl:Restriction ; owl:onProperty ex:eats ; owl:someValuesFrom [ owl:unionOf ( ex:Plant ex:Animal ) ] ] ) ] .` }]);
  const links = o.relations.map((r) => [r.from, r.property, r.to].map((x) => x && x.replace(EX, '')).join(' ')).sort();
  assert.deepEqual(links, ['Herbivore eats Plant', 'Omnivore eats Animal', 'Omnivore eats Plant', 'Rock near Plant']);
  const r = analyze({ questions: [{ id: 'A', asks: [{ from: 'Herbivore', via: 'eats', to: 'Plant' }, { from: 'Rock', via: 'eats', to: 'Plant' }] }], queries: {}, ontology: o });
  assert.deepEqual(r.questions[0].asks.map((a) => a.link), ['linked', 'unlinked']);
});

test('밖에서 가져다 쓰는 어휘의 용어는 없다고 하지 않고 따로 적는다', () => {
  const q = `PREFIX ex: <${EX}> PREFIX prov: <http://www.w3.org/ns/prov#> SELECT ?a WHERE { ?b a ex:Book ; prov:wasAttributedTo ?a . ?a a prov:Agent }`;
  const r = analyze({ questions: [{ id: 'A', file: 'a.rq' }], queries: { 'a.rq': q }, ontology: small });
  assert.deepEqual(r.questions[0].external, ['Agent', 'wasAttributedTo']);
  assert.deepEqual(r.questions[0].missing, []);
  assert.deepEqual(r.questions[0].asks.map((a) => [a.from, a.via, a.to, a.missing.length, a.external]), [['Book', 'wasAttributedTo', 'Agent', 0, ['wasAttributedTo', 'Agent']]]);
  assert.equal(r.problems.some((p) => p.code === 'answerableButMissing'), false);
});

test('품질: 온톨로지가 쓰는 낱말은 넓은 말로 짚지 않는다', () => {
  const o = loadOntology([{ name: 'd.ttl', text: `@prefix ex: <${EX}> . @prefix owl: <http://www.w3.org/2002/07/owl#> . ex: a owl:Ontology . ex:SensorData a owl:Class . ex:Report a owl:Class .` }]);
  const r = analyze({ questions: [{ id: 'A', question: 'Which data does a report refer to?' }, { id: 'B', question: 'What information is related to the report?' }], queries: {}, ontology: o });
  assert.deepEqual(r.quality.map((x) => `${x.id} ${x.code} ${x.detail}`), ['B vagueTerm information, related']);
});

test('RDF/XML 온톨로지를 읽고, 이름이 번호뿐이면 라벨로 말한다', async () => {
  const xml = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#" xmlns:owl="http://www.w3.org/2002/07/owl#" xml:base="${EX}">
  <owl:Ontology rdf:about="${EX}"/>
  <owl:Class rdf:about="${EX}X_0000001"><rdfs:label>software</rdfs:label></owl:Class>
  <owl:Class rdf:about="${EX}X_0000002"><rdfs:label>licence</rdfs:label></owl:Class>
  <owl:ObjectProperty rdf:about="${EX}X_0000010"><rdfs:label>has licence</rdfs:label><rdfs:domain rdf:resource="${EX}X_0000002"/><rdfs:range rdf:resource="${EX}X_0000002"/></owl:ObjectProperty>
</rdf:RDF>`;
  const text = await asTurtle(xml, 'x.owl');
  assert.equal(await asTurtle('@prefix ex: <x> .'), '@prefix ex: <x> .'); // Turtle은 그대로
  const o = loadOntology([{ name: 'x.owl', text }]);
  assert.equal(o.terms.size, 3);
  const r = analyze({ questions: [{ id: 'A', asks: [{ from: 'X_0000001', via: 'X_0000010', to: 'X_0000002' }] }, { id: 'B', asks: [{ from: 'X_0000002' }] }], queries: {}, ontology: o, lang: 'en' });
  assert.deepEqual(r.problems.map((p) => p.detail), ['software (X_0000001) → has licence (X_0000010) → licence (X_0000002)']);
  await assert.rejects(asTurtle('<?xml version="1.0"?><rdf:RDF', 'bad.owl'), /bad\.owl/);
});

test('질문 파일이 없으면 질의의 첫 주석에서, 글 파일이면 한 줄에 하나씩 질문을 읽는다', async () => {
  const qs = questionsFromQueries({ 'cq_10.rq': '# Which animals eat plants?\n\nprefix : <x>\nselect * where { ?a :eats ?p } # not this', 'cq_2.rq': 'SELECT * WHERE { ?s ?p ?o } # trailing' });
  assert.deepEqual(qs, [{ id: 'cq_2', question: '', file: 'cq_2.rq' }, { id: 'cq_10', question: 'Which animals eat plants?', file: 'cq_10.rq' }]);
  assert.deepEqual(questionsFromText('# 질문\n1. 어떤 책이 있는가?\n- 누가 빌렸는가?\n\n[ ] 언제 반납하는가?').map((q) => `${q.id} ${q.question}`), ['Q1 어떤 책이 있는가?', 'Q2 누가 빌렸는가?', 'Q3 언제 반납하는가?']);
  const p = await loadProject({ root, queries: 'queries', ontology: ['library.ttl'] });
  assert.equal(p.questions.length, Object.keys(p.queries).length);
  assert.equal(present(p.questions.find((q) => q.id === 'q2')).question, '회원이 빌린 자료');
});

test('질의의 클래스 식을 푼다: 틀의 자리 표시, 반복 경로, 교집합 목록, 겹친 제한, 서로소', () => {
  const rel = (body: string) => relationsInSparql(`PREFIX : <${EX}> SELECT * WHERE { ${body} }`).relations.map((r) => [r.from, r.property, r.to].map((x) => (x ? x.replace(EX, '') : '?')).join(' ')).sort();
  // 틀로 적은 질의: $PPx1$ 은 변수다. 반복 표시는 떼고 읽는다.
  assert.deepEqual(rel('$PPx1$ rdfs:subClassOf* :Software . $PPx1$ rdfs:subClassOf [ owl:onProperty :hasLicence ; owl:someValuesFrom ?l ] . ?l rdfs:subClassOf+ :Licence .'), ['Software hasLicence Licence']);
  // 값 자리가 교집합이면 그 안의 이름 있는 클래스가 값이고, 그 안의 제한은 그 클래스의 것이다.
  assert.deepEqual(rel('?sw rdfs:subClassOf :Software , [ owl:onProperty :hasInput ; owl:someValuesFrom [ owl:intersectionOf ( :Data [ owl:onProperty :hasFormat ; owl:someValuesFrom ?f ] ) ] ] . ?f rdfs:subClassOf :Format .'),
    ['Data hasFormat Format', 'Software hasInput Data']);
  // 값 자리가 합집합이면 구성원마다 길이 하나다.
  assert.deepEqual(rel(':Lion rdfs:subClassOf [ owl:onProperty :eats ; owl:someValuesFrom [ owl:unionOf ( :Plant :PlantPart ) ] ] .'), ['Lion eats Plant', 'Lion eats PlantPart']);
  // 제한 안의 제한: 안쪽 제한의 주인은 이름이 없으므로 비워 둔다.
  assert.deepEqual(rel(':Colloid rdfs:subClassOf [ owl:onProperty :hasPart ; owl:someValuesFrom [ owl:onProperty :hasState ; owl:someValuesFrom :Solid ] ] .'), ['? hasState Solid', 'Colloid hasPart ?']);
  // 서로소로 묻는 것도 그 클래스의 길이다.
  assert.deepEqual(rel(':Carnivore owl:disjointWith [ owl:onProperty :eats ; owl:someValuesFrom :Plant ] .'), ['Carnivore eats Plant']);
  // 양쪽을 모두 알 수 없는 것은 길로 내지 않는다 (속성만 전제로 남는다).
  assert.deepEqual(rel('$PPx1$ rdfs:subClassOf [ owl:onProperty :hasHomepage ; owl:hasValue ?url ] .'), []);
});
