import type { Connection } from './db-vault.mjs';
type Snapshot = { id: string; files: { file: string; iv: string; tag: string }[] };
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';

// Separate volumes. Docker administrators can access both and must be trusted.
// Bind every record to its purpose, origin/project digest and snapshot.
export async function dockerVault(keys: string, root: string, localHost: string) {
  const path = join(keys, 'master');
  let key: Buffer;
  try { key = await readFile(path); }
  catch (e) {
    if (!(e instanceof Error && 'code' in e) || e.code !== 'ENOENT' || (await readdir(root)).length) throw e;
    key = randomBytes(32);
    await writeFile(path, key, { flag: 'wx', mode: 0o600 });
  }
  if (key.length !== 32) throw Error('vault');
  const cipher = (name: string, iv: Buffer) => createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(name));
  const decipher = (name: string, iv: Buffer, tag: Buffer) => createDecipheriv('aes-256-gcm', key, iv)
    .setAAD(Buffer.from(name)).setAuthTag(tag);
  async function save(name: string, value: unknown) {
    const iv = randomBytes(12), enc = cipher(name, iv);
    const data = Buffer.concat([enc.update(JSON.stringify(value)), enc.final()]);
    const file = join(root, name), tmp = file + '.' + iv.toString('hex');
    try {
      await writeFile(tmp, Buffer.concat([iv, enc.getAuthTag(), data]), { mode: 0o600 });
      await rename(tmp, file);
    } finally { await rm(tmp, { force: true }); }
  }
  async function load<T = Connection>(name: string): Promise<T | null> {
    let data;
    try { data = await readFile(join(root, name)); }
    catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return null; throw e; }
    const dec = decipher(name, data.subarray(0, 12), data.subarray(12, 28));
    return JSON.parse(Buffer.concat([dec.update(data.subarray(28)), dec.final()]).toString());
  }
  // One Compose service owns this volume. Recover space after an interrupted
  // publication only when we can determine the currently referenced directory.
  for (const entry of await readdir(root)) {
    const match = /^([a-f0-9]{64})-(L-\d{8}-\d{9}-[a-f0-9]{4})$/.exec(entry);
    if (match) {
      const current = await load<Snapshot>(match[1] + '.current').catch(() => undefined);
      if (current !== undefined && current?.id !== match[2]) await rm(join(root, entry), { recursive: true, force: true });
    } else if (/^[a-f0-9]{64}(?:\.current)?\.[a-f0-9]{24}$/.test(entry)) {
      await rm(join(root, entry), { force: true });
    }
  }
  // Serialize publication and restore so replacing a snapshot cannot remove
  // files while another approval is decrypting them into its private working directory.
  let pending: Promise<unknown> = Promise.resolve();
  function exclusive<T>(work: () => Promise<T>) {
    const task = pending.then(work);
    pending = task.catch(() => {});
    return task;
  }
  return {
    secure: true, localHost, load, save,
    forget: (name: string) => rm(join(root, name), { force: true }),
    snapshot: (name: string, dir: string, id: string) => exclusive(async () => {
      const previous = await load<Snapshot>(name + '.current');
      const target = join(root, name + '-' + id);
      const source = join(dir, 'loads', id);
      const files = [];
      await mkdir(target, { mode: 0o700 });
      try {
        // Include sealed native index files. Keep flat names compatible with WASM snapshots.
        for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
          if (entry.isDirectory()) continue;
          if (!entry.isFile()) throw Error('snapshot');
          const file = relative(source, join(entry.parentPath, entry.name));
          await mkdir(dirname(join(target, file)), { recursive: true, mode: 0o700 });
          const iv = randomBytes(12), enc = cipher(name + '/' + id + '/' + file, iv);
          await pipeline(createReadStream(join(source, file), { highWaterMark: 1024 * 1024 }), enc, createWriteStream(join(target, file)));
          files.push({ file, iv: iv.toString('hex'), tag: enc.getAuthTag().toString('hex') });
        }
        // Publish only after all streams have finished.
        await save(name + '.current', { id, files });
      } catch (e) {
        await rm(target, { recursive: true, force: true });
        throw e;
      }
      if (previous) await rm(join(root, name + '-' + previous.id), { recursive: true, force: true }).catch(() => {});
    }),
    restore: (name: string, dir: string) => exclusive(async () => {
      const saved = await load<Snapshot>(name + '.current');
      if (!saved) throw Error('no_load');
      const { id, files } = saved;
      const target = join(dir, 'loads', id);
      await mkdir(join(dir, 'loads'), { recursive: true, mode: 0o700 });
      await mkdir(target, { mode: 0o700 });
      try {
        for (const { file, iv, tag } of files) {
          const dec = decipher(name + '/' + id + '/' + file, Buffer.from(iv, 'hex'), Buffer.from(tag, 'hex'));
          await mkdir(dirname(join(target, file)), { recursive: true, mode: 0o700 });
          await pipeline(createReadStream(join(root, name + '-' + id, file), { highWaterMark: 1024 * 1024 }), dec, createWriteStream(join(target, file)));
        }
        return id;
      } catch (e) {
        await rm(target, { recursive: true, force: true });
        throw e;
      }
    }),
  };
}
