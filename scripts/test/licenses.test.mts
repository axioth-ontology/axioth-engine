// 라이선스 점검(scripts/validate/licenses.mjs)의 판단: SPDX 식 읽기, 의존성 따라가기, 기준과 예외.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PUBLISHED, audit, check, closure, licenseOf, satisfies } from '../validate/licenses.mjs';

test('satisfies: OR는 하나만, AND는 모두 맞아야 하고, 식이 아닌 표기는 받지 않는다', () => {
  assert.equal(satisfies('MIT', PUBLISHED), true);
  assert.equal(satisfies('mit', PUBLISHED), true);
  assert.equal(satisfies('MIT OR Apache-2.0', PUBLISHED), true);
  assert.equal(satisfies('(MIT OR GPL-3.0-only)', PUBLISHED), true);
  assert.equal(satisfies('GPL-3.0-only OR LGPL-3.0-or-later', PUBLISHED), false);
  assert.equal(satisfies('MIT AND GPL-3.0-only', PUBLISHED), false);
  assert.equal(satisfies('MIT AND (ISC OR GPL-3.0-only)', PUBLISHED), true);
  assert.equal(satisfies('Apache-2.0 WITH LLVM-exception', PUBLISHED), false);
  assert.equal(satisfies('Apache-2.0 WITH LLVM-exception', [...PUBLISHED, 'Apache-2.0 WITH LLVM-exception']), true);
  for (const bad of ['', 'UNLICENSED', 'SEE LICENSE IN LICENSE.md', 'MIT OR', '(MIT', 'MIT ISC', 'AND MIT']) assert.equal(satisfies(bad, PUBLISHED), false, bad);
  // 조건이 없는 것이라도 목록에 없으면 받지 않는다. 기업 도입 심사를 거친다.
  assert.equal(satisfies('Unlicense', PUBLISHED), false);
});

test('licenseOf: 옛 표기도 읽는다', () => {
  assert.equal(licenseOf({ license: 'MIT' }), 'MIT');
  assert.equal(licenseOf({ license: { type: 'ISC', url: 'x' } }), 'ISC');
  assert.equal(licenseOf({ licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] }), 'MIT OR Apache-2.0');
  assert.equal(licenseOf({}), '');
});

test('closure와 check: 배포되는 의존성만 따라가고, 예외는 적어 둔 라이선스에만 통한다', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'licenses-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = (dir: string, json: object) => { mkdirSync(path.join(root, dir), { recursive: true }); writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify(json)); };
  pkg('.', { name: 'root', dependencies: { a: '1', copyleft: '1' }, devDependencies: { tool: '1' }, optionalDependencies: { 'not-installed': '1' } });
  pkg('node_modules/a', { name: 'a', version: '1.0.0', license: 'MIT', dependencies: { b: '1' } });
  pkg('node_modules/a/node_modules/b', { name: 'b', version: '2.0.0', license: 'ISC', peerDependencies: { a: '1' } });
  pkg('node_modules/copyleft', { name: 'copyleft', version: '1.0.0', license: 'GPL-3.0-only' });
  pkg('node_modules/tool', { name: 'tool', version: '1.0.0', license: 'GPL-3.0-only' });
  pkg('packages/lib', { name: 'lib', license: 'MIT', dependencies: { copyleft: '1', nolicense: '1' } });
  pkg('node_modules/nolicense', { name: 'nolicense', version: '0.1.0' });

  const deps = closure(root);
  assert.deepEqual(deps.map((d) => `${d.name}@${d.version} ${d.license} via ${d.via}`), ['a@1.0.0 MIT via a', 'b@2.0.0 ISC via a', 'copyleft@1.0.0 GPL-3.0-only via copyleft']);
  assert.deepEqual(check(deps).violations.map((d) => d.name), ['copyleft']);
  const exceptions = { copyleft: { license: 'GPL-3.0-only', reason: '시험' } };
  assert.deepEqual(check(deps, { exceptions }).violations, []);
  assert.deepEqual(check(deps, { exceptions }).excepted.map((d) => d.reason), ['시험']);
  // 표기가 예외에 적은 것과 달라지면 다시 걸린다.
  assert.equal(check(deps, { exceptions: { copyleft: { license: 'MIT', reason: '' } } }).violations.length, 1);

  // 저장소 루트의 의존성은 배포물에 들어가지 않으므로 보지 않는다.
  const [lib, ...others] = audit(root);
  assert.equal(lib.name, 'lib');
  assert.deepEqual(others, []);
  assert.deepEqual(lib.violations.map((d) => d.name), ['copyleft', 'nolicense']);

  pkg('packages/broken', { name: 'broken', license: 'MIT', dependencies: { absent: '1' } });
  assert.throws(() => audit(root), /absent/);
});
