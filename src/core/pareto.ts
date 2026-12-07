import type { NumberMap } from './json.ts';

export type Direction = 'higher' | 'lower';
export type SelectionStrategy = 'geomean' | 'pareto';

export interface ObjectiveDef {
  direction: Direction;
  minDeltaPercent?: number;
  name: string;
  unit?: string;
  weight?: number;
}

export interface CandidatePoint {
  commit: string;
  description: string;
  run: number;
  values: NumberMap;
}

export interface ParetoFrontier {
  champions: Record<string, CandidatePoint>;
  frontier: Array<CandidatePoint>;
  objectives: Array<ObjectiveDef>;
}

export interface CrossoverSuggestion {
  left: CandidatePoint;
  leftObjective: string;
  right: CandidatePoint;
  rightObjective: string;
}

export interface GeoMeanScore {
  deltaPct: number;
  perObjectiveGainPct: NumberMap;
  perObjectiveRawPct: NumberMap;
  ratio: number;
  violatedFloors: Array<{ name: string; regressionPct: number }>;
}

export interface CandidateSource {
  commit: string;
  description: string;
  ignored?: boolean;
  metric: number;
  metrics?: NumberMap;
  segment: number;
  status: string;
}

export const FRONTIER_BRANCH_PREFIX = 'autoresearch/frontier/run-';

export function frontierBranchName(run: number): string {
  return `${FRONTIER_BRANCH_PREFIX}${run}`;
}

export function buildParetoCandidates(
  results: ReadonlyArray<CandidateSource>,
  segment: number,
  primaryName: string,
): Array<CandidatePoint> {
  const out: Array<CandidatePoint> = [];
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (r === undefined || r.ignored === true || r.segment !== segment || r.status !== 'keep') {
      continue;
    }
    const values: NumberMap = { ...r.metrics };
    values[primaryName] = r.metric;
    out.push({
      commit: r.commit,
      description: r.description,
      run: i + 1,
      values,
    });
  }
  return out;
}

function isStrictlyBetter(a: number, b: number, dir: Direction): boolean {
  return dir === 'lower' ? a < b : a > b;
}

function isAtLeastAsGood(a: number, b: number, dir: Direction): boolean {
  return dir === 'lower' ? a <= b : a >= b;
}

export function hasValidObjectives(
  values: NumberMap,
  objectives: ReadonlyArray<ObjectiveDef>,
): boolean {
  return objectives.every((o) => {
    const v = values[o.name];
    if (v === undefined || !Number.isFinite(v)) {
      return false;
    }
    if (o.direction === 'higher' && v <= 0) {
      return false;
    }
    if (o.direction === 'lower' && v < 0) {
      return false;
    }
    return true;
  });
}

export function computeGeoMeanScore(
  candidate: NumberMap,
  baseline: NumberMap,
  objectives: ReadonlyArray<ObjectiveDef>,
  maxRegressionPercent?: number | null,
): GeoMeanScore | null {
  if (!hasValidObjectives(candidate, objectives) || !hasValidObjectives(baseline, objectives)) {
    return null;
  }

  let weightSum = 0;
  let logSum = 0;
  const perObjectiveGainPct: NumberMap = {};
  const perObjectiveRawPct: NumberMap = {};
  const violatedFloors: Array<{ name: string; regressionPct: number }> = [];

  for (const obj of objectives) {
    const vc = candidate[obj.name];
    const vb = baseline[obj.name];
    if (vc === undefined || vb === undefined || vc <= 0 || vb <= 0) {
      return null;
    }
    const w =
      typeof obj.weight === 'number' && Number.isFinite(obj.weight) && obj.weight > 0
        ? obj.weight
        : 1;
    const r = obj.direction === 'higher' ? vc / vb : vb / vc;
    weightSum += w;
    logSum += w * Math.log(r);

    const rawPct = ((vc - vb) / Math.abs(vb)) * 100;
    const gainPct = (r - 1) * 100;
    perObjectiveRawPct[obj.name] = rawPct;
    perObjectiveGainPct[obj.name] = gainPct;

    if (typeof maxRegressionPercent === 'number' && maxRegressionPercent > 0) {
      const regressionPct = (1 - r) * 100;
      if (regressionPct > maxRegressionPercent) {
        violatedFloors.push({ name: obj.name, regressionPct });
      }
    }
  }

  if (weightSum <= 0) {
    return null;
  }
  const ratio = Math.exp(logSum / weightSum);
  return {
    deltaPct: (ratio - 1) * 100,
    perObjectiveGainPct,
    perObjectiveRawPct,
    ratio,
    violatedFloors,
  };
}

