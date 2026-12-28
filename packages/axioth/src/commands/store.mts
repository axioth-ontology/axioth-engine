// axioth store: 큰 자료용 디스크 저장소(네이티브 Oxigraph)를 설치하고, 보고, 지우고, 이 프로젝트에서 쓸지 정한다.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { listLoads, storeDir } from '../loads.mjs';
import { projectRoot } from '../project.mjs';
import { VERSION, buildFor, engineState, installEngine, removeEngine } from '../store/engine.mjs';
import { KINDS, kindOf, setStoreChoice, storeChoice } from '../store/graph-store.mjs';

export const HELP = `axioth store <명령>

  기본은 내장 저장소(wasm)다. 설치할 것이 없고, 적재본을 메모리에 올려 질의한다. 사실이 100만 개쯤 넘으면
  질의마다 다시 읽는 데 몇 초가 걸리고, 수백만 개부터는 메모리가 모자라 적재하지 못할 수 있다.
  디스크 저장소(native)는 네이티브 Oxigraph ${VERSION}이 디스크의 색인을 읽는다. 답은 같다.

  axioth store                 상태: 설치되었는지, 이 프로젝트가 무엇을 쓰는지
  axioth store install         Oxigraph의 공식 GitHub 릴리스에서 이 컴퓨터용 실행 파일(약 20MB)을 받아, 고정해 둔
                               SHA-256과 같은지 확인하고 설정 폴더에 둔다. 다르면 아무것도 바꾸지 않는다
    --file <파일>              내려받지 않고 이미 받아 둔 파일을 쓴다(같은 확인을 거친다)
  axioth store use native      이 프로젝트의 새 적재본을 디스크 저장소로 만든다. wasm이면 내장 저장소로
  axioth store rm              실행 파일을 지운다. 적재본은 지우지 않는다

  한 번만 쓰려면 axioth load --store native. 있는 적재본을 옮기려면 axioth infer --store native(DB를 다시 읽지 않는다).
  읽을 때는 그 적재본을 만든 저장소를 쓴다. 설치 말고는 네트워크를 쓰지 않고, 어떤 포트도 열지 않는다.`;

const mb = (n: number) => `${(n / 1e6).toFixed(1)}MB`;

export default async function store(argv: string[]) {
  const [command = 'status', ...rest] = argv;
  if (command === '--help' || command === '-h' || rest.includes('--help') || rest.includes('-h')) { console.log(HELP); return 0; }
  if (command === 'install') {
    const { values } = parseArgs({ args: rest, options: { file: { type: 'string' } } });
    const build = buildFor();
    if ((await engineState()).state === 'ok') { console.log(`이미 설치되어 있습니다: Oxigraph ${VERSION}`); return 0; }
    console.log(values.file ? `확인할 파일  ${resolve(values.file)}` : `받을 곳  ${build.url} (${mb(build.bytes)})`);
    const { path } = await installEngine({ build, ...(values.file ? { from: resolve(values.file) } : {}) });
    console.log(`확인함   sha256 ${build.sha256}`);
    console.log(`설치함   Oxigraph ${VERSION} (MIT 또는 Apache-2.0)  ${path}`);
    console.log('아직 아무 적재본도 바뀌지 않았습니다. 이 프로젝트의 새 적재본을 디스크 저장소로 만들려면 axioth store use native, 한 번만이면 axioth load --store native.');
    return 0;
  }
  if (command === 'rm' || command === 'remove') {
    parseArgs({ args: rest, options: {} });
    const gone = await removeEngine();
    console.log(gone.length ? `지웠습니다: ${gone.join(', ')}` : '설치된 것이 없습니다.');
    if (gone.length) console.log('디스크 저장소로 만든 적재본은 남아 있습니다. 읽으려면 다시 설치하세요.');
    return 0;
  }
  if (command === 'use') {
    if (rest.length !== 1 || !KINDS.includes(rest[0])) throw new Error('쓰는 법: axioth store use native | wasm');
    const { state } = rest[0] === 'native' ? await engineState() : { state: 'ok' };
    if (state !== 'ok') throw new Error('디스크 저장소가 설치되어 있지 않습니다. 먼저 axioth store install을 실행하세요.');
    const root = await projectRoot();
    await setStoreChoice(await storeDir(root), rest[0]);
    console.log(`이 프로젝트의 새 적재본은 ${rest[0] === 'native' ? '디스크 저장소' : '내장 저장소'}(${rest[0]})로 만듭니다: ${root}\n있는 적재본은 그대로입니다. 지금 쓰는 것을 옮기려면 axioth infer.`);
    return 0;
  }
  if (command === 'status') {
    parseArgs({ args: rest, options: {} });
    const { path, state } = await engineState();
    console.log(`디스크 저장소  ${{ ok: `설치됨 (Oxigraph ${VERSION}, sha256 확인함)`, missing: '설치되지 않음. axioth store install', changed: '실행 파일이 고정한 해시와 다릅니다. 실행하지 않습니다. axioth store install로 다시 설치하세요' }[state]}`);
    if (state !== 'missing') console.log(`실행 파일      ${path}`);
    const dir = await storeDir(await projectRoot());
    const all = await listLoads(dir);
    console.log(`새 적재본      ${await storeChoice(dir) ?? 'wasm'}${await storeChoice(dir) ? ' (axioth store use)' : ' (기본)'}`);
    console.log(`있는 적재본    ${all.length}개${all.length ? ` (native ${all.filter((m) => kindOf(m) === 'native').length}개)` : ''}`);
    return 0;
  }
  throw new Error(`store ${command}: 모르는 명령입니다. axioth store --help`);
}
