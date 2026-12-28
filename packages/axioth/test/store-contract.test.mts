// GraphStore의 약속 가운데 읽기 전용 경계를 저장소에 직접 대고 확인한다. 읽기 전용 글 검사(@axioth/core/sparql-read)를 거치지 않고 질의를 넣는다:
// 글 검사가 놓쳐도 저장소가 막아야 한다. 새 엔진을 붙이면 KINDS에 더해 같은 시험을 통과시킨다.
//   SERVICE   실행하지 않는다. 바깥으로 요청이 나가지 않는다.
//   FROM      질의가 볼 데이터셋은 저장소가 정한다. 질의의 FROM, FROM NAMED, GRAPH로 그 밖의 그래프를 읽지 못한다.
//   갱신      질의의 길로는 들어오지 않는다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { graphsOf } from '../src/loads.mjs';
import { openStore } from '../src/store/graph-store.mjs';
import { makeLoad, sandbox } from './helpers/loads.mjs';
import { KINDS } from './helpers/native.mjs';

function selectResult(result: import('../src/store/graph-store.mjs').QueryResult) {
  assert.ok(result.form === 'SELECT');
  return result;
}

const E = 'http://e/';

for (const kind of KINDS) {
  test(`${kind}: the store itself runs no SERVICE, lets no FROM or GRAPH widen the dataset, and takes no update through query`, async (t) => {
    const { project } = sandbox(t);
    // 저자는 사람의 하위 클래스: a1이 사람이라는 사실은 파생 그래프에만 있다.
    const load = await makeLoad(project, { model: ':Author rdfs:subClassOf :Person .', data: ':a1 a :Author .', store: kind });
    const graphs = graphsOf(load.manifest);
    assert.ok(graphs.derived);
    // 바깥으로 나가는 요청을 받는 자리. 아무것도 오면 안 된다.
    const hits: (string | undefined)[] = [];
    const listener = createServer((req, res) => { hits.push(req.url); res.end('{"head":{"vars":[]},"results":{"bindings":[]}}'); });
    await new Promise<void>((r) => listener.listen(0, '127.0.0.1', r));
    t.after(() => listener.close());
    const address = listener.address();
    assert.ok(address && typeof address === 'object');
    const endpoint = `http://127.0.0.1:${address.port}/sparql`;

    const store = await openStore(kind);
    t.after(() => store.close());
    await store.put(load.id, load.files);
    const rows = async (sparql: string, options?: Parameters<typeof store.query>[2]) => selectResult(await store.query(load.id, sparql, options)).rows.length;

    // SERVICE: 오류로 끝나거나(SILENT면) 빈 결과다. 어느 쪽이든 요청은 나가지 않는다.
    for (const sparql of [
      `SELECT * WHERE { SERVICE <${endpoint}> { ?s ?p ?o } }`,
      `SELECT * WHERE { ?a ?b ?c SERVICE <${endpoint}> { ?s ?p ?o } }`,
      `SELECT * WHERE { VALUES ?e { <${endpoint}> } SERVICE ?e { ?s ?p ?o } }`,
      // 검토에서 글 검사를 빠져나간 꼴.
      `PREFIX :<${endpoint}/> SELECT * WHERE { ?a ?b ?c FILTER(1<2)SERVICE:s{?s?p?o}FILTER(2>1) } LIMIT 3`,
      // 재검토에서 글 검사를 빠져나간 꼴: 이름 안의 \\# 뒤를 주석으로 보고 지웠다.
      `PREFIX ex:<http://e/> SELECT * { BIND(ex:a\\# AS ?z) SERVICE <${endpoint}> { ?a ?b ?c }\n}`,
    ]) await assert.rejects(store.query(load.id, sparql), /service|SERVICE/i, sparql);
    for (const sparql of [`PREFIX ex:<http://e/> SELECT * { BIND(ex:a\\# AS ?z) SERVICE SILENT <${endpoint}> { ?a ?b ?c }\n}`, `SELECT * WHERE { SERVICE SILENT <${endpoint}> { ?s ?p ?o } }`, `ASK { SERVICE SILENT <${endpoint}> { ?s ?p ?o } }`]) await store.query(load.id, sparql);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(hits, []);

    // 데이터셋: 범위를 원본으로 좁히면 파생 사실은 어떤 꼴의 질의로도 읽히지 않는다.
    const asserted = { graphs: graphs.asserted };
    const person = `{ <${E}a1> a <${E}Person> }`;
    assert.equal(await rows(`SELECT * WHERE ${person}`), 1);
    assert.equal(await rows(`SELECT * WHERE ${person}`, asserted), 0);
    for (const sparql of [
      `SELECT * FROM <${graphs.derived}> WHERE ${person}`,
      `SELECT * FROM NAMED <${graphs.derived}> WHERE { GRAPH ?g ${person} }`,
      `SELECT * WHERE { GRAPH <${graphs.derived}> ${person} }`,
      `SELECT * WHERE { GRAPH ?g ${person} }`,
      `SELECT * FROM <${graphs.derived}> FROM NAMED <${graphs.derived}> WHERE { ${person} UNION { GRAPH ?g ${person} } }`,
      `PREFIX ex:<http://e/> SELECT * FROM <${graphs.derived}> WHERE { BIND(ex:a\\# AS ?z)\n <${E}a1> a <${E}Person> }`,
      // 검토에서 글 검사를 빠져나간 꼴. 디스크 저장소는 FROM:derived를 이름 하나로 읽어 거절한다(표준의 끊어 읽기). 답하지 않는 것도 안전하다.
      `PREFIX :<${graphs.derived.replace(/derived$/, '')}> SELECT(1<2 AS?b)FROM:derived{<${E}a1> a <${E}Person> FILTER(2>1)}`,
    ]) assert.equal(await rows(sparql, asserted).catch((e) => { if (kind === 'native' && sparql.includes('FROM:')) return 0; throw e; }), 0, sparql);
    // 좁히지 않았을 때도 FROM이 데이터셋을 바꾸지 못한다: 없는 그래프를 가리켜도 답이 같다.
    assert.equal(await rows(`SELECT * FROM <urn:nowhere> WHERE ${person}`), 1);
    // 범위 안의 그래프는 이름으로 읽을 수 있다.
    assert.equal(await rows(`SELECT * WHERE { GRAPH <${graphs.derived}> ${person} }`), 1);
    assert.equal(await rows(`SELECT * WHERE { GRAPH <${load.manifest.graph}> { <${E}a1> a <${E}Author> } }`, asserted), 1);

    // 행 상한(maxRows): 상한까지만 만들고 더 있었다고 알린다. 열의 차례와 정렬은 원래 질의 그대로다.
    const capped = await store.query(load.id, 'SELECT ?o ?s ?p WHERE { ?s ?p ?o } ORDER BY ?o ?s', { maxRows: 1 });
    const whole = await store.query(load.id, 'SELECT ?o ?s ?p WHERE { ?s ?p ?o } ORDER BY ?o ?s');
    assert.ok(capped.form === 'SELECT' && whole.form === 'SELECT');
    assert.deepEqual([capped.variables, capped.rows, capped.truncated], [['o', 's', 'p'], whole.rows.slice(0, 1), true]);
    assert.deepEqual([whole.variables, whole.rows.length > 1, whole.truncated], [['o', 's', 'p'], true, undefined]);
    assert.equal(selectResult(await store.query(load.id, 'SELECT * WHERE { ?s ?p ?o }', { maxRows: 1000 })).truncated, false);
    // 곱으로 불어나는 질의도 상한에서 멈춘다(다 만들지 않는다).
    const product = await store.query(load.id, 'SELECT * WHERE { ?a ?b ?c . ?d ?e ?f . ?g ?h ?i . ?j ?k ?l . ?m ?n ?o . ?p ?q ?r . ?s ?t ?u . ?v ?w ?x }', { maxRows: 5 });
    assert.ok(product.form === 'SELECT');
    assert.deepEqual([product.rows.length, product.truncated], [5, true]);
    // 범위는 상한을 걸어도 그대로이고, 틀린 질의의 오류는 원래 질의의 자리를 가리킨다.
    const scoped = await store.query(load.id, `SELECT * FROM <${graphs.derived}> WHERE { GRAPH ?g ${person} }`, { ...asserted, maxRows: 10 }).catch(() => ({ rows: [] }));
    assert.ok('rows' in scoped);
    assert.equal(scoped.rows.length, 0);
    await assert.rejects(store.query(load.id, 'SELECT * WHERE { ?s ?p', { maxRows: 10 }), /error at 1:\d+/);

    // 갱신은 질의의 길로 들어오지 않고, 저장소와 파일은 그대로다.
    const before = await store.count(load.id, load.manifest.graph);
    for (const sparql of [`INSERT DATA { GRAPH <${load.manifest.graph}> { <${E}x> <${E}p> <${E}y> } }`, 'DROP ALL', `SELECT * WHERE { ?s ?p ?o } ; DROP ALL`, `LOAD <${endpoint}>`]) await assert.rejects(store.query(load.id, sparql), sparql);
    assert.equal(await store.count(load.id, load.manifest.graph), before);
    assert.equal(readFileSync(load.files.data, 'utf8').trim().split('\n').length, before);
    assert.deepEqual(hits, []);
  });
}

