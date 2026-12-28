// Run from the checkout to prepare an isolated project for manual HTTP / MCP tests.
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeLoad } from './loads.mjs';

const project = await mkdtemp(join(tmpdir(), 'metric-demo-'));
await mkdir(join(project, '.axioth'));
process.env.AXIOTH_DATA_DIR = join(project, '.axioth', 'data');
await makeLoad(project, { data: `
  :lot1 a :Stock ; :item "A" ; :warehouse "W" ; :asOf "2026-01-01" ; :unit "EA" ; :onHand 100 ; :reserved 20 ; :safetyStock 10 .
  :lot2 a :Stock ; :item "A" ; :warehouse "W2" ; :asOf "2026-01-01" ; :unit "EA" ; :onHand 10 ; :reserved 2 ; :safetyStock 1 .
` });
console.log(project);
