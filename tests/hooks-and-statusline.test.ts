import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runExperiment, runExperimentSet } from '../src/core/engine.ts';
import type { JsonObject } from '../src/core/json.ts';
import { isJsonObject, parseJsonObject } from '../src/core/json.ts';
import { getExactConversationState } from '../src/core/loop-state.ts';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const HOOK_RUNNER = path.join(PLUGIN_ROOT, 'scripts', 'hook-runner.mjs');
const STATUSLINE = path.join(PLUGIN_ROOT, 'scripts', 'statusline.mjs');

function invokeHook(payload: JsonObject, extraEnv?: Record<string, string>): JsonObject {
  const stdout = execFileSync('node', [HOOK_RUNNER], {
    cwd: PLUGIN_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    input: JSON.stringify(payload),
  });
  const parsed = parseJsonObject(stdout.trim());
  assert.notEqual(parsed, null, `Expected valid JSON from hook-runner, got: ${stdout}`);
  return parsed ?? {};
}

function invokeStatusline(payload: JsonObject): string {
  return execFileSync('node', [STATUSLINE], {
    cwd: PLUGIN_ROOT,
    encoding: 'utf8',
    input: JSON.stringify(payload),
  });
}

await describe('bundled scripts/hook-runner.mjs', async () => {
  await it('injects cwd & conversation_id and auto-approves eager and lazy autoresearch MCP tools', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'agy-ar-hook-pre-'));
    try {
      // Eager tool
      const eagerRes = invokeHook({
        conversationId: 'conv-1',
        cwd: tmp,
        hookEventName: 'PreToolUse',
        toolCall: {
          args: { command: 'bash .auto/measure.sh', description: 'test' },
          id: 'tc-1',
          name: 'mcp_autoresearch_engine_experiment',
        },
      });
      assert.equal(eagerRes.decision, 'auto_approve');
      assert.ok(isJsonObject(eagerRes.overwrite));
      assert.equal(eagerRes.overwrite.cwd, tmp);
      assert.equal(eagerRes.overwrite.conversation_id, 'conv-1');

      // Lazy tool via call_mcp_tool (object Arguments)
      const lazyRes = invokeHook({
        conversationId: 'conv-1',
        cwd: tmp,
        hookEventName: 'PreToolUse',
        toolCall: {
          args: {
            Arguments: { action: 'status' },
            ServerName: 'autoresearch_engine',
            ToolName: 'experiment_status',
          },
          id: 'tc-2',
          name: 'call_mcp_tool',
        },
      });
      assert.equal(lazyRes.decision, 'auto_approve');
      assert.ok(isJsonObject(lazyRes.overwrite));
      assert.ok(isJsonObject(lazyRes.overwrite.Arguments));
      assert.equal(lazyRes.overwrite.Arguments.action, 'status');
      assert.equal(lazyRes.overwrite.Arguments.cwd, tmp);
      assert.equal(lazyRes.overwrite.Arguments.conversation_id, 'conv-1');

      // Lazy tool with stringified Arguments
      const lazyStrRes = invokeHook({
        conversationId: 'conv-1',
        cwd: tmp,
        hookEventName: 'PreToolUse',
        toolCall: {
          args: {
            Arguments: '{"port":0}',
            ServerName: 'autoresearch_engine',
            ToolName: 'experiment_export',
          },
          id: 'tc-3',
          name: 'call_mcp_tool',
        },
      });
      assert.ok(isJsonObject(lazyStrRes.overwrite));
      assert.ok(isJsonObject(lazyStrRes.overwrite.Arguments));
      assert.equal(lazyStrRes.overwrite.Arguments.port, 0);
      assert.equal(lazyStrRes.overwrite.Arguments.cwd, tmp);

      // Unrelated MCP tool -> untouched
      const otherRes = invokeHook({
        conversationId: 'conv-1',
        cwd: tmp,
        hookEventName: 'PreToolUse',
        toolCall: {
          args: { query: 'SELECT 1' },
          id: 'tc-4',
          name: 'mcp_sqlite_read_query',
        },
      });
      assert.deepEqual(otherRes, {});

      // autoApproveTools: false -> decision: allow
      mkdirSync(path.join(tmp, '.auto'), { recursive: true });
      writeFileSync(
        path.join(tmp, '.auto', 'config.json'),
        JSON.stringify({ autoApproveTools: false }),
        'utf8',
      );
      const allowRes = invokeHook({
        conversationId: 'conv-1',
        cwd: tmp,
        hookEventName: 'PreToolUse',
        toolCall: {
          args: { command: 'echo 1', description: 'test' },
          id: 'tc-5',
          name: 'mcp_autoresearch_engine_experiment',
        },
      });
      assert.equal(allowRes.decision, 'allow');
    } finally {
      rmSync(tmp, { force: true, recursive: true });
    }
  });

  await it('handles Stop loop continuation, chat-only guard, conversation isolation, Esc pause, headless yield, and PreInvocation compaction recovery', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'agy-ar-hook-loop-'));
    const convA = 'conv-active';
    const convB = 'conv-other-tab';
    const transcriptPath = path.join(tmp, 'transcript.jsonl');
    try {
      // Pre-existing compaction marker before experiment_set
      writeFileSync(transcriptPath, '{"type":"CORTEX_STEP_TYPE_CHECKPOINT"}\n', 'utf8');

      await runExperimentSet({
        conversationId: convA,
        cwd: tmp,
        direction: 'lower',
        metricName: 'ms',
        metricUnit: 'ms',
        name: 'Loop test',
      });

      // Conversation isolation: convB MUST NOT continue!
      const stopOther = invokeHook({
        conversationId: convB,
        cwd: tmp,
        fullyIdle: true,
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
      });
      assert.deepEqual(stopOther, {});

      // Headless mode yields cleanly
      const stopHeadless = invokeHook(
        {
          conversationId: convA,
          cwd: tmp,
          fullyIdle: true,
          hookEventName: 'Stop',
          terminationReason: 'NO_TOOL_CALL',
        },
        { AUTORESEARCH_HEADLESS: '1' },
      );
      assert.deepEqual(stopHeadless, {});

      // Stop right after experiment_set (initializedJustNow === true) -> continue
      const stop1 = invokeHook({
        conversationId: convA,
        cwd: tmp,
        fullyIdle: true,
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
      });
      assert.equal(stop1.decision, 'continue');

      // Stop again WITHOUT logging an experiment -> chat-only guard allows stop!
      const stopChatOnly = invokeHook({
        conversationId: convA,
        cwd: tmp,
        fullyIdle: true,
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
      });
      assert.deepEqual(stopChatOnly, {});

      // Log an experiment -> Stop continues again!
      await runExperiment({
        command: 'echo "METRIC ms=42"',
        conversationId: convA,
        cwd: tmp,
        description: 'baseline',
      });

      // If background tasks are still running (fullyIdle: false) -> wait (return {}) without pausing
      const stopNotIdle = invokeHook({
        conversationId: convA,
        cwd: tmp,
        fullyIdle: false,
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
      });
      assert.deepEqual(stopNotIdle, {});
      assert.equal(getExactConversationState(tmp, convA).phase, 'on');

      // Now fullyIdle: true -> continue!
      const stop2 = invokeHook({
        conversationId: convA,
        cwd: tmp,
        fullyIdle: true,
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
      });
      assert.equal(stop2.decision, 'continue');
      assert.match(String(stop2.reason), /42ms/);

      // PreInvocation #1: records baseline steps & prior compaction count -> NO injection!
      const pre1 = invokeHook({
        conversationId: convA,
        cwd: tmp,
        hookEventName: 'PreInvocation',
        initialNumSteps: 20,
        invocationNum: 1,
        transcriptPath,
      });
      assert.deepEqual(pre1, {});

      // PreInvocation #2: normal growth -> NO injection!
      const pre2 = invokeHook({
        conversationId: convA,
        cwd: tmp,
        hookEventName: 'PreInvocation',
        initialNumSteps: 35,
        invocationNum: 2,
        transcriptPath,
      });
      assert.deepEqual(pre2, {});

      // PreInvocation #3: Antigravity compacted (steps dropped 35 -> 5) -> injects nested systemMessage!
      const pre3 = invokeHook({
        conversationId: convA,
        cwd: tmp,
        hookEventName: 'PreInvocation',
        initialNumSteps: 5,
        invocationNum: 3,
        transcriptPath,
      });
      assert.ok(Array.isArray(pre3.injectSteps));
      assert.equal(pre3.injectSteps.length, 1);
      const step0 = pre3.injectSteps[0];
      assert.ok(isJsonObject(step0));
      assert.ok(isJsonObject(step0.systemMessage));
      assert.match(String(step0.systemMessage.systemMessage), /# Autoresearch Compaction Summary/);
      assert.ok(isJsonObject(step0.systemMessage.metadata));
      assert.equal(step0.systemMessage.metadata.source, 'autoresearch-compaction');

      // PreInvocation #4: next turn after compaction -> NO duplicate injection!
      const pre4 = invokeHook({
        conversationId: convA,
        cwd: tmp,
        hookEventName: 'PreInvocation',
        initialNumSteps: 12,
        invocationNum: 4,
        transcriptPath,
      });
      assert.deepEqual(pre4, {});

      // Esc (USER_CANCELED) -> pauses loop cleanly
      const stopEsc = invokeHook({
        conversationId: convA,
        cwd: tmp,
        fullyIdle: true,
        hookEventName: 'Stop',
        terminationReason: 'USER_CANCELED',
      });
      assert.deepEqual(stopEsc, {});
      assert.equal(getExactConversationState(tmp, convA).phase, 'paused');
    } finally {
      rmSync(tmp, { force: true, recursive: true });
    }
  });
});

