// 따라 하기 문서의 검사기(scripts/validate/tutorial.mjs)의 판단: 문서에서 무엇을 뽑고, 무엇을 같다고 보는가.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { difference, readSteps } from '../validate/tutorial.mjs';

const doc = readFileSync(new URL('../../docs/tutorial.md', import.meta.url), 'utf8');
const block = (lang: string, text: string) => '```' + lang + '\n' + text + '\n```\n';

test('문서의 명령을 차례로 뽑고, 바로 뒤의 출력을 잇는다', () => {
  const steps = readSteps(doc);
  const commands = steps.map((s) => s.body).join('\n');
  for (const c of ['axioth db add', 'axioth db test', 'axioth db schema', 'axioth load', 'axioth query', 'axioth cq run', 'axioth explain', 'axioth serve']) {
    assert.ok(steps.some((s) => s.kind !== 'skip' && s.body.includes(c) && s.output), c);
  }
  assert.equal(commands.split('axioth serve').length, 2);
  // 건너뛰는 것은 내 데이터베이스나 계정이 있어야 하는 것뿐이다.
  assert.deepEqual(steps.filter((s) => s.kind === 'skip').map((s) => s.section), ['9. 내 데이터베이스로 바꾸기', '9. 내 데이터베이스로 바꾸기', 'Workspace 계정이 있으면']);
});

test('뜻을 모르는 묶음은 조용히 건너뛰지 않는다', () => {
  const run = block('sh', 'true');
  for (const [text, why] of [
    [run + block('bash', 'axioth x'), /무엇을 할지 모르는/], [run + block('', 'x'), /무엇을 할지 모르는/], [block('text', 'x') + run, /무엇을 할지 모르는/],
    [run + block('text', 'a') + block('text', 'b'), /무엇을 할지 모르는/], [run + '## 다음\n' + block('text', 'a'), /무엇을 할지 모르는/],
    [run + '```sh\naxioth x', /읽지 못했습니다/], [run + '  ' + run, /읽지 못했습니다/],
    ['<!-- check: later -->\n' + run, /모르는 표시/], ['<!-- check: skip -->\n' + run, /까닭/], [run + '<!-- check: page -->\n', /표시 뒤에/], ['글만 있다', /하나도 없습니다/],
  ] as const) assert.throws(() => readSteps(text), why, text);
});

test('매번 달라지는 것만 가리고, 그 밖에는 한 글자도 봐주지 않는다', () => {
  const said = '적재본 L-20261224-204737978-5211, 기준 시각 2026-12-24T20:47:38.002Z. 4행. 추론으로 얻은 사실 16개를 함께 봤습니다';
  assert.equal(difference(said, said.replace('L-20261224-204737978-5211', 'L-20270101-000000000-abcd').replace('2026-12-24T20:47:38.002Z', '2027-01-01T00:00:00.000Z')), null);
  assert.equal(difference('axioth 0.1.0+0123456789ab', 'axioth 0.1.0+ba9876543210\n'), null);
  assert.equal(difference('db-1 Up 2 seconds (healthy)', 'db-1 Up Less than a second (healthy)'), null);
  assert.match(difference(said, said.replace('4행', '3행')) ?? '', /문서: .*4행.*\n {2}실제: .*3행/);
  assert.match(difference('axioth 0.1.0+0123456789ab', 'axioth 0.2.0+0123456789ab') ?? '', /0\.2\.0/);
  assert.match(difference('db-1 Up 2 seconds (healthy)', 'db-1 Up 2 seconds (unhealthy)') ?? '', /unhealthy/);
  assert.match(difference('(PostgreSQL 16.16)', '(PostgreSQL 17.2)') ?? '', /17/);
  assert.match(difference('?name\n가람', '?name\n가람\n나래') ?? '', /여기서 끝난다\)\n {2}실제: 나래/);
  assert.match(difference('?name\n가람\n나래', '?name\n가람') ?? '', /문서: 나래\n {2}실제: \(여기서 끝난다/);
});
