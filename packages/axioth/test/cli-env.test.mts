// Workspace 명령이 dev와 prod를 섞지 않는지 확인한다. Axioth Workspace의 tests/cli-env.test.js를 옮겨 왔다.
// 네트워크는 쓰지 않는다: fetch를 가짜로 바꾸고, 토큰은 시험용으로 지어낸 값이다.
import './helpers/guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/axioth.mjs', import.meta.url));
const dev = 'http://127.0.0.1:3178';
const prod = 'https://workspace.axioth.com';

// Workspace 화면이 복사해 주는 설치 확인 명령은 도움말에 'axioth connect'가 있는지로 이 CLI를 알아본다.
test('help names the commands the Workspace setup prompt looks for', () => {
  const r = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  for (const word of ['axioth connect', 'axioth push', 'axioth login', 'axioth cq']) assert.ok(r.stdout.includes(word), word);
});

test('dev and prod route independently without touching the legacy project or making network calls', t => {
  const dir = mkdtempSync(join(tmpdir(), 'axioth-env-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const config = join(dir, '.axioth');
  mkdirSync(config);
  mkdirSync(join(dir, 'backend'));
  writeFileSync(join(dir, 'backend', 'model.ttl'), '<urn:a> a <http://www.w3.org/2002/07/owl#Class> .');
  const legacy = JSON.stringify({ url:prod, project:'old', name:'original', dir:'backend' });
  writeFileSync(join(config,'project.json'), legacy);
  const mock = join(dir, 'mock.mjs');
  writeFileSync(mock, `
    globalThis.fetch = async (url, options) => {
      const name = new URL(url).origin === '${dev}' ? 'local' : 'live';
      const token = 'axw_' + (name === 'local' ? 'a' : 'b').repeat(64);
      if (options.headers.authorization !== 'Bearer ' + token) throw Error('wrong credentials');
      if (process.env.FAIL_PREVIEW && url.endsWith('/files')) throw Error('preview unavailable');
      console.error(options.method, url);
      return Response.json({projects:[{id:name, name}], localOnly:true, files:[]});
    };
  `);
  const run = (args: string, {cwd=dir, input='', fail=false, offline=false} = {}) => {
    const r = spawnSync(process.execPath, ['--import', mock, bin, ...args.split(' ')], {
      cwd, input, encoding:'utf8', env:{ FAIL_PREVIEW:offline?'1':'', PATH:process.env.PATH, HOME:dir, AXIOTH_CONFIG_DIR:join(dir,'cfg'),
        AXIOTH_URL:'https://invalid.example', AXIOTH_TOKEN:'not-for-scoped-use' },
    });
    assert.equal(r.status, fail ? 2 : 0, r.stderr);
    return r.stdout + r.stderr;
  };
  assert.match(run('push --env dev', {fail:true}), /Not linked/);
  for (const [env, name, key, url] of [['dev','local','a',dev], ['prod','live','b',prod]]) {
    run('--env ' + env + ' login', {input:'axw_' + key.repeat(64)});
    run('link ' + name + ' --dir backend --env ' + env);
    const link: { project: string } = JSON.parse(readFileSync(join(config,'project.' + env + '.json'), 'utf8'));
    assert.equal(link.project, name);
    const preview = run('push --env=' + env + ' --dry-run', {cwd:join(dir,'backend')});
    assert.ok(preview.includes('GET ' + url + '/api/v1/projects/' + name + '/files'));
    assert.match(preview,/backend\/model.ttl/);
    assert.doesNotMatch(preview,/PUT |POST |DELETE /);
  }
  assert.match(run('push --env dev'), /PUT http:\/\/127.0.0.1:3178\/api\/v1\/projects\/local\/files/);
  for (const args of ['push','push --env','push --env typo','push --env prod --env dev','push --env dev --url '+prod]) {
    assert.doesNotMatch(run(args,{fail:true}),/GET |PUT |POST /);
  }
  run('unlink --env dev');
  assert.match(run('status --env dev'),/not linked/);
  assert.match(run('status --env prod'),/projects\/live/);
  run('logout --env dev');
  assert.match(run('status --env prod'),/saved login/);
  assert.equal(readFileSync(join(config,'project.json'),'utf8'),legacy);
  run('unlink --env prod');
  run('login --env dev', {input:'axw_' + 'a'.repeat(64)});
  assert.match(run('connect ' + dev,{offline:true,fail:true}),/preview unavailable/); // 모르는 오류는 그대로 보인다
  assert.match(run('status --env dev'),/not linked/);
  const preview = run('connect ' + dev + '/projects/local');
  assert.match(preview, /아직 올리지 않았습니다.*`axioth push --env dev`/); // 연결이 둘이라 어느 것인지 적는다
  assert.match(preview, /backend.model.ttl/);
  assert.doesNotMatch(preview, /PUT |POST |DELETE /);
  assert.equal(readFileSync(join(config,'project.json'),'utf8'),legacy);
  assert.match(run('push',{fail:true}), /Multiple links/);
  assert.match(run('push --url ' + dev + ' --dry-run'), /projects.local.files/);
  rmSync(join(config,'project.json'));
  assert.match(run('push --dry-run',{cwd:join(dir,'backend')}), /projects.local.files/);
  assert.match(run('connect ' + prod), /projects.live.files/);
  assert.match(run('push',{fail:true}), /Multiple links/);
  for (const url of [prod+'?token=x', 'https://me@workspace.axioth.com', 'http://remote.example', dev+' --prune']) {
    assert.doesNotMatch(run('connect '+url,{fail:true}),/GET |PUT |POST /);
  }
});
