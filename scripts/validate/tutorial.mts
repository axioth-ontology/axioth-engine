// 따라 하기 문서(docs/tutorial.md)를 문서에 적힌 그대로 해 본다: 명령을 문서에서 뽑아 빈 HOME에서 차례로 실행하고, 적힌 출력과 견준다.
//   node scripts/validate/tutorial.mjs [--write] [문서.md]
//
//   ```sh     실행할 명령. 묶음 하나를 bash로 실행한다. cd는 다음 묶음으로 이어진다. 실패하면(종료 코드) 멈춘다
//   ```text   바로 앞 명령의 출력(표준 출력과 표준 오류). 없으면 종료 코드만 본다
//   묶음 앞의 표시(문서를 읽는 사람에게는 보이지 않는다):
//     <!-- check: keep-running -->     띄워 두는 명령. 적힌 출력이 나오면 넘어가고, 그 절(##)이 끝날 때 Ctrl+C로 끝낸다
//     <!-- check: page -->             (```text) 검사기가 페이지가 되어 짝짓는다. 떠 있는 명령이 그때 낸 출력과 견준다
//     <!-- check: skip <까닭> -->      실행하지 않는다. 건너뛴 것은 까닭과 함께 화면에 낸다
//   매번 달라지는 것만 가린다(MASKS). 그 밖에는 한 글자라도 다르면 실패한다.
//   --write는 달라진 출력을 문서에 써넣는다. 고친 뒤 눈으로 읽어 본다.
//
// 설치 줄도 그대로 돌리되, 저장소의 주소는 이 저장소의 지금 커밋으로 돌린다(git의 insteadOf). 커밋하지 않은 프로그램과 예제는 보지 않는다.
// Docker가 필요하다. 문서가 띄우는 샘플 DB가 이미 있으면 건드리지 않고 멈춘다.
import { STARTED_IN } from '../../packages/axioth/test/helpers/guard.mjs';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, pairWithLocal } from '../../packages/core/src/pairing.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPOSITORY = 'https://github.com/axioth-ontology/axioth-engine.git';
const PROJECT = 'axioth-tutorial'; // examples/company/compose.yaml의 name
/** 문서에 적는 홈 폴더. */
const HOME_IN_DOC = '/home/me';

