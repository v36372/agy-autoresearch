import type { NumberMap } from './json.ts';
import type { ReconstructedMetricDef, ReconstructedRun } from './jsonl.ts';
import { firstSuccessfulRun } from './jsonl.ts';
import type { Direction } from './pareto.ts';

const DENIED_METRIC_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export function parseMetricLines(output: string): Map<string, number> {
  const metrics = new Map<string, number>();
  const regex = /^METRIC\s+([\w.µ]+)=(\S+)\s*$/gm;
  let match = regex.exec(output);
  while (match !== null) {
    const name = match[1];
    const rawValue = match[2];
    if (name !== undefined && rawValue !== undefined && !DENIED_METRIC_NAMES.has(name)) {
      const value = Number(rawValue);
      if (Number.isFinite(value)) {
        metrics.set(name, value);
      }
    }
    match = regex.exec(output);
  }
  return metrics;
}

export function isBetter(current: number, best: number, direction: Direction): boolean {
  return direction === 'lower' ? current < best : current > best;
}

function commas(n: number): string {
  const absStr = String(Math.round(Math.abs(n)));
  const parts: Array<string> = [];
  for (let i = absStr.length; i > 0; i -= 3) {
    parts.unshift(absStr.slice(Math.max(0, i - 3), i));
  }
  return (n < 0 ? '-' : '') + parts.join(',');
}

export function formatNum(value: number | null, unit: string): string {
  if (value === null || !Number.isFinite(value)) {
    return '—';
  }
  if (Number.isInteger(value)) {
    return `${commas(value)}${unit}`;
  }
  const abs = Math.abs(value);
  const decimals = abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
  const fixed = abs.toFixed(decimals);
  const [intPart = '0', fracPart] = fixed.split('.');
  const formattedInt = commas(Number(intPart));
  const trimmedFrac = fracPart !== undefined ? fracPart.replace(/0+$/, '') : '';
  const sign = value < 0 ? '-' : '';
  return `${sign}${formattedInt}${trimmedFrac.length > 0 ? `.${trimmedFrac}` : ''}${unit}`;
}

export function sortedMedian(values: ReadonlyArray<number>): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  if (sorted.length % 2 === 0) {
    const lo = sorted[mid - 1] ?? 0;
    return (lo + hi) / 2;
  }
  return hi;
}

export function currentSegmentResults(
  results: ReadonlyArray<ReconstructedRun>,
  segment: number,
): Array<ReconstructedRun> {
  return results.filter((r) => r.segment === segment);
}

export function findBaselineMetric(
  results: ReadonlyArray<ReconstructedRun>,
  segment: number,
): number | null {
  return firstSuccessfulRun(results, segment)?.metric ?? null;
}

export function findBestMetric(
  results: ReadonlyArray<ReconstructedRun>,
  segment: number,
  direction: Direction,
): number | null {
  let best: number | null = null;
  for (const r of results) {
    if (
      r.ignored === true ||
      r.segment !== segment ||
      r.status !== 'keep' ||
      !Number.isFinite(r.metric)
    ) {
      continue;
    }
    if (best === null || isBetter(r.metric, best, direction)) {
      best = r.metric;
    }
  }
  return best;
}

export function findBaselineSecondary(
  results: ReadonlyArray<ReconstructedRun>,
  segment: number,
  knownMetrics?: ReadonlyArray<ReconstructedMetricDef>,
): NumberMap {
  const cur = currentSegmentResults(results, segment).filter(
    (r) => r.ignored !== true && (r.status === 'keep' || r.status === 'discard'),
  );
  const baseline = firstSuccessfulRun(cur, segment);
  const base: NumberMap = { ...baseline?.metrics };

  if (knownMetrics !== undefined) {
    for (const sm of knownMetrics) {
      if (base[sm.name] !== undefined) {
        continue;
      }
      for (const r of cur) {
        const val = r.metrics[sm.name];
        if (val !== undefined) {
          base[sm.name] = val;
          break;
        }
      }
    }
  }
  return base;
}

export function computeConfidence(
  results: ReadonlyArray<ReconstructedRun>,
  segment: number,
  direction: Direction,
): number | null {
  const cur = currentSegmentResults(results, segment).filter(
    (r) =>
      r.ignored !== true &&
      (r.status === 'keep' || r.status === 'discard') &&
      Number.isFinite(r.metric) &&
      r.metric > 0,
  );
  if (cur.length < 3) {
    return null;
  }

  const values = cur.map((r) => r.metric);
  const median = sortedMedian(values);
  const deviations = values.map((v) => Math.abs(v - median));
  const mad = sortedMedian(deviations);

  const stepDeltas: Array<number> = [];
  for (let i = 1; i < values.length; i += 1) {
    const curr = values[i];
    const prev = values[i - 1];
    if (curr === undefined || prev === undefined) {
      continue;
    }
    const d = Math.abs(curr - prev);
    if (d > 0) {
      stepDeltas.push(d);
    }
  }
  const stepMedian = stepDeltas.length > 0 ? sortedMedian(stepDeltas) : 0;
  const noiseFloor = mad > 0 && stepMedian > 0 ? Math.min(mad, stepMedian) : mad || stepMedian;
  if (noiseFloor === 0) {
    return null;
  }

  const baseline = findBaselineMetric(results, segment);
  if (baseline === null) {
    return null;
  }

  let bestKept: number | null = null;
  let prevBestKept: number | null = null;
  for (const r of cur) {
    if (r.status === 'keep' && r.metric > 0) {
      if (bestKept === null) {
        bestKept = r.metric;
      } else if (isBetter(r.metric, bestKept, direction)) {
        prevBestKept = bestKept;
        bestKept = r.metric;
      }
    }
  }
  if (bestKept === null || bestKept === baseline) {
    return null;
  }

  const reference = prevBestKept ?? baseline;
  return Math.abs(bestKept - reference) / noiseFloor;
}

export function isAutoresearchShCommand(command: string): boolean {
  let cmd = command.trim();
  cmd = cmd.replace(/^(?:\w+=\S*\s+)+/, '');

  let prev: string;
  do {
    prev = cmd;
    cmd = cmd.replace(/^(?:env|time|nice|nohup)(?:\s+-\S+(?:\s+\d+)?)*\s+/, '');
  } while (cmd !== prev);

  return /^(?:(?:bash|sh|source)\s+(?:-\w+\s+)*)?(?:\/|\.{1,2}\/|[\w.-]+\/)*(?:autoresearch\.sh|\.auto\/measure\.sh)(?:\s|$)/.test(
    cmd,
  );
}
