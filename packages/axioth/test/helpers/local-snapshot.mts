import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { fakeWorkspace } from './workspace.mjs';

// Index the local files for the same manifest and hash checks as the reader.
export function readSnapshot(index: Awaited<ReturnType<typeof fakeWorkspace>>, dir: string) {
  index.files.clear();
  const manifest = 'data/snapshot.manifest.json';
  index.put(manifest, readFileSync(join(dir, manifest), 'utf8'), 'snapshot');
  for (const name of readdirSync(join(dir, 'data/snapshot'))) {
    const path = 'data/snapshot/' + name;
    index.put(path, readFileSync(join(dir, path), 'utf8'), 'data');
  }
}