export function findValidBaseline(
  candidates: ReadonlyArray<CandidatePoint>,
  objectives: ReadonlyArray<ObjectiveDef>,
): CandidatePoint | null {
  return candidates.find((c) => hasValidObjectives(c.values, objectives)) ?? null;
}

export function findGeoMeanBest(
  candidates: ReadonlyArray<CandidatePoint>,
  objectives: ReadonlyArray<ObjectiveDef>,
  maxRegressionPercent?: number | null,
): { baseline: CandidatePoint; best: CandidatePoint; score: GeoMeanScore } | null {
  const baseline = findValidBaseline(candidates, objectives);
  if (baseline === null) {
    return null;
  }

  let best = baseline;
  let bestScore = computeGeoMeanScore(
    baseline.values,
    baseline.values,
    objectives,
    maxRegressionPercent,
  );
  if (bestScore === null) {
    return null;
  }

  for (const c of candidates) {
    const sc = computeGeoMeanScore(c.values, baseline.values, objectives, maxRegressionPercent);
    if (sc === null || sc.violatedFloors.length > 0) {
      continue;
    }
    if (sc.ratio > bestScore.ratio) {
      best = c;
      bestScore = sc;
    }
  }
  return { baseline, best, score: bestScore };
}

function formatPercentValue(pct: number): string {
  const rounded = Number(pct.toFixed(2));
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(2)}%`;
}

export function computeGeoMeanMinDeltaPercent(objectives: ReadonlyArray<ObjectiveDef>): number {
  let weightSum = 0;
  for (const obj of objectives) {
    const w =
      typeof obj.weight === 'number' && Number.isFinite(obj.weight) && obj.weight > 0
        ? obj.weight
        : 1;
    weightSum += w;
  }
  if (weightSum <= 0) {
    return 0;
  }

  let variance = 0;
  for (const obj of objectives) {
    const deltaPct =
      typeof obj.minDeltaPercent === 'number' &&
      Number.isFinite(obj.minDeltaPercent) &&
      obj.minDeltaPercent > 0
        ? obj.minDeltaPercent
        : 0;
    if (deltaPct <= 0) {
      continue;
    }
    const w =
      typeof obj.weight === 'number' && Number.isFinite(obj.weight) && obj.weight > 0
        ? obj.weight
        : 1;
    const term = (w / weightSum) * Math.log(1 + deltaPct / 100);
    variance += term * term;
  }
  if (variance <= 0) {
    return 0;
  }
  return (Math.exp(Math.sqrt(variance)) - 1) * 100;
}

export type GeoMeanVerdict =
  | { reason: string; score: GeoMeanScore | null; status: 'discard' }
  | { score: GeoMeanScore; status: 'keep' };

export function classifyGeoMeanCandidate(
  candidate: NumberMap,
  existingKept: ReadonlyArray<CandidatePoint>,
  objectives: ReadonlyArray<ObjectiveDef>,
  maxRegressionPercent?: number | null,
  keepOnTie = false,
): GeoMeanVerdict {
  if (!hasValidObjectives(candidate, objectives)) {
    return { reason: 'invalid or zero objective value', score: null, status: 'discard' };
  }
  const bestSoFar = findGeoMeanBest(existingKept, objectives, maxRegressionPercent);
  if (bestSoFar === null) {
    const selfScore = computeGeoMeanScore(candidate, candidate, objectives, null);
    if (selfScore === null) {
      return { reason: 'invalid objective baseline', score: null, status: 'discard' };
    }
    return { score: selfScore, status: 'keep' };
  }
  const score = computeGeoMeanScore(
    candidate,
    bestSoFar.baseline.values,
    objectives,
    maxRegressionPercent,
  );
  if (score === null) {
    return { reason: 'invalid objective ratio', score: null, status: 'discard' };
  }
  if (score.violatedFloors.length > 0) {
    const desc = score.violatedFloors
      .map((f) => `${f.name} (-${f.regressionPct.toFixed(1)}%)`)
      .join(', ');
    return { reason: `exceeded max regression floor: ${desc}`, score, status: 'discard' };
  }
  const improvementPct = (score.ratio / bestSoFar.score.ratio - 1) * 100;
  const minDelta = computeGeoMeanMinDeltaPercent(objectives);
  if (score.ratio > bestSoFar.score.ratio && (minDelta <= 0 || improvementPct >= minDelta)) {
    return { score, status: 'keep' };
  }
  if (keepOnTie && Math.abs(improvementPct) < 1e-6) {
    return { score, status: 'keep' };
  }
  const reason =
    improvementPct > 0
      ? `geo-mean gain +${improvementPct.toFixed(2)}% below effective min_delta_percent (${formatPercentValue(minDelta)})`
      : Math.abs(improvementPct) < 1e-6
        ? `geo-mean tied best (${bestSoFar.score.deltaPct >= 0 ? '+' : ''}${bestSoFar.score.deltaPct.toFixed(1)}%; pass keep_on_tie: true to keep)`
        : `geo-mean ${score.deltaPct >= 0 ? '+' : ''}${score.deltaPct.toFixed(1)}% did not beat best (${bestSoFar.score.deltaPct >= 0 ? '+' : ''}${bestSoFar.score.deltaPct.toFixed(1)}%)`;
  return { reason, score, status: 'discard' };
}

export function dominates(
  a: NumberMap,
  b: NumberMap,
  objectives: ReadonlyArray<ObjectiveDef>,
): boolean {
  let strictlyBetterOnOne = false;
  for (const obj of objectives) {
    const va = a[obj.name];
    const vb = b[obj.name];
    if (va === undefined || vb === undefined || !Number.isFinite(va) || !Number.isFinite(vb)) {
      return false;
    }
    if (!isAtLeastAsGood(va, vb, obj.direction)) {
      return false;
    }
    if (isStrictlyBetter(va, vb, obj.direction)) {
      strictlyBetterOnOne = true;
    }
  }
  return strictlyBetterOnOne;
}

function isExactTie(
  a: NumberMap,
  b: NumberMap,
  objectives: ReadonlyArray<ObjectiveDef>,
): boolean {
  return objectives.every((o) => a[o.name] === b[o.name]);
}

function clearsNoiseMargin(
  candidate: NumberMap,
  existing: NumberMap,
  objectives: ReadonlyArray<ObjectiveDef>,
): boolean {
  for (const obj of objectives) {
    const vc = candidate[obj.name];
    const ve = existing[obj.name];
    if (vc === undefined || ve === undefined || !Number.isFinite(vc) || !Number.isFinite(ve)) {
      continue;
    }
    if (!isStrictlyBetter(vc, ve, obj.direction)) {
      continue;
    }
    const minPct = obj.minDeltaPercent ?? 0;
    if (minPct <= 0 || ve === 0) {
      return true;
    }
    const relPct = (Math.abs(vc - ve) / Math.abs(ve)) * 100;
    if (relPct >= minPct) {
      return true;
    }
  }
  return false;
}

export type CandidateVerdict =
  | { dominatedBy: Array<number>; isTie: boolean; reason: string; status: 'discard' }
  | { dominatedRuns: Array<number>; status: 'keep' };

export function classifyCandidate(
  candidate: NumberMap,
  currentFrontier: ReadonlyArray<CandidatePoint>,
  objectives: ReadonlyArray<ObjectiveDef>,
  keepOnTie = false,
): CandidateVerdict {
  if (!hasValidObjectives(candidate, objectives)) {
    return {
      dominatedBy: [],
      isTie: false,
      reason: 'invalid or zero objective value',
      status: 'discard',
    };
  }

  const dominatedBy: Array<number> = [];
  for (const existing of currentFrontier) {
    if (dominates(existing.values, candidate, objectives)) {
      dominatedBy.push(existing.run);
    }
  }
  if (dominatedBy.length > 0) {
    const runs = dominatedBy.map((n) => `#${n}`).join(', ');
    return {
      dominatedBy,
      isTie: false,
      reason: `dominated by frontier run${dominatedBy.length > 1 ? 's' : ''} ${runs}`,
      status: 'discard',
    };
  }

  if (!keepOnTie) {
    const tied = currentFrontier.filter((e) => isExactTie(e.values, candidate, objectives));
    if (tied.length > 0) {
      const runs = tied.map((t) => `#${t.run}`).join(', ');
      return {
        dominatedBy: tied.map((t) => t.run),
        isTie: true,
        reason: `exact tie with frontier run${tied.length > 1 ? 's' : ''} ${runs} (pass keep_on_tie: true to keep)`,
        status: 'discard',
      };
    }
    const hasNoiseMargin = objectives.some((o) => (o.minDeltaPercent ?? 0) > 0);
    if (hasNoiseMargin && currentFrontier.length > 0) {
      const withinNoiseOf = currentFrontier.filter(
        (e) => !clearsNoiseMargin(candidate, e.values, objectives),
      );
      if (withinNoiseOf.length > 0) {
        const runs = withinNoiseOf.map((w) => `#${w.run}`).join(', ');
        return {
          dominatedBy: withinNoiseOf.map((w) => w.run),
          isTie: true,
          reason: `within min_delta_percent noise margin of frontier run${withinNoiseOf.length > 1 ? 's' : ''} ${runs}`,
          status: 'discard',
        };
      }
    }
  }

  const dominatedRuns: Array<number> = [];
  for (const existing of currentFrontier) {
    if (dominates(candidate, existing.values, objectives)) {
      dominatedRuns.push(existing.run);
    }
  }
  return { dominatedRuns, status: 'keep' };
}

