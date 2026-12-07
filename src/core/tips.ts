import type { RunStatus } from './jsonl.ts';
import type { CrossoverSuggestion } from './pareto.ts';
import { frontierBranchName } from './pareto.ts';

export const DEFAULT_TIME_GOAL_SECONDS = 300;
export const LONG_STREAK_THRESHOLD = 5;

export interface SecondaryRegression {
  deltaPct: number;
  name: string;
}

export interface TipContext {
  checksLogPath?: string;
  consecutiveCrashes?: number;
  consecutiveNonKeep: number;
  crossover?: CrossoverSuggestion | null;
  durationSeconds: number;
  fullOutputPath?: string;
  hasCustomTimingSpans: boolean;
  hasIdeas?: boolean;
  hasPriorDiscards?: boolean;
  limitReached?: boolean;
  longestPole?: string;
  missingParams?: ReadonlyArray<string>;
  secondaryRegressions?: ReadonlyArray<SecondaryRegression>;
  segmentCount: number;
  slowRunCount?: number;
  status: RunStatus;
  timeGoalSeconds?: number;
}

export function selectExperimentTips(ctx: TipContext): Array<string> {
  const tips: Array<string> = [];
  const goalSecs =
    typeof ctx.timeGoalSeconds === 'number' && ctx.timeGoalSeconds > 0
      ? ctx.timeGoalSeconds
      : DEFAULT_TIME_GOAL_SECONDS;

  const slowCount = ctx.slowRunCount ?? 1;
  if (ctx.durationSeconds > goalSecs && (slowCount <= 1 || slowCount % 3 === 0)) {
    const mins = (ctx.durationSeconds / 60).toFixed(1);
    const goalMins = (goalSecs / 60).toFixed(goalSecs % 60 === 0 ? 0 : 1);
    const poleNote = ctx.longestPole !== undefined ? ` Longest pole: ${ctx.longestPole}.` : '';
    const markerNote = ctx.hasCustomTimingSpans
      ? ''
      : ' Consider adding `TIMING start <stage>` / `TIMING end <stage>` markers in `.auto/measure.sh` to pinpoint where time goes.';
    tips.push(
      `⏱️ Slow run (${mins}m > ${goalMins}m target): optimize \`.auto/measure.sh\` to reach benchmarkable signal faster (or raise \`experimentTimeGoalSeconds\` in \`.auto/config.json\`).${poleNote}${markerNote}`,
    );
  }

  if (ctx.status === 'keep' && ctx.hasPriorDiscards === true && ctx.limitReached !== true) {
    tips.push(
      '↻ New keep: if this discovery invalidates a prior discard assumption, weigh a targeted retry (pass `revisits_run`); otherwise move on without reviving unchanged discards.',
    );
  }

  if (ctx.crossover !== undefined && ctx.crossover !== null && ctx.limitReached !== true) {
    const bA = frontierBranchName(ctx.crossover.left.run);
    const bB = frontierBranchName(ctx.crossover.right.run);
    tips.push(
      `🧬 Pareto frontier specialists: #${ctx.crossover.left.run} (best ${ctx.crossover.leftObjective}, branch \`${bA}\`) & #${ctx.crossover.right.run} (best ${ctx.crossover.rightObjective}, branch \`${bB}\`) — run \`git diff ${bA}..${bB}\` to combine both wins.`,
    );
  }

  if (
    ctx.status === 'keep' &&
    ctx.secondaryRegressions !== undefined &&
    ctx.secondaryRegressions.length > 0
  ) {
    const list = ctx.secondaryRegressions
      .map((r) => `${r.name} (${r.deltaPct > 0 ? '+' : ''}${r.deltaPct.toFixed(1)}%)`)
      .join(', ');
    tips.push(
      `⚖️ Secondary tradeoff on keep: ${list} regressed >=5% vs baseline — verify this tradeoff is acceptable.`,
    );
  }

  if ((ctx.consecutiveCrashes ?? 0) >= 2) {
    const logRef = ctx.checksLogPath ?? ctx.fullOutputPath;
    const logHint =
      logRef !== undefined ? ` Read \`${logRef}\` directly instead of guessing.` : '';
    tips.push(`🔎 ${ctx.consecutiveCrashes} consecutive crashes/check failures.${logHint}`);
  }

  if (ctx.consecutiveNonKeep >= 2 && ctx.consecutiveNonKeep < LONG_STREAK_THRESHOLD) {
    if (ctx.hasIdeas === true) {
      tips.push(
        `💡 ${ctx.consecutiveNonKeep} consecutive non-keep runs: consider reading \`.auto/ideas.md\` for fresh directions and pruning/updating it with what you just learned.`,
      );
    } else {
      tips.push(
        `💡 ${ctx.consecutiveNonKeep} consecutive non-keep runs: consider maintaining \`.auto/ideas.md\` with hypotheses and dead-ends so you don't repeat work.`,
      );
    }
  }

  if (ctx.consecutiveNonKeep >= LONG_STREAK_THRESHOLD) {
    tips.push(
      `🧭 ${ctx.consecutiveNonKeep} consecutive non-keep runs: capture what you learned (append a short note to \`.auto/ideas.md\` or pass \`prev_learning\` on your next \`experiment\`), then try something structurally different. The tree is already on the last kept code.`,
    );
  }

  if (ctx.segmentCount > 0 && ctx.segmentCount % 10 === 0 && ctx.limitReached !== true) {
    tips.push(
      `🎯 Periodic check (#${ctx.segmentCount}): remember — do not overfit to the benchmark. Favor general, principled improvements that help real workloads over benchmark-specific shortcuts.`,
    );
  }

  if (
    ctx.missingParams !== undefined &&
    ctx.missingParams.length > 0 &&
    (ctx.segmentCount <= 2 || ctx.segmentCount % 5 === 0)
  ) {
    tips.push(
      `💡 Tip: optional experiment params ${ctx.missingParams.join(', ')} (plus keep_on_tie, revisits_run, asi) preserve structured learnings across reverts & compactions.`,
    );
  }

  return tips;
}
