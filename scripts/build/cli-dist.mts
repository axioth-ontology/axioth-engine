// axioth CLI의 배포물을 만든다: 의존성까지 묶은 JS, WASM, 라이선스 고지를 담은 tar.gz 하나.
//   node scripts/build/cli-dist.mjs [--out dist/cli]      (pnpm run build:cli)
//
// 내는 것 (docs/cli-distribution.md가 이 이름들을 계약으로 적는다)
//   axioth-cli.tar.gz          맨 위 폴더는 axioth/ 하나. 풀어서 node axioth/bin/axioth.mjs 로 실행한다
//   axioth-cli.tar.gz.sha256   sha256sum -c 가 읽는 꼴
//   axioth-cli.json            { version, commit, file, sha256, bytes, node }
//
// 같은 소스(같은 커밋, 같은 lockfile)면 같은 바이트가 나온다: 파일 순서, 시각, 소유자를 고정한 tar를 직접 쓰고, 압축은 JS로 한다
// (Node에 든 zlib는 판과 CPU에 따라 바이트가 달라질 수 있다). 묶는 도구 esbuild와 압축 fflate의 판은 lockfile이 고정한다.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { gzipSync } from 'fflate';
import { repoCommit } from '../../packages/axioth/src/build-info.mjs';
import { PUBLISHED, licenseOf, satisfies } from '../validate/licenses.mjs';

const ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const CLI = path.join(ROOT, 'packages/axioth');
const CORE = path.join(ROOT, 'packages/core');
const NOTICES = path.join(ROOT, 'scripts/build/notices');
export const NAME = 'axioth-cli.tar.gz';
type Manifest = {name: string, version: string, license?: string, description: string, bin: Record<string, string>, engines: {node: string}};
const readJson = (file: string): Manifest => JSON.parse(readFileSync(file, 'utf8'));
const lf = (text: string) => text.replace(/\r\n/g, '\n');

// 묶은 파일마다 앞에 붙인다: ESM으로 묶은 CommonJS 의존성(pg, oxigraph)이 Node의 모듈과 자기 폴더의 WASM을 찾는 길.
const BANNER = "import { createRequire as __axiothRequire } from 'node:module'; import { dirname as __axiothDirname } from 'node:path'; import { fileURLToPath as __axiothPath } from 'node:url';\n"
  + 'const require = __axiothRequire(import.meta.url), __filename = __axiothPath(import.meta.url), __dirname = __axiothDirname(__filename);';

/**
 * 필요할 때 부르는 패키지(await import('n3'))가 Node에서와 같은 이름을 내게 한다. esbuild는 CommonJS 패키지를 이렇게 부르면 default만 내서,
 * { Parser }를 꺼내 쓰는 코드가 묶은 뒤에만 깨진다(SHACL 검사와 RDF/XML 읽기). 이름은 Node가 그 패키지에서 실제로 보는 것이다.
 */
const lazyPackages: Plugin = {
  name: 'lazy-packages',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (a) => {
      if (a.kind !== 'dynamic-import' || isBuiltin(a.path) || a.pluginData === 'inner') return undefined;
      return { path: a.path + '.mjs', namespace: 'lazy', pluginData: { spec: a.path, dir: a.resolveDir } };
    });
    b.onLoad({ filter: /.*/, namespace: 'lazy' }, async ({ pluginData }) => {
      const { spec, dir }: { spec: string, dir: string } = pluginData;
      const real = await b.resolve(spec, { resolveDir: dir, kind: 'import-statement', pluginData: 'inner' });
      if (real.errors.length) return { errors: real.errors };
      const names = Object.keys(await import(pathToFileURL(real.path).href)).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n) && n !== 'default').sort();
      const from = JSON.stringify(spec);
      return { resolveDir: dir, loader: 'js', contents: `import __lazyMain, * as __lazyAll from ${from};\nexport default __lazyMain;\n${names.map((n) => `export const ${n} = __lazyAll[${JSON.stringify(n)}];`).join('\n')}\n` };
    });
  },
};

/** 파일이 든 패키지의 폴더: 위로 올라가며 이름이 있는 package.json을 찾는다. */
function packageOf(file: string) {
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const at = path.join(dir, 'package.json');
    if (existsSync(at) && readJson(at).name) {
      // Some packages repeat name and version in dist/commonjs without the license.
      const root = path.resolve(dir, "../..");
      const manifest = path.join(root, "package.json");
      if (path.basename(path.dirname(dir)) === "dist" && existsSync(manifest) && readJson(manifest).name === readJson(at).name) return root;
      return dir;
    }
  }
  throw new Error(`어느 패키지의 파일인지 모릅니다: ${file}`);
}