/** 매번 달라지는 것. 문서와 실제 출력에 똑같이 쓴다. */
const MASKS: [RegExp, string][] = [
  [/\bL-\d{8}-\d{9}-[0-9a-f]{4}\b/g, '<적재본>'],
  [/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '<시각>'],
  [/\b(axioth \d+\.\d+\.\d+\+)[0-9a-f]{12}\b/g, '$1<커밋>'],
  [/("version":"\d+\.\d+\.\d+\+)[0-9a-f]{12}"/g, '$1<커밋>"'],
  [/\b(PostgreSQL \d+)\.\d+\b/g, '$1.<판>'],
  [/\bUp (\d+ seconds?|Less than a second|About a minute)(?= \(healthy\))/g, 'Up <초>'],
  [/( https:\/\/\S+ )\d+ms$/gm, '$1<걸린 시간>'], // 요청 기록의 끝
  [/( {2}코드 {3})[0-9A-Z]{5}-[0-9A-Z]{5}$/gm, '$1<코드>'],
];
export const masked = (text: string) => MASKS.reduce((t, [pattern, to]) => t.replace(pattern, to), text).replace(/[ \t]+$/gm, '').trim();

/** 문서를 실행할 차례로 읽는다. 뜻을 모르는 묶음이나 표시가 있으면 던진다(조용히 건너뛰지 않는다). */
type Block = {line: number, section: string, body: string};
type Step = Block & {kind: string, why?: string, output: Block | null};
type Server = {child: ChildProcess, log: string, section: string, gone: Promise<number | NodeJS.Signals | null>};
export function readSteps(text: string) {
  const steps: Step[] = [], lines = text.split('\n');
  let mark = null, section = '', last: Step | null = null;
  for (let i = 0; i < lines.length; i++) {
    const at = i + 1, comment = /^<!-- check: (\S+)\s*(.*?) -->$/.exec(lines[i]);
    if (/^## /.test(lines[i])) { section = lines[i].slice(3); last = null; }
    if (comment) {
      if (mark) throw new Error(`${mark.line}번째 줄: 표시 뒤에 묶음이 없습니다`);
      mark = { kind: comment[1], why: comment[2], line: at };
      if (!['keep-running', 'page', 'skip'].includes(mark.kind)) throw new Error(`${at}번째 줄: 모르는 표시입니다: ${mark.kind}`);
      if (mark.kind === 'skip' && !mark.why) throw new Error(`${at}번째 줄: 건너뛰는 까닭을 적으세요`);
      continue;
    }
    if (!/^\s*(```|~~~)/.test(lines[i])) continue;
    const lang = /^```(\w*)$/.exec(lines[i])?.[1];
    const end = lines.indexOf('```', i + 1);
    if (lang === undefined || end < 0) throw new Error(`${at}번째 줄: 묶음을 읽지 못했습니다`);
    const body = lines.slice(i + 1, end).join('\n'), block = { line: at, section, body };
    if (lang === 'sh' && mark?.kind !== 'page') steps.push(last = { ...block, kind: mark?.kind ?? 'run', why: mark?.why, output: null });
    else if (lang === 'text' && mark?.kind === 'page') { steps.push({ ...block, body: '', kind: 'page', output: block }); last = null; }
    else if (lang === 'text' && !mark && last && !last.output) last.output = block;
    else throw new Error(`${at}번째 줄: 무엇을 할지 모르는 묶음입니다. 명령은 sh, 그 바로 뒤의 출력은 text입니다`);
    mark = null;
    i = end;
  }
  if (mark) throw new Error(`${mark.line}번째 줄: 표시 뒤에 묶음이 없습니다`);
  if (!steps.some((s) => s.kind === 'run')) throw new Error('실행할 명령이 하나도 없습니다');
  return steps;
}

/** 적힌 출력과 실제 출력의 다른 줄. 같으면 null. */
export function difference(written: string, actual: string) {
  const [want, got] = [written, actual].map((t) => masked(t).split('\n'));
  if (want.join('\n') === got.join('\n')) return null;
  const at = want.findIndex((l, i) => l !== got[i]), i = at < 0 ? want.length : at;
  return `  문서: ${want[i] ?? '(여기서 끝난다)'}\n  실제: ${got[i] ?? '(여기서 끝난다)'}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function check(file: string, write: boolean) {
  const steps = readSteps(readFileSync(file, 'utf8'));
  // README의 설치 줄은 문서의 첫 명령과 같아야 한다. 그래서 README의 설치도 여기서 확인된다.
  for (const name of ['README.md', 'README.ko.md']) {
    const readme = readFileSync(path.join(ROOT, name), 'utf8');
    if (!readme.includes('```sh\n' + steps[0].body + '\n```')) throw new Error(`${name}의 설치 줄이 문서의 첫 명령과 다릅니다`);
  }
  const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });
  const there = docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${PROJECT}`);
  if (there.status !== 0) throw new Error(`Docker를 쓸 수 없습니다: ${there.error?.message ?? there.stderr}`);
  if (there.stdout.trim()) throw new Error(`샘플 DB(${PROJECT})가 이미 있습니다. 쓰던 것이 아니면 docker compose -p ${PROJECT} down -v로 지운 뒤 다시 실행하세요`);

  const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'axioth-tutorial-'))), home = path.join(work, 'home');
  mkdirSync(path.join(home, 'npm', 'bin'), { recursive: true });
  writeFileSync(path.join(home, '.gitconfig'), `[url ${JSON.stringify('file://' + ROOT)}]\n\tinsteadOf = ${REPOSITORY}\n[safe]\n\tdirectory = *\n`);
  // 빈 환경: PATH와 Docker를 찾는 데 필요한 것뿐이다. npm install -g는 이 HOME 안에 놓는다.
  const env = { HOME: home, npm_config_prefix: path.join(home, 'npm'), LANG: 'C.UTF-8', PATH: `${path.join(home, 'npm', 'bin')}:${process.env.PATH}`, ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) };
  const tidy = (text: string) => text.replaceAll(home, HOME_IN_DOC);
  const fixes: (Block & {text: string})[] = [];
  let cwd = home, server: Server | null = null, failed = 0;

  const compare = (step: Step, actual: string) => {
    const diff = step.output && difference(step.output.body, actual);
    if (!diff || !step.output) return true;
    if (write) { fixes.push({ ...step.output, text: actual.trimEnd() }); return true; }
    failed++;
    console.error(`다름 ${path.basename(file)}:${step.output.line} 적힌 출력과 다릅니다\n${diff}\n--- 실제 출력 전체\n${actual.trimEnd()}\n---`);
    return false;
  };
  const stop = async () => {
    if (!server) return;
    const { child, gone } = server;
    server = null;
    if (child.pid && child.exitCode === null) process.kill(-child.pid, 'SIGINT');
    const code = await Promise.race([gone, sleep(10_000).then(() => 'late')]);
    if (child.pid && code === 'late') process.kill(-child.pid, 'SIGKILL');
    if (code !== 0) throw new Error(`띄워 둔 명령이 Ctrl+C 뒤에 바르게 끝나지 않았습니다: ${code}`);
  };
  /** 떠 있는 명령이 from부터 낸 글이 적힌 것과 같아질 때까지 기다린다. */
  const settle = async (step: Step, from: number, start?: string) => {
    if (!server || !step.output) throw new Error("출력을 확인할 명령이 없습니다");
    const {log} = server;
    const read = () => { const t = tidy(readFileSync(log, 'utf8')).slice(from), i = start ? t.indexOf(start) : 0; return i < 0 ? '' : t.slice(i); };
    // 써넣을 때는 견줄 것이 없으므로, 글이 나온 뒤 1초 동안 그대로이면 다 나온 것으로 본다.
    let seen = '', since = Date.now();
    for (const end = Date.now() + 20_000; Date.now() < end && server.child.exitCode === null; await sleep(50)) {
      const now = read();
      if (now !== seen) [seen, since] = [now, Date.now()];
      if (!difference(step.output.body, now) && now || (write && now && Date.now() - since > 1000)) break;
    }
    return read();
  };

  try {
    for (const [i, step] of steps.entries()) {
      if (server && server.section !== step.section) await stop();
      const name = `${path.basename(file)}:${step.line} ${step.body.split('\n')[0].slice(0, 70) || '페이지의 연결 요청'}`;
      if (step.kind === 'skip') { console.log(`건너뜀 ${name} (${step.why})`); continue; }
      const began = performance.now();
      let same;
      if (step.kind === 'keep-running') {
        if (!step.output) throw new Error(`${step.line}번째 줄: 띄워 두는 명령에는 출력을 적으세요`);
        const log = path.join(work, `${i}.log`), fd = openSync(log, 'w');
        const child = spawn('bash', ['-c', step.body], { cwd, env, stdio: ['ignore', fd, fd], detached: true });
        closeSync(fd);
        server = { child, log, section: step.section, gone: new Promise((r) => child.once('exit', (code, signal) => r(signal ?? code))) };
        same = compare(step, await settle(step, 0));
      } else if (step.kind === 'page') {
        if (!server) throw new Error(`${step.line}번째 줄: 떠 있는 명령이 없습니다`);
        const {log} = server;
        const from = tidy(readFileSync(log, 'utf8')).length, origin = 'https://workspace.axioth.com';
        await pairWithLocal({ port: DEFAULT_PORT, origin, scopes: ['graph:read', 'db:schema'],
          fetch: (address, init = {}) => fetch(address, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers ?? {})), origin } }),
          readCode: async () => {
            for (const end = Date.now() + 10_000; Date.now() < end; await sleep(50)) { const m = / {2}코드 {3}(\S+)\n/.exec(readFileSync(log, 'utf8').slice(from)); if (m) return m[1]; }
            throw new Error('터미널에 코드가 뜨지 않았습니다');
          } });
        same = compare(step, await settle(step, from, '연결 요청: '));
      } else {
        const log = path.join(work, `${i}.log`), fd = openSync(log, 'w'), where = path.join(work, 'cwd');
        const r = spawnSync('bash', ['-eo', 'pipefail', '-c', `trap 'pwd > "${where}"' EXIT\n${step.body}`], { cwd, env, stdio: ['ignore', fd, fd], timeout: 240_000 });
        closeSync(fd);
        const actual = tidy(readFileSync(log, 'utf8'));
        if (r.status !== 0) throw new Error(`${name}\n명령이 실패했습니다(${r.error?.message ?? r.signal ?? r.status}):\n${actual}`);
        cwd = readFileSync(where, 'utf8').trim();
        same = compare(step, actual);
      }
      if (same) console.log(`맞음 ${name} (${((performance.now() - began) / 1000).toFixed(1)}초)`);
    }
    await stop();
  } finally {
    if (server?.child.pid && server.child.exitCode === null) process.kill(-server.child.pid, 'SIGKILL');
    docker('compose', '-p', PROJECT, 'down', '-v');
    rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
  if (fixes.length) {
    const lines = readFileSync(file, 'utf8').split('\n');
    for (const f of fixes.reverse()) lines.splice(f.line, f.body === '' ? 0 : f.body.split('\n').length, ...f.text.split('\n'));
    writeFileSync(file, lines.join('\n'));
    console.log(`출력 ${fixes.length}곳을 문서에 써넣었습니다: ${file}`);
  }
  if (failed) throw new Error(`문서의 출력 ${failed}곳이 실제와 다릅니다`);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const began = performance.now(), args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  try {
    await check(file ? path.resolve(STARTED_IN, file) : path.join(ROOT, 'docs/tutorial.md'), args.includes('--write'));
    console.log(`문서대로 끝까지 됩니다. (${Math.round((performance.now() - began) / 1000)}초)`);
  } catch (e) { console.error(`실패 ${e instanceof Error ? e.message : String(e)}`); process.exitCode = 1; }
}
