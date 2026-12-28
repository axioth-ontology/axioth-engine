// 사용자의 브라우저로 주소 하나를 연다. Workspace 로그인과 ChatGPT 로그인이 함께 쓴다.
import { spawn } from 'node:child_process';
import { release } from 'node:os';

/** Open a page in the user's browser; false when no opener worked (the address is printed anyway). */
export async function openBrowser(url: string) {
  const wsl = process.platform === 'linux' && /microsoft/i.test(release());
  const tries: [string, string[]][] =
    process.platform === 'darwin'
      ? [['open', [url]]]
      : process.platform === 'win32'
        ? [['rundll32', ['url.dll,FileProtocolHandler', url]]]
        : wsl
          ? [['wslview', [url]], ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]]
          : [['xdg-open', [url]]];
  for (const [cmd, args] of tries) {
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
      child.on('error', () => resolve(false));
      child.on('spawn', () => {
        child.unref();
        resolve(true);
      });
    });
    if (ok) return true;
  }
  return false;
}
