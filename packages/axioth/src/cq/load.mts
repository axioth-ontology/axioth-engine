import type { Question } from '@axioth/core/cq/analyze.mjs';
type Paths = string | string[];
export interface CqConfig {
  root?: string;
  questions?: string;
  queries?: string;
  ontology?: Paths;
  shapes?: Paths;
  data?: Paths;
  title?: string;
  lang?: string;
  ignore?: string[];
  areas?: string[];
  purpose?: string;
  scope?: string;
  users?: string;
  public?: boolean;
  publicEndpoint?: string;
}

// 설정과 파일을 읽어 analyze()에 넘길 입력을 만든다. 읽기만 하고, 읽은 내용을 어디로도 보내지 않는다.
import { glob, readFile, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { loadData, loadOntology, loadShapes } from '@axioth/core/cq/ontology.mjs';
import { asTurtle, questionsFromQueries, questionsFromText } from '@axioth/core/cq/formats.mjs';
import { termsInSparql } from '@axioth/core/cq/sparql-terms.mjs';

/**
 * 설정 파일(JSON)의 모양. 경로는 root 기준이고, root는 설정 파일이 있는 폴더 기준이다.
 * questions는 JSON 배열, 한 줄에 질문 하나인 글(.txt, .md)을 받는다. 적지 않으면 질의 파일마다 첫 주석을 질문으로 읽는다.
 * 온톨로지와 제약, 데이터는 Turtle이나 RDF/XML(.owl, .rdf)이다.
 *   { "root": ".", "title": "…", "questions": "queries/manifest.json", "queries": "queries",
 *     "ontology": ["ontology/my.ttl"], "shapes": ["ontology/shapes.ttl"], "data": ["mappings/*.ttl"] }
 * ontology, shapes, data의 경로에는 *를 쓸 수 있다. "areas": ["…"]로 지도에서 영역을 놓을 순서를 정한다.
 * 범위 문서에 실을 글: "purpose", "scope", "users". 질문을 붙이지 않기로 한 용어: "ignore": ["이름", …] (ADR 0013).
 */
export async function readConfig(path: string) {
  const config: CqConfig = JSON.parse(await readFile(path, 'utf8'));
  return { ...config, root: resolve(dirname(path), config.root || '.') };
}

const list = (v?: Paths) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export async function loadProject(config: CqConfig) {
  const at = (p: string) => (isAbsolute(p) ? p : join(config.root || process.cwd(), p));
  if (!config.questions && !config.queries) throw new Error('questions 또는 queries: 질문 파일이나 질의 폴더가 필요합니다.');
  if (!list(config.ontology).length) throw new Error('ontology: 온톨로지 파일(Turtle 또는 RDF/XML)이 하나 이상 필요합니다.');

  // 질의 폴더. 적지 않으면 질문 파일이 있는 폴더로 본다.
  const dir = at(config.queries || dirname(config.questions ?? ""));
  const queries: Record<string, string> = {};
  for (const name of await readdir(dir)) if (/\.(rq|sparql)$/i.test(name)) queries[name] = await readFile(join(dir, name), 'utf8');

  // 질문: JSON 파일, 한 줄에 하나씩 적은 글(.txt, .md), 또는 질의 파일의 첫 주석.
  let questions: Question[];
  if (!config.questions) questions = questionsFromQueries(queries);
  else if (/\.(txt|md)$/i.test(config.questions)) questions = questionsFromText(await readFile(at(config.questions), 'utf8'));
  else {
    const raw: Question[] | { questions: Question[] } = JSON.parse(await readFile(at(config.questions), 'utf8'));
    questions = Array.isArray(raw) ? raw : raw.questions;
    if (!Array.isArray(questions)) throw new Error(`${config.questions}: 질문 배열이 아닙니다.`);
  }

  const read = async (paths?: Paths) => {
    const found = [];
    for (const p of list(paths)) {
      if (!p.includes('*')) { found.push(at(p)); continue; }
      const matched = [];
      for await (const m of glob(p, { cwd: config.root || process.cwd() })) matched.push(at(m));
      if (!matched.length) throw new Error(`${p}: 맞는 파일이 없습니다.`);
      found.push(...matched.sort());
    }
    return Promise.all(found.map(async (p) => ({ name: basename(p), text: await asTurtle(await readFile(p, 'utf8'), basename(p)) })));
  };
  const ontology = loadOntology(await read(config.ontology));
  const shapes = loadShapes(await read(config.shapes), termsInSparql);
  const { iris: data, relations: dataRelations } = loadData(await read(config.data));
  return { questions, queries, ontology, shapes, data, dataRelations };
}
