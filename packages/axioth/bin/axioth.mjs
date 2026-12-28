#!/usr/bin/env node
// axioth: 질문 보드(cq)와 Workspace 연결(connect, login, link, push …)을 한 명령으로 쓴다. 명령 표는 src/cli.mjs에 있다.
// Node가 오래됐으면 나머지 코드를 읽기 전에 말한다(읽다가 뜻 모를 오류로 멈추지 않게). 그래서 이 파일은 옛 Node도 읽는 문법만 쓴다.
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  console.error('axioth needs Node.js 22 or later (this is ' + process.version + ' at ' + process.execPath + '). Install it from https://nodejs.org and run this again.');
  process.exitCode = 1;
} else {
  // Hide the one-use launch URI before loading any command modules.
  if (process.argv[2] === 'desktop' && process.argv[3] === 'open') process.title = 'axioth desktop';
  const { run } = await import('../src/cli.mjs');
  process.exitCode = await run(process.argv.slice(2));
}
