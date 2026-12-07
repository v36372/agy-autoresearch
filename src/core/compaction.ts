import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { JsonObject } from './json.ts';
import type { ReconstructedJsonlState, ReconstructedRun, RunStatus } from './jsonl.ts';
import {
  firstComparableBaseline,
  firstSuccessfulRun,
  reconstructJsonlState,
} from './jsonl.ts';
import type { Direction } from './pareto.ts';
import { sessionFilePath } from './paths.ts';
import { timingSummary } from './timing.ts';

const RECENT_RUN_LIMIT = 50;
const STATUS_WIDTH = 'checks_failed'.length;

type StatusCounts = Record<RunStatus, number>;

export interface AutoresearchSummaryPaths {
  ideasPath: string;
  jsonlPath: string;
  mdPath: string;
  workDir: string;
}

export function autoresearchSummaryPathsFor(workDir: string): AutoresearchSummaryPaths {
  return {
    ideasPath: sessionFilePath(workDir, 'ideas'),
    jsonlPath: sessionFilePath(workDir, 'log'),
    mdPath: sessionFilePath(workDir, 'prompt'),
    workDir,
  };
}

function readFileOrEmpty(filePath: string): string {
  if (!existsSync(filePath)) {
    return '';
  }
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function readTrimmedFile(filePath: string): string {
  return readFileOrEmpty(filePath).trim();
}

function currentSegmentRuns(state: ReconstructedJsonlState): Array<ReconstructedRun> {
  return state.results.filter((run) => run.segment === state.currentSegment && run.ignored !== true);
}

function countByStatus(runs: ReadonlyArray<ReconstructedRun>): StatusCounts {
  const counts: StatusCounts = { checks_failed: 0, crash: 0, discard: 0, keep: 0 };
  for (const run of runs) {
    counts[run.status] += 1;
  }
  return counts;
}

function runCountLine(runs: ReadonlyArray<ReconstructedRun>): string {
  if (runs.length === 0) {
    return 'Runs so far: 0';
  }
  const counts = countByStatus(runs);
  const parts = [`${counts.keep} keep`];
  if (counts.discard > 0) {
    parts.push(`${counts.discard} discard`);
  }
  if (counts.crash > 0) {
    parts.push(`${counts.crash} crash`);
  }
  if (counts.checks_failed > 0) {
    parts.push(`${counts.checks_failed} checks_failed`);
  }
  return `Runs so far: ${runs.length} (${parts.join(' · ')})`;
}

function formatMetric(value: number): string {
  if (!Number.isFinite(value)) {
    return '—';
  }
  if (Number.isInteger(value)) {
    return String(value);
  }
  return value.toFixed(2);
}

function formatMetricWithUnit(value: number, unit: string): string {
  return `${formatMetric(value)}${unit}`;
}

function formatDelta(value: number, baseline: number | null): string {
  if (baseline === null || baseline === 0 || value === baseline) {
    return '';
  }
  const pct = ((value - baseline) / Math.abs(baseline)) * 100;
  const sign = pct > 0 ? '+' : '';
  return ` (${sign}${pct.toFixed(1)}%)`;
}

function isBetter(value: number, current: number, direction: Direction): boolean {
  return direction === 'lower' ? value < current : value > current;
}

function bestRun(
  runs: ReadonlyArray<ReconstructedRun>,
  direction: Direction,
): ReconstructedRun | null {
  let best: ReconstructedRun | null = null;
  for (const run of runs) {
    if (run.status !== 'keep' || !Number.isFinite(run.metric)) {
      continue;
    }
    if (best === null || isBetter(run.metric, best.metric, direction)) {
      best = run;
    }
  }
  return best;
}

function baselineAndBestLines(
  runs: ReadonlyArray<ReconstructedRun>,
  state: ReconstructedJsonlState,
): Array<string> {
  const unit = state.metricUnit;
  const baseline = runs.find((run) => run.status === 'keep' && Number.isFinite(run.metric));
  if (baseline === undefined) {
    return [];
  }
  const lines = [`Baseline (#${baseline.run}): ${formatMetricWithUnit(baseline.metric, unit)}`];
  const best = bestRun(runs, state.bestDirection);
  if (best !== null && best.run !== baseline.run) {
    let bestLine = `Best     (#${best.run}): ${formatMetricWithUnit(best.metric, unit)}${formatDelta(best.metric, baseline.metric)}`;
    const original = firstComparableBaseline(
      state.results,
      state.metricName,
      state.metricUnit,
      state.bestDirection,
    );
    if (original !== undefined && original.segment !== state.currentSegment && original.metric !== 0) {
      const pct = ((best.metric - original.metric) / Math.abs(original.metric)) * 100;
      bestLine += ` (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}% from first baseline)`;
    }
    lines.push(bestLine);
  }
  return lines;
}

function headerSection(): string {
  return [
    '# Autoresearch Compaction Summary',
    '',
    'The conversation history was compacted; the persisted autoresearch state below is the source of truth.',
    'Continue the experiment loop using only what is included here plus the live tools.',
  ].join('\n');
}

function sessionSection(state: ReconstructedJsonlState): string {
  const runs = currentSegmentRuns(state);
  return [
    '## Session',
    '',
    `Goal: ${state.name ?? '—'}`,
    `Metric: ${state.metricName} — ${state.bestDirection} is better`,
    runCountLine(runs),
    ...baselineAndBestLines(runs, state),
  ].join('\n');
}

function milestonesSection(state: ReconstructedJsonlState): string {
  const kept = currentSegmentRuns(state).filter(
    (run) => run.status === 'keep' && Number.isFinite(run.metric),
  );
  const baseline = kept[0];
  if (kept.length <= 1 || baseline === undefined) {
    return '';
  }
  const lines = kept.slice(-15).map((run) => {
    const finding =
      typeof run.asi?.finding === 'string' && run.asi.finding.trim().length > 0
        ? ` — ${run.asi.finding.trim().slice(0, 180)}`
        : '';
    const desc = run.description.length > 0 ? run.description : '(no description)';
    return `- #${run.run} ${formatMetricWithUnit(run.metric, state.metricUnit)}${formatDelta(run.metric, baseline.metric)}: ${desc}${finding}`;
  });
  return `## Kept Milestones (current segment)\n\n${lines.join('\n')}`;
}

function readablePath(workDir: string, filePath: string): string {
  const relative = path.relative(workDir, filePath);
  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    return filePath;
  }
  return relative;
}

