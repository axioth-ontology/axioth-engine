// 가짜 codex(node 스크립트)를 진짜와 같은 격리 안에서 돌리는 법. 진짜 codex는 혼자 도는 실행 파일 하나지만 스크립트는 node와 라이브러리가 있어야 돌아서, 그것들만 더 붙인다.
import { existsSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { BWRAP } from '../../src/serve/llm/isolate.mjs';

/** 격리를 쓰는 시험을 건너뛸 이유. CI는 AXIOTH_TEST_CODEX_REQUIRED=1로 건너뛰지 못하게 한다. */
export const NO_BOX = BWRAP || process.env.AXIOTH_TEST_CODEX_REQUIRED ? false : 'bubblewrap이 없다(Linux에서만 돈다)';
export const fakeRuntime = (file) => existsSync(file) ? { exe: file, versions: ['9.9.9'], write: [[dirname(file), dirname(file)]],
  read: [...['/usr', '/bin', '/lib', '/lib64'].filter((d) => existsSync(d)).map((d) => [realpathSync(d), d]), [realpathSync(process.execPath), process.execPath]] } : null;
