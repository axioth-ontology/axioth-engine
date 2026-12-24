// 디스크 저장소 시험이 쓰는 엔진. 시험은 스스로 내려받지 않는다: AXIOTH_TEST_OXIGRAPH(공식 릴리스에서 받은 이 컴퓨터용 파일)이 있을 때만 돈다.
// CI는 AXIOTH_TEST_OXIGRAPH_REQUIRED=1로 건너뛰지 못하게 한다.
import { STARTED_IN } from './guard.mjs';
import { linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { enginePath, installEngine } from '../../src/store/engine.mjs';

export const BINARY = process.env.AXIOTH_TEST_OXIGRAPH ? resolve(STARTED_IN, process.env.AXIOTH_TEST_OXIGRAPH) : null;
if (process.env.AXIOTH_TEST_OXIGRAPH_REQUIRED && !BINARY) throw new Error('AXIOTH_TEST_OXIGRAPH_REQUIRED인데 AXIOTH_TEST_OXIGRAPH가 없습니다');
export const skip = BINARY ? false : 'AXIOTH_TEST_OXIGRAPH가 없어 건너뜁니다';
export const KINDS = BINARY ? ['wasm', 'native'] : ['wasm'];

/** 이 시험 파일의 설정 폴더에 한 번 설치한 엔진. */
let engine = null;
if (BINARY) {
  const cfg = mkdtempSync(join(tmpdir(), 'axioth-test-engine-'));
  process.env.AXIOTH_CONFIG_DIR = cfg;
  engine = (await installEngine({ from: BINARY })).path;
  if (engine !== enginePath()) throw new Error(engine);
  process.on('exit', () => rmSync(cfg, { recursive: true, force: true }));
}
/** 자식 프로세스가 쓸 설정 폴더에도 같은 엔진을 놓는다. */
export function install(env) {
  const dir = join(env.AXIOTH_CONFIG_DIR, 'store');
  mkdirSync(dir, { recursive: true });
  linkSync(engine, join(dir, basename(engine)));
  return env;
}