for (const kind of KINDS) {
  test(`${kind}: reopening mapped graphs preserves default counts and graph isolation`, async t => {
    const { dir } = sandbox(t);
    const data = join(dir, 'data.nq');
    const union = 'urn:axioth:load:example:data';
    const graphs = [union, 'urn:east', 'urn:west'];
    writeFileSync(data, graphs.map(g => `<urn:a> <urn:p> "one" <${g}> .\n`).join('') +
      `<urn:b> <urn:p> "two" <${union}> .\n<urn:b> <urn:p> "two" <urn:west> .\n`);
    const store = await openStore(kind);
    t.after(() => store.close());
    await store.put('example', { data });
    const rows = async (pattern: string, scope?: string[]) =>
      selectResult(await store.query('example', 'SELECT * WHERE { ' + pattern + ' }', { graphs: scope })).rows.length;
    assert.equal(await rows('?s ?p ?o'), 2);
    assert.equal(await rows('?s ?p ?o', graphs), 2);
    assert.equal(await rows('GRAPH <urn:east> { ?s ?p ?o }', graphs), 1);
    assert.equal(await rows('GRAPH <urn:west> { ?s ?p ?o }', graphs), 2);
    assert.equal(await rows('GRAPH <urn:west> { ?s ?p ?o }', ['urn:east']), 0);
    assert.equal(await rows('?s ?p ?o', ['urn:east']), 1);
  });
}
