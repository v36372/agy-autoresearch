import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { Exec } from './attempts.ts';
import {
  commitKeptCode,
  currentGitSha,
  defaultExec,
  ensureGitInfoExclude,
  restoreLastKeptCode,
  syncFrontierBranches,
} from './attempts.ts';
import { applyConfigToObjectives, readEffectiveConfig, resolveWorkDir } from './config.ts';
import { notifyDashboard, startDashboardServer } from './dashboard.ts';
import { appendHookLogEntryIfConfigured, runSessionHook, steerMessageFor } from './hooks.ts';
import type { SessionSnapshot } from './hooks.ts';
import type { JsonObject, NumberMap } from './json.ts';
import type { ReconstructedJsonlState, ReconstructedRun, RunStatus } from './jsonl.ts';
import { hasAutoresearchConfigHeader, reconstructJsonlState } from './jsonl.ts';
import {
  MAX_FAILURE_STREAK,
  getExactConversationState,
  updateConversationState,
} from './loop-state.ts';
import {
  computeConfidence,
  currentSegmentResults,
  findBaselineMetric,
  findBaselineSecondary,
  findBestMetric,
  formatNum,
  isBetter,
  parseMetricLines,
} from './metrics.ts';
import type { Direction, ObjectiveDef, SelectionStrategy } from './pareto.ts';
import {
  buildParetoCandidates,
  classifyCandidate,
  classifyGeoMeanCandidate,
  computeParetoFrontier,
  findCrossoverPair,
} from './pareto.ts';
import { AUTO_DIR, ensureParentDir, sessionFilePath } from './paths.ts';
import { resolveSecondaryDirection } from './projection.ts';
import { TimingCollector, summarizeTiming, timingSummary } from './timing.ts';
import type { TimingSpan } from './timing.ts';
import { DEFAULT_TIME_GOAL_SECONDS, selectExperimentTips } from './tips.ts';
import type { SecondaryRegression } from './tips.ts';

const DEFAULT_TIMEOUT_SECONDS = 600;
const DEFAULT_CHECKS_TIMEOUT_SECONDS = 300;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const OUTPUT_TAIL_LINES = 60;

export interface ExperimentSetInput {
  conversationId?: string;
  cwd: string;
  direction?: Direction;
  experimentTimeGoalSeconds?: number;
  maxIterations?: number | null;
  maxRegressionPercent?: number | null;
  metricName: string;
  metricUnit?: string;
  name: string;
  objectives?: ReadonlyArray<ObjectiveDef>;
  resetBaseline?: boolean;
  selectionStrategy?: SelectionStrategy;
}

export interface ExperimentRunInput {
  asi?: JsonObject;
  checksTimeoutSeconds?: number;
  command: string;
  conversationId?: string;
  cwd: string;
  description: string;
  finding?: string;
  hypothesis?: string;
  keepOnTie?: boolean;
  nextActionHint?: string;
  prevLearning?: string;
  revisitsRun?: number;
  timeoutSeconds?: number;
}

export interface ExperimentStatusInput {
  action?: 'pause' | 'resume' | 'status';
  conversationId?: string;
  cwd: string;
}

export interface ExperimentExportInput {
  cwd: string;
  port?: number;
}

export interface ExperimentClearInput {
  conversationId?: string;
  cwd: string;
}

export interface ToolTextResult {
  isError?: boolean;
  text: string;
}

interface ShellRunOutput {
  durationSeconds: number;
  endedAt: number;
  exitCode: number | null;
  output: string;
  startedAt: number;
  timedOut: boolean;
}

function readLogText(workDir: string): string {
  const logPath = sessionFilePath(workDir, 'log');
  if (!existsSync(logPath)) {
    return '';
  }
  try {
    return readFileSync(logPath, 'utf8');
  } catch {
    return '';
  }
}

function formatTail(output: string, maxLines = OUTPUT_TAIL_LINES): string {
  const lines = output.trimEnd().split('\n');
  if (lines.length <= maxLines) {
    return lines.join('\n');
  }
  const omitted = lines.length - maxLines;
  return `…(${omitted} earlier lines omitted)\n${lines.slice(-maxLines).join('\n')}`;
}

