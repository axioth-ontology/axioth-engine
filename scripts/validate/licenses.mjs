// 의존성 라이선스 점검. 설치된 node_modules에서 실제로 배포되는 의존성(dependencies와 그것이 끌고 오는 것)의
// package.json을 읽어, 허용 목록에 없는 라이선스가 있으면 종료 코드 1로 끝난다. CI에서 돌린다.
//
//   node scripts/validate/licenses.mjs            요약
//   node scripts/validate/licenses.mjs --list     패키지마다 한 줄
//   node scripts/validate/licenses.mjs --json     기계가 읽는 결과
//
// 기준은 둘이다.
//   공개 패키지(packages/* : @axioth/core, axioth)  사용자 컴퓨터에 설치되고 기업 도입 심사를 거친다. 허용 범위가 좁다.
//   사이트(저장소 루트)                              우리가 운영하는 서버에서만 돈다. 조금 넓게 받고, 예외는 이유와 함께 적는다.
// devDependencies는 배포물에 들어가지 않으므로 보지 않는다. 이 컴퓨터에 설치된 것만 본다
// (다른 운영체제용 선택 의존성은 설치되지 않으므로 보이지 않는다).
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** 공개 패키지가 의존해도 되는 라이선스: 조건이 고지뿐인 것. */
export const PUBLISHED = ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'BlueOak-1.0.0'];
/** 사이트는 여기에 더해, 조건이 없거나(퍼블릭 도메인 계열) 파일 단위로만 조건이 붙는 것을 받는다. */
export const SITE = [...PUBLISHED, 'Unlicense', 'CC0-1.0', 'CC-BY-4.0', 'MPL-2.0', 'Python-2.0'];

/**
 * 허용 목록 밖이지만 확인하고 받아들인 것. 라이선스 표기가 여기 적은 것과 달라지면 다시 걸린다.
 * @type {Record<string, { license: string, scope: string, reason: string }>}
 */
export const EXCEPTIONS = {
  // 사이트의 그래프 배치에 쓴다. EPL-2.0은 파일 단위 조건이라 고치지 않고 가져다 쓰는 데는 걸리지 않지만, 브라우저로 내려가므로 고지 대상이다.
  elkjs: { license: 'EPL-2.0', scope: 'site', reason: '고치지 않은 원본을 그대로 쓴다. 공개 패키지에는 넣지 않는다.' },
  // next의 이미지 최적화(sharp)가 동적으로 불러 쓰는 libvips 바이너리. 서버에서만 쓰고 고치지 않는다. 설치되는 것은 운영체제마다 하나다.
  ...Object.fromEntries(['linux-x64', 'linuxmusl-x64', 'linux-arm64', 'linuxmusl-arm64', 'darwin-arm64', 'darwin-x64', 'win32-x64'].map((platform) => [
    `@img/sharp-libvips-${platform}`,
    { license: 'LGPL-3.0-or-later', scope: 'site', reason: 'sharp가 동적으로 불러 쓰는 libvips. 서버에서만 쓰고 고치지 않는다.' },
  ])),
};

/** package.json의 라이선스 표기를 SPDX 식 하나로. 옛 표기(객체, licenses 배열)도 읽는다. 없으면 ''. */
export function licenseOf(pkg) {
  const one = (v) => (typeof v === 'string' ? v : v && typeof v.type === 'string' ? v.type : '');
  if (pkg.license) return one(pkg.license).trim();
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map(one).filter(Boolean).join(' OR ');
  return '';
}

/**
 * SPDX 식이 허용 목록으로 충족되는가. OR는 하나만, AND는 모두 맞아야 한다. 괄호와 WITH(예외 조항)를 읽는다.
 * 식이 아닌 표기(UNLICENSED, SEE LICENSE IN …, 빈 값)는 거짓이다.
 * @param {string} expression @param {string[]} allowed
 */
