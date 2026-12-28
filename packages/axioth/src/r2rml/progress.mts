import type { PlanStep } from '@axioth/core/r2rml-plan';

// Only batch boundaries and explicit failures publish counts. A poll never
// advances the cursor or extrapolates rows from the wall clock.
export class LoadProgress {
  processedRows = 0;
  joinRows = 0;
  quads = 0;
  missingRows = 0;
  skippedValues = 0;
  table?: string;
  tableIndex = 0;
  tableCount?: number;
  totalRows?: number;
  private started?: number;
  private ended?: number;
  private samples: { rows: number; at: number }[] = [];

  constructor(private labels: (string | undefined)[], private clock = () => performance.now()) {}
  start() { this.started = this.clock(); }
  finish() { this.ended = this.clock(); }

  enter(step: PlanStep, index: number) {
    this.table = this.labels[index];
    if (!step.joinStep) this.tableIndex++;
    this.samples = [];
  }

  batch(join: boolean, rows: number, quads: number) {
    this.quads += quads;
    if (join) { this.joinRows += rows; return; }
    this.processedRows += rows;
    const at = this.clock();
    if (at - (this.samples.at(-1)?.at ?? -Infinity) >= 1000) {
      this.samples.push({ at, rows: this.processedRows });
      if (this.samples.length > 6) this.samples.shift();
    }
  }

  snapshot(stage: string) {
    const now = this.ended ?? this.clock();
    const { processedRows, joinRows, quads, missingRows, skippedValues, table, tableIndex, tableCount, totalRows } = this;
    const elapsedMs = Math.floor(now - (this.started ?? now));
    let etaMs;
    // Never project one table's throughput onto another or across a stall.
    const last = this.samples.at(-1);
    if (this.ended === undefined && stage === 'read' && tableIndex === tableCount &&
        totalRows !== undefined && totalRows > processedRows && last && now - last.at < 3000 && this.samples.length >= 4) {
      const rates = this.samples.slice(1).map((s, i) => (s.rows - this.samples[i].rows) / (s.at - this.samples[i].at));
      const first = this.samples[0];
      if (Math.min(...rates) > 0 && Math.max(...rates) <= 2 * Math.min(...rates))
        etaMs = Math.ceil((totalRows - processedRows) * (last.at - first.at) / (last.rows - first.rows));
    }
    return { elapsedMs, processedRows, joinRows, quads, missingRows, skippedValues, tableCount, totalRows, etaMs,
      ...(['read', 'join'].includes(stage) && tableIndex ? { table, tableIndex } : {}) };
  }
}
