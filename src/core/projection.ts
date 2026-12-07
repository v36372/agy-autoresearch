import type { NumberMap } from './json.ts';
import type { ReconstructedMetricDef, ReconstructedRun, RunStatus } from './jsonl.ts';
import {
  firstComparableBaseline,
  firstSuccessfulRun,
  reconstructJsonlState,
} from './jsonl.ts';
import type {
  CandidatePoint,
  CandidateSource,
  Direction,
  ObjectiveDef,
  SelectionStrategy,
} from './pareto.ts';
import {
  buildParetoCandidates,
  computeParetoFrontier,
  findGeoMeanBest,
  findValidBaseline,
} from './pareto.ts';

export interface SecondaryMetricView {
  baseline: number | null;
  best: number | null;
  better: boolean | null;
  deltaPct: number | null;
  direction: Direction;
  name: string;
  unit: string;
}

export interface LearningView {
  description: string;
  hypothesis?: string;
  learning?: string;
  run: number;
  status: RunStatus;
}

export interface AutoresearchView {
  baseline: {
    metric: number;
    metrics: NumberMap;
    run: number;
  } | null;
  best: {
    deltaPct: number | null;
    metric: number;
    metrics: NumberMap;
    overallDeltaPct: number | null;
    run: number;
  } | null;
  counts: {
    checks_failed: number;
    crash: number;
    discard: number;
    keep: number;
    total: number;
  };
  currentSegment: number;
  firstBaseline: {
    metric: number;
    run: number;
    segment: number;
  } | null;
  learnings: Array<LearningView>;
  name: string | null;
  primary: {
    direction: Direction;
    name: string;
    unit: string;
  };
  runs: Array<ReconstructedRun>;
  secondary: Array<SecondaryMetricView>;
}

export interface MetricChangeView {
  baseline: number | null;
  better: boolean | null;
  deltaPct: number | null;
  direction: Direction;
  name: string;
  unit: string;
  value: number | null;
  weight: number;
}

export interface ObjectivesView {
  baselineRun: number | null;
  frontierRuns: Array<number>;
  kneeDeltaPct: number | null;
  kneeRun: number | null;
  monitors: Array<MetricChangeView>;
  objectives: Array<MetricChangeView>;
  strategy: SelectionStrategy;
}

export interface ObjectiveSession {
  bestDirection: Direction;
  currentSegment: number;
  maxRegressionPercent: number | null;
  metricName: string;
  metricUnit: string;
  objectives: ReadonlyArray<ObjectiveDef>;
  results: ReadonlyArray<CandidateSource>;
  secondaryMetrics: ReadonlyArray<Pick<ReconstructedMetricDef, 'direction' | 'name' | 'unit'>>;
  selectionStrategy: SelectionStrategy;
}

export function isBetterMetric(current: number, best: number, direction: Direction): boolean {
  return direction === 'lower' ? current < best : current > best;
}

const HIGHER_IS_BETTER_RE =
  /(^|[\s_\-.])(tps|tok_?s|throughput|ops|qps|rps|fps|bw|bandwidth|gbps|gbs|tbs|hit_?rate|accept(ance)?|acc(uracy)?|score|f1|pass_?rate|speedup|util(ization)?)($|[\s_\-.])|tok\/s/i;
const LOWER_IS_BETTER_RE =
  /(^|[\s_\-.])(us|ms|sec|s|latency|lat|ttft|itl|tpot|time|duration|kb|mb|gb|mib|gib|bytes|mem|vram|hbm|rss|spill(s)?|stall(s)?|loss|err(or)?|ppl|perplexity|brier|kl)($|[\s_\-.])|µs/i;

export function resolveSecondaryDirection(
  sm: Pick<ReconstructedMetricDef, 'direction' | 'name' | 'unit'>,
  fallback: Direction,
): Direction {
  if (sm.direction === 'lower' || sm.direction === 'higher') {
    return sm.direction;
  }
  const haystack = `${sm.name} ${sm.unit}`.trim();
  if (HIGHER_IS_BETTER_RE.test(haystack)) {
    return 'higher';
  }
  if (LOWER_IS_BETTER_RE.test(haystack)) {
    return 'lower';
  }
  return fallback;
}

function deltaPercent(val: number, base: number): number | null {
  if (!Number.isFinite(val) || !Number.isFinite(base) || base === 0) {
    return null;
  }
  return ((val - base) / Math.abs(base)) * 100;
}

