import type { JsonObject, NumberMap } from './json.ts';
import { isJsonObject, parseJsonObject } from './json.ts';
import type { Direction, ObjectiveDef, SelectionStrategy } from './pareto.ts';
import type { ExperimentTiming } from './timing.ts';
import { parseTiming } from './timing.ts';

export interface DirectionMap {
  [key: string]: Direction | undefined;
}

export interface AutoresearchConfigEntry extends JsonObject {
  type: 'config';
}

export interface AutoresearchRunEntry extends JsonObject {
  run: number;
}

export interface ReconstructedMetricDef {
  direction?: Direction;
  name: string;
  unit: string;
}

export type RunStatus = 'checks_failed' | 'crash' | 'discard' | 'keep';

export interface ReconstructedRun {
  asi?: JsonObject;
  commit: string;
  confidence: number | null;
  description: string;
  direction?: Direction;
  ignored?: boolean;
  ignoreReason?: string;
  metric: number;
  metricName?: string;
  metrics: NumberMap;
  metricUnit?: string;
  run: number;
  segment: number;
  status: RunStatus;
  timestamp: number;
  timing?: ExperimentTiming;
}

export interface ReconstructedJsonlState {
  bestDirection: Direction;
  currentSegment: number;
  experimentTimeGoalSeconds?: number;
  maxIterations?: number | null;
  maxRegressionPercent?: number | null;
  metricName: string;
  metricUnit: string;
  name: string | null;
  objectiveDirections?: DirectionMap;
  objectives: Array<ObjectiveDef>;
  objectiveWeights?: NumberMap;
  results: Array<ReconstructedRun>;
  secondaryMetrics: Array<ReconstructedMetricDef>;
  selectionStrategy?: SelectionStrategy;
}

const DEFAULT_METRIC_NAME = 'metric';
const DEFAULT_METRIC_UNIT = '';
const DEFAULT_DIRECTION: Direction = 'lower';

export function firstSuccessfulRun<
  T extends { ignored?: boolean; metric: number; segment: number; status: string },
>(runs: ReadonlyArray<T>, segment: number): T | undefined {
  return runs.find(
    (run) =>
      run.ignored !== true &&
      run.segment === segment &&
      run.status === 'keep' &&
      Number.isFinite(run.metric),
  );
}

export function firstComparableBaseline<
  T extends {
    direction?: string;
    ignored?: boolean;
    metric: number;
    metricName?: string;
    metricUnit?: string;
    segment: number;
    status: string;
  },
>(runs: ReadonlyArray<T>, metricName: string, metricUnit: string, direction: string): T | undefined {
  return runs.find(
    (run) =>
      run.ignored !== true &&
      run.status === 'keep' &&
      Number.isFinite(run.metric) &&
      run.metricName === metricName &&
      run.metricUnit === metricUnit &&
      run.direction === direction,
  );
}

function nonEmptyLines(text: string): Array<string> {
  return text.split('\n').filter(Boolean);
}

export function inferMetricUnit(name: string): string {
  if (name.endsWith('µs')) {
    return 'µs';
  }
  if (name.endsWith('_ms')) {
    return 'ms';
  }
  if (name.endsWith('_s') || name.endsWith('_sec')) {
    return 's';
  }
  if (name.endsWith('_kb')) {
    return 'kb';
  }
  if (name.endsWith('_mb')) {
    return 'mb';
  }
  return '';
}

function metricMapFrom(value: unknown): NumberMap {
  if (!isJsonObject(value)) {
    return {};
  }
  const metrics: NumberMap = {};
  for (const [name, metric] of Object.entries(value)) {
    if (typeof metric === 'number' && Number.isFinite(metric)) {
      metrics[name] = metric;
    }
  }
  return metrics;
}

function statusFrom(value: unknown): RunStatus {
  if (value === 'discard') {
    return 'discard';
  }
  if (value === 'crash') {
    return 'crash';
  }
  if (value === 'checks_failed') {
    return 'checks_failed';
  }
  return 'keep';
}

function asiFrom(value: unknown): JsonObject | undefined {
  return isJsonObject(value) ? value : undefined;
}

function objectivesFrom(value: unknown): Array<ObjectiveDef> {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: Array<ObjectiveDef> = [];
  for (const item of value) {
    if (!isJsonObject(item) || typeof item.name !== 'string' || item.name.trim().length === 0) {
      continue;
    }
    const def: ObjectiveDef = {
      direction: item.direction === 'higher' ? 'higher' : 'lower',
      name: item.name.trim(),
      unit: typeof item.unit === 'string' ? item.unit : '',
    };
    if (typeof item.weight === 'number' && Number.isFinite(item.weight) && item.weight > 0) {
      def.weight = item.weight;
    }
    if (
      typeof item.minDeltaPercent === 'number' &&
      Number.isFinite(item.minDeltaPercent) &&
      item.minDeltaPercent > 0
    ) {
      def.minDeltaPercent = item.minDeltaPercent;
    }
    out.push(def);
  }
  return out;
}

