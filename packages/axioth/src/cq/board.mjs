// 질문 보드: 분석 결과를 파일 하나짜리 HTML로 만든다. 바깥 자원을 부르지 않으므로 어디에 올려도, 인터넷 없이도 열린다.
// 문서를 짜는 일은 board-html.mjs가 하고, 여기서는 스타일과 스크립트 파일을 읽어 넘긴다.
import { readFile } from 'node:fs/promises';
import { boardDocument } from './board-html.mjs';

const here = (name) => new URL(name, import.meta.url);

/** @param {Parameters<typeof boardDocument>[0]} result @param {Omit<Parameters<typeof boardDocument>[1], 'css' | 'client'>} [options] */
export async function boardHtml(result, options = {}) {
  const [tokens, css, client] = await Promise.all(['./board-tokens.css', './board.css', './board-client.js'].map((f) => readFile(here(f), 'utf8')));
  return boardDocument(result, { ...options, css: tokens + css, client });
}