export function projectLog(jsonlText: string): AutoresearchView {
  const st = reconstructJsonlState(jsonlText);
  const cur = st.results.filter((r) => r.segment === st.currentSegment && r.ignored !== true);

  const counts = {
    checks_failed: 0,
    crash: 0,
    discard: 0,
    keep: 0,
    total: cur.length,
  };
  for (const r of cur) {
    counts[r.status] += 1;
  }

  const baseRun = firstSuccessfulRun(cur, st.currentSegment);
  const baseline =
    baseRun !== undefined
      ? { metric: baseRun.metric, metrics: { ...baseRun.metrics }, run: baseRun.run }
      : null;

  const firstBaseRun = firstComparableBaseline(
    st.results,
    st.metricName,
    st.metricUnit,
    st.bestDirection,
  );
  const firstBaseline =
    firstBaseRun !== undefined
      ? { metric: firstBaseRun.metric, run: firstBaseRun.run, segment: firstBaseRun.segment }
      : null;

  let bestRun: ReconstructedRun | null = null;
  for (const r of cur) {
    if (r.status === 'keep' && Number.isFinite(r.metric)) {
      if (bestRun === null || isBetterMetric(r.metric, bestRun.metric, st.bestDirection)) {
        bestRun = r;
      }
    }
  }

  const best =
    bestRun !== null
      ? {
          deltaPct: baseline !== null ? deltaPercent(bestRun.metric, baseline.metric) : null,
          metric: bestRun.metric,
          metrics: { ...bestRun.metrics },
          overallDeltaPct:
            firstBaseline !== null && firstBaseline.segment !== st.currentSegment
              ? deltaPercent(bestRun.metric, firstBaseline.metric)
              : null,
          run: bestRun.run,
        }
      : null;

  const secondary: Array<SecondaryMetricView> = st.secondaryMetrics.map((sm) => {
    const direction = resolveSecondaryDirection(sm, st.bestDirection);
    const bv = baseline?.metrics[sm.name] ?? null;
    const val = best?.metrics[sm.name] ?? null;
    const dPct = bv !== null && val !== null ? deltaPercent(val, bv) : null;
    const better =
      bv !== null && val !== null && val !== bv ? isBetterMetric(val, bv, direction) : null;
    return {
      baseline: bv,
      best: val,
      better,
      deltaPct: dPct,
      direction,
      name: sm.name,
      unit: sm.unit,
    };
  });

  const learnings: Array<LearningView> = [];
  for (const r of cur) {
    const hyp = typeof r.asi?.hypothesis === 'string' ? r.asi.hypothesis : undefined;
    const learn =
      typeof r.asi?.learning === 'string'
        ? r.asi.learning
        : typeof r.asi?.prev_learning === 'string'
          ? r.asi.prev_learning
          : undefined;
    if (hyp !== undefined || learn !== undefined || r.status === 'keep') {
      const item: LearningView = {
        description: r.description,
        run: r.run,
        status: r.status,
      };
      if (hyp !== undefined) {
        item.hypothesis = hyp;
      }
      if (learn !== undefined) {
        item.learning = learn;
      }
      learnings.push(item);
    }
  }

  return {
    baseline,
    best,
    counts,
    currentSegment: st.currentSegment,
    firstBaseline,
    learnings,
    name: st.name,
    primary: {
      direction: st.bestDirection,
      name: st.metricName,
      unit: st.metricUnit,
    },
    runs: st.results,
    secondary,
  };
}

type MetricDefinition = Pick<MetricChangeView, 'direction' | 'name' | 'unit' | 'weight'>;

function frontierRuns(
  session: ObjectiveSession,
  candidates: ReadonlyArray<CandidatePoint>,
): Array<number> {
  if (session.selectionStrategy !== 'pareto') {
    return [];
  }
  return computeParetoFrontier(candidates, session.objectives).frontier.map((c) => c.run);
}

function monitorDefinitions(session: ObjectiveSession): Array<MetricDefinition> {
  const objectiveNames = new Set(session.objectives.map((o) => o.name));
  const primary = {
    direction: session.bestDirection,
    name: session.metricName,
    unit: session.metricUnit,
  };
  const all = [primary, ...session.secondaryMetrics];
  const monitors: Array<MetricDefinition> = [];
  for (const def of all) {
    if (objectiveNames.has(def.name)) {
      continue;
    }
    monitors.push({
      direction: resolveSecondaryDirection(def, session.bestDirection),
      name: def.name,
      unit: def.unit,
      weight: 0,
    });
  }
  return monitors;
}

function finiteOrNull(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function metricChange(
  def: MetricDefinition,
  baseline: CandidatePoint | null,
  selected: CandidatePoint | null,
): MetricChangeView {
  const base = finiteOrNull(baseline?.values[def.name]);
  const value = finiteOrNull(selected?.values[def.name]);
  const comparable = base !== null && value !== null;
  return {
    ...def,
    baseline: base,
    better: comparable && value !== base ? isBetterMetric(value, base, def.direction) : null,
    deltaPct: comparable ? deltaPercent(value, base) : null,
    value,
  };
}

export function projectObjectives(session: ObjectiveSession): ObjectivesView | null {
  if (session.objectives.length < 2) {
    return null;
  }
  const candidates = buildParetoCandidates(
    session.results,
    session.currentSegment,
    session.metricName,
  );
  const knee = findGeoMeanBest(candidates, session.objectives, session.maxRegressionPercent);
  const baseline = knee?.baseline ?? findValidBaseline(candidates, session.objectives);
  const selected = knee?.best ?? null;
  return {
    baselineRun: baseline?.run ?? null,
    frontierRuns: frontierRuns(session, candidates),
    kneeDeltaPct: knee?.score.deltaPct ?? null,
    kneeRun: selected?.run ?? null,
    monitors: monitorDefinitions(session).map((def) => metricChange(def, baseline, selected)),
    objectives: session.objectives.map((o) =>
      metricChange(
        { direction: o.direction, name: o.name, unit: o.unit ?? '', weight: o.weight ?? 1 },
        baseline,
        selected,
      ),
    ),
    strategy: session.selectionStrategy,
  };
}
