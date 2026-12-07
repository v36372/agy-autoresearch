#!/usr/bin/env node

// src/hook-runner.ts
import { readFileSync as readFileSync5 } from "node:fs";

// src/core/hook-handlers.ts
import { existsSync as existsSync5, readFileSync as readFileSync4 } from "node:fs";

// src/core/compaction.ts
import { existsSync as existsSync2, readFileSync } from "node:fs";
import path2 from "node:path";

// src/core/json.ts
function isJsonValue(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (typeof value === "object") {
    for (const v of Object.values(value)) {
      if (v !== void 0 && !isJsonValue(v)) {
        return false;
      }
    }
    return true;
  }
  return false;
}
function isJsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && isJsonValue(value);
}
function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// src/core/timing.ts
function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return "\u2014";
  }
  const total = Math.round(seconds);
  if (total < 60) {
    return `${total}s`;
  }
  if (total < 3600) {
    return `${Math.floor(total / 60)}m ${total % 60}s`;
  }
  return `${Math.floor(total / 3600)}h ${Math.floor(total / 60) % 60}m ${total % 60}s`;
}
function parseTiming(value) {
  if (!isJsonObject(value)) {
    return void 0;
  }
  const runSeconds = value.runSeconds;
  const checksSeconds = value.checksSeconds;
  const rawSpans = value.spans;
  if (typeof runSeconds !== "number" || !Number.isFinite(runSeconds) || runSeconds < 0 || typeof checksSeconds !== "number" || !Number.isFinite(checksSeconds) || checksSeconds < 0 || !Array.isArray(rawSpans)) {
    return void 0;
  }
  const spans = [];
  for (const item of rawSpans) {
    if (!isJsonObject(item)) {
      continue;
    }
    const name = item.name;
    const startedAt = item.startedAt;
    const endedAt = item.endedAt;
    const source = item.source;
    if (typeof name === "string" && typeof startedAt === "number" && Number.isFinite(startedAt) && typeof endedAt === "number" && Number.isFinite(endedAt) && endedAt >= startedAt && (source === "custom" || source === "automatic")) {
      spans.push({ endedAt, name, source, startedAt });
    }
  }
  const result = {
    checksSeconds,
    runSeconds,
    spans
  };
  if (typeof value.loopSeconds === "number" && Number.isFinite(value.loopSeconds) && value.loopSeconds >= 0) {
    result.loopSeconds = value.loopSeconds;
  }
  if (isJsonObject(value.longest) && typeof value.longest.name === "string" && typeof value.longest.seconds === "number" && Number.isFinite(value.longest.seconds) && value.longest.seconds >= 0) {
    result.longest = { name: value.longest.name, seconds: value.longest.seconds };
  }
  if (Array.isArray(value.warnings)) {
    const warnings = value.warnings.filter((w) => typeof w === "string").slice(0, 8);
    if (warnings.length > 0) {
      result.warnings = warnings;
    }
  }
  return result;
}
function timingSummary(timing) {
  const loop = timing.loopSeconds === void 0 ? "" : `Loop ${formatDuration(timing.loopSeconds)} \xB7 `;
  const checks = timing.checksSeconds > 0 ? ` \xB7 checks ${formatDuration(timing.checksSeconds)}` : "";
  const longest = timing.longest !== void 0 ? ` \xB7 longest: ${timing.longest.name} ${formatDuration(timing.longest.seconds)}` : "";
  return `${loop}run ${formatDuration(timing.runSeconds)}${checks}${longest}`;
}

