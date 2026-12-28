import type { Connection } from './db-vault.mjs';
type Snapshot = { id: string; files: { file: string; iv: string; tag: string }[] };
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
    await writeFile(tmp, Buffer.concat([iv, enc.getAuthTag(), data]), { mode: 0o600 });
    await rename(tmp, file);
  }
  async function load<T = Connection>(name: string): Promise<T | null> {
    let data;
    try { data = await readFile(join(root, name)); }
    catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return null; throw e; }
    const dec = decipher(name, data.subarray(0, 12), data.subarray(12, 28));
    return JSON.parse(Buffer.concat([dec.update(data.subarray(28)), dec.final()]).toString());
  }
  // Serialize publication and restore so replacing a snapshot cannot remove
  // files while another approval is decrypting them into its private tmpfs.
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
        for (const file of await readdir(source)) {
          const iv = randomBytes(12), enc = cipher(name + '/' + id + '/' + file, iv);
          await pipeline(createReadStream(join(source, file)), enc, createWriteStream(join(target, file)));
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
      const { id, files } = (await load<Snapshot>(name + '.current'))!;
      const target = join(dir, 'loads', id);
      await mkdir(target, { recursive: true, mode: 0o700 });
      for (const { file, iv, tag } of files) {
        const dec = decipher(name + '/' + id + '/' + file, Buffer.from(iv, 'hex'), Buffer.from(tag, 'hex'));
        await pipeline(createReadStream(join(root, name + '-' + id, file)), dec, createWriteStream(join(target, file)));
      }
      return id;
    }),
  };
}
