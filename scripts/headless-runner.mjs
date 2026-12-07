#!/usr/bin/env node

// src/headless-runner.ts
import { spawn } from "node:child_process";
import { existsSync as existsSync4, readFileSync as readFileSync3 } from "node:fs";
import path4 from "node:path";
import { createInterface } from "node:readline";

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

// src/headless-runner.ts
var DEFAULT_MODEL = "gemini-4-neon-xhigh";
var DEFAULT_CONTEXT_WINDOW = 1e6;
var DEFAULT_COMPACT_AT_PERCENT = 70;
var DEFAULT_COMPACT_EVERY = 20;
function parseArgs(argv) {
  const opts = {
    agyBin: "agy",
    compactAtPercent: DEFAULT_COMPACT_AT_PERCENT,
    compactEvery: DEFAULT_COMPACT_EVERY,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    cwd: process.cwd(),
    maxIterations: 0,
    model: DEFAULT_MODEL,
    prompt: "Continue the autoresearch optimization loop in this workspace. Read .auto/prompt.md and .auto/ideas.md if needed, make one focused change, and call experiment."
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--help" || arg === "-h") {
      return "help";
    }
    if (arg === "--cwd" && next !== void 0) {
      opts.cwd = path4.resolve(next);
      i += 1;
    } else if (arg === "--model" && next !== void 0) {
      opts.model = next;
      i += 1;
    } else if (arg === "--agy-bin" && next !== void 0) {
      opts.agyBin = next;
      i += 1;
    } else if (arg === "--prompt" && next !== void 0) {
      opts.prompt = next;
      i += 1;
    } else if (arg === "--max-iterations" && next !== void 0) {
      opts.maxIterations = Math.max(0, Number.parseInt(next, 10) || 0);
      i += 1;
    } else if (arg === "--compact-every" && next !== void 0) {
      opts.compactEvery = Math.max(0, Number.parseInt(next, 10) || 0);
      i += 1;
    } else if (arg === "--compact-at-percent" && next !== void 0) {
      opts.compactAtPercent = Math.max(10, Math.min(98, Number.parseInt(next, 10) || 70));
      i += 1;
    } else if (arg === "--context-window" && next !== void 0) {
      opts.contextWindow = Math.max(32e3, Number.parseInt(next, 10) || DEFAULT_CONTEXT_WINDOW);
      i += 1;
    }
  }
  return opts;
}
function readCurrentRunCount(workDir) {
  const logPath = sessionFilePath(workDir, "log");
  if (!existsSync4(logPath)) {
    return 0;
  }
  try {
    const state = reconstructJsonlState(readFileSync3(logPath, "utf8"));
    return state.results.filter((r) => r.segment === state.currentSegment).length;
  } catch {
    return 0;
  }
}
function runAgyStreamTurn(options, promptText, resumeSessionId, onLog) {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--model",
    options.model,
    "--approval-mode",
    "yolo",
    "--sandbox-mode",
    "off"
  ];
  if (resumeSessionId !== null) {
    args.push("--resume", resumeSessionId);
  }
  return new Promise((resolve) => {
    const child = spawn(options.agyBin, args, {
      cwd: options.cwd,
      env: { ...process.env, AUTORESEARCH_HEADLESS: "1" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let sessionId = resumeSessionId;
    let inputTokens = 0;
    let outputTokens = 0;
    let resultText = "";
    let isError = false;
    let settled = false;
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const event = parseJsonObject(line);
      if (event === null) {
        return;
      }
      if (typeof event.session_id === "string" && event.session_id.length > 0) {
        sessionId = event.session_id;
      }
      if (event.type === "step_update" && isJsonObject(event.step)) {
        const usage = event.step.usage;
        if (isJsonObject(usage)) {
          if (typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens)) {
            inputTokens = Math.max(inputTokens, usage.inputTokens);
          }
          if (typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens)) {
            outputTokens = Math.max(outputTokens, usage.outputTokens);
          }
        }
      } else if (event.type === "result") {
        if (typeof event.result === "string") {
          resultText = event.result;
        }
        if (event.is_error === true || event.subtype === "error") {
          isError = true;
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text.length > 0) {
        onLog(`[agy stderr] ${text}`);
      }
    });
    child.stdin.on("error", () => {
    });
    const finish = (exitCode) => {
      if (settled) {
        return;
      }
      settled = true;
      rl.close();
      resolve({
        exitCode,
        inputTokens,
        isError: isError || exitCode !== null && exitCode !== 0,
        outputTokens,
        resultText,
        sessionId
      });
    };
    child.on("error", (error) => {
      onLog(`[headless-runner] Failed to spawn ${options.agyBin}: ${error.message}`);
      isError = true;
      finish(1);
    });
    child.on("close", (code) => {
      finish(code);
    });
    const userMsg = JSON.stringify({
      message: { content: promptText, role: "user" },
      type: "user"
    });
    child.stdin.write(`${userMsg}
`);
    child.stdin.end();
  });
}
async function runHeadlessLoop(options, onLog) {
  const workDir = resolveWorkDir(options.cwd);
  let sessionId = null;
  let completedTurns = 0;
  let resets = 0;
  let runsAtLastReset = readCurrentRunCount(workDir);
  let stopRequested = false;
  const onSignal = () => {
    stopRequested = true;
    onLog("[headless-runner] Stop requested; finishing cleanly after current turn.");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    while (!stopRequested) {
      const runsBefore = readCurrentRunCount(workDir);
      if (options.maxIterations > 0 && runsBefore >= options.maxIterations) {
        onLog(`[headless-runner] Reached max iterations (${options.maxIterations}). Stopping.`);
        break;
      }
      const prompt = sessionId === null && runsBefore > 0 ? buildAutoresearchCompactionSummary(autoresearchSummaryPathsFor(workDir)) : completedTurns === 0 ? options.prompt : "Continue the autoresearch loop: pick the next hypothesis, edit the code, and call experiment.";
      onLog(
        `[headless-runner] Turn #${completedTurns + 1} (runs=${runsBefore}, session=${sessionId ?? "fresh"})`
      );
      const turn = await runAgyStreamTurn(options, prompt, sessionId, onLog);
      completedTurns += 1;
      if (turn.isError) {
        onLog(
          `[headless-runner] Turn exited with error (code=${turn.exitCode ?? "null"}). Stopping.`
        );
        break;
      }
      sessionId = turn.sessionId;
      const runsAfter = readCurrentRunCount(workDir);
      const tokenPct = turn.inputTokens / options.contextWindow * 100;
      const runsSinceReset = runsAfter - runsAtLastReset;
      if (runsAfter === runsBefore && completedTurns >= 2) {
        onLog("[headless-runner] No new experiment logged this turn. Stopping cleanly.");
        break;
      }
      const hitTokenBudget = tokenPct >= options.compactAtPercent;
      const hitRunCadence = options.compactEvery > 0 && runsSinceReset >= options.compactEvery;
      if (hitTokenBudget || hitRunCadence) {
        resets += 1;
        sessionId = null;
        runsAtLastReset = runsAfter;
        onLog(
          `[headless-runner] Lossless deterministic context reset #${resets} triggered (tokens=${Math.round(tokenPct)}%, runsSinceReset=${runsSinceReset}).`
        );
      }
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  return {
    completedTurns,
    resets,
    totalRuns: readCurrentRunCount(workDir)
  };
}
function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/headless-runner.mjs [options]",
      "",
      "Options:",
      "  --cwd <dir>                 Workspace directory (default: current directory)",
      "  --model <model>             Antigravity model (default: gemini-4-neon-xhigh)",
      "  --max-iterations <N>        Stop after N segment experiments (0 = unlimited)",
      "  --compact-every <N>         Reset context deterministically every N experiments (default: 20)",
      "  --compact-at-percent <P>    Reset context when input tokens reach P% of context window (default: 70)",
      "  --context-window <tokens>   Model context window size (default: 1000000)",
      "  --agy-bin <path>            Path to agy binary (default: agy)",
      "  --prompt <text>             Initial prompt text",
      "  -h, --help                  Show this help",
      ""
    ].join("\n")
  );
}
var isDirectEntry = process.argv[1] !== void 0 && (process.argv[1].endsWith("headless-runner.mjs") || process.argv[1].endsWith("headless-runner.ts"));
if (isDirectEntry) {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === "help") {
    printUsage();
    process.exit(0);
  }
  try {
    const summary = await runHeadlessLoop(parsed, (line) => {
      process.stderr.write(`${line}
`);
    });
    process.stderr.write(
      `[headless-runner] Done: turns=${summary.completedTurns}, runs=${summary.totalRuns}, resets=${summary.resets}
`
    );
  } catch (error) {
    process.stderr.write(
      `[headless-runner] Fatal: ${error instanceof Error ? error.message : String(error)}
`
    );
    process.exit(1);
  }
}
export {
  parseArgs,
  runAgyStreamTurn,
  runHeadlessLoop
};