export function computeParetoFrontier(
  candidates: ReadonlyArray<CandidatePoint>,
  objectives: ReadonlyArray<ObjectiveDef>,
): ParetoFrontier {
  let frontier: Array<CandidatePoint> = [];

  for (const c of candidates) {
    if (!hasValidObjectives(c.values, objectives)) {
      continue;
    }
    const verdict = classifyCandidate(c.values, frontier, objectives, false);
    if (verdict.status === 'keep') {
      const pruned = new Set(verdict.dominatedRuns);
      frontier = [...frontier.filter((f) => !pruned.has(f.run)), c];
    }
  }

  const champions: Record<string, CandidatePoint> = {};
  for (const obj of objectives) {
    let best: CandidatePoint | null = null;
    for (const pt of frontier) {
      const candidateVal = pt.values[obj.name];
      const bestVal = best?.values[obj.name];
      if (
        candidateVal !== undefined &&
        (best === null ||
          bestVal === undefined ||
          isStrictlyBetter(candidateVal, bestVal, obj.direction))
      ) {
        best = pt;
      }
    }
    if (best !== null) {
      champions[obj.name] = best;
    }
  }

  return { champions, frontier, objectives: [...objectives] };
}

export function findCrossoverPair(pf: ParetoFrontier): CrossoverSuggestion | null {
  const entries = Object.entries(pf.champions);
  for (let i = 0; i < entries.length; i += 1) {
    const leftEntry = entries[i];
    if (leftEntry === undefined) {
      continue;
    }
    for (let j = i + 1; j < entries.length; j += 1) {
      const rightEntry = entries[j];
      if (rightEntry === undefined) {
        continue;
      }
      const [objA, candA] = leftEntry;
      const [objB, candB] = rightEntry;
      if (candA.run !== candB.run) {
        return {
          left: candA,
          leftObjective: objA,
          right: candB,
          rightObjective: objB,
        };
      }
    }
  }
  return null;
}
