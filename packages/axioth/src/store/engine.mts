// 디스크 저장소가 쓰는 네이티브 Oxigraph의 실행 파일: 어느 판을, 어디서 받아, 어디에 두는가.
//   사용자가 `axioth store install`을 실행했을 때만 받는다. 이 저장소의 배포물에는 들어 있지 않다.
//   판과 플랫폼별 SHA-256은 여기에 고정한다. 받은 것이 다르면 버리고, 있던 것은 그대로 둔다.
//   판은 내장 저장소(npm의 oxigraph)와 같게 한다: 두 저장소의 문법과 계산이 같아야 답이 같다(test/native-store.test.mjs가 확인한다).
// 해시는 공식 GitHub Release v0.5.13의 파일을 받아 셈한 값과 GitHub가 적어 둔 digest를 견준 것이다(2026-12-24).
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from '../config.mjs';

export const VERSION = '0.5.13';
const RELEASE = `https://github.com/oxigraph/oxigraph/releases/download/v${VERSION}/`;
/** type `${process.platform}-${process.arch}` */
export const BUILDS: Record<string, { file: string; sha256: string; bytes: number }> = {
  'linux-x64': { file: `oxigraph_v${VERSION}_x86_64_linux_gnu`, sha256: '05f54af6d7ebd73888a600bcf25017ef304c51726428f6dae10d32e9185618be', bytes: 22221832 },
  'linux-arm64': { file: `oxigraph_v${VERSION}_aarch64_linux_gnu`, sha256: '9d3f6ee2e78a3914d563c6109041eab7ecbc6e1aec5b8db285479f7f312ef55d', bytes: 19951808 },
  'darwin-x64': { file: `oxigraph_v${VERSION}_x86_64_apple`, sha256: '4389a9f2b15d76403aa3772773a735435c93afc545e23fa814b4b1b11a9f8da6', bytes: 18598432 },
  'darwin-arm64': { file: `oxigraph_v${VERSION}_aarch64_apple`, sha256: '531e7052df7a7a1a7b06be6329f1db1fa5d1e0401377e28ccd8d9d580ea6299b', bytes: 16587136 },
  'win32-x64': { file: `oxigraph_v${VERSION}_x86_64_windows_msvc.exe`, sha256: 'ca5c37e7e3c320becb2b25292c51975d6c07d4f04ea18e47bd4f316e6972684c', bytes: 13740544 },
  'win32-arm64': { file: `oxigraph_v${VERSION}_aarch64_windows_msvc.exe`, sha256: 'e9b585b73487c8d6003b62d029fa5d3fb61434e93315e3c0bde588a6ec8504ae', bytes: 12966400 },
};

function hasGlibc(report: object) {
  return 'header' in report && report.header && typeof report.header === 'object' && 'glibcVersionRuntime' in report.header && report.header.glibcVersionRuntime;
}

/** 이 컴퓨터에 맞는 파일. 없으면 까닭을 던진다. */
export function buildFor(key = `${process.platform}-${process.arch}`) {
  const build = BUILDS[key];
  if (!build) throw new Error(`이 컴퓨터(${key})에 맞는 Oxigraph 실행 파일이 없습니다. 내장 저장소는 그대로 쓸 수 있습니다.`);
  // 공식 Linux 파일은 glibc용이다(Alpine 같은 musl에서는 뜨지 않는다).
  if (process.platform === 'linux' && key.startsWith('linux-') && !hasGlibc(process.report.getReport())) throw new Error('Oxigraph의 공식 실행 파일은 glibc를 쓰는 Linux용입니다. 이 컴퓨터(musl)에서는 내장 저장소만 쓸 수 있습니다.');
  return { ...build, url: RELEASE + build.file };
}

const folder = () => join(configDir(), 'store');
export const enginePath = () => join(folder(), `oxigraph-${VERSION}${process.platform === 'win32' ? '.exe' : ''}`);

async function sha256Of(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest('hex');
}

/** 설치된 상태. 파일이 고정한 해시와 같은지까지 본다. */
export async function engineState(): Promise<{ path: string; state: 'missing' | 'ok' | 'changed' }> {
  const path = enginePath();
  if (!(await stat(path).then((s) => s.isFile(), () => false))) return { path, state: 'missing' };
  return { path, state: await sha256Of(path) === buildFor().sha256 ? 'ok' : 'changed' };
}

