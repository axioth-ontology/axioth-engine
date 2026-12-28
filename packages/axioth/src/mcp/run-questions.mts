// MCP의 axioth_run_cqs가 띄우는 프로세스: 질문을 실행해 판정을 표준 출력에 JSON으로 낸다. 사람이 치는 명령이 아니다.
//   node run-questions.mjs <지문 | any> [axioth cq run의 옵션]
// 사람의 실행 기록(cq-last-run.json)을 쓰는 코드를 지나지 않는다: 에이전트의 실행은 사람의 실행으로 적힐 수 없다.
import { runQuestions } from '../commands/cq-run.mjs';

const [inputs, ...argv] = process.argv.slice(2);
try {
  if (!inputs) throw new Error('지문이 없습니다.');
  process.exitCode = (await runQuestions(argv, inputs === 'any' ? {} : { onlyInputs: inputs })).code;
} catch (e) {
  console.error(`axioth: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
