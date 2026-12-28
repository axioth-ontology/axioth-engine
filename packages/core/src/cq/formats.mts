// 프로젝트마다 다른 파일 꼴을 질문 보드가 읽는 꼴로 맞춘다.
//   온톨로지: Turtle이 아니라 RDF/XML(.owl, .rdf)로 둔 프로젝트가 많다. N-Triples로 바꿔 넘긴다.
//   질문: 질문 파일(JSON)이 없는 프로젝트는 질의 파일의 첫 주석이나 한 줄에 하나씩 적은 글에서 읽는다.
import type { Quad } from '@rdfjs/types';
import { Writer } from 'n3';

const looksLikeXml = (text: string) => /^﻿?\s*(<\?xml|<!DOCTYPE|<rdf:RDF|<!--)/.test(text);

/** RDF/XML이면 N-Triples 글로 바꾼다. 아니면 그대로 돌려준다(Turtle, N-Triples). */
export async function asTurtle(text: string, name = 'input') {
  if (!looksLikeXml(text)) return text;
  const { RdfXmlParser } = await import('rdfxml-streaming-parser');
  return new Promise<string>((resolve, reject) => {
    const parser = new RdfXmlParser();
    const writer = new Writer({ format: 'N-Triples' });
    parser.on('data', (quad: Quad) => writer.addQuad(quad));
    parser.on('error', (e: Error) => reject(new Error(`${name}: ${e.message}`)));
    // 깨진 XML은 오류 없이 빈 결과로 끝나기도 한다. 그때도 파일 이름을 붙여 알린다.
    parser.on('end', () => writer.end((e, result) => (e ? reject(e) : result?.trim() ? resolve(result) : reject(new Error(`${name}: RDF/XML에서 읽은 것이 없습니다. 파일이 온전한지 확인하세요.`)))));
    parser.write(text);
    parser.end();
  });
}

/** 질의 파일마다 질문 하나. 질문 글은 질의 본문 앞의 첫 주석 줄에서 읽는다(없으면 비워 둔다). ID는 파일 이름이다. */
export function questionsFromQueries(queries: Record<string, string>) {
  return Object.keys(queries).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map((file) => {
    const comment = /^\s*#+\s*(.+?)\s*$/m.exec(queries[file].split(/^\s*(?:select|ask|construct|describe)\b/im)[0]);
    return { id: file.replace(/\.(rq|sparql)$/i, ''), question: comment ? comment[1] : '', file };
  });
}

/** 한 줄에 질문 하나씩 적은 글. 앞의 번호와 글머리표는 뗀다. 질의가 아직 없는 질문 목록이다. */
export function questionsFromText(text: string) {
  return text.split(/\r?\n/).map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)]|\[[ x]\])\s*/i, '').trim()).filter((line) => line && !line.startsWith('#'))
    .map((question, i) => ({ id: `Q${i + 1}`, question, implemented: false }));
}