/** 패키지 하나의 고지: 라이선스 파일, 없으면 README의 라이선스 절, 그것도 없으면 scripts/build/notices/<이름>.txt. */
function noticeOf(dir: string, name: string) {
  const files = readdirSync(dir).sort();
  const own = files.filter((f) => /^(licen[sc]e|copying|notice)/i.test(f));
  if (own.length) return own.map((f) => lf(readFileSync(path.join(dir, f), 'utf8')).trim()).join('\n\n');
  const readme = files.find((f) => /^readme/i.test(f));
  const section = readme && /^#+\s*licen[sc]e\s*\n([\s\S]*)/im.exec(lf(readFileSync(path.join(dir, readme), 'utf8')))?.[1];
  if (section && /Permission is hereby granted/.test(section)) return section.trim();
  const extra = path.join(NOTICES, name.replace('/', '__') + '.txt');
  return existsSync(extra) ? lf(readFileSync(extra, 'utf8')).trim() : '';
}

/** 묶음에 실제로 든 패키지들의 고지. 허용 목록 밖의 라이선스가 들었으면 만들지 않는다. */
function notices(inputs: string[]) {
  const dirs = new Set(inputs.map((f) => packageOf(realpathSync(path.join(ROOT, f)))));
  dirs.delete(CLI); dirs.delete(CORE);
  const list = [...dirs].map((dir) => { const p = readJson(path.join(dir, 'package.json')); return { dir, name: p.name, version: p.version, license: licenseOf(p) }; })
    .sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1));
  const bad = list.filter((p) => !satisfies(p.license, PUBLISHED));
  if (bad.length) throw new Error(`배포물에 넣을 수 없는 라이선스: ${bad.map((p) => `${p.name} (${p.license})`).join(', ')}`);
  const line = '='.repeat(78);
  const wasm = lf(readFileSync(path.join(NOTICES, 'oxigraph-wasm.txt'), 'utf8')).trim();
  const oxigraph = list.find((p) => p.name === 'oxigraph');
  // WASM 안의 Rust 크레이트 고지는 판마다 모아 둔 것이다. oxigraph를 올리면 고지도 다시 모아야 한다.
  if (!oxigraph || !wasm.includes(`npm package ${oxigraph.version}`)) throw new Error(`scripts/build/notices/oxigraph-wasm.txt가 지금의 oxigraph(${oxigraph?.version})의 것이 아닙니다.`);
  const missing = list.filter((p) => p.name !== 'oxigraph' && !noticeOf(p.dir, p.name));
  if (missing.length) throw new Error(`라이선스 글이 없는 패키지가 있습니다. 원본 저장소의 글을 scripts/build/notices/<이름>.txt(/는 __)에 두세요: ${missing.map((p) => `${p.name} (${p.license})`).join(', ')}`);
  const blocks = list.map((p) => `${line}\n${p.name} ${p.version} (${p.license})\n${line}\n\n${p.name === 'oxigraph' ? wasm : noticeOf(p.dir, p.name)}\n`);
  return { list, text: `axioth is licensed under the MIT License (see LICENSE). It bundles the packages below.\n\n${list.map((p) => `  ${p.name} ${p.version}  ${p.license}`).join('\n')}\n\n${blocks.join('\n')}` };
}

