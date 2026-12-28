import { existsSync, statfsSync } from 'node:fs';
import { startServer } from './serve.mjs';
import { checkOrigin } from '../serve/security.mjs';
import { dockerVault } from '../serve/docker-vault.mjs';

export default async function dockerDb(args: string[]) {
  try {
    const port = Number(process.env.AXIOTH_DB_PORT);
    const origin = checkOrigin(process.env.AXIOTH_WORKSPACE_ORIGIN ?? '');
    const localHost = process.env.AXIOTH_LOCAL_DB_HOST;
    // TMPFS_MAGIC. Plain working files must disappear with the container.
    if (statfsSync('/tmp').type !== 0x01021994 || process.env.AXIOTH_DATA_DIR !== '/tmp/data' ||
        args.length || !existsSync('/.dockerenv') || !process.getuid || process.getuid() === 0 ||
        !Number.isInteger(port) || port < 17880 || port > 17900 || origin === 'http://127.0.0.1:' + port ||
        !localHost || !/^[a-zA-Z0-9.-]{1,253}$/.test(localHost)) throw Error();
    process.umask(0o077);
    const vault = await dockerVault('/keys', '/vault', localHost);
    await startServer({ root: '/tmp', port, desktop: { origin, database: true, background: true, vault } });
    return 0;
  } catch {
    console.error('Docker DB 시작 실패. Compose 설정, Workspace 출처, 포트 및 볼륨 권한을 확인하세요.');
    return 1;
  }
}