function weightsFrom(value: unknown): NumberMap | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const out: NumberMap = {};
  let count = 0;
  for (const [k, w] of Object.entries(value)) {
    if (typeof w === 'number' && Number.isFinite(w)) {
      out[k] = w;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function directionsFrom(value: unknown): DirectionMap | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const out: DirectionMap = {};
  let count = 0;
  for (const [k, d] of Object.entries(value)) {
    if (d === 'lower' || d === 'higher') {
      out[k] = d;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function updateConfig(state: ReconstructedJsonlState, entry: AutoresearchConfigEntry): void {
  if (typeof entry.name === 'string') {
    state.name = entry.name;
  }
  if (typeof entry.metricName === 'string') {
    state.metricName = entry.metricName;
  }
  if (typeof entry.metricUnit === 'string') {
    state.metricUnit = entry.metricUnit;
  }
  if (entry.bestDirection === 'lower' || entry.bestDirection === 'higher') {
    state.bestDirection = entry.bestDirection;
  }
  if (Array.isArray(entry.objectives)) {
    state.objectives = objectivesFrom(entry.objectives);
  }
  if (entry.selectionStrategy === 'geomean' || entry.selectionStrategy === 'pareto') {
    state.selectionStrategy = entry.selectionStrategy;
    state.objectiveWeights = weightsFrom(entry.objectiveWeights);
    state.objectiveDirections = directionsFrom(entry.objectiveDirections);
  }
  if (
    entry.maxRegressionPercent === null ||
    (typeof entry.maxRegressionPercent === 'number' && entry.maxRegressionPercent > 0)
  ) {
    state.maxRegressionPercent = entry.maxRegressionPercent;
  }
  if (
    entry.maxIterations === null ||
    (typeof entry.maxIterations === 'number' && entry.maxIterations > 0)
  ) {
    state.maxIterations = entry.maxIterations;
  }
  if (typeof entry.experimentTimeGoalSeconds === 'number' && entry.experimentTimeGoalSeconds > 0) {
    state.experimentTimeGoalSeconds = entry.experimentTimeGoalSeconds;
  }
}

function nextSegment(state: ReconstructedJsonlState, segment: number): number {
  if (state.results.length === 0) {
    return segment;
  }
  state.secondaryMetrics = [];
  return segment + 1;
}

function runFrom(entry: AutoresearchRunEntry, segment: number): ReconstructedRun {
  return {
    asi: asiFrom(entry.asi),
    commit: typeof entry.commit === 'string' ? entry.commit : '',
    confidence: typeof entry.confidence === 'number' ? entry.confidence : null,
    description: typeof entry.description === 'string' ? entry.description : '',
    metric: typeof entry.metric === 'number' ? entry.metric : 0,
    metrics: metricMapFrom(entry.metrics),
    run: entry.run,
    segment,
    status: statusFrom(entry.status),
    timestamp: typeof entry.timestamp === 'number' ? entry.timestamp : 0,
    timing: parseTiming(entry.timing),
  };
}

function registerSecondaryMetrics(state: ReconstructedJsonlState, metrics: NumberMap): void {
  for (const name of Object.keys(metrics)) {
    if (state.secondaryMetrics.some((m) => m.name === name)) {
      continue;
    }
    state.secondaryMetrics.push({ name, unit: inferMetricUnit(name) });
  }
}

export function parseJsonlEntry(line: string): JsonObject | null {
  return parseJsonObject(line);
}

export function isAutoresearchConfigEntry(
  entry: JsonObject | null,
): entry is AutoresearchConfigEntry {
  return entry !== null && entry.type === 'config';
}

export function isAutoresearchRunEntry(entry: JsonObject | null): entry is AutoresearchRunEntry {
  return (
    entry !== null &&
    typeof entry.run === 'number' &&
    entry.type !== 'ignore' &&
    entry.type !== 'unignore'
  );
}

function firstConfigEntry(jsonlContent: string): AutoresearchConfigEntry | null {
  for (const line of nonEmptyLines(jsonlContent)) {
    const entry = parseJsonlEntry(line);
    if (isAutoresearchConfigEntry(entry)) {
      return entry;
    }
  }
  return null;
}

export function hasAutoresearchConfigHeader(jsonlContent: string): boolean {
  return firstConfigEntry(jsonlContent) !== null;
}

export function extractAutoresearchSessionName(jsonlContent: string): string {
  const name = firstConfigEntry(jsonlContent)?.name;
  return typeof name === 'string' && name.length > 0 ? name : 'Autoresearch';
}

export function reconstructJsonlState(jsonlContent: string): ReconstructedJsonlState {
  const state: ReconstructedJsonlState = {
    bestDirection: DEFAULT_DIRECTION,
    currentSegment: 0,
    metricName: DEFAULT_METRIC_NAME,
    metricUnit: DEFAULT_METRIC_UNIT,
    name: null,
    objectives: [],
    results: [],
    secondaryMetrics: [],
  };
  let segment = 0;

  for (const line of nonEmptyLines(jsonlContent)) {
    const entry = parseJsonlEntry(line);
    if (entry === null) {
      continue;
    }

    if (isAutoresearchConfigEntry(entry)) {
      const shouldReset = entry.resetBaseline !== false;
      updateConfig(state, entry);
      if (shouldReset) {
        segment = nextSegment(state, segment);
        state.currentSegment = segment;
      }
      continue;
    }
    if (entry.type === 'ignore' && typeof entry.run === 'number') {
      const target = state.results.find((r) => r.run === entry.run);
      if (target !== undefined) {
        target.ignored = true;
        target.ignoreReason = typeof entry.reason === 'string' ? entry.reason : undefined;
      }
      continue;
    }
    if (entry.type === 'unignore' && typeof entry.run === 'number') {
      const target = state.results.find((r) => r.run === entry.run);
      if (target !== undefined) {
        target.ignored = false;
        target.ignoreReason = undefined;
      }
      continue;
    }

    if (!isAutoresearchRunEntry(entry)) {
      continue;
    }

    const run = runFrom(entry, segment);
    run.metricName = state.metricName;
    run.metricUnit = state.metricUnit;
    run.direction = state.bestDirection;
    state.results.push(run);
    registerSecondaryMetrics(state, run.metrics);
  }

  return state;
}