function rulesSection(workDir: string, mdPath: string): string {
  const content = readTrimmedFile(mdPath);
  if (content.length === 0) {
    return '';
  }
  return `## Experiment Rules (${readablePath(workDir, mdPath)})\n\n${content}`;
}

function ideasSection(workDir: string, ideasPath: string): string {
  const content = readTrimmedFile(ideasPath);
  if (content.length === 0) {
    return '';
  }
  return `## Ideas Backlog (${readablePath(workDir, ideasPath)})\n\n${content}`;
}

function baselineFor(run: ReconstructedRun, all: ReadonlyArray<ReconstructedRun>): number | null {
  if (run.status === 'crash' || run.status === 'checks_failed') {
    return null;
  }
  return firstSuccessfulRun(all, run.segment)?.metric ?? null;
}

function formatAsiField(asi: JsonObject, key: string, label: string): string {
  const value = asi[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    return '';
  }
  return `${label}: ${value.trim()}`;
}

function formatRunLine(run: ReconstructedRun, baseline: number | null): string {
  const head = `#${run.run} ${run.status.padEnd(STATUS_WIDTH)} ${formatMetric(run.metric)}${formatDelta(run.metric, baseline)}`;
  const parts = [head];
  if (run.description.length > 0) {
    parts.push(`desc: ${run.description}`);
  }
  if (run.timing !== undefined) {
    parts.push(timingSummary(run.timing));
  }
  if (run.asi !== undefined) {
    for (const [key, label] of [
      ['hypothesis', 'hyp'],
      ['next_action_hint', 'next'],
      ['rollback_reason', 'rollback'],
    ] as const) {
      const formatted = formatAsiField(run.asi, key, label);
      if (formatted.length > 0) {
        parts.push(formatted);
      }
    }
  }
  return parts.join(' | ');
}

function recentRunsSection(
  state: ReconstructedJsonlState,
  workDir: string,
  jsonlPath: string,
): string {
  const runs = state.results.slice(-RECENT_RUN_LIMIT);
  if (runs.length === 0) {
    return '## Recent Runs\n\nNo runs yet — start with the first hypothesis.';
  }
  const lines = runs.map((run) => formatRunLine(run, baselineFor(run, state.results)));
  return [
    `## Recent Runs (last ${runs.length})`,
    '',
    'Format: `#run status metric (delta) | desc | hyp: ... | next: ... | rollback: ...`',
    '',
    ...lines,
    '',
    `If you need more details, read additional lines from ${readablePath(workDir, jsonlPath)}.`,
  ].join('\n');
}

function nextStepSection(): string {
  return [
    '## Next Step',
    '',
    'Pick the most promising hypothesis (from the ideas backlog or the latest `next:` hints in recent runs)',
    'and run the next experiment immediately. Do not stop until interrupted.',
  ].join('\n');
}

export function buildAutoresearchCompactionSummary(paths: AutoresearchSummaryPaths): string {
  const state = reconstructJsonlState(readFileOrEmpty(paths.jsonlPath));
  const sections = [
    headerSection(),
    sessionSection(state),
    milestonesSection(state),
    rulesSection(paths.workDir, paths.mdPath),
    ideasSection(paths.workDir, paths.ideasPath),
    recentRunsSection(state, paths.workDir, paths.jsonlPath),
    nextStepSection(),
  ].filter(Boolean);
  return sections.join('\n\n');
}
