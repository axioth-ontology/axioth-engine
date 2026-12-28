// axioth load: R2RML 매핑을 내 PostgreSQL에 실행해 새 적재본을 만들고, 확인한 뒤, 지금 쓰는 적재본으로 올린다.
// 데이터베이스는 읽기만 한다. 만든 자료는 이 컴퓨터의 자료 폴더에만 둔다.
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { inferenceSettings } from '@axioth/core/inference';
import { resolveConnection } from '../db/connections.mjs';
import { TIMEOUTS } from '../db/session.mjs';
import { KEEP, storeDir } from '../loads.mjs';
import { projectRoot, modelFiles, readSettings, writeSettings } from '../project.mjs';
import { withReceived } from '../received.mjs';
import { materialize, prepareLoad } from '../r2rml/materialize.mjs';
import { screen } from '../screen.mjs';
import { compareWithProject, receive } from '../workspace/receive.mjs';

export const HELP = `axioth load [매핑.ttl …] [옵션]

  R2RML 매핑을 실행해 새 적재본을 만든다. 끝까지 만들어 확인한 뒤에만 지금 쓰는 적재본이 바뀐다.
  매핑 파일을 적지 않으면 프로젝트 폴더(Workspace에 연결한 폴더)에서 찾는다. 온톨로지 파일도 거기서 읽는다.
  폴더에 매핑이 없으면 연결한 프로젝트의 매핑과 모델을 받아 쓴다. 폴더에는 아무것도 쓰지 않는다. 받은 매핑의 SQL은
  내 데이터베이스에서 실행되므로, 고칠 수 있는 사람을 믿는 프로젝트에만 연결한다.

  --only <이름>        이 TriplesMap만 실행한다. 여러 번 쓸 수 있다
  --limit-rows <수>    논리 테이블마다 앞의 몇 행만 읽는다(표본 적재). 조인으로 잇는 관계에서는 자식과 부모 양쪽에 걸리므로
                       짝이 그 행들 밖에 있으면 이어지지 않는다
  --base <IRI>         상대 IRI 앞에 붙일 기준 IRI. 없으면 프로젝트 설정의 base
  --db <이름>          쓸 연결(axioth db add). 없으면 프로젝트 설정의 db, 그다음은 AXIOTH_PG_URL, 하나뿐인 저장 연결
  --env <dev|prod>     어느 연결에서 받을지(연결이 여럿일 때). Workspace 명령과 같다
  --save               --base와 --db를 프로젝트 설정(.axioth/project.json)에 적어 둔다
  --inference <프로필> 적재한 뒤 돌릴 추론: none | rdfs | rdfs-plus. 기본은 프로젝트 설정의 inference.profile, 없으면 rdfs-plus
  --allow-partial      추론이 상한에 걸려 일부만 되어도 지금 쓰는 적재본으로 올린다
  --keep <수>          지금 쓰는 것 말고 남겨 둘 지난 적재본의 수. 기본 ${KEEP} (프로젝트 설정의 keep)
  --store <저장소>     wasm(내장, 기본) | native(디스크 저장소. axioth store install로 설치한다). 없으면 axioth store use로 정한 것
  --timeout <초>       문장 하나의 시간 제한. 기본 ${TIMEOUTS.statement}

모든 사실은 그 적재본의 그래프 하나(urn:axioth:load:<id>:data)에 넣는다. 매핑의 그래프 맵은 쓰지 않고 그렇다고 알린다.
IRI가 될 수 없는 값 같은 자료 오류를 만나면 전체를 멈추고, 지금 쓰는 적재본은 그대로 둔다. 다만 유한하지 않은 수(NaN, Infinity)를
데이터타입이 담지 못하거나(xsd:decimal, xsd:integer) 날짜가 무한대(infinity)나 기원전이면 그 값만 빼고, 열과 건수를 경고로 알린다. xsd:double은 NaN, INF, -INF로 싣는다.
추론으로 얻은 사실은 따로 둔다(urn:axioth:load:<id>:derived). 원본은 바뀌지 않는다. 추론이 상한에 걸리면 적재본은 남지만
--allow-partial 없이는 지금 쓰는 것이 되지 않는다.`;

