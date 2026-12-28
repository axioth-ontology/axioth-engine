// 운영체제의 격리(Linux의 bubblewrap) 안에서 프로그램을 실행하는 인자를 만든다.
// 안에서는 여기 적어 준 파일만 보인다. 나머지는 가려진 것이 아니라 없다: 그 프로그램과 그것이 띄운 것이 무엇을 시켜도 읽을 수 없다.
//   - 파일 시스템은 빈 메모리 폴더에서 시작해 적어 준 것만 붙인다. 셸도, cat 같은 명령도 없다.
//   - 환경 변수는 비우고 적어 준 것만 넣는다.
//   - 프로세스 번호의 공간이 따로다. 바깥의 bwrap이 끝나면 안의 것이 모두 끝난다(--die-with-parent): 자손이 남을 수 없다.
//   - 네트워크는 바깥과 같다(제공자에게 물어야 한다).
import { existsSync } from 'node:fs';

/** bubblewrap의 자리. PATH에서 찾지 않는다. */
export const BWRAP = ['/usr/bin/bwrap', '/bin/bwrap'].find((p) => process.platform === 'linux' && existsSync(p)) ?? null;

/**
 * @param {{ read: [from: string, to: string][], write?: [from: string, to: string][], dirs?: string[], env: Record<string, string>, cwd: string, command: string[] }} box
 *   read: 읽기만 되게 붙일 것, write: 쓰기도 되게 붙일 것(바깥의 자리, 안의 자리). dirs: 안에 만들 빈 폴더.
 * @returns {string[]} bwrap의 인자
 */
export function isolated({ read, write = [], dirs = [], env, cwd, command }: { read: string[][], write?: string[][], dirs?: string[], env: Record<string, string>, cwd: string, command: string[] }) {
  return ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--clearenv', ...Object.entries(env).flatMap(([k, v]) => ['--setenv', k, v]),
    '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev', '--perms', '1777', '--dir', '/tmp', ...dirs.flatMap((d) => ['--dir', d]),
    ...read.flatMap(([from, to]) => ['--ro-bind', from, to]), ...write.flatMap(([from, to]) => ['--bind', from, to]), '--chdir', cwd, '--', ...command];
}