/** ustar 한 벌. 시각, 소유자, 순서를 고정한다. @param {{ name: string, data: Uint8Array, mode?: number }[]} files */
export function tar(files: {name: string, data: Uint8Array, mode?: number}[]) {
  const MTIME = 499162500; // npm이 꾸러미에 쓰는 고정 시각(1985-10-26)과 같다.
  const parts = [];
  for (const f of [...files].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (Buffer.byteLength(f.name) > 99) throw new Error(`이름이 너무 깁니다: ${f.name}`);
    const h = Buffer.alloc(512);
    const octal = (value: number, at: number, size: number) => h.write(value.toString(8).padStart(size - 1, '0') + '\0', at, 'latin1');
    h.write(f.name, 0);
    octal(f.mode ?? 0o644, 100, 8); octal(0, 108, 8); octal(0, 116, 8); octal(f.data.length, 124, 12); octal(MTIME, 136, 12);
    h.write('        ', 148); h.write('0', 156); h.write('ustar\x0000', 257, 'latin1');
    h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
    parts.push(h, f.data, Buffer.alloc((512 - (f.data.length % 512)) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

/** @param {{ out: string }} options @returns {Promise<{ version: string, commit: string, file: string, sha256: string, bytes: number, node: string }>} */
export async function dist({ out, npm }: {out: string, npm?: boolean}) {
  const pkg = readJson(path.join(CLI, 'package.json'));
  const commit = await repoCommit();
  if (!commit) throw new Error('커밋을 알 수 없습니다. git 저장소에서 만드세요.');
  const work = mkdtempSync(path.join(tmpdir(), 'axioth-dist-'));
  try {
    const result = await build({
      absWorkingDir: ROOT, outdir: work, metafile: true, bundle: true, splitting: true, format: 'esm', platform: 'node', target: 'node22', charset: 'utf8',
      // 워커와 자식 프로세스가 이름으로 부르는 파일(graph-worker, run-questions, native-worker)은 부르는 코드와 같은 lib/에 그 이름으로 있어야 한다.
      entryPoints: {
        'bin/axioth': 'packages/axioth/bin/axioth.mjs', 'lib/index': 'packages/axioth/src/index.mjs',
        'lib/graph-worker': 'packages/axioth/src/serve/graph-worker.mjs', 'lib/run-questions': 'packages/axioth/src/mcp/run-questions.mjs',
        'lib/native-worker': 'packages/axioth/src/store/native-worker.mjs',
      },
      chunkNames: 'lib/[name]-[hash]', outExtension: { '.js': '.mjs' }, banner: { js: BANNER },
      define: { __AXIOTH_VERSION__: JSON.stringify(pkg.version), __AXIOTH_COMMIT__: JSON.stringify(commit) },
      external: ['pg-native'], plugins: [lazyPackages], logLevel: 'warning', legalComments: 'none',
    });
    const inputs = Object.entries(result.metafile.outputs).flatMap(([, o]) => Object.entries(o.inputs).filter(([, i]) => i.bytesInOutput > 0).map(([f]) => f)).filter((f) => existsSync(path.join(ROOT, f)));
    const legal = notices([...new Set(inputs)]);
    const lib = path.join(work, 'lib');
    cpSync(path.join(realpathSync(path.join(CLI, 'node_modules/oxigraph')), 'node_bg.wasm'), path.join(lib, 'node_bg.wasm'));
    cpSync(path.join(CLI, 'node_modules/libpg-query/wasm/libpg-query.wasm'), path.join(lib, 'libpg-query.wasm'));
    for (const f of ['board-tokens.css', 'board.css', 'board-client.js']) cpSync(path.join(CORE, 'src/cq', f), path.join(lib, f));
    // package.json이 있어서 npm install -g <이 파일>로도 놓을 수 있다. 의존성은 이미 들어 있으므로 적지 않는다.
    writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, private: true, description: pkg.description, type: 'module', bin: pkg.bin, exports: { '.': './lib/index.mjs', './package.json': './package.json' }, engines: pkg.engines, license: pkg.license }, null, 2) + '\n');
    writeFileSync(path.join(work, 'LICENSE'), lf(readFileSync(path.join(CLI, 'LICENSE'), 'utf8')));
    writeFileSync(path.join(work, 'THIRD-PARTY-NOTICES.txt'), legal.text);

    const files = readdirSync(work, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
      const full = path.join(e.parentPath, e.name), name = path.relative(work, full).split(path.sep).join('/');
      return { name: 'axioth/' + name, data: readFileSync(full), mode: name === 'bin/axioth.mjs' ? 0o755 : 0o644 };
    });
    const gz = gzipSync(tar(files), { level: 9, mtime: 0 });
    const sha256 = createHash('sha256').update(gz).digest('hex');
    const about = { version: `${pkg.version}+${commit}`, commit, file: NAME, sha256, bytes: gz.length, node: pkg.engines.node };
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, NAME), gz);
    writeFileSync(path.join(out, NAME + '.sha256'), `${sha256}  ${NAME}\n`);
    writeFileSync(path.join(out, 'axioth-cli.json'), JSON.stringify(about, null, 2) + '\n');
    if (npm) {
      const stage = mkdtempSync(path.join(out, 'npm-'));
      try {
        for (const file of ['lib', 'bin', 'LICENSE', 'THIRD-PARTY-NOTICES.txt'])
          cpSync(path.join(work, file), path.join(stage, file), { recursive: true });
        mkdirSync(path.join(stage, 'docker'));
        for (const file of ['compose.yaml', 'Dockerfile', '.dockerignore'])
          cpSync(path.join(ROOT, 'docker', file), path.join(stage, 'docker', file));
        writeFileSync(path.join(stage, 'docker', NAME), gz);
        const manifest = readJson(path.join(work, 'package.json'));
        writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
          ...manifest, name: 'axioth-engine', private: false,
          repository: 'https://github.com/axioth-ontology/axioth-engine.git',
          files: ['bin', 'lib', 'docker', 'THIRD-PARTY-NOTICES.txt'],
        }, null, 2));
        const { execFileSync } = await import('node:child_process');
        execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', '..'], { cwd: stage, stdio: 'inherit', shell: process.platform === 'win32' });
      } finally { rmSync(stage, { recursive: true, force: true }); }
    }
    return { ...about, files: files.length, unpacked: files.reduce((n, f) => n + f.data.length, 0), packages: legal.list.length };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const i = process.argv.indexOf('--out');
  const out = path.resolve(i > 0 ? process.argv[i + 1] : path.join(ROOT, 'dist/cli'));
  const r = await dist({ out, npm: process.argv.includes('--npm') });
  const mb = (n: number) => (n / 1e6).toFixed(2) + ' MB';
  console.log(`${path.join(out, r.file)}\n  axioth ${r.version}\n  sha256 ${r.sha256}\n  ${mb(r.bytes)} (풀면 ${mb(r.unpacked)}, 파일 ${r.files}개, 묶은 패키지 ${r.packages}개)`);
}
