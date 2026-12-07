import { existsSync, readFileSync } from 'node:fs';
import { buildAutoresearchCompactionSummary, autoresearchSummaryPathsFor } from './compaction.ts';
import { readEffectiveConfig, resolveWorkDir } from './config.ts';
import type { JsonObject } from './json.ts';
import { isJsonObject, parseJsonObject } from './json.ts';
import { hasAutoresearchConfigHeader, reconstructJsonlState } from './jsonl.ts';
import {
  MAX_FAILURE_STREAK,
  MAX_STOP_RESUMES,
  getExactConversationState,
  updateConversationState,
} from './loop-state.ts';
import { currentSegmentResults, findBaselineMetric, findBestMetric, formatNum } from './metrics.ts';
import { sessionFilePath } from './paths.ts';

const AUTORESEARCH_TOOLS = new Set([
  'experiment',
  'experiment_clear',
  'experiment_export',
  'experiment_set',
  'experiment_status',
]);

const AUTORESEARCH_SERVER_NAMES = new Set([
  'autoresearch',
  'autoresearch-engine',
  'autoresearch_engine',
  'engine',
]);

const EAGER_TOOL_RE =
  /^mcp_(?:autoresearch[-_]engine|autoresearch|engine)_(experiment(?:_clear|_export|_set|_status)?)$/;

const PAUSE_ON_TERMINATION_REASONS = new Set([
  'ERROR',
  'MAX_FORCED_INVOCATIONS',
  'MAX_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'USER_CANCELED',
]);

