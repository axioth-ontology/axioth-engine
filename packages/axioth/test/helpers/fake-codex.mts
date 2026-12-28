// 가짜 codex(node 스크립트)를 진짜와 같은 격리 안에서 돌리는 법. 진짜 codex는 혼자 도는 실행 파일 하나지만 스크립트는 node와 라이브러리가 있어야 돌아서, 그것들만 더 붙인다.
import { existsSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { BWRAP } from '../../src/serve/llm/isolate.mjs';

/** 격리를 쓰는 시험을 건너뛸 이유. CI는 AXIOTH_TEST_CODEX_REQUIRED=1로 건너뛰지 못하게 한다. */
export const NO_BOX = BWRAP || process.env.AXIOTH_TEST_CODEX_REQUIRED ? false : 'bubblewrap이 없다(Linux에서만 돈다)';
/** 가짜 codex가 debug models --bundled에 낼 목록. 진짜처럼 도구를 켜는 칸이 차 있고, 숨은 모델이 섞여 있고, 순서가 뒤바뀌어 있다. */
export const FAKE_MODELS = { models: [['m-second', 2, 'list'], ['m-first', 1, 'list'], ['m-hidden', 0, 'hide'], ['m-third', 3, 'list']].map(([slug, priority, visibility]) => ({ slug, priority, visibility, supported_in_api: slug !== 'm-third',
  shell_type: 'unified_exec', tool_mode: 'code_mode_only', multi_agent_version: 'v2', multi_agent_reasoning_effort: 'xhigh', apply_patch_tool_type: 'freeform', experimental_supported_tools: ['clock'], supports_search_tool: true, input_modalities: ['text', 'image'], base_instructions: 'B' })) };
/** 가짜 codex 스크립트의 한 줄: 그 목록을 내고 끝난다. */
export const ANSWER_MODELS = `if (process.argv[2] === 'debug') { console.log(${JSON.stringify(JSON.stringify(FAKE_MODELS))}); process.exit(0); }`;
export const fakeRuntime = (file: string) => existsSync(file) ? { exe: file, versions: ['9.9.9'], write: [[dirname(file), dirname(file)]],
  read: [...['/usr', '/bin', '/lib', '/lib64'].filter((d) => existsSync(d)).map((d) => [realpathSync(d), d]), [realpathSync(process.execPath), process.execPath]] } : null;
