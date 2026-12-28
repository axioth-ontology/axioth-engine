// 파일로 내려 쓰다 실패했을 때: 스트림이 닫힌 뒤에 실패를 알려야, 부른 쪽이 파일을 지울 수 있다. 데이터베이스 없이 돈다.
import './helpers/guard.mjs';
import './helpers/slow-open.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { inferenceSettings } from '@axioth/core/inference';
import { runInference } from '../src/inference.mjs';
import { sandbox } from './helpers/loads.mjs';

const model = [{ path: 'm.ttl', kind: 'ontology', text: '@prefix : <http://e/> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . :p rdfs:subPropertyOf :q .' }];
/** 추론은 되었는데 내려 쓰다 실패하는 저장소. */
type Dump = Parameters<typeof runInference>[0]['dump'];
const failing = (dump: Dump) => ({ derive: async () => ({ derived: 1, rounds: 1, capped: null, seconds: 0, perRule: [] }), dump });
const infer = (dir: string, dump: Dump) => runInference(failing(dump), 'L-1', { files: model, settings: inferenceSettings(undefined, undefined), graphs: { data: 'urn:d', model: null }, source: 1, out: { derived: join(dir, 'derived.nq'), rules: join(dir, 'rules.json') } });
const openIn = (dir: string) => readdirSync('/proc/self/fd').flatMap((fd) => { try { return [readlinkSync('/proc/self/fd/' + fd)]; } catch { return []; } }).filter((p) => p.startsWith(dir));

test('when writing the derived facts fails, the file is closed before the failure is reported, even if it had not opened yet', async (t) => {
  const dir = join(sandbox(t).dir, 'candidate');
  mkdirSync(dir);
  await assert.rejects(infer(dir, async () => { throw new Error('dump failed'); }), /dump failed/);
  // 부른 쪽(load, infer)은 여기서 폴더를 지운다. 그 뒤에 파일이 열리면 안 된다.
  rmSync(dir, { recursive: true });
  await new Promise((done) => setTimeout(done, 500));
  if (process.platform === 'linux') assert.deepEqual(openIn(dir), []);
});

test('a file that cannot be written is an ordinary error, not a crash', async (t) => {
  const dir = join(sandbox(t).dir, 'missing');
  await assert.rejects(infer(dir, async (_id, _graph, write) => { await write('x\n'); return 1; }), { code: 'ENOENT' });
  await assert.rejects(infer(dir, async (_id, _graph, write) => { for (let i = 0; i < 100; i++) { await write('x'.repeat(100_000)); await new Promise((done) => setTimeout(done, 5)); } return 1; }), { code: 'ENOENT' });
});
