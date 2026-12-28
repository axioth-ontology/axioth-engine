import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { R2rmlQuad } from '@axioth/core/r2rml-values';

// Docker's table import promises a separate subject for every source row.
// Track exact subjects on disk, scoped by primary step. Join steps can repeat them.
export class IncompleteLoad extends Error {}

export async function rowCoverage(dir: string) {
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(dir, 'subjects.sqlite');
  const db = new DatabaseSync(file);
  try {
    // Disposable index. Never published or reopened after a failure.
    db.exec('PRAGMA journal_mode=OFF; CREATE TABLE seen(step INTEGER, subject TEXT, PRIMARY KEY(step, subject)) WITHOUT ROWID; BEGIN');
    const insert = db.prepare('INSERT OR IGNORE INTO seen VALUES (?, ?)');
    return {
      check(step: number, quads: R2rmlQuad[]) {
        const subject = quads[0]?.s;
        if (!subject || !insert.run(step, subject.type + ':' + subject.value).changes) throw new IncompleteLoad();
      },
      async close() {
        db.close();
        await rm(file);
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
