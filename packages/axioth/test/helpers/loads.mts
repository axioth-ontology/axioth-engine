// 데이터베이스 없이 적재본을 만드는 도우미: Turtle로 적은 자료와 모델 파일로, axioth load가 만드는 것과 같은 꼴의 적재본을 만든다.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Parser } from 'n3';
import { inferenceSettings } from '@axioth/core/inference';
import { quadLine } from '@axioth/core/r2rml-values';
import { fileHashes, modelPartsOf, modelQuads, runInference } from '../../src/inference.mjs';
import { FORMAT, candidate, filesOf, newId, setCurrent, storeDir } from '../../src/loads.mjs';
import { dataGraph, modelGraph, openStore } from '../../src/store/graph-store.mjs';

/**
 * AXIOTH_TEST_STORE=native면 이 도우미를 쓰는 시험 전부가 디스크 저장소로 돈다: 명령, serve, MCP, 질문 실행, 내보내기가 어느 저장소에서나 같은 답을 내는지 보는 길이다(CI가 두 번 돌린다).
 */
const KIND = process.env.AXIOTH_TEST_STORE || 'wasm';
const native = KIND === 'native' ? await import('./native.mjs') : null;
if (native?.skip) throw new Error('AXIOTH_TEST_STORE=native인데 AXIOTH_TEST_OXIGRAPH가 없습니다');

export const PREFIXES = '@prefix : <http://e/> . @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix owl: <http://www.w3.org/2002/07/owl#> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n';

/** 빈 프로젝트 폴더와 자료 폴더. AXIOTH_DATA_DIR을 이 테스트 동안 그리로 돌린다. */
export function sandbox(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-infer-'));
  const before = process.env.AXIOTH_DATA_DIR;
  process.env.AXIOTH_DATA_DIR = join(dir, 'data');
  mkdirSync(join(dir, 'project', '.axioth'), { recursive: true });
  t.after(() => {
    if (before === undefined) delete process.env.AXIOTH_DATA_DIR; else process.env.AXIOTH_DATA_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: dir, AXIOTH_DATA_DIR: join(dir, 'data'), AXIOTH_CONFIG_DIR: join(dir, 'cfg') };
  native?.install(env);
  return { dir, project: join(dir, 'project'), env };
}

const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
/** Turtle 자료를 그 적재본의 그래프에 든 N-Quads로(빈 노드 이름에는 적재본 ID를 붙인다: load와 같다). */
export function dataQuads(turtle: string, id: string) {
  const scope = id.replace(/[^A-Za-z0-9]/g, '') + '_';
  const term = (t: import('n3').Term): import('@axioth/core/r2rml-values').Term => {
    if (t.termType !== 'NamedNode' && t.termType !== 'BlankNode' && t.termType !== 'Literal') throw new Error('Unexpected term');
    return (t.termType === 'NamedNode' ? { type: 'iri', value: t.value } : t.termType === 'BlankNode' ? { type: 'blank', value: scope + t.value.replace(/[^A-Za-z0-9]/g, '_') }
    : { type: 'literal', value: t.value, language: t.language || null, datatype: t.language || t.datatype.value === XSD_STRING ? null : t.datatype.value });
  };
  const g = { type: 'iri' as const, value: dataGraph(id) };
  return new Parser().parse(PREFIXES + turtle).map((q) => quadLine({ s: term(q.subject), p: term(q.predicate), o: term(q.object), g })).join('');
}

/**
 * 적재본 하나를 만들고 지금 쓰는 것으로 올린다.
 * @param {string} project 프로젝트 폴더
 * @param {{ data: string, model?: string | { path: string, kind: string, text: string }[], mappings?: { path: string, text: string }[], inference?: object, profile?: string, limits?: object, sample?: boolean, current?: boolean, store?: string, base?: string }} input
 *   data: Turtle(PREFIXES가 앞에 붙는다). model: Turtle 하나이거나 모델 파일들.
 * @returns {Promise<{ dir: string, id: string, manifest: object, files: object }>}
 */
export async function makeLoad(project: string, { data, model = [], mappings = [], inference, profile, limits, sample = false, current = true, store: kind = KIND, base }: {
  data: string, model?: string | { path: string, kind: string, text: string }[], mappings?: { path: string, text: string }[],
  inference?: Parameters<typeof inferenceSettings>[0], profile?: string, limits?: Parameters<typeof runInference>[2]['limits'],
  sample?: boolean, current?: boolean, store?: string, base?: string
}) {
  const dir = await storeDir(project);
  const id = newId(new Date(), null);
  const made = await candidate(dir, id);
  writeFileSync(made.data, dataQuads(data, id));
  const found = typeof model === 'string' ? [{ path: 'ontology/model.ttl', kind: 'ontology', text: PREFIXES + model }] : model;
  const { files, hash } = modelPartsOf(found);
  const warnings: string[] = [];
  const graph = modelGraph(hash.slice(0, 16));
  const part = await modelQuads(files.filter((f) => f.kind !== 'rules'), graph, warnings);
  if (part.triples) writeFileSync(made.model, part.text);
  const store = await (native ? native.withEngine(() => openStore(kind)) : openStore(kind));
  let distinct, inferred;
  try {
    await store.put(id, { data: made.data, ...(part.triples ? { model: made.model } : {}) }, { index: made.dir });
    distinct = await store.count(id, dataGraph(id));
    inferred = await runInference(store, id, { files, settings: inferenceSettings(inference, profile), graphs: { data: dataGraph(id), model: part.triples ? graph : null }, source: distinct, out: made, sample, limits });
    await store.seal(id);
  } finally {
    await store.close();
  }
  const manifest = {
    format: FORMAT, id, asOf: '2026-12-23T00:00:00.000Z', createdAt: new Date().toISOString(), store: store.engine, graph: dataGraph(id), maps: [], ...(base ? { base } : {}), ...(sample ? { limitRows: 1 } : {}),
    model: { hash: 'sha256:' + hash, graph: part.triples ? graph : null, files: await fileHashes(files), triples: part.triples }, mappings: await fileHashes(mappings), triples: { emitted: distinct, distinct, derived: inferred.inference.derived },
    inference: inferred.inference, warnings: [...warnings, ...inferred.warnings],
  };
  await made.commit(manifest);
  if (current) await setCurrent(dir, id, { allowPartial: true });
  return { dir, id, manifest, files: filesOf(dir, id, manifest) };
}

/** 파일에 든 사실을 "주어 술어 목적어" 글의 정렬된 목록으로(그래프는 뗀다). */
export const triplesOf = (nquads: string) => nquads.split('\n').filter(Boolean).map((l) => l.replace(/ <urn:axioth:[^>]+> \.$/, ' .')).sort();