/** 실행할 파일의 경로. 없거나 바뀌었으면 실행하지 않고, 무엇을 하면 되는지 말한다. */
export async function requireEngine() {
  const { path, state } = await engineState();
  if (state === 'missing') throw new Error('디스크 저장소가 설치되어 있지 않습니다. axioth store install로 설치하세요(Oxigraph의 공식 배포 파일을 받습니다).');
  if (state === 'changed') throw new Error('디스크 저장소의 실행 파일이 고정한 해시와 달라 실행하지 않았습니다. axioth store install로 다시 설치하세요.');
  return path;
}

/** 받는 동안 이만큼 아무것도 오지 않으면 끊긴 것으로 본다(ms). */
const STALLED = 60_000;

/** 공식 릴리스에서 흘려 받는다. */
async function* download(url: string, stalled: number) {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const wait = () => { clearTimeout(timer); timer = setTimeout(() => abort.abort(), stalled); };
  try {
    wait();
    const response = await fetch(url, { signal: abort.signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    for await (const chunk of response.body) { wait(); yield chunk; }
  } catch (e) {
    throw new Error(`내려받지 못했습니다(${abort.signal.aborted ? '응답이 끊겼습니다' : e instanceof Error ? (e.cause && typeof e.cause === 'object' && 'code' in e.cause ? e.cause.code : undefined) ?? e.message : String(e)}): ${url}\n아무것도 바꾸지 않았습니다. 이 컴퓨터에서 받을 수 없으면 다른 곳에서 받은 파일을 axioth store install --file <파일>로 주세요.`);
  } finally { clearTimeout(timer); }
}

/**
 * 실행 파일을 놓는다. 옆에 다 쓰고 해시를 확인한 뒤에야 제자리로 옮긴다: 어디서 멈추든 있던 것은 그대로다.
 * from: 이미 받아 둔 파일. build와 stalled는 시험용
 */
export async function installEngine({ from, build = buildFor(), stalled = STALLED }: { from?: string; build?: { url: string; sha256: string; bytes: number }; stalled?: number } = {}) {
  const dir = folder(), path = enginePath();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // 받다 만 것은 이 프로세스의 것만 지운다. 남의 것은 그 프로세스가 죽었을 때만.
  for (const name of await readdir(dir)) { const pid = Number(/^\.part-(\d+)$/.exec(name)?.[1]); if (pid && !alive(pid)) await rm(join(dir, name), { force: true }); }
  const part = join(dir, `.part-${process.pid}`);
  try {
    const hash = createHash('sha256');
    const out = await open(part, 'w', 0o600);
    let bytes = 0;
    try {
      for await (const chunk of from ? createReadStream(from) : download(build.url, stalled)) {
        bytes += chunk.length;
        if (bytes > build.bytes) break;
        hash.update(chunk);
        await out.writeFile(chunk);
      }
      await out.sync();
    } finally { await out.close(); }
    const got = hash.digest('hex');
    if (bytes !== build.bytes || got !== build.sha256) throw new Error(`받은 파일이 고정한 것과 다릅니다. 버렸고, 아무것도 바꾸지 않았습니다.\n  기대한 것 sha256 ${build.sha256} (${build.bytes}바이트)\n  받은 것   ${bytes > build.bytes ? '더 큰 파일' : `sha256 ${got} (${bytes}바이트)`}`);
    await chmod(part, 0o700);
    await rename(part, path);
    return { path, bytes };
  } finally { await rm(part, { force: true }); }
}

/** 실행 파일을 지운다(다른 판의 것도). 적재본은 건드리지 않는다. @returns 지운 파일들 */
export async function removeEngine() {
  const names = (await readdir(folder()).catch(() => [])).filter((n) => /^oxigraph-[\d.]+(\.exe)?$/.test(n));
  for (const n of names) await rm(join(folder(), n), { force: true });
  return names.map((n) => join(folder(), n));
}

export const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return e instanceof Error && 'code' in e && e.code === 'EPERM'; } };
