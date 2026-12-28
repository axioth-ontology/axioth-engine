// 질문 보드: 분석 결과를 파일 하나짜리 HTML로 만든다. 바깥 자원을 부르지 않으므로 어디에 올려도, 인터넷 없이도 열린다.
// 문서를 짜는 일은 @axioth/core의 board-html.mjs가 하고, 여기서는 그 패키지의 스타일과 스크립트 파일을 읽어 넘긴다.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { boardDocument } from '@axioth/core/cq/board-html.mjs';
import { BUILD } from '../build-info.mjs';

// 배포물에서는 묶은 코드 옆에 놓는다(scripts/build/cli-dist.mjs).
const asset = (name: string) => fileURLToPath(BUILD ? new URL(name, import.meta.url) : import.meta.resolve('@axioth/core/cq/' + name));

/** @param {Parameters<typeof boardDocument>[0]} result @param {Omit<Parameters<typeof boardDocument>[1], 'css' | 'client'>} [options] */
export async function boardHtml(result: Parameters<typeof boardDocument>[0], options: Omit<NonNullable<Parameters<typeof boardDocument>[1]>, 'css' | 'client'> = {}) {
  const [tokens, css, client] = await Promise.all(['board-tokens.css', 'board.css', 'board-client.js'].map((f) => readFile(asset(f), 'utf8')));
  return boardDocument(result, { ...options, css: tokens + css, client });
}