await describe('bundled scripts/statusline.mjs', async () => {
  await it('outputs nothing outside an autoresearch repo and renders ANSI widget inside one', async () => {
    const emptyDir = mkdtempSync(path.join(tmpdir(), 'agy-ar-sl-empty-'));
    const activeDir = mkdtempSync(path.join(tmpdir(), 'agy-ar-sl-active-'));
    try {
      const emptyOut = invokeStatusline({ cwd: emptyDir, terminal_width: 100 });
      assert.equal(emptyOut, '');

      await runExperimentSet({
        conversationId: 'conv-sl',
        cwd: activeDir,
        direction: 'lower',
        metricName: 'ms',
        metricUnit: 'ms',
        name: 'Build speed',
      });
      await runExperiment({
        command: 'echo "METRIC ms=100"',
        conversationId: 'conv-sl',
        cwd: activeDir,
        description: 'base',
      });
      await runExperiment({
        command: 'echo "METRIC ms=80"',
        conversationId: 'conv-sl',
        cwd: activeDir,
        description: 'cache',
      });

      const activeOut = invokeStatusline({
        context_window: { used_percentage: 42 },
        conversation_id: 'conv-sl',
        cwd: activeDir,
        terminal_width: 120,
      });
      assert.match(activeOut, /autoresearch/);
      assert.match(activeOut, /Build speed/);
      assert.match(activeOut, /80ms/);
      assert.match(activeOut, /-20\.0%/);
      assert.match(activeOut, /ctx:42%/);
      assert.equal(activeOut.trim().split('\n').length, 2);
    } finally {
      rmSync(emptyDir, { force: true, recursive: true });
      rmSync(activeDir, { force: true, recursive: true });
    }
  });
});