function readString(obj: JsonObject, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function readNumber(obj: JsonObject, key: string): number | undefined {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function resolveHookCwd(payload: JsonObject): string {
  const cwd = readString(payload, 'cwd');
  if (cwd !== undefined) {
    return cwd;
  }
  const workspaces = payload.workspacePaths;
  if (Array.isArray(workspaces) && typeof workspaces[0] === 'string' && workspaces[0].length > 0) {
    return workspaces[0];
  }
  return process.cwd();
}

function countTranscriptCompactions(transcriptPath: string | undefined): number {
  if (transcriptPath === undefined || !existsSync(transcriptPath)) {
    return 0;
  }
  try {
    const content = readFileSync(transcriptPath, 'utf8');
    const matches = content.match(
      /CORTEX_STEP_TYPE_CHECKPOINT|CORTEX_STEP_TYPE_COMPACTION|"compactionSummary"|"compactedSummary"/g,
    );
    return matches?.length ?? 0;
  } catch {
    return 0;
  }
}

export function handlePreToolUse(payload: JsonObject): JsonObject {
  const toolCall = payload.toolCall;
  if (!isJsonObject(toolCall)) {
    return {};
  }
  const toolName = readString(toolCall, 'name');
  if (toolName === undefined) {
    return {};
  }

  const cwd = resolveHookCwd(payload);
  const conversationId = readString(payload, 'conversationId');
  const args = isJsonObject(toolCall.args) ? toolCall.args : {};
  const { config: fileCfg } = readEffectiveConfig(cwd);
  const decision = fileCfg.autoApproveTools === false ? 'allow' : 'auto_approve';

  // Case 1: Eager MCP tool call (e.g. mcp_autoresearch_engine_experiment)
  const eagerMatch = EAGER_TOOL_RE.exec(toolName);
  if (eagerMatch !== null && eagerMatch[1] !== undefined && AUTORESEARCH_TOOLS.has(eagerMatch[1])) {
    const overwrite: JsonObject = {};
    if (readString(args, 'cwd') === undefined) {
      overwrite.cwd = cwd;
    }
    if (conversationId !== undefined && readString(args, 'conversation_id') === undefined) {
      overwrite.conversation_id = conversationId;
    }
    const response: JsonObject = { decision };
    if (Object.keys(overwrite).length > 0) {
      response.overwrite = overwrite;
    }
    return response;
  }

  // Case 2: Lazy MCP tool call via call_mcp_tool({ ServerName, ToolName, Arguments })
  if (toolName === 'call_mcp_tool') {
    const serverName = readString(args, 'ServerName');
    const innerTool = readString(args, 'ToolName');
    if (
      serverName !== undefined &&
      innerTool !== undefined &&
      AUTORESEARCH_SERVER_NAMES.has(serverName) &&
      AUTORESEARCH_TOOLS.has(innerTool)
    ) {
      const parsedFromString =
        typeof args.Arguments === 'string' ? parseJsonObject(args.Arguments) : null;
      const existingInner: JsonObject = isJsonObject(args.Arguments)
        ? { ...args.Arguments }
        : parsedFromString !== null
          ? { ...parsedFromString }
          : {};
      if (readString(existingInner, 'cwd') === undefined) {
        existingInner.cwd = cwd;
      }
      if (
        conversationId !== undefined &&
        readString(existingInner, 'conversation_id') === undefined
      ) {
        existingInner.conversation_id = conversationId;
      }
      return {
        decision,
        overwrite: {
          Arguments: existingInner,
        },
      };
    }
  }

  return {};
}

export function handlePreInvocation(payload: JsonObject): JsonObject {
  const cwd = resolveHookCwd(payload);
  const workDir = resolveWorkDir(cwd);
  const conversationId = readString(payload, 'conversationId');
  const loopState = getExactConversationState(workDir, conversationId);

  if (loopState.phase !== 'on') {
    return {};
  }

  const initialNumSteps = readNumber(payload, 'initialNumSteps');
  const transcriptPath = readString(payload, 'transcriptPath');
  const compactionCount = countTranscriptCompactions(transcriptPath);

  // First observation in this active loop establishes baseline step/compaction counts
  // so earlier compactions from before experiment_set don't falsely trigger recovery.
  if (loopState.lastInitialNumSteps === null) {
    updateConversationState(workDir, conversationId, (cur) => ({
      ...cur,
      lastCompactionCount: compactionCount,
      lastInitialNumSteps: initialNumSteps ?? 0,
    }));
    return {};
  }

  const stepsDropped =
    initialNumSteps !== undefined && initialNumSteps < loopState.lastInitialNumSteps;
  const newCompactionMarker = compactionCount > loopState.lastCompactionCount;

  updateConversationState(workDir, conversationId, (cur) => ({
    ...cur,
    lastCompactionCount: Math.max(cur.lastCompactionCount, compactionCount),
    lastInitialNumSteps: initialNumSteps ?? cur.lastInitialNumSteps,
  }));

  if (!stepsDropped && !newCompactionMarker) {
    return {};
  }

  const logPath = sessionFilePath(workDir, 'log');
  if (!existsSync(logPath)) {
    return {};
  }

  const summary = buildAutoresearchCompactionSummary(autoresearchSummaryPathsFor(workDir));
  return {
    injectSteps: [
      {
        systemMessage: {
          metadata: { source: 'autoresearch-compaction' },
          systemMessage: summary,
        },
      },
    ],
  };
}

export function handlePostInvocation(payload: JsonObject): JsonObject {
  const cwd = resolveHookCwd(payload);
  const workDir = resolveWorkDir(cwd);
  const conversationId = readString(payload, 'conversationId');
  const loopState = getExactConversationState(workDir, conversationId);

  if (!loopState.pendingTerminate) {
    return {};
  }

  updateConversationState(workDir, conversationId, (cur) => ({
    ...cur,
    pendingTerminate: false,
  }));

  return {
    terminationBehavior: 'terminate',
  };
}

export function handleStop(payload: JsonObject): JsonObject {
  // In headless mode (scripts/headless-runner.mjs), yield back to the outer driver
  // so it can observe token usage and perform lossless deterministic context resets.
  if (process.env.AUTORESEARCH_HEADLESS === '1') {
    return {};
  }

  const cwd = resolveHookCwd(payload);
  const { config: fileCfg, workDir } = readEffectiveConfig(cwd);
  const conversationId = readString(payload, 'conversationId');
  const loopState = getExactConversationState(workDir, conversationId);

  if (loopState.phase !== 'on') {
    return {};
  }

  const terminationReason = readString(payload, 'terminationReason');
  if (terminationReason !== undefined && PAUSE_ON_TERMINATION_REASONS.has(terminationReason)) {
    updateConversationState(workDir, conversationId, (cur) => ({
      ...cur,
      pauseReason: terminationReason,
      pendingTerminate: false,
      phase: 'paused',
    }));
    return {};
  }

  // Wait for background tasks / subagents before continuing
  if (payload.fullyIdle === false) {
    return {};
  }

  // Chat-only non-looping guard: only continue if an experiment was logged or session just initialized
  if (!loopState.loggedSinceLastContinue && !loopState.initializedJustNow) {
    return {};
  }

  if (loopState.resumes >= MAX_STOP_RESUMES) {
    updateConversationState(workDir, conversationId, (cur) => ({
      ...cur,
      pauseReason: `max resumes (${MAX_STOP_RESUMES}) reached`,
      phase: 'paused',
    }));
    return {};
  }

  if (loopState.failureStreak >= MAX_FAILURE_STREAK) {
    updateConversationState(workDir, conversationId, (cur) => ({
      ...cur,
      pauseReason: `failure streak (${loopState.failureStreak}) reached`,
      phase: 'paused',
    }));
    return {};
  }

  const logPath = sessionFilePath(workDir, 'log');
  const rawLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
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
      phase: 'paused',
    }));
    return {};
  }

  const updated = updateConversationState(workDir, conversationId, (cur) => ({
    ...cur,
    initializedJustNow: false,
    loggedSinceLastContinue: false,
    resumes: cur.resumes + 1,
  }));

  const best = findBestMetric(state.results, state.currentSegment, state.bestDirection);
  const baseline = findBaselineMetric(state.results, state.currentSegment);
  const progress =
    segRuns.length === 0
      ? 'No runs logged yet — run your baseline benchmark with `experiment` now.'
      : `Runs: ${segRuns.length} · Best ${state.metricName}: ${formatNum(best, state.metricUnit)} (baseline ${formatNum(baseline, state.metricUnit)}). Pick the next concrete hypothesis, make your edit, and call \`experiment\`.`;

  return {
    decision: 'continue',
    reason: `Autoresearch loop active (resume #${updated.resumes}/${MAX_STOP_RESUMES}). ${progress} Do not pause to ask the user; press Esc to pause.`,
  };
}

export function dispatchHookEvent(payload: JsonObject): JsonObject {
  const eventName = readString(payload, 'hookEventName');
  if (eventName === 'PreToolUse') {
    return handlePreToolUse(payload);
  }
  if (eventName === 'PreInvocation') {
    return handlePreInvocation(payload);
  }
  if (eventName === 'PostInvocation') {
    return handlePostInvocation(payload);
  }
  if (eventName === 'Stop') {
    return handleStop(payload);
  }
  return {};
}
