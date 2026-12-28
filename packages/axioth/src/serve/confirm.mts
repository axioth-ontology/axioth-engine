import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function confirmDesktop(message: string, signal?: AbortSignal) {
  try {
    if (process.platform === 'win32') {
      const text = Buffer.from(message).toString('base64');
      const script = `Add-Type -AssemblyName PresentationFramework
$message=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${text}'))
if ([Windows.MessageBox]::Show($message,'Axioth Workspace','YesNo','Question','No') -ne 'Yes') { exit 1 }`;
      await execute(process.env.SystemRoot + '/System32/WindowsPowerShell/v1.0/powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 75000, windowsHide: true, signal });
      return true;
    }
    await execute('/usr/bin/xmessage', ['-center', '-title', 'Axioth Workspace', '-buttons', 'Cancel:1,Allow:0', '-default', 'Cancel', message], { timeout: 75000, signal });
    return true;
  } catch { return false; }
}
