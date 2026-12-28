export interface RunRecord { fingerprint: string; manifest: string; questions: number }
// 사람이 `axioth cq run`으로 질문을 실행했다는 기록과, 행 값을 내줄지의 스위치. 둘 다 프로젝트 폴더 밖(자료 폴더)에 둔다.
//
// 왜 밖인가: 에이전트(MCP로 붙은 LLM)는 흔히 프로젝트 폴더의 파일을 고칠 수 있다. 질의 파일과 질문 목록을 고쳐 건수로 값을 읽어 내거나,
// 판정 보고서를 지어내 "이미 실행한 질문"인 척하거나, 설정 파일의 스위치를 스스로 켤 수 있다. 사람의 결정은 에이전트가 고치는 폴더에 두지 않는다.
// 자료 폴더는 사용자만 읽고 쓰는 곳이다(0700). 에이전트가 프로젝트 폴더 밖까지 쓸 수 있게 해 두었다면 이 구분은 서지 않는다.
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson } from './config.mjs';
import { sha256 } from './inference.mjs';

/**
 * 판정에 쓰이는 입력의 지문: 프로젝트 폴더에서 읽는 모든 파일(판정 보고서 빼고)의 경로, 종류, 내용.
 * 질문 목록, 질의, 셰이프, 온톨로지 어느 하나라도 바뀌거나 생기거나 없어지면 달라진다.
 * @param {{ path: string, kind: string, sha256: string }[]} files
 */
export const inputFingerprint = (files: { path: string, kind: string, sha256: string }[]) => 'sha256:' + sha256(files.filter((f) => f.kind !== 'verification').map((f) => `${f.path}\u0000${f.kind}\u0000${f.sha256}\n`).sort().join(''));

const write = async (file: string, data: unknown) => { const tmp = `${file}.${process.pid}.tmp`; await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 }); await rename(tmp, file); };

const RUN = 'cq-last-run.json';
/** 사람이 이 입력으로 질문을 실행했다고 적는다. `axioth cq run` 명령만 부른다. by: 'command'가 없는 기록(에이전트의 실행도 적던 때의 것)은 읽지 않는다. @param {string} dir 적재본 보관 폴더(자료 폴더 안) */
export const recordRun = (dir: string, { fingerprint, manifest, questions }: RunRecord) => write(join(dir, RUN), { by: 'command', fingerprint, manifest, questions, at: new Date().toISOString() });
/** @returns {Promise<{ fingerprint: string, manifest: string, questions: number, at: string } | null>} */
export const lastRun = async (dir: string): Promise<(RunRecord & { at: string }) | null> => { const r = await readJson<RunRecord & { by: string, at: string }>(join(dir, RUN)).catch(() => null); return r?.by === 'command' && typeof r.fingerprint === 'string' ? r : null; };

const SWITCH = 'mcp-rows.json';
/** 이 프로젝트에서 MCP가 행 값을 내주도록 사람이 켜 두었는가(axioth mcp rows on). */
export const rowsSwitch = async (dir: string) => (await readJson(join(dir, SWITCH)).catch(() => null))?.allowRows === true;
export const setRowsSwitch = (dir: string, on: boolean) => write(join(dir, SWITCH), { allowRows: Boolean(on), at: new Date().toISOString() });