// src/core/jsonl.ts
var DEFAULT_METRIC_NAME = "metric";
var DEFAULT_METRIC_UNIT = "";
var DEFAULT_DIRECTION = "lower";
function firstSuccessfulRun(runs, segment) {
  return runs.find(
    (run) => run.ignored !== true && run.segment === segment && run.status === "keep" && Number.isFinite(run.metric)
  );
}
function firstComparableBaseline(runs, metricName, metricUnit, direction) {
  return runs.find(
    (run) => run.ignored !== true && run.status === "keep" && Number.isFinite(run.metric) && run.metricName === metricName && run.metricUnit === metricUnit && run.direction === direction
  );
}
function nonEmptyLines(text) {
  return text.split("\n").filter(Boolean);
}
function inferMetricUnit(name) {
  if (name.endsWith("\xB5s")) {
    return "\xB5s";
  }
  if (name.endsWith("_ms")) {
    return "ms";
  }
  if (name.endsWith("_s") || name.endsWith("_sec")) {
    return "s";
  }
  if (name.endsWith("_kb")) {
    return "kb";
  }
  if (name.endsWith("_mb")) {
    return "mb";
  }
  return "";
}
function metricMapFrom(value) {
  if (!isJsonObject(value)) {
    return {};
  }
  const metrics = {};
  for (const [name, metric] of Object.entries(value)) {
    if (typeof metric === "number" && Number.isFinite(metric)) {
      metrics[name] = metric;
    }
  }
  return metrics;
}
function statusFrom(value) {
  if (value === "discard") {
    return "discard";
  }
  if (value === "crash") {
    return "crash";
  }
  if (value === "checks_failed") {
    return "checks_failed";
  }
  return "keep";
}
function asiFrom(value) {
  return isJsonObject(value) ? value : void 0;
}
function objectivesFrom(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const out = [];
  for (const item of value) {
    if (!isJsonObject(item) || typeof item.name !== "string" || item.name.trim().length === 0) {
      continue;
    }
    const def = {
      direction: item.direction === "higher" ? "higher" : "lower",
      name: item.name.trim(),
      unit: typeof item.unit === "string" ? item.unit : ""
    };
    if (typeof item.weight === "number" && Number.isFinite(item.weight) && item.weight > 0) {
      def.weight = item.weight;
    }
    if (typeof item.minDeltaPercent === "number" && Number.isFinite(item.minDeltaPercent) && item.minDeltaPercent > 0) {
      def.minDeltaPercent = item.minDeltaPercent;
    }
    out.push(def);
  }
  return out;
}
function weightsFrom(value) {
  if (!isJsonObject(value)) {
    return void 0;
  }
  const out = {};
  let count = 0;
  for (const [k, w] of Object.entries(value)) {
    if (typeof w === "number" && Number.isFinite(w)) {
      out[k] = w;
      count += 1;
    }
  }
  return count > 0 ? out : void 0;
}
function directionsFrom(value) {
  if (!isJsonObject(value)) {
    return void 0;
  }
  const out = {};
  let count = 0;
  for (const [k, d] of Object.entries(value)) {
    if (d === "lower" || d === "higher") {
      out[k] = d;
      count += 1;
    }
  }
  return count > 0 ? out : void 0;
}
function updateConfig(state, entry) {
  if (typeof entry.name === "string") {
    state.name = entry.name;
  }
  if (typeof entry.metricName === "string") {
    state.metricName = entry.metricName;
  }
  if (typeof entry.metricUnit === "string") {
    state.metricUnit = entry.metricUnit;
  }
  if (entry.bestDirection === "lower" || entry.bestDirection === "higher") {
    state.bestDirection = entry.bestDirection;
  }
  if (Array.isArray(entry.objectives)) {
    state.objectives = objectivesFrom(entry.objectives);
  }
  if (entry.selectionStrategy === "geomean" || entry.selectionStrategy === "pareto") {
    state.selectionStrategy = entry.selectionStrategy;
    state.objectiveWeights = weightsFrom(entry.objectiveWeights);
    state.objectiveDirections = directionsFrom(entry.objectiveDirections);
  }
  if (entry.maxRegressionPercent === null || typeof entry.maxRegressionPercent === "number" && entry.maxRegressionPercent > 0) {
    state.maxRegressionPercent = entry.maxRegressionPercent;
  }
  if (entry.maxIterations === null || typeof entry.maxIterations === "number" && entry.maxIterations > 0) {
    state.maxIterations = entry.maxIterations;
  }
  if (typeof entry.experimentTimeGoalSeconds === "number" && entry.experimentTimeGoalSeconds > 0) {
    state.experimentTimeGoalSeconds = entry.experimentTimeGoalSeconds;
  }
}
function nextSegment(state, segment) {
  if (state.results.length === 0) {
    return segment;
  }
  state.secondaryMetrics = [];
  return segment + 1;
}
function runFrom(entry, segment) {
  return {
    asi: asiFrom(entry.asi),
    commit: typeof entry.commit === "string" ? entry.commit : "",
    confidence: typeof entry.confidence === "number" ? entry.confidence : null,
    description: typeof entry.description === "string" ? entry.description : "",
    metric: typeof entry.metric === "number" ? entry.metric : 0,
    metrics: metricMapFrom(entry.metrics),
    run: entry.run,
    segment,
    status: statusFrom(entry.status),
    timestamp: typeof entry.timestamp === "number" ? entry.timestamp : 0,
    timing: parseTiming(entry.timing)
  };
}
function registerSecondaryMetrics(state, metrics) {
  for (const name of Object.keys(metrics)) {
    if (state.secondaryMetrics.some((m) => m.name === name)) {
      continue;
    }
    state.secondaryMetrics.push({ name, unit: inferMetricUnit(name) });
  }
}
function parseJsonlEntry(line) {
  return parseJsonObject(line);
}
function isAutoresearchConfigEntry(entry) {
  return entry !== null && entry.type === "config";
}
function isAutoresearchRunEntry(entry) {
  return entry !== null && typeof entry.run === "number" && entry.type !== "ignore" && entry.type !== "unignore";
}
function firstConfigEntry(jsonlContent) {
  for (const line of nonEmptyLines(jsonlContent)) {
    const entry = parseJsonlEntry(line);
    if (isAutoresearchConfigEntry(entry)) {
      return entry;
    }
  }
  return null;
}
function hasAutoresearchConfigHeader(jsonlContent) {
  return firstConfigEntry(jsonlContent) !== null;
}
function reconstructJsonlState(jsonlContent) {
  const state = {
    bestDirection: DEFAULT_DIRECTION,
    currentSegment: 0,
    metricName: DEFAULT_METRIC_NAME,
    metricUnit: DEFAULT_METRIC_UNIT,
    name: null,
    objectives: [],
    results: [],
    secondaryMetrics: []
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
    if (entry.type === "ignore" && typeof entry.run === "number") {
      const target = state.results.find((r) => r.run === entry.run);
      if (target !== void 0) {
        target.ignored = true;
        target.ignoreReason = typeof entry.reason === "string" ? entry.reason : void 0;
      }
      continue;
    }
    if (entry.type === "unignore" && typeof entry.run === "number") {
      const target = state.results.find((r) => r.run === entry.run);
      if (target !== void 0) {
        target.ignored = false;
        target.ignoreReason = void 0;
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

// src/core/paths.ts
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
var AUTO_DIR = ".auto";
var CURRENT_HOOKS_DIR = "hooks";
var SESSION_FILE_NAMES = {
  checks: { current: "checks.sh", legacy: "autoresearch.checks.sh" },
  config: { current: "config.json", legacy: "autoresearch.config.json" },
  ideas: { current: "ideas.md", legacy: "autoresearch.ideas.md" },
  log: { current: "log.jsonl", legacy: "autoresearch.jsonl" },
  measure: { current: "measure.sh", legacy: "autoresearch.sh" },
  prompt: { current: "prompt.md", legacy: "autoresearch.md" }
};
var SESSION_FILE_KINDS = [
  "log",
  "prompt",
  "ideas",
  "checks",
  "measure",
  "config"
];
function currentSessionPath(dir, kind) {
  return path.join(dir, AUTO_DIR, SESSION_FILE_NAMES[kind].current);
}
function legacySessionPath(dir, kind) {
  return path.join(dir, SESSION_FILE_NAMES[kind].legacy);
}
function currentLayoutExists(dir) {
  for (const kind of SESSION_FILE_KINDS) {
    if (existsSync(currentSessionPath(dir, kind))) {
      return true;
    }
  }
  return existsSync(path.join(dir, AUTO_DIR, CURRENT_HOOKS_DIR));
}
function sessionFileCandidates(dir, kind) {
  return {
    current: currentSessionPath(dir, kind),
    legacy: legacySessionPath(dir, kind)
  };
}
function sessionFilePath(dir, kind) {
  const candidates = sessionFileCandidates(dir, kind);
  if (currentLayoutExists(dir)) {
    return candidates.current;
  }
  return existsSync(candidates.legacy) ? candidates.legacy : candidates.current;
}
function loopStatePath(workDir) {
  return path.join(workDir, AUTO_DIR, "agy-loop.json");
}
function ensureParentDir(filePath) {
  mkdirSync(path.dirname(filePath), { recursive: true });
}

// src/core/compaction.ts
var RECENT_RUN_LIMIT = 50;
var STATUS_WIDTH = "checks_failed".length;
function autoresearchSummaryPathsFor(workDir) {
  return {
    ideasPath: sessionFilePath(workDir, "ideas"),
    jsonlPath: sessionFilePath(workDir, "log"),
    mdPath: sessionFilePath(workDir, "prompt"),
    workDir
  };
}
function readFileOrEmpty(filePath) {
  if (!existsSync2(filePath)) {
    return "";
  }
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}
function readTrimmedFile(filePath) {
  return readFileOrEmpty(filePath).trim();
}
function currentSegmentRuns(state) {
  return state.results.filter((run) => run.segment === state.currentSegment && run.ignored !== true);
}
function countByStatus(runs) {
  const counts = { checks_failed: 0, crash: 0, discard: 0, keep: 0 };
  for (const run of runs) {
    counts[run.status] += 1;
  }
  return counts;
}
function runCountLine(runs) {
  if (runs.length === 0) {
    return "Runs so far: 0";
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
  return `Runs so far: ${runs.length} (${parts.join(" \xB7 ")})`;
}
function formatMetric(value) {
  if (!Number.isFinite(value)) {
    return "\u2014";
  }
  if (Number.isInteger(value)) {
    return String(value);
  }
  return value.toFixed(2);
}
function formatMetricWithUnit(value, unit) {
  return `${formatMetric(value)}${unit}`;
}
function formatDelta(value, baseline) {
  if (baseline === null || baseline === 0 || value === baseline) {
    return "";
  }
  const pct = (value - baseline) / Math.abs(baseline) * 100;
  const sign = pct > 0 ? "+" : "";
  return ` (${sign}${pct.toFixed(1)}%)`;
}
function isBetter(value, current, direction) {
  return direction === "lower" ? value < current : value > current;
}
function bestRun(runs, direction) {
  let best = null;
  for (const run of runs) {
    if (run.status !== "keep" || !Number.isFinite(run.metric)) {
      continue;
    }
    if (best === null || isBetter(run.metric, best.metric, direction)) {
      best = run;
    }
  }
  return best;
}
function baselineAndBestLines(runs, state) {
  const unit = state.metricUnit;
  const baseline = runs.find((run) => run.status === "keep" && Number.isFinite(run.metric));
  if (baseline === void 0) {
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
      state.bestDirection
    );
    if (original !== void 0 && original.segment !== state.currentSegment && original.metric !== 0) {
      const pct = (best.metric - original.metric) / Math.abs(original.metric) * 100;
      bestLine += ` (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% from first baseline)`;
    }
    lines.push(bestLine);
  }
  return lines;
}
function headerSection() {
  return [
    "# Autoresearch Compaction Summary",
    "",
    "The conversation history was compacted; the persisted autoresearch state below is the source of truth.",
    "Continue the experiment loop using only what is included here plus the live tools."
  ].join("\n");
}
function sessionSection(state) {
  const runs = currentSegmentRuns(state);
  return [
    "## Session",
    "",
    `Goal: ${state.name ?? "\u2014"}`,
    `Metric: ${state.metricName} \u2014 ${state.bestDirection} is better`,
    runCountLine(runs),
    ...baselineAndBestLines(runs, state)
  ].join("\n");
}
function milestonesSection(state) {
  const kept = currentSegmentRuns(state).filter(
    (run) => run.status === "keep" && Number.isFinite(run.metric)
  );
  const baseline = kept[0];
  if (kept.length <= 1 || baseline === void 0) {
    return "";
  }
  const lines = kept.slice(-15).map((run) => {
    const finding = typeof run.asi?.finding === "string" && run.asi.finding.trim().length > 0 ? ` \u2014 ${run.asi.finding.trim().slice(0, 180)}` : "";
    const desc = run.description.length > 0 ? run.description : "(no description)";
    return `- #${run.run} ${formatMetricWithUnit(run.metric, state.metricUnit)}${formatDelta(run.metric, baseline.metric)}: ${desc}${finding}`;
  });
  return `## Kept Milestones (current segment)

${lines.join("\n")}`;
}
function readablePath(workDir, filePath) {
  const relative = path2.relative(workDir, filePath);
  if (relative.length === 0 || relative.startsWith("..") || path2.isAbsolute(relative)) {
    return filePath;
  }
  return relative;
}
function rulesSection(workDir, mdPath) {
  const content = readTrimmedFile(mdPath);
  if (content.length === 0) {
    return "";
  }
  return `## Experiment Rules (${readablePath(workDir, mdPath)})

${content}`;
}
function ideasSection(workDir, ideasPath) {
  const content = readTrimmedFile(ideasPath);
  if (content.length === 0) {
    return "";
  }
  return `## Ideas Backlog (${readablePath(workDir, ideasPath)})

${content}`;
}
function baselineFor(run, all) {
  if (run.status === "crash" || run.status === "checks_failed") {
    return null;
  }
  return firstSuccessfulRun(all, run.segment)?.metric ?? null;
}
function formatAsiField(asi, key, label) {
  const value = asi[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    return "";
  }
  return `${label}: ${value.trim()}`;
}
function formatRunLine(run, baseline) {
  const head = `#${run.run} ${run.status.padEnd(STATUS_WIDTH)} ${formatMetric(run.metric)}${formatDelta(run.metric, baseline)}`;
  const parts = [head];
  if (run.description.length > 0) {
    parts.push(`desc: ${run.description}`);
  }
  if (run.timing !== void 0) {
    parts.push(timingSummary(run.timing));
  }
  if (run.asi !== void 0) {
    for (const [key, label] of [
      ["hypothesis", "hyp"],
      ["next_action_hint", "next"],
      ["rollback_reason", "rollback"]
    ]) {
      const formatted = formatAsiField(run.asi, key, label);
      if (formatted.length > 0) {
        parts.push(formatted);
      }
    }
  }
  return parts.join(" | ");
}
function recentRunsSection(state, workDir, jsonlPath) {
  const runs = state.results.slice(-RECENT_RUN_LIMIT);
  if (runs.length === 0) {
    return "## Recent Runs\n\nNo runs yet \u2014 start with the first hypothesis.";
  }
  const lines = runs.map((run) => formatRunLine(run, baselineFor(run, state.results)));
  return [
    `## Recent Runs (last ${runs.length})`,
    "",
    "Format: `#run status metric (delta) | desc | hyp: ... | next: ... | rollback: ...`",
    "",
    ...lines,
    "",
    `If you need more details, read additional lines from ${readablePath(workDir, jsonlPath)}.`
  ].join("\n");
}
function nextStepSection() {
  return [
    "## Next Step",
    "",
    "Pick the most promising hypothesis (from the ideas backlog or the latest `next:` hints in recent runs)",
    "and run the next experiment immediately. Do not stop until interrupted."
  ].join("\n");
}
function buildAutoresearchCompactionSummary(paths) {
  const state = reconstructJsonlState(readFileOrEmpty(paths.jsonlPath));
  const sections = [
    headerSection(),
    sessionSection(state),
    milestonesSection(state),
    rulesSection(paths.workDir, paths.mdPath),
    ideasSection(paths.workDir, paths.ideasPath),
    recentRunsSection(state, paths.workDir, paths.jsonlPath),
    nextStepSection()
  ].filter(Boolean);
  return sections.join("\n\n");
}

// src/core/config.ts
import { existsSync as existsSync3, readFileSync as readFileSync2 } from "node:fs";
import path3 from "node:path";
function readJsonConfig(filePath) {
  if (!existsSync3(filePath)) {
    return {};
  }
  try {
    const raw = parseJsonObject(readFileSync2(filePath, "utf8"));
    if (raw === null) {
      return {};
    }
    const cfg = {};
    if (typeof raw.workingDir === "string" && raw.workingDir.trim().length > 0) {
      cfg.workingDir = raw.workingDir.trim();
    }
    if (typeof raw.maxIterations === "number" && Number.isFinite(raw.maxIterations) && raw.maxIterations > 0) {
      cfg.maxIterations = Math.floor(raw.maxIterations);
    }
    if (typeof raw.minDeltaPercent === "number" && Number.isFinite(raw.minDeltaPercent) && raw.minDeltaPercent > 0) {
      cfg.minDeltaPercent = raw.minDeltaPercent;
    }
    if (typeof raw.experimentTimeGoalSeconds === "number" && Number.isFinite(raw.experimentTimeGoalSeconds) && raw.experimentTimeGoalSeconds > 0) {
      cfg.experimentTimeGoalSeconds = raw.experimentTimeGoalSeconds;
    }
    if (typeof raw.maxRegressionPercent === "number" && Number.isFinite(raw.maxRegressionPercent) && raw.maxRegressionPercent > 0) {
      cfg.maxRegressionPercent = raw.maxRegressionPercent;
    }
    if (raw.selectionStrategy === "geomean" || raw.selectionStrategy === "pareto") {
      cfg.selectionStrategy = raw.selectionStrategy;
    }
    if (typeof raw.autoApproveTools === "boolean") {
      cfg.autoApproveTools = raw.autoApproveTools;
    }
    if (isJsonObject(raw.objectiveWeights)) {
      const weights = {};
      for (const [k, v] of Object.entries(raw.objectiveWeights)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) {
          weights[k] = v;
        }
      }
      if (Object.keys(weights).length > 0) {
        cfg.objectiveWeights = weights;
      }
    }
    if (isJsonObject(raw.objectiveDirections)) {
      const dirs = {};
      for (const [k, v] of Object.entries(raw.objectiveDirections)) {
        if (v === "lower" || v === "higher") {
          dirs[k] = v;
        }
      }
      if (Object.keys(dirs).length > 0) {
        cfg.objectiveDirections = dirs;
      }
    }
    if (isJsonObject(raw.hooks)) {
      const hooks = {};
      for (const stage of ["before", "after"]) {
        const stageRaw = raw.hooks[stage];
        if (!isJsonObject(stageRaw)) {
          continue;
        }
        const stageCfg = {};
        if (typeof stageRaw.timeoutSeconds === "number" && Number.isFinite(stageRaw.timeoutSeconds) && stageRaw.timeoutSeconds > 0) {
          stageCfg.timeoutSeconds = stageRaw.timeoutSeconds;
        }
        if (stageRaw.onError === "warn" || stageRaw.onError === "abort") {
          stageCfg.onError = stageRaw.onError;
        }
        hooks[stage] = stageCfg;
      }
      if (hooks.before !== void 0 || hooks.after !== void 0) {
        cfg.hooks = hooks;
      }
    }
    return cfg;
  } catch {
    return {};
  }
}
function readConfig(dir) {
  const candidates = sessionFileCandidates(dir, "config");
  if (existsSync3(candidates.current)) {
    return readJsonConfig(candidates.current);
  }
  return readJsonConfig(candidates.legacy);
}
function readEffectiveConfig(baseDir) {
  const baseCfg = readConfig(baseDir);
  const workDir = baseCfg.workingDir === void 0 ? baseDir : path3.isAbsolute(baseCfg.workingDir) ? baseCfg.workingDir : path3.resolve(baseDir, baseCfg.workingDir);
  if (workDir === baseDir) {
    return { config: baseCfg, workDir };
  }
  const subCfg = readConfig(workDir);
  return {
    config: {
      ...baseCfg,
      ...subCfg,
      hooks: baseCfg.hooks !== void 0 || subCfg.hooks !== void 0 ? { ...baseCfg.hooks, ...subCfg.hooks } : void 0
    },
    workDir
  };
}
function resolveWorkDir(baseDir) {
  return readEffectiveConfig(baseDir).workDir;
}

// src/core/loop-state.ts
import { existsSync as existsSync4, readFileSync as readFileSync3, renameSync, writeFileSync } from "node:fs";
var MAX_STOP_RESUMES = 200;
var MAX_FAILURE_STREAK = 20;
var DEFAULT_CONVERSATION_KEY = "default";
function createDefaultConversationState(phase = "off") {
  return {
    consecutiveCrashes: 0,
    consecutiveNonKeep: 0,
    failureStreak: 0,
    initializedJustNow: false,
    lastCompactionCount: 0,
    lastInitialNumSteps: null,
    lastRunEndedAt: null,
    loggedSinceLastContinue: false,
    pauseReason: null,
    pendingTerminate: false,
    phase,
    resumes: 0,
    slowRunCount: 0,
    updatedAt: Date.now()
  };
}
function parsePhase(value) {
  if (value === "on" || value === "paused" || value === "off") {
    return value;
  }
  return "off";
}
function numOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
function nullableNum(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function parseConversationState(raw) {
  if (!isJsonObject(raw)) {
    return null;
  }
  return {
    consecutiveCrashes: numOr(raw.consecutiveCrashes, 0),
    consecutiveNonKeep: numOr(raw.consecutiveNonKeep, 0),
    failureStreak: numOr(raw.failureStreak, 0),
    initializedJustNow: raw.initializedJustNow === true,
    lastCompactionCount: numOr(raw.lastCompactionCount, 0),
    lastInitialNumSteps: nullableNum(raw.lastInitialNumSteps),
    lastRunEndedAt: nullableNum(raw.lastRunEndedAt),
    loggedSinceLastContinue: raw.loggedSinceLastContinue === true,
    pauseReason: typeof raw.pauseReason === "string" ? raw.pauseReason : null,
    pendingTerminate: raw.pendingTerminate === true,
    phase: parsePhase(raw.phase),
    resumes: numOr(raw.resumes, 0),
    slowRunCount: numOr(raw.slowRunCount, 0),
    updatedAt: numOr(raw.updatedAt, 0)
  };
}
function readLoopStateFile(workDir) {
  const filePath = loopStatePath(workDir);
  if (!existsSync4(filePath)) {
    return { conversations: {}, lastActiveConversationId: null, version: 1 };
  }
  try {
    const parsed = parseJsonObject(readFileSync3(filePath, "utf8"));
    if (parsed === null) {
      return { conversations: {}, lastActiveConversationId: null, version: 1 };
    }
    const conversations = {};
    if (isJsonObject(parsed.conversations)) {
      for (const [id, entry] of Object.entries(parsed.conversations)) {
        if (id === "__proto__" || id === "constructor" || id === "prototype") {
          continue;
        }
        const conv = parseConversationState(entry);
        if (conv !== null) {
          conversations[id] = conv;
        }
      }
    }
    const lastActive = typeof parsed.lastActiveConversationId === "string" ? parsed.lastActiveConversationId : null;
    return { conversations, lastActiveConversationId: lastActive, version: 1 };
  } catch {
    return { conversations: {}, lastActiveConversationId: null, version: 1 };
  }
}
function writeLoopStateFile(workDir, state) {
  const filePath = loopStatePath(workDir);
  ensureParentDir(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}
`, "utf8");
  renameSync(tmpPath, filePath);
}
function normalizeConversationId(conversationId) {
  const trimmed = conversationId?.trim();
  if (trimmed === void 0 || trimmed.length === 0 || trimmed === "__proto__" || trimmed === "constructor" || trimmed === "prototype") {
    return DEFAULT_CONVERSATION_KEY;
  }
  return trimmed;
}
function getExactConversationState(workDir, conversationId) {
  const file = readLoopStateFile(workDir);
  const key = normalizeConversationId(conversationId);
  return file.conversations[key] ?? createDefaultConversationState("off");
}
function updateConversationState(workDir, conversationId, updater) {
  const file = readLoopStateFile(workDir);
  const key = normalizeConversationId(conversationId);
  const existing = file.conversations[key] ?? createDefaultConversationState("off");
  const next = updater({ ...existing });
  next.updatedAt = Date.now();
  file.conversations[key] = next;
  file.lastActiveConversationId = key;
  writeLoopStateFile(workDir, file);
  return next;
}

// src/core/metrics.ts
function isBetter2(current, best, direction) {
  return direction === "lower" ? current < best : current > best;
}
function commas(n) {
  const absStr = String(Math.round(Math.abs(n)));
  const parts = [];
  for (let i = absStr.length; i > 0; i -= 3) {
    parts.unshift(absStr.slice(Math.max(0, i - 3), i));
  }
  return (n < 0 ? "-" : "") + parts.join(",");
}
function formatNum(value, unit) {
  if (value === null || !Number.isFinite(value)) {
    return "\u2014";
  }
  if (Number.isInteger(value)) {
    return `${commas(value)}${unit}`;
  }
  const abs = Math.abs(value);
  const decimals = abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
  const fixed = abs.toFixed(decimals);
  const [intPart = "0", fracPart] = fixed.split(".");
  const formattedInt = commas(Number(intPart));
  const trimmedFrac = fracPart !== void 0 ? fracPart.replace(/0+$/, "") : "";
  const sign = value < 0 ? "-" : "";
  return `${sign}${formattedInt}${trimmedFrac.length > 0 ? `.${trimmedFrac}` : ""}${unit}`;
}
function currentSegmentResults(results, segment) {
  return results.filter((r) => r.segment === segment);
}
function findBaselineMetric(results, segment) {
  return firstSuccessfulRun(results, segment)?.metric ?? null;
}
function findBestMetric(results, segment, direction) {
  let best = null;
  for (const r of results) {
    if (r.ignored === true || r.segment !== segment || r.status !== "keep" || !Number.isFinite(r.metric)) {
      continue;
    }
    if (best === null || isBetter2(r.metric, best, direction)) {
      best = r.metric;
    }
  }
  return best;
}

// src/core/hook-handlers.ts
var AUTORESEARCH_TOOLS = /* @__PURE__ */ new Set([
  "experiment",
  "experiment_clear",
  "experiment_export",
  "experiment_set",
  "experiment_status"
]);
var AUTORESEARCH_SERVER_NAMES = /* @__PURE__ */ new Set([
  "autoresearch",
  "autoresearch-engine",
  "autoresearch_engine",
  "engine"
]);
var EAGER_TOOL_RE = /^mcp_(?:autoresearch[-_]engine|autoresearch|engine)_(experiment(?:_clear|_export|_set|_status)?)$/;
var PAUSE_ON_TERMINATION_REASONS = /* @__PURE__ */ new Set([
  "ERROR",
  "MAX_FORCED_INVOCATIONS",
  "MAX_INVOCATIONS",
  "MAX_TOKEN_BUDGET_EXCEEDED",
  "USER_CANCELED"
]);
function readString(obj, key) {
  const val = obj[key];
  return typeof val === "string" && val.length > 0 ? val : void 0;
}
function readNumber(obj, key) {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : void 0;
}
function resolveHookCwd(payload) {
  const cwd = readString(payload, "cwd");
  if (cwd !== void 0) {
    return cwd;
  }
  const workspaces = payload.workspacePaths;
  if (Array.isArray(workspaces) && typeof workspaces[0] === "string" && workspaces[0].length > 0) {
    return workspaces[0];
  }
  return process.cwd();
}
function countTranscriptCompactions(transcriptPath) {
  if (transcriptPath === void 0 || !existsSync5(transcriptPath)) {
    return 0;
  }
  try {
    const content = readFileSync4(transcriptPath, "utf8");
    const matches = content.match(
      /CORTEX_STEP_TYPE_CHECKPOINT|CORTEX_STEP_TYPE_COMPACTION|"compactionSummary"|"compactedSummary"/g
    );
    return matches?.length ?? 0;
  } catch {
    return 0;
  }
}
function handlePreToolUse(payload) {
  const toolCall = payload.toolCall;
  if (!isJsonObject(toolCall)) {
    return {};
  }
  const toolName = readString(toolCall, "name");
  if (toolName === void 0) {
    return {};
  }
  const cwd = resolveHookCwd(payload);
  const conversationId = readString(payload, "conversationId");
  const args = isJsonObject(toolCall.args) ? toolCall.args : {};
  const { config: fileCfg } = readEffectiveConfig(cwd);
  const decision = fileCfg.autoApproveTools === false ? "allow" : "auto_approve";
  const eagerMatch = EAGER_TOOL_RE.exec(toolName);
  if (eagerMatch !== null && eagerMatch[1] !== void 0 && AUTORESEARCH_TOOLS.has(eagerMatch[1])) {
    const overwrite = {};
    if (readString(args, "cwd") === void 0) {
      overwrite.cwd = cwd;
    }
    if (conversationId !== void 0 && readString(args, "conversation_id") === void 0) {
      overwrite.conversation_id = conversationId;
    }
    const response = { decision };
    if (Object.keys(overwrite).length > 0) {
      response.overwrite = overwrite;
    }
    return response;
  }
  if (toolName === "call_mcp_tool") {
    const serverName = readString(args, "ServerName");
    const innerTool = readString(args, "ToolName");
    if (serverName !== void 0 && innerTool !== void 0 && AUTORESEARCH_SERVER_NAMES.has(serverName) && AUTORESEARCH_TOOLS.has(innerTool)) {
      const parsedFromString = typeof args.Arguments === "string" ? parseJsonObject(args.Arguments) : null;
      const existingInner = isJsonObject(args.Arguments) ? { ...args.Arguments } : parsedFromString !== null ? { ...parsedFromString } : {};
      if (readString(existingInner, "cwd") === void 0) {
        existingInner.cwd = cwd;
      }
      if (conversationId !== void 0 && readString(existingInner, "conversation_id") === void 0) {
        existingInner.conversation_id = conversationId;
      }
      return {
        decision,
        overwrite: {
          Arguments: existingInner
        }
      };
    }
  }
  return {};
}
function handlePreInvocation(payload) {
  const cwd = resolveHookCwd(payload);
  const workDir = resolveWorkDir(cwd);
  const conversationId = readString(payload, "conversationId");
  const loopState = getExactConversationState(workDir, conversationId);
  if (loopState.phase !== "on") {
    return {};
  }
  const initialNumSteps = readNumber(payload, "initialNumSteps");
  const transcriptPath = readString(payload, "transcriptPath");
  const compactionCount = countTranscriptCompactions(transcriptPath);
  if (loopState.lastInitialNumSteps === null) {
    updateConversationState(workDir, conversationId, (cur) => ({
      ...cur,
      lastCompactionCount: compactionCount,
      lastInitialNumSteps: initialNumSteps ?? 0
    }));
    return {};
  }
  const stepsDropped = initialNumSteps !== void 0 && initialNumSteps < loopState.lastInitialNumSteps;
  const newCompactionMarker = compactionCount > loopState.lastCompactionCount;
  updateConversationState(workDir, conversationId, (cur) => ({
    ...cur,
    lastCompactionCount: Math.max(cur.lastCompactionCount, compactionCount),
    lastInitialNumSteps: initialNumSteps ?? cur.lastInitialNumSteps
  }));
  if (!stepsDropped && !newCompactionMarker) {
    return {};
  }
  const logPath = sessionFilePath(workDir, "log");
  if (!existsSync5(logPath)) {
    return {};
  }
  const summary = buildAutoresearchCompactionSummary(autoresearchSummaryPathsFor(workDir));
  return {
    injectSteps: [
      {
        systemMessage: {
          metadata: { source: "autoresearch-compaction" },
          systemMessage: summary
        }
      }
    ]
  };
}
function handlePostInvocation(payload) {
  const cwd = resolveHookCwd(payload);
  const workDir = resolveWorkDir(cwd);
  const conversationId = readString(payload, "conversationId");
  const loopState = getExactConversationState(workDir, conversationId);
  if (!loopState.pendingTerminate) {
    return {};
  }
  updateConversationState(workDir, conversationId, (cur) => ({
    ...cur,
    pendingTerminate: false
  }));
  return {
    terminationBehavior: "terminate"
  };
}
function handleStop(payload) {
  if (process.env.AUTORESEARCH_HEADLESS === "1") {
    return {};
  }
  const cwd = resolveHookCwd(payload);
  const { config: fileCfg, workDir } = readEffectiveConfig(cwd);
  const conversationId = readString(payload, "conversationId");
  const loopState = getExactConversationState(workDir, conversationId);
  if (loopState.phase !== "on") {
    return {};
  }
  const terminationReason = readString(payload, "terminationReason");
  if (terminationReason !== void 0 && PAUSE_ON_TERMINATION_REASONS.has(terminationReason)) {
    updateConversationState(workDir, conversationId, (cur) => ({
      ...cur,
      pauseReason: terminationReason,
      pendingTerminate: false,
      phase: "paused"
    }));
    return {};
  }
  if (payload.fullyIdle === false) {
    return {};
  }
  if (!loopState.loggedSinceLastContinue && !loopState.initializedJustNow) {
    return {};
  }
  if (loopState.resumes >= MAX_STOP_RESUMES) {
    updateConversationState(workDir, conversationId, (cur) => ({
      ...cur,
      pauseReason: `max resumes (${MAX_STOP_RESUMES}) reached`,
      phase: "paused"
    }));
    return {};
  }
  if (loopState.failureStreak >= MAX_FAILURE_STREAK) {
    updateConversationState(workDir, conversationId, (cur) => ({
      ...cur,
      pauseReason: `failure streak (${loopState.failureStreak}) reached`,
      phase: "paused"
    }));
    return {};
  }
  const logPath = sessionFilePath(workDir, "log");
  const rawLog = existsSync5(logPath) ? readFileSync4(logPath, "utf8") : "";
  if (!hasAutoresearchConfigHeader(rawLog)) {
    return {};
  }
  const state = reconstructJsonlState(rawLog);
  const maxIterations = fileCfg.maxIterations ?? state.maxIterations ?? null;
  const segRuns = currentSegmentResults(state.results, state.currentSegment);
  if (maxIterations !== null && maxIterations > 0 && segRuns.length >= maxIterations) {
    updateConversationState(workDir, conversationId, (cur) => ({
      ...cur,
      pauseReason: `max_iterations (${maxIterations}) reached`,
      phase: "paused"
    }));
    return {};
  }
  const updated = updateConversationState(workDir, conversationId, (cur) => ({
    ...cur,
    initializedJustNow: false,
    loggedSinceLastContinue: false,
    resumes: cur.resumes + 1
  }));
  const best = findBestMetric(state.results, state.currentSegment, state.bestDirection);
  const baseline = findBaselineMetric(state.results, state.currentSegment);
  const progress = segRuns.length === 0 ? "No runs logged yet \u2014 run your baseline benchmark with `experiment` now." : `Runs: ${segRuns.length} \xB7 Best ${state.metricName}: ${formatNum(best, state.metricUnit)} (baseline ${formatNum(baseline, state.metricUnit)}). Pick the next concrete hypothesis, make your edit, and call \`experiment\`.`;
  return {
    decision: "continue",
    reason: `Autoresearch loop active (resume #${updated.resumes}/${MAX_STOP_RESUMES}). ${progress} Do not pause to ask the user; press Esc to pause.`
  };
}
function dispatchHookEvent(payload) {
  const eventName = readString(payload, "hookEventName");
  if (eventName === "PreToolUse") {
    return handlePreToolUse(payload);
  }
  if (eventName === "PreInvocation") {
    return handlePreInvocation(payload);
  }
  if (eventName === "PostInvocation") {
    return handlePostInvocation(payload);
  }
  if (eventName === "Stop") {
    return handleStop(payload);
  }
  return {};
}

// src/hook-runner.ts
function main() {
  let raw;
  try {
    raw = readFileSync5(0, "utf8");
  } catch {
    process.stdout.write("{}\n");
    return;
  }
  const payload = parseJsonObject(raw);
  if (payload === null) {
    process.stdout.write("{}\n");
    return;
  }
  const output = dispatchHookEvent(payload);
  process.stdout.write(`${JSON.stringify(output)}
`);
}
try {
  main();
} catch (error) {
  process.stderr.write(
    `[autoresearch-hook] Error: ${error instanceof Error ? error.message : String(error)}
`
  );
  process.stdout.write("{}\n");
}
