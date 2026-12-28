// 쓰려고 여는 파일을 늦게 연다(node --import로 먼저 불러온다). 바쁜 컴퓨터에서 가끔 나는 일을 늘 나게 한다:
// 파일이 아직 열리지 않았을 때 일이 실패하면, 지운 뒤나 지우는 도중에 파일이 다시 생길 수 있다.
// 여는 중인 파일이나 그 폴더를 지우면 표준 오류에 REMOVED_WHILE_OPENING이라고 적는다. 폴더는 때가 맞아야만 남으므로 결과로는 늘 드러나지 않는다.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const opening = new Set<fs.PathLike>();
const { open } = fs, { rm } = fs.promises;
type Done = (error: NodeJS.ErrnoException | null, fd: number) => void;
const delayedOpen = (path: fs.PathLike, flags: fs.OpenMode | undefined | Done, mode?: fs.Mode | null | Done, callback?: Done) => {
  if (typeof flags === 'function') return open(path, flags);
  const done = typeof mode === 'function' ? mode : callback;
  if (!done) throw new TypeError('Missing callback');
  const start = (cb: Done) => typeof mode === 'function' ? open(path, flags, cb) : open(path, flags, mode, cb);
  if (flags !== 'w' || !/\.(nq|part)$/.test(String(path))) return start(done);
  opening.add(path);
  setTimeout(() => start((...answer) => { opening.delete(path); done(...answer); }), 300);
};
fs.open = Object.assign(delayedOpen, { __promisify__: open.__promisify__ });
fs.promises.rm = (path, options) => {
  for (const file of opening) if (file === path || String(file).startsWith(path + '/')) console.error('REMOVED_WHILE_OPENING ' + file);
  return rm(path, options);
};
syncBuiltinESMExports();