function runProcess(
  file: string,
  args: ReadonlyArray<string>,
  cwd: string,
  timeoutSeconds: number,
  collector?: TimingCollector,
): Promise<ShellRunOutput> {
  const timeoutMs = Math.max(1, timeoutSeconds) * 1000;
  const startedAt = Date.now();
  return new Promise<ShellRunOutput>((resolve) => {
    const child = spawn(file, [...args], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    let capturedBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) {
          process.kill(-child.pid, 'SIGTERM');
        }
      } catch {
        child.kill('SIGTERM');
      }
      setTimeout(() => {
        try {
          if (child.pid !== undefined) {
            process.kill(-child.pid, 'SIGKILL');
          }
        } catch {
          child.kill('SIGKILL');
        }
      }, 2000).unref();
    }, timeoutMs);
    timer.unref();

    const appendChunk = (chunk: Buffer, stream: 'stderr' | 'stdout'): void => {
      collector?.feed(chunk, stream, Date.now());
      if (truncated) {
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - capturedBytes;
      if (chunk.length <= remaining) {
        output += chunk.toString('utf8');
        capturedBytes += chunk.length;
      } else {
        output += `${chunk.subarray(0, remaining).toString('utf8')}\n…[output truncated at 2MB]`;
        truncated = true;
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      appendChunk(chunk, 'stdout');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      appendChunk(chunk, 'stderr');
    });

    const finish = (exitCode: number | null, spawnError?: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const endedAt = Date.now();
      const fullOutput =
        spawnError !== undefined ? `${output}\n[spawn error: ${spawnError}]` : output;
      resolve({
        durationSeconds: (endedAt - startedAt) / 1000,
        endedAt,
        exitCode,
        output: fullOutput,
        startedAt,
        timedOut,
      });
    };

    child.on('error', (error) => {
      finish(null, error.message);
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

function buildSnapshot(state: ReconstructedJsonlState): SessionSnapshot {
  const seg = currentSegmentResults(state.results, state.currentSegment);
  return {
    baseline_metric: findBaselineMetric(state.results, state.currentSegment),
    best_metric: findBestMetric(state.results, state.currentSegment, state.bestDirection),
    direction: state.bestDirection,
    goal: state.name ?? '',
    metric_name: state.metricName,
    metric_unit: state.metricUnit,
    run_count: seg.length,
  };
}

function toRunJsonObject(run: ReconstructedRun): JsonObject {
  const metricsObj: JsonObject = {};
  for (const [k, v] of Object.entries(run.metrics)) {
    if (v !== undefined) {
      metricsObj[k] = v;
    }
  }
  const obj: JsonObject = {
    commit: run.commit,
    confidence: run.confidence,
    description: run.description,
    metric: run.metric,
    metrics: metricsObj,
    run: run.run,
    segment: run.segment,
    status: run.status,
    timestamp: run.timestamp,
  };
  if (run.asi !== undefined) {
    obj.asi = run.asi;
  }
  return obj;
}

function formatConfidenceBadge(confidence: number | null): string {
  if (confidence === null || !Number.isFinite(confidence)) {
    return '';
  }
  if (confidence >= 2) {
    return ` · 🟢 ${confidence.toFixed(1)}× MAD`;
  }
  if (confidence >= 1) {
    return ` · 🟡 ${confidence.toFixed(1)}× MAD`;
  }
  return ` · 🔴 ${confidence.toFixed(1)}× MAD (noisy)`;
}

function formatDeltaPct(val: number, base: number | null): string {
  if (base === null || base === 0 || !Number.isFinite(val) || !Number.isFinite(base)) {
    return '';
  }
  const pct = ((val - base) / Math.abs(base)) * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

export async function runExperimentSet(
  input: ExperimentSetInput,
  exec: Exec = defaultExec,
): Promise<ToolTextResult> {
  const workDir = resolveWorkDir(input.cwd);
  const logPath = sessionFilePath(workDir, 'log');
  ensureParentDir(logPath);
  await ensureGitInfoExclude(exec, workDir);

  const direction: Direction = input.direction === 'higher' ? 'higher' : 'lower';
  const metricUnit = input.metricUnit ?? '';
  const resetBaseline = input.resetBaseline !== false;

  const configEntry: JsonObject = {
    bestDirection: direction,
    metricName: input.metricName.trim(),
    metricUnit,
    name: input.name.trim(),
    resetBaseline,
    timestamp: Date.now(),
    type: 'config',
  };

  if (input.objectives !== undefined && input.objectives.length > 0) {
    const cleanedObjectives: Array<JsonObject> = [];
    for (const obj of input.objectives) {
      const o: JsonObject = {
        direction: obj.direction === 'higher' ? 'higher' : 'lower',
        name: obj.name.trim(),
        unit: obj.unit ?? '',
      };
      if (obj.weight !== undefined && Number.isFinite(obj.weight) && obj.weight > 0) {
        o.weight = obj.weight;
      }
      if (
        obj.minDeltaPercent !== undefined &&
        Number.isFinite(obj.minDeltaPercent) &&
        obj.minDeltaPercent > 0
      ) {
        o.minDeltaPercent = obj.minDeltaPercent;
      }
      cleanedObjectives.push(o);
    }
    configEntry.objectives = cleanedObjectives;
  }

  if (input.selectionStrategy === 'geomean' || input.selectionStrategy === 'pareto') {
    configEntry.selectionStrategy = input.selectionStrategy;
  }
  if (
    input.maxRegressionPercent === null ||
    (typeof input.maxRegressionPercent === 'number' && input.maxRegressionPercent > 0)
  ) {
    configEntry.maxRegressionPercent = input.maxRegressionPercent;
  }
  if (input.maxIterations === null) {
    configEntry.maxIterations = null;
  } else if (typeof input.maxIterations === 'number' && input.maxIterations > 0) {
    configEntry.maxIterations = Math.floor(input.maxIterations);
  }
  if (
    typeof input.experimentTimeGoalSeconds === 'number' &&
    Number.isFinite(input.experimentTimeGoalSeconds) &&
    input.experimentTimeGoalSeconds > 0
  ) {
    configEntry.experimentTimeGoalSeconds = input.experimentTimeGoalSeconds;
  }

  appendFileSync(logPath, `${JSON.stringify(configEntry)}\n`, 'utf8');

  updateConversationState(workDir, input.conversationId, (cur) => ({
    ...cur,
    consecutiveCrashes: 0,
    consecutiveNonKeep: 0,
    failureStreak: 0,
    initializedJustNow: true,
    loggedSinceLastContinue: false,
    pauseReason: null,
    pendingTerminate: false,
    phase: 'on',
    resumes: 0,
  }));

  notifyDashboard(workDir);

  const lines = [
    `✅ Autoresearch session initialized: **${input.name.trim()}**`,
    `- Primary metric: \`${input.metricName.trim()}\`${metricUnit.length > 0 ? ` (${metricUnit})` : ''} — **${direction} is better**`,
    `- Working directory: \`${workDir}\``,
    `- Segment mode: ${resetBaseline ? 'fresh baseline segment' : 'preserving current baseline'}`,
  ];

  if (input.objectives !== undefined && input.objectives.length >= 2) {
    const strat = input.selectionStrategy ?? 'geomean';
    const summary = input.objectives
      .map((o) => `${o.name} (${o.direction}${o.weight !== undefined ? `, w=${o.weight}` : ''})`)
      .join(', ');
    lines.push(`- Multi-objective (${strat}): ${summary}`);
  }
  if (typeof input.maxIterations === 'number' && input.maxIterations > 0) {
    lines.push(`- Iteration limit: ${Math.floor(input.maxIterations)} runs`);
  }
  lines.push(
    '- Autonomous loop: **ACTIVE** (will continue across turns until paused, stopped by user, or limit reached)',
    '',
    'Next step: run your baseline benchmark with `experiment` now.',
  );

  return { text: lines.join('\n') };
}

export async function runExperiment(
  input: ExperimentRunInput,
  exec: Exec = defaultExec,
): Promise<ToolTextResult> {
  const { config: fileCfg, workDir } = readEffectiveConfig(input.cwd);
  const logPath = sessionFilePath(workDir, 'log');
  const rawLog = readLogText(workDir);

  if (!hasAutoresearchConfigHeader(rawLog)) {
    return {
      isError: true,
      text: 'Autoresearch session is not initialized yet. Call `experiment_set` first with name, metric_name, metric_unit, and direction.',
    };
  }

  await ensureGitInfoExclude(exec, workDir);
  const state = reconstructJsonlState(rawLog);
  const nextRunNumber =
    state.results.length > 0 ? (state.results.at(-1)?.run ?? state.results.length) + 1 : 1;

  const objectives = applyConfigToObjectives(state.objectives, fileCfg);
  const isMultiObjective = objectives.length >= 2;
  const selectionStrategy: SelectionStrategy =
    fileCfg.selectionStrategy ?? state.selectionStrategy ?? 'geomean';
  const maxRegressionPercent =
    fileCfg.maxRegressionPercent ?? state.maxRegressionPercent ?? null;
  const maxIterations = fileCfg.maxIterations ?? state.maxIterations ?? null;
  const timeGoalSeconds =
    fileCfg.experimentTimeGoalSeconds ??
    state.experimentTimeGoalSeconds ??
    DEFAULT_TIME_GOAL_SECONDS;

  const convStateBefore = getExactConversationState(workDir, input.conversationId);
  const loopStart = convStateBefore.lastRunEndedAt ?? undefined;
  const snapshotBefore = buildSnapshot(state);
  const lastRunEntry = state.results.at(-1);

  // 1. Optional `.auto/hooks/before.sh`
  const beforeCfg = fileCfg.hooks?.before;
  const beforeResult = await runSessionHook(
    {
      cwd: workDir,
      event: 'before',
      last_run: lastRunEntry !== undefined ? toRunJsonObject(lastRunEntry) : null,
      next_run: nextRunNumber,
      session: snapshotBefore,
    },
    beforeCfg?.timeoutSeconds,
  );
  appendHookLogEntryIfConfigured(logPath, 'before', beforeResult);
  const beforeMessage = steerMessageFor('before', beforeResult, beforeCfg?.timeoutSeconds);
  if (
    beforeResult.fired &&
    beforeCfg?.onError === 'abort' &&
    (beforeResult.timedOut || beforeResult.exitCode !== 0)
  ) {
    return {
      isError: true,
      text: `⛔ Aborted before experiment #${nextRunNumber} because before-hook failed (hooks.before.onError = "abort").\n\n${beforeMessage ?? ''}`,
    };
  }

  // 2. Run benchmark command
  const timeoutSeconds =
    typeof input.timeoutSeconds === 'number' && input.timeoutSeconds > 0
      ? input.timeoutSeconds
      : DEFAULT_TIMEOUT_SECONDS;
  const collector = new TimingCollector(Date.now());
  const runOut = await runProcess('bash', ['-c', input.command], workDir, timeoutSeconds, collector);

  const customSpans = collector.finish(runOut.endedAt);
  const allSpans: Array<TimingSpan> = [
    {
      endedAt: runOut.endedAt,
      name: 'experiment',
      source: 'automatic',
      startedAt: runOut.startedAt,
    },
    ...customSpans,
  ];

  // Persist full output log for inspection
  const fullOutputPath = path.join(workDir, AUTO_DIR, 'last-run.log');
  ensureParentDir(fullOutputPath);
  writeFileSync(fullOutputPath, runOut.output, 'utf8');

  const parsedMetrics = parseMetricLines(runOut.output);
  const primaryMetricValue = parsedMetrics.get(state.metricName);

  // Build secondary metrics map (excluding primary)
  const secondaryMap: NumberMap = {};
  for (const [key, val] of parsedMetrics.entries()) {
    if (key !== state.metricName) {
      secondaryMap[key] = val;
    }
  }

  let status: RunStatus = 'keep';
  let decisionReason = '';
  let checksOutput = '';
  let checksLogPath: string | undefined;
  let dominatedRuns: Array<number> = [];

  if (runOut.timedOut) {
    status = 'crash';
    decisionReason = `timed out after ${timeoutSeconds}s`;
  } else if (runOut.exitCode !== 0) {
    status = 'crash';
    decisionReason = `command exited with code ${runOut.exitCode ?? 'unknown'}`;
  } else if (primaryMetricValue === undefined) {
    status = 'crash';
    decisionReason = `missing required \`METRIC ${state.metricName}=<value>\` line in output`;
  } else if (isMultiObjective) {
    const missingObj = objectives.find(
      (o) => (o.name === state.metricName ? primaryMetricValue : secondaryMap[o.name]) === undefined,
    );
    if (missingObj !== undefined) {
      status = 'crash';
      decisionReason = `missing required objective \`METRIC ${missingObj.name}=<value>\` line in output`;
    }
  }

  // 3. Run optional `.auto/checks.sh` if benchmark succeeded
  if (status === 'keep') {
    const checksPath = sessionFilePath(workDir, 'checks');
    if (existsSync(checksPath)) {
      const checksTimeout =
        typeof input.checksTimeoutSeconds === 'number' && input.checksTimeoutSeconds > 0
          ? input.checksTimeoutSeconds
          : DEFAULT_CHECKS_TIMEOUT_SECONDS;
      const checksOut = await runProcess('bash', [checksPath], workDir, checksTimeout);
      allSpans.push({
        endedAt: checksOut.endedAt,
        name: 'checks',
        source: 'automatic',
        startedAt: checksOut.startedAt,
      });
      checksOutput = checksOut.output;
      checksLogPath = path.join(workDir, AUTO_DIR, 'last-checks.log');
      writeFileSync(checksLogPath, checksOutput, 'utf8');
      if (checksOut.timedOut) {
        status = 'checks_failed';
        decisionReason = `checks timed out after ${checksTimeout}s`;
      } else if (checksOut.exitCode !== 0) {
        status = 'checks_failed';
        decisionReason = `checks failed (exit ${checksOut.exitCode ?? 'unknown'})`;
      }
    }
  }

  // 4. Auto-decide keep vs discard
  const metricValue = primaryMetricValue ?? 0;
  const currentBaseline = findBaselineMetric(state.results, state.currentSegment);
  const currentBest = findBestMetric(state.results, state.currentSegment, state.bestDirection);

  if (status === 'keep') {
    if (isMultiObjective) {
      const candidateValues: NumberMap = { ...secondaryMap, [state.metricName]: metricValue };
      const existingCandidates = buildParetoCandidates(
        state.results,
        state.currentSegment,
        state.metricName,
      );
      if (selectionStrategy === 'pareto') {
        const currentFrontier = computeParetoFrontier(existingCandidates, objectives).frontier;
        const verdict = classifyCandidate(
          candidateValues,
          currentFrontier,
          objectives,
          input.keepOnTie === true,
        );
        if (verdict.status === 'keep') {
          status = 'keep';
          dominatedRuns = verdict.dominatedRuns;
          decisionReason =
            existingCandidates.length === 0
              ? 'multi-objective baseline'
              : dominatedRuns.length > 0
                ? `Pareto frontier advance (dominated ${dominatedRuns.map((n) => `#${n}`).join(', ')})`
                : 'non-dominated Pareto frontier point';
        } else {
          status = 'discard';
          decisionReason = verdict.reason;
        }
      } else {
        const verdict = classifyGeoMeanCandidate(
          candidateValues,
          existingCandidates,
          objectives,
          maxRegressionPercent,
          input.keepOnTie === true,
        );
        if (verdict.status === 'keep') {
          status = 'keep';
          decisionReason =
            existingCandidates.length === 0
              ? 'multi-objective baseline'
              : `geo-mean ${verdict.score.deltaPct >= 0 ? '+' : ''}${verdict.score.deltaPct.toFixed(2)}%`;
        } else {
          status = 'discard';
          decisionReason = verdict.reason;
        }
      }
    } else if (currentBaseline === null || currentBest === null) {
      status = 'keep';
      decisionReason = 'baseline';
    } else if (isBetter(metricValue, currentBest, state.bestDirection)) {
      const minDelta = fileCfg.minDeltaPercent ?? 0;
      const gainPct =
        currentBest !== 0 ? (Math.abs(metricValue - currentBest) / Math.abs(currentBest)) * 100 : Infinity;
      if (minDelta > 0 && gainPct < minDelta) {
        status = 'discard';
        decisionReason = `improvement ${gainPct.toFixed(2)}% below minDeltaPercent (${minDelta}%)`;
      } else {
        status = 'keep';
        decisionReason = `improved over best (${formatNum(currentBest, state.metricUnit)})`;
      }
    } else if (metricValue === currentBest && input.keepOnTie === true) {
      status = 'keep';
      decisionReason = 'tied best (keep_on_tie: true)';
    } else {
      status = 'discard';
      decisionReason =
        metricValue === currentBest
          ? `tied best (${formatNum(currentBest, state.metricUnit)}; pass keep_on_tie: true to keep)`
          : `did not beat best (${formatNum(currentBest, state.metricUnit)})`;
    }
  }

  // 5. Git commit (on keep) or attempt-archive + revert (on discard/crash/checks_failed)
  let commitSha = await currentGitSha(exec, workDir);
  let gitNote: string;
  if (status === 'keep') {
    const deltaText = formatDeltaPct(metricValue, currentBaseline);
    const trailer = `keep ${formatNum(metricValue, state.metricUnit)}${deltaText.length > 0 ? ` (${deltaText})` : ''}`;
    const committed = await commitKeptCode(exec, workDir, input.description, trailer);
    commitSha = committed.commit;
    gitNote = committed.note;
    if (isMultiObjective && selectionStrategy === 'pareto') {
      await syncFrontierBranches(exec, workDir, nextRunNumber, commitSha, dominatedRuns);
    }
  } else {
    gitNote = await restoreLastKeptCode(exec, workDir, nextRunNumber, status);
  }

  // 6. Build ASI, timing, confidence, and append run entry to `.auto/log.jsonl`
  const asi: JsonObject = { ...input.asi };
  if (input.hypothesis !== undefined && input.hypothesis.trim().length > 0) {
    asi.hypothesis = input.hypothesis.trim();
  }
  if (input.prevLearning !== undefined && input.prevLearning.trim().length > 0) {
    asi.prev_learning = input.prevLearning.trim();
  }
  if (input.finding !== undefined && input.finding.trim().length > 0) {
    asi.finding = input.finding.trim();
  }
  if (input.nextActionHint !== undefined && input.nextActionHint.trim().length > 0) {
    asi.next_action_hint = input.nextActionHint.trim();
  }
  if (typeof input.revisitsRun === 'number' && Number.isInteger(input.revisitsRun)) {
    asi.revisits_run = input.revisitsRun;
  }
  if (status !== 'keep' && decisionReason.length > 0 && asi.rollback_reason === undefined) {
    asi.rollback_reason = decisionReason;
  }

  const endedAt = Date.now();
  const timing = summarizeTiming(allSpans, loopStart, endedAt);
  if (collector.warnings.length > 0) {
    timing.warnings = collector.warnings;
  }

  const candidateRun: ReconstructedRun = {
    asi: Object.keys(asi).length > 0 ? asi : undefined,
    commit: commitSha,
    confidence: null,
    description: input.description,
    direction: state.bestDirection,
    metric: metricValue,
    metricName: state.metricName,
    metrics: secondaryMap,
    metricUnit: state.metricUnit,
    run: nextRunNumber,
    segment: state.currentSegment,
    status,
    timestamp: endedAt,
    timing,
  };

  const resultsWithNew = [...state.results, candidateRun];
  const confidence = computeConfidence(resultsWithNew, state.currentSegment, state.bestDirection);
  candidateRun.confidence = confidence;

  const metricsJson: JsonObject = {};
  for (const [k, v] of Object.entries(secondaryMap)) {
    if (v !== undefined) {
      metricsJson[k] = v;
    }
  }
  const spansJson: Array<JsonObject> = timing.spans.map((s) => ({
    endedAt: s.endedAt,
    name: s.name,
    source: s.source,
    startedAt: s.startedAt,
  }));
  const timingJson: JsonObject = {
    checksSeconds: timing.checksSeconds,
    runSeconds: timing.runSeconds,
    spans: spansJson,
  };
  if (timing.loopSeconds !== undefined) {
    timingJson.loopSeconds = timing.loopSeconds;
  }
  if (timing.longest !== undefined) {
    timingJson.longest = { name: timing.longest.name, seconds: timing.longest.seconds };
  }
  if (timing.warnings !== undefined && timing.warnings.length > 0) {
    timingJson.warnings = timing.warnings;
  }

  const logRecord: JsonObject = {
    commit: commitSha,
    confidence,
    description: input.description,
    metric: metricValue,
    metrics: metricsJson,
    run: nextRunNumber,
    status,
    timestamp: endedAt,
    timing: timingJson,
  };
  if (candidateRun.asi !== undefined) {
    logRecord.asi = candidateRun.asi;
  }

  appendFileSync(logPath, `${JSON.stringify(logRecord)}\n`, 'utf8');

  // 7. Optional `.auto/hooks/after.sh`
  const stateAfter = reconstructJsonlState(readLogText(workDir));
  const afterCfg = fileCfg.hooks?.after;
  const afterResult = await runSessionHook(
    {
      cwd: workDir,
      event: 'after',
      run_entry: logRecord,
      session: buildSnapshot(stateAfter),
    },
    afterCfg?.timeoutSeconds,
  );
  appendHookLogEntryIfConfigured(logPath, 'after', afterResult);
  const afterMessage = steerMessageFor('after', afterResult, afterCfg?.timeoutSeconds);

  // 8. Update `.auto/agy-loop.json`
  const segAfter = currentSegmentResults(stateAfter.results, stateAfter.currentSegment);
  const limitReached =
    maxIterations !== null && maxIterations > 0 && segAfter.length >= maxIterations;
  const totalRunDuration = timing.runSeconds + timing.checksSeconds;
  const isSlowRun = totalRunDuration > timeGoalSeconds;

  const updatedLoop = updateConversationState(workDir, input.conversationId, (cur) => {
    const nextFailureStreak =
      status === 'crash' || status === 'checks_failed' ? cur.failureStreak + 1 : 0;
    const nextConsecutiveNonKeep = status === 'keep' ? 0 : cur.consecutiveNonKeep + 1;
    const nextConsecutiveCrashes =
      status === 'crash' || status === 'checks_failed' ? cur.consecutiveCrashes + 1 : 0;
    const nextSlowCount = isSlowRun ? cur.slowRunCount + 1 : cur.slowRunCount;
    const failureCapHit = nextFailureStreak >= MAX_FAILURE_STREAK;
    const shouldStop = limitReached || failureCapHit;

    return {
      ...cur,
      consecutiveCrashes: nextConsecutiveCrashes,
      consecutiveNonKeep: nextConsecutiveNonKeep,
      failureStreak: nextFailureStreak,
      initializedJustNow: false,
      lastRunEndedAt: endedAt,
      loggedSinceLastContinue: true,
      pauseReason: limitReached
        ? `max_iterations (${maxIterations}) reached`
        : failureCapHit
          ? `failure streak (${nextFailureStreak}) reached`
          : cur.pauseReason,
      pendingTerminate: false,
      phase: shouldStop ? 'paused' : cur.phase === 'off' ? 'on' : cur.phase,
      slowRunCount: nextSlowCount,
    };
  });

  notifyDashboard(workDir);

  // 9. Compute secondary regressions & Pareto crossover for situational coaching tips
  const secondaryRegressions: Array<SecondaryRegression> = [];
  if (status === 'keep' && currentBaseline !== null) {
    const baseSecondary = findBaselineSecondary(
      state.results,
      state.currentSegment,
      state.secondaryMetrics,
    );
    for (const [name, val] of Object.entries(secondaryMap)) {
      const bv = baseSecondary[name];
      if (val === undefined || bv === undefined || bv === 0) {
        continue;
      }
      const def = stateAfter.secondaryMetrics.find((m) => m.name === name) ?? {
        name,
        unit: '',
      };
      const dir = resolveSecondaryDirection(def, state.bestDirection);
      const pct = ((val - bv) / Math.abs(bv)) * 100;
      const worse = dir === 'lower' ? pct >= 5 : pct <= -5;
      if (worse) {
        secondaryRegressions.push({ deltaPct: pct, name });
      }
    }
  }

  let crossover = null;
  if (isMultiObjective && selectionStrategy === 'pareto') {
    const candidatesAfter = buildParetoCandidates(
      stateAfter.results,
      stateAfter.currentSegment,
      stateAfter.metricName,
    );
    crossover = findCrossoverPair(computeParetoFrontier(candidatesAfter, objectives));
  }

  const missingParams: Array<string> = [];
  if (input.hypothesis === undefined) {
    missingParams.push('hypothesis');
  }
  if (input.finding === undefined) {
    missingParams.push('finding');
  }
  if (input.nextActionHint === undefined) {
    missingParams.push('next_action_hint');
  }

  const hasPriorDiscards = segAfter.some((r) => r.run < nextRunNumber && r.status === 'discard');
  const tips = selectExperimentTips({
    checksLogPath,
    consecutiveCrashes: updatedLoop.consecutiveCrashes,
    consecutiveNonKeep: updatedLoop.consecutiveNonKeep,
    crossover,
    durationSeconds: totalRunDuration,
    fullOutputPath,
    hasCustomTimingSpans: customSpans.length > 0,
    hasIdeas: existsSync(sessionFilePath(workDir, 'ideas')),
    hasPriorDiscards,
    limitReached: updatedLoop.phase === 'paused',
    longestPole:
      timing.longest !== undefined
        ? `${timing.longest.name} (${timing.longest.seconds.toFixed(1)}s)`
        : undefined,
    missingParams,
    secondaryRegressions,
    segmentCount: segAfter.length,
    slowRunCount: updatedLoop.slowRunCount,
    status,
    timeGoalSeconds,
  });

  // 10. Format concise response for the model
  const badgeMap: Record<RunStatus, string> = {
    checks_failed: '⚠️ CHECKS FAILED',
    crash: '💥 CRASH',
    discard: '✗ DISCARD',
    keep: '✓ KEEP',
  };
  const baselineAfter = findBaselineMetric(stateAfter.results, stateAfter.currentSegment);
  const bestAfter = findBestMetric(
    stateAfter.results,
    stateAfter.currentSegment,
    stateAfter.bestDirection,
  );
  const deltaVsBase =
    status === 'keep' || status === 'discard' ? formatDeltaPct(metricValue, baselineAfter) : '';

  const lines: Array<string> = [
    `${badgeMap[status]} #${nextRunNumber} — ${input.description}`,
    `- ${state.metricName}: **${status === 'crash' && primaryMetricValue === undefined ? '—' : formatNum(metricValue, state.metricUnit)}**${deltaVsBase.length > 0 ? ` (${deltaVsBase} vs baseline)` : ''}${formatConfidenceBadge(confidence)}`,
    `- Decision: ${decisionReason}`,
    `- Best kept: **${formatNum(bestAfter, state.metricUnit)}** · Baseline: ${formatNum(baselineAfter, state.metricUnit)} · Segment runs: ${segAfter.length}`,
    `- Timing: ${timingSummary(timing)}`,
  ];

  const secondaryEntries = Object.entries(secondaryMap);
  if (secondaryEntries.length > 0) {
    const formatted = secondaryEntries
      .map(([k, v]) => `${k}=${v !== undefined ? formatNum(v, '') : '—'}`)
      .join(', ');
    lines.push(`- Secondary metrics: ${formatted}`);
  }

  if (gitNote.length > 0) {
    lines.push(gitNote.trim());
  }

  if (status === 'crash') {
    lines.push('', `### Benchmark Output Tail (\`${path.relative(workDir, fullOutputPath)}\`)`, '```', formatTail(runOut.output), '```');
  } else if (status === 'checks_failed' && checksLogPath !== undefined) {
    lines.push('', `### Checks Output Tail (\`${path.relative(workDir, checksLogPath)}\`)`, '```', formatTail(checksOutput), '```');
  }

  if (beforeMessage !== null) {
    lines.push('', '### Before Hook Output', beforeMessage);
  }
  if (afterMessage !== null) {
    lines.push('', '### After Hook Output', afterMessage);
  }

  if (tips.length > 0) {
    lines.push('', ...tips);
  }

  const stoppedNow = limitReached || updatedLoop.failureStreak >= MAX_FAILURE_STREAK;
  if (stoppedNow) {
    lines.push(
      '',
      `⏹️ **Loop paused automatically**: ${updatedLoop.pauseReason ?? 'limit reached'}. Summarize the results for the user and stop.`,
    );
  }

  return { text: lines.join('\n') };
}

export function runExperimentStatus(input: ExperimentStatusInput): ToolTextResult {
  const workDir = resolveWorkDir(input.cwd);
  const rawLog = readLogText(workDir);
  const hasLog = hasAutoresearchConfigHeader(rawLog);

  if (input.action === 'pause') {
    updateConversationState(workDir, input.conversationId, (cur) => ({
      ...cur,
      pauseReason: 'paused by request',
      pendingTerminate: false,
      phase: 'paused',
    }));
  } else if (input.action === 'resume') {
    if (!hasLog) {
      return {
        isError: true,
        text: 'No autoresearch session found in `.auto/log.jsonl` to resume. Run `experiment_set` first.',
      };
    }
    updateConversationState(workDir, input.conversationId, (cur) => ({
      ...cur,
      failureStreak: 0,
      initializedJustNow: true,
      loggedSinceLastContinue: false,
      pauseReason: null,
      pendingTerminate: false,
      phase: 'on',
      resumes: 0,
    }));
  }

  const loop = getExactConversationState(workDir, input.conversationId);
  if (!hasLog) {
    return {
      text: `Autoresearch status (${workDir}): no active session in \`.auto/log.jsonl\` (loop phase: ${loop.phase}).`,
    };
  }

  const state = reconstructJsonlState(rawLog);
  const seg = currentSegmentResults(state.results, state.currentSegment);
  const counts = { checks_failed: 0, crash: 0, discard: 0, keep: 0 };
  for (const r of seg) {
    if (r.ignored !== true) {
      counts[r.status] += 1;
    }
  }
  const baseline = findBaselineMetric(state.results, state.currentSegment);
  const best = findBestMetric(state.results, state.currentSegment, state.bestDirection);
  const confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
  const delta = best !== null ? formatDeltaPct(best, baseline) : '';

  const lines = [
    `🔬 **Autoresearch Status** — ${state.name ?? 'Untitled'} (${loop.phase.toUpperCase()})`,
    `- Working directory: \`${workDir}\``,
    `- Metric: \`${state.metricName}\` (${state.bestDirection} is better)`,
    `- Segment #${state.currentSegment}: ${seg.length} runs (${counts.keep} keep · ${counts.discard} discard · ${counts.crash} crash · ${counts.checks_failed} checks_failed)`,
    `- Baseline: ${formatNum(baseline, state.metricUnit)} · Best: **${formatNum(best, state.metricUnit)}**${delta.length > 0 ? ` (${delta})` : ''}${formatConfidenceBadge(confidence)}`,
    `- Loop resumes: ${loop.resumes} · Failure streak: ${loop.failureStreak}${loop.pauseReason !== null ? ` · Pause reason: ${loop.pauseReason}` : ''}`,
    `- Files: prompt=${existsSync(sessionFilePath(workDir, 'prompt')) ? 'yes' : 'no'}, measure=${existsSync(sessionFilePath(workDir, 'measure')) ? 'yes' : 'no'}, checks=${existsSync(sessionFilePath(workDir, 'checks')) ? 'yes' : 'no'}, ideas=${existsSync(sessionFilePath(workDir, 'ideas')) ? 'yes' : 'no'}`,
  ];

  const recent = seg.slice(-5);
  if (recent.length > 0) {
    lines.push('', '### Recent Runs');
    for (const r of recent) {
      lines.push(
        `- #${r.run} [${r.status}] ${formatNum(r.metric, state.metricUnit)} — ${r.description}`,
      );
    }
  }

  return { text: lines.join('\n') };
}

export async function runExperimentExport(input: ExperimentExportInput): Promise<ToolTextResult> {
  const workDir = resolveWorkDir(input.cwd);
  const handle = await startDashboardServer(workDir, input.port ?? 0);
  const rawLog = readLogText(workDir);
  const state = reconstructJsonlState(rawLog);
  return {
    text: [
      `📊 Live autoresearch dashboard running at: **${handle.url}**`,
      `- Session: ${state.name ?? '(not initialized yet)'}`,
      `- Runs logged: ${state.results.length}`,
      `- Live SSE updates: enabled (refreshes automatically after every experiment)`,
    ].join('\n'),
  };
}

export function runExperimentClear(input: ExperimentClearInput): ToolTextResult {
  const workDir = resolveWorkDir(input.cwd);
  const logPath = sessionFilePath(workDir, 'log');
  let removed = false;
  if (existsSync(logPath)) {
    unlinkSync(logPath);
    removed = true;
  }

  updateConversationState(workDir, input.conversationId, (cur) => ({
    ...cur,
    consecutiveCrashes: 0,
    consecutiveNonKeep: 0,
    failureStreak: 0,
    initializedJustNow: false,
    lastRunEndedAt: null,
    loggedSinceLastContinue: false,
    pauseReason: 'cleared by user',
    pendingTerminate: false,
    phase: 'paused',
    resumes: 0,
    slowRunCount: 0,
  }));

  notifyDashboard(workDir);

  return {
    text: removed
      ? `🧹 Cleared \`${path.relative(workDir, logPath)}\` and paused the loop. Call \`experiment_set\` when ready to start a fresh session.`
      : '🧹 No `.auto/log.jsonl` existed; loop state reset to paused.',
  };
}
