import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir, readJson, replaceSecret } from '../config.mjs';

const shell = process.platform === 'win32'
  ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  : process.env.WSL_DISTRO_NAME && '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

// The fixed command receives only base64 via stdin. Never put connection details
// in process arguments, shell source, environment variables or error messages.
function dpapi(operation, key, input) {
  const command = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
$key=[Text.Encoding]::ASCII.GetBytes('${key}')
[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${operation}($data,$key,'CurrentUser'))`;
  return new Promise((resolve, reject) => {
    const child = execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true, timeout: 10000, maxBuffer: 65536,
    }, (error, stdout) => {
      if (error || !stdout.trim()) reject(new Error('vault'));
      else resolve(stdout.trim());
    });
    child.stdin.on('error', () => reject(new Error('vault')));
    child.stdin.end(input);
  });
}

export function databaseVault() {
  const memory = new Map();
  const secure = Boolean(shell && existsSync(shell));
  const file = key => 'db-' + key + '.dpapi';
  return {
    secure,
    async load(key) {
      if (!secure) return memory.get(key);
      const data = await readJson(join(configDir(), file(key)));
      if (!data) return null;
      return JSON.parse(Buffer.from(await dpapi('Unprotect', key, data), 'base64').toString());
    },
    async save(key, conn) {
      if (!secure) {
        if (memory.size >= 20) memory.delete(memory.keys().next().value);
        memory.set(key, conn);
        return;
      }
      const data = await dpapi('Protect', key, Buffer.from(JSON.stringify(conn)).toString('base64'));
      await replaceSecret(file(key), data);
    },
    async forget(key) {
      memory.delete(key);
      if (secure) await rm(join(configDir(), file(key)), { force: true });
    },
  };
}
