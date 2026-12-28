import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function confirmDesktop(message, signal) {
  try {
    await execute('/usr/bin/xmessage', ['-center', '-title', 'Axioth Workspace', '-buttons', 'Cancel:1,Allow:0', '-default', 'Cancel', message], { timeout: 75000, signal });
    return true;
  } catch { return false; }
}

