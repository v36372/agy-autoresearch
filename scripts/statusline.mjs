#!/usr/bin/env node

// src/statusline.ts
import { readFileSync as readFileSync4 } from "node:fs";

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

// src/core/statusline-format.ts
import { existsSync as existsSync4, readFileSync as readFileSync3 } from "node:fs";
import { stripVTControlCharacters } from "node:util";

// src/core/config.ts
import { existsSync as existsSync2, readFileSync } from "node:fs";
import path2 from "node:path";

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

// src/core/config.ts
function readJsonConfig(filePath) {
  if (!existsSync2(filePath)) {
    return {};
  }
  try {
    const raw = parseJsonObject(readFileSync(filePath, "utf8"));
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
  if (existsSync2(candidates.current)) {
    return readJsonConfig(candidates.current);
  }
  return readJsonConfig(candidates.legacy);
}
function readEffectiveConfig(baseDir) {
  const baseCfg = readConfig(baseDir);
  const workDir = baseCfg.workingDir === void 0 ? baseDir : path2.isAbsolute(baseCfg.workingDir) ? baseCfg.workingDir : path2.resolve(baseDir, baseCfg.workingDir);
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

// src/core/timing.ts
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

// src/core/jsonl.ts
var DEFAULT_METRIC_NAME = "metric";
var DEFAULT_METRIC_UNIT = "";
var DEFAULT_DIRECTION = "lower";
function firstSuccessfulRun(runs, segment) {
  return runs.find(
    (run) => run.ignored !== true && run.segment === segment && run.status === "keep" && Number.isFinite(run.metric)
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

// src/core/loop-state.ts
import { existsSync as existsSync3, readFileSync as readFileSync2, renameSync, writeFileSync } from "node:fs";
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
  if (!existsSync3(filePath)) {
    return { conversations: {}, lastActiveConversationId: null, version: 1 };
  }
  try {
    const parsed = parseJsonObject(readFileSync2(filePath, "utf8"));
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
function normalizeConversationId(conversationId) {
  const trimmed = conversationId?.trim();
  if (trimmed === void 0 || trimmed.length === 0 || trimmed === "__proto__" || trimmed === "constructor" || trimmed === "prototype") {
    return DEFAULT_CONVERSATION_KEY;
  }
  return trimmed;
}
function getDisplayConversationState(workDir, conversationId) {
  const file = readLoopStateFile(workDir);
  if (conversationId !== void 0 && conversationId !== null && conversationId.trim().length > 0) {
    const exact = file.conversations[normalizeConversationId(conversationId)];
    if (exact !== void 0) {
      return exact;
    }
  }
  if (file.lastActiveConversationId !== null) {
    const active = file.conversations[file.lastActiveConversationId];
    if (active !== void 0) {
      return active;
    }
  }
  return file.conversations[DEFAULT_CONVERSATION_KEY] ?? createDefaultConversationState("off");
}

// src/core/metrics.ts
function isBetter(current, best, direction) {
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
function sortedMedian(values) {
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
    if (best === null || isBetter(r.metric, best, direction)) {
      best = r.metric;
    }
  }
  return best;
}
function computeConfidence(results, segment, direction) {
  const cur = currentSegmentResults(results, segment).filter(
    (r) => r.ignored !== true && (r.status === "keep" || r.status === "discard") && Number.isFinite(r.metric) && r.metric > 0
  );
  if (cur.length < 3) {
    return null;
  }
  const values = cur.map((r) => r.metric);
  const median = sortedMedian(values);
  const deviations = values.map((v) => Math.abs(v - median));
  const mad = sortedMedian(deviations);
  const stepDeltas = [];
  for (let i = 1; i < values.length; i += 1) {
    const curr = values[i];
    const prev = values[i - 1];
    if (curr === void 0 || prev === void 0) {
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
  let bestKept = null;
  let prevBestKept = null;
  for (const r of cur) {
    if (r.status === "keep" && r.metric > 0) {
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

// src/core/statusline-format.ts
var ANSI_RESET = "\x1B[0m";
var ANSI_BOLD = "\x1B[1m";
var ANSI_DIM = "\x1B[2m";
var ANSI_GREEN = "\x1B[32m";
var ANSI_YELLOW = "\x1B[33m";
var ANSI_RED = "\x1B[31m";
var ANSI_CYAN = "\x1B[36m";
function readString(obj, key) {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : void 0;
}
function readNumber(obj, key) {
  const v = obj[key];
  return typeof v === "number" && Number.isFinite(v) ? v : void 0;
}
function truncateLine(text, maxWidth) {
  const plain = stripVTControlCharacters(text);
  if (maxWidth <= 0 || plain.length <= maxWidth) {
    return text;
  }
  return `${plain.slice(0, Math.max(1, maxWidth - 1))}\u2026`;
}
function formatStatusLine(payload) {
  const cwd = readString(payload, "cwd");
  if (cwd === void 0) {
    return "";
  }
  const workDir = resolveWorkDir(cwd);
  const logPath = sessionFilePath(workDir, "log");
  const loopPath = loopStatePath(workDir);
  if (!existsSync4(logPath) && !existsSync4(loopPath)) {
    return "";
  }
  const rawLog = existsSync4(logPath) ? readFileSync3(logPath, "utf8") : "";
  if (!hasAutoresearchConfigHeader(rawLog)) {
    return "";
  }
  const conversationId = readString(payload, "conversation_id");
  const terminalWidth = readNumber(payload, "terminal_width") ?? 120;
  const loop = getDisplayConversationState(workDir, conversationId);
  const state = reconstructJsonlState(rawLog);
  const seg = currentSegmentResults(state.results, state.currentSegment).filter(
    (r) => r.ignored !== true
  );
  const counts = { checks_failed: 0, crash: 0, discard: 0, keep: 0 };
  for (const r of seg) {
    counts[r.status] += 1;
  }
  const baseline = findBaselineMetric(state.results, state.currentSegment);
  const best = findBestMetric(state.results, state.currentSegment, state.bestDirection);
  const confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
  const phaseBadge = loop.phase === "on" ? `${ANSI_GREEN}${ANSI_BOLD}ON${ANSI_RESET}` : `${ANSI_YELLOW}PAUSED${ANSI_RESET}`;
  const title = state.name !== null && state.name.length > 0 ? state.name.slice(0, 32) : "session";
  let bestPart = `${ANSI_DIM}no baseline${ANSI_RESET}`;
  if (best !== null) {
    let deltaStr = "";
    if (baseline !== null && baseline !== 0 && best !== baseline) {
      const pct = (best - baseline) / Math.abs(baseline) * 100;
      const improved = state.bestDirection === "lower" ? pct < 0 : pct > 0;
      const color = improved ? ANSI_GREEN : ANSI_RED;
      deltaStr = ` ${color}(${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)${ANSI_RESET}`;
    }
    bestPart = `${ANSI_BOLD}${state.metricName} ${formatNum(best, state.metricUnit)}${ANSI_RESET}${deltaStr}`;
  }
  let confPart = "";
  if (confidence !== null) {
    const cColor = confidence >= 2 ? ANSI_GREEN : confidence >= 1 ? ANSI_YELLOW : ANSI_RED;
    confPart = ` ${cColor}[${confidence.toFixed(1)}\xD7MAD]${ANSI_RESET}`;
  }
  let ctxPart = "";
  if (isJsonObject(payload.context_window)) {
    const usedPct = readNumber(payload.context_window, "used_percentage");
    if (usedPct !== void 0) {
      const pctColor = usedPct >= 75 ? ANSI_RED : usedPct >= 50 ? ANSI_YELLOW : ANSI_DIM;
      ctxPart = ` ${pctColor}ctx:${Math.round(usedPct)}%${ANSI_RESET}`;
    }
  }
  const countsPart = `${ANSI_GREEN}\u2713${counts.keep}${ANSI_RESET} ${ANSI_DIM}\u2717${counts.discard}${ANSI_RESET}${counts.crash + counts.checks_failed > 0 ? ` ${ANSI_RED}!${counts.crash + counts.checks_failed}${ANSI_RESET}` : ""}`;
  const line1 = truncateLine(
    `${ANSI_CYAN}\u{1F52C} autoresearch${ANSI_RESET} [${phaseBadge}] ${title} \xB7 #${seg.length} (${countsPart}) \xB7 ${bestPart}${confPart}${ctxPart}`,
    terminalWidth
  );
  if (seg.length === 0) {
    return line1;
  }
  const recent = seg.slice(-6).map((r) => {
    const mark = r.status === "keep" ? `${ANSI_GREEN}\u2713${ANSI_RESET}` : r.status === "discard" ? `${ANSI_DIM}\u2717${ANSI_RESET}` : `${ANSI_RED}!${ANSI_RESET}`;
    const val = r.status === "crash" && r.metric === 0 ? "crash" : formatNum(r.metric, state.metricUnit);
    return `${mark}#${r.run}:${val}`;
  });
  const line2 = truncateLine(`${ANSI_DIM}recent:${ANSI_RESET} ${recent.join("  ")}`, terminalWidth);
  return `${line1}
${line2}`;
}

// src/statusline.ts
function main() {
  let raw;
  try {
    raw = readFileSync4(0, "utf8");
  } catch {
    return;
  }
  const payload = parseJsonObject(raw);
  if (payload === null) {
    return;
  }
  const rendered = formatStatusLine(payload);
  if (rendered.length > 0) {
    process.stdout.write(`${rendered}
`);
  }
}
try {
  main();
} catch {
}