/** 명령에 적은 매핑의 이름: 모델 폴더 안이면 그 폴더 기준 상대 경로, 밖이면 파일 이름만(이 컴퓨터의 폴더 구조를 적지 않는다). */
function inProject(folder: string, file: string) {
  const path = relative(folder, file);
  return path.startsWith('..') || isAbsolute(path) ? basename(file) : path.split(sep).join('/');
}

export default async function load(argv: string[], job: Parameters<typeof materialize>[0]['job'] = null) {
  const console = job ? { log() {}, error() {} } : screen;
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    only: { type: 'string', multiple: true }, 'limit-rows': { type: 'string' }, base: { type: 'string' }, db: { type: 'string' }, save: { type: 'boolean' },
    keep: { type: 'string' }, timeout: { type: 'string' }, inference: { type: 'string' }, 'allow-partial': { type: 'boolean' }, store: { type: 'string' }, env: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return 0; }
  const number = (name: keyof typeof values, min: number, max: number) => {
    if (values[name] === undefined) return undefined;
    const n = Number(values[name]);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name}은 ${min}에서 ${max} 사이의 정수입니다.`);
    return n;
  };
  const limitRows = number('limit-rows', 1, 1e9), timeout = number('timeout', 1, 3600), keepOption = number('keep', 0, 1000);

  const root = await projectRoot();
  const settings = await readSettings(root);
  const base = values.base ?? settings.base;
  if (!base) throw new Error('기준 IRI가 없습니다. --base <IRI>를 주세요(예: https://example.org/data/). --save를 함께 주면 프로젝트 설정에 적어 둡니다.');
  if (!/^[A-Za-z][A-Za-z0-9+.\-]*:\S*$/.test(base)) throw new Error('기준 IRI는 절대 IRI여야 합니다(예: https://example.org/data/).');
  // 추론 설정은 접속하기 전에 읽어, 잘못 적은 것을 일찍 알린다.
  const inferring = inferenceSettings(settings.inference, values.inference);
  const keep = keepOption ?? (settings.keep !== undefined && Number.isInteger(settings.keep) && settings.keep >= 0 ? settings.keep : KEEP);

  // 매핑과 모델 파일: 적어 준 매핑이 먼저고, 없으면 프로젝트 폴더에서, 거기도 없으면 연결한 프로젝트에서 찾는다.
  const folder = resolve(root, settings.dir ?? '.');
  const inFolder = await modelFiles(folder).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
  const own = inFolder.some((f) => f.kind === 'mapping');
  let got = null;
  if (!positionals.length && !job) {
    if (own) await compareWithProject(root, inFolder, { env: values.env });
    else got = await receive(root, { env: values.env });
  }
  const found = positionals.length ? inFolder : withReceived(inFolder, got);
  const mappings = positionals.length
    ? await Promise.all(positionals.map(async (p) => ({ path: inProject(folder, resolve(p)), text: await readFile(resolve(p), 'utf8') })))
    : found.filter((f) => f.kind === 'mapping');
  if (!mappings.length) {
    throw new Error(got ? `이 폴더에도 프로젝트에도 매핑(R2RML)이 없습니다. 프로젝트에서 매핑을 만든 뒤 다시 실행하세요: ${got.url}/projects/${got.project}`
      : `매핑 파일(R2RML)을 찾지 못했습니다: ${folder}. 매핑 파일을 이 폴더에 두거나, \`axioth connect <프로젝트 주소>\`로 연결하면 프로젝트의 것을 받아 옵니다.`);
  }
  const prepared = prepareLoad({ found, mappings, base, limitRows, values });
  if (job && !values.db && !settings.db && !process.env.AXIOTH_PG_URL)
    throw Error('예약 실행은 사용할 연결을 지정해야 합니다.');
  const conn = await resolveConnection(values.db ?? settings.db);
  if (values.save) console.error(`설정을 적었습니다: ${await writeSettings(root, { base: values.base, db: values.db ?? (conn.name ?? undefined) })}`);
  const dir = await storeDir(root);
  return materialize({ prepared, conn, dir, inferring, values, timeout, keep, job, console });
}