export function satisfies(expression, allowed) {
  const tokens = String(expression || '').match(/\(|\)|[^\s()]+/g) || [];
  if (!tokens.length) return false;
  const ok = new Set(allowed.map((a) => a.toLowerCase()));
  let i = 0;
  const atom = () => {
    const t = tokens[i++];
    if (t === undefined || t === ')' || /^(AND|OR|WITH)$/i.test(t)) throw new Error('bad expression');
    if (t === '(') {
      const v = or();
      if (tokens[i++] !== ')') throw new Error('bad expression');
      return v;
    }
    let v = ok.has(t.replace(/\+$/, '').toLowerCase());
    // 예외 조항이 붙으면 조건이 달라지므로 그 식 자체가 허용 목록에 있어야 한다.
    if (/^WITH$/i.test(tokens[i] || '')) {
      const withId = tokens[i + 1];
      if (withId === undefined) throw new Error('bad expression');
      i += 2;
      v = ok.has(`${t} with ${withId}`.toLowerCase());
    }
    return v;
  };
  const and = () => {
    let v = atom();
    while (/^AND$/i.test(tokens[i] || '')) { i++; const r = atom(); v = v && r; }
    return v;
  };
  const or = () => {
    let v = and();
    while (/^OR$/i.test(tokens[i] || '')) { i++; const r = and(); v = v || r; }
    return v;
  };
  try {
    const v = or();
    return i === tokens.length && v;
  } catch {
    return false;
  }
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** dir에서 위로 올라가며 node_modules/<name>을 찾는다(Node의 방식). 못 찾으면 null. */
function locate(dir, name) {
  for (let d = dir; ; d = path.dirname(d)) {
    const candidate = path.join(d, 'node_modules', name, 'package.json');
    if (existsSync(candidate)) return realpathSync(path.dirname(candidate));
    if (path.dirname(d) === d) return null;
  }
}

/**
 * 패키지 하나가 배포될 때 함께 가는 의존성 전부: dependencies, 설치된 optionalDependencies와 peerDependencies를 따라간다.
 * @param {string} dir 패키지 폴더
 * @returns {{ name: string, version: string, license: string, dir: string, via: string }[]} 이름순. via는 처음 끌고 온 패키지.
 */
export function closure(dir) {
  const start = realpathSync(dir);
  const seen = new Map();
  const missing = [];
  const queue = [{ dir: start, via: '' }];
  while (queue.length) {
    const at = queue.shift();
    const pkg = readJson(path.join(at.dir, 'package.json'));
    const groups = [[pkg.dependencies, true], [pkg.optionalDependencies, false], [pkg.peerDependencies, false]];
    for (const [deps, required] of groups) {
      for (const name of Object.keys(deps || {})) {
        const found = locate(at.dir, name);
        if (!found) { if (required) missing.push(`${pkg.name} → ${name}`); continue; }
        if (found === start || seen.has(found)) continue;
        const dep = readJson(path.join(found, 'package.json'));
        seen.set(found, { name: dep.name || name, version: dep.version || '', license: licenseOf(dep), dir: found, via: at.via || dep.name || name });
        queue.push({ dir: found, via: at.via || dep.name || name });
      }
    }
  }
  if (missing.length) throw new Error(`설치되지 않은 의존성이 있습니다. pnpm install 뒤에 다시 실행하세요: ${missing.join(', ')}`);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/**
 * 한 패키지의 의존성을 기준에 견준다.
 * @param {ReturnType<typeof closure>} deps @param {'site' | 'published'} scope
 * @param {{ own?: Set<string>, exceptions?: typeof EXCEPTIONS }} [options] own: 이 저장소의 패키지 이름(같은 라이선스로 낸다).
 */
export function check(deps, scope, { own = new Set(), exceptions = EXCEPTIONS } = {}) {
  const allowed = scope === 'published' ? PUBLISHED : SITE;
  const violations = [];
  const excepted = [];
  for (const d of deps) {
    if (own.has(d.name) && satisfies(d.license, PUBLISHED)) continue;
    if (satisfies(d.license, allowed)) continue;
    const e = exceptions[d.name];
    // 사이트용 예외는 공개 패키지에 통하지 않는다.
    if (e && e.license === d.license && (e.scope === scope || e.scope === 'published')) excepted.push({ ...d, reason: e.reason });
    else violations.push(d);
  }
  return { violations, excepted };
}

/** 저장소의 패키지들: 루트(사이트)와 packages/* (공개 패키지). */
export function workspaces(root = ROOT) {
  const list = [{ dir: root, scope: /** @type {const} */ ('site') }];
  const base = path.join(root, 'packages');
  for (const name of existsSync(base) ? readdirSync(base).sort() : []) {
    if (existsSync(path.join(base, name, 'package.json'))) list.push({ dir: path.join(base, name), scope: /** @type {const} */ ('published') });
  }
  return list.map((w) => ({ ...w, name: readJson(path.join(w.dir, 'package.json')).name }));
}

export function audit(root = ROOT) {
  const all = workspaces(root);
  const own = new Set(all.map((w) => w.name));
  return all.map((w) => {
    const deps = closure(w.dir);
    // 공개 패키지는 스스로의 라이선스 표기도 본다.
    const self = w.scope === 'published' ? licenseOf(readJson(path.join(w.dir, 'package.json'))) : null;
    return { name: w.name, scope: w.scope, self, selfOk: self === null || satisfies(self, PUBLISHED), deps, ...check(deps, w.scope, { own }) };
  });
}

function main(argv) {
  const results = audit();
  const failed = results.some((r) => r.violations.length || !r.selfOk);
  if (argv.includes('--json')) {
    console.log(JSON.stringify(results.map(({ deps, violations, excepted, ...r }) => ({
      ...r,
      dependencies: deps.map(({ dir, ...d }) => d),
      violations: violations.map(({ dir, ...d }) => d),
      excepted: excepted.map(({ dir, ...d }) => d),
    })), null, 2));
    return failed ? 1 : 0;
  }
  for (const r of results) {
    const counts = new Map();
    for (const d of r.deps) counts.set(d.license || '(없음)', (counts.get(d.license || '(없음)') || 0) + 1);
    const summary = [...counts].sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ');
    console.log(`${r.name} (${r.scope === 'published' ? '공개 패키지' : '사이트'}): 의존성 ${r.deps.length}개${summary ? ' · ' + summary : ''}`);
    if (!r.selfOk) console.log(`  ✗ 패키지 자신의 라이선스 표기가 허용 목록에 없습니다: ${r.self || '(없음)'}`);
    if (argv.includes('--list')) for (const d of r.deps) console.log(`    ${d.name}@${d.version}  ${d.license || '(없음)'}`);
    for (const d of r.excepted) console.log(`  예외 ${d.name}@${d.version}  ${d.license}: ${d.reason}`);
    for (const d of r.violations) console.log(`  ✗ ${d.name}@${d.version}  ${d.license || '(라이선스 표기 없음)'}${d.via && d.via !== d.name ? `  (${d.via}가 끌고 옴)` : ''}`);
  }
  if (failed) console.log('\n허용 목록에 없는 라이선스가 있습니다. 의존성을 바꾸거나, 확인한 뒤 scripts/validate/licenses.mjs의 EXCEPTIONS에 이유와 함께 적으세요.');
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
