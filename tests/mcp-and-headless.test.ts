import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseJsonObject } from '../src/core/json.ts';

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const MCP_SERVER = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs');
const HEADLESS_RUNNER = path.join(PLUGIN_ROOT, 'scripts', 'headless-runner.mjs');

function extractText(result: unknown): string {
  if (result === null || typeof result !== 'object' || !('content' in result)) {
    return '';
  }
  const { content } = result;
  if (!Array.isArray(content)) {
    return '';
  }
  const first: unknown = content[0];
  if (
    first !== null &&
    typeof first === 'object' &&
    'text' in first &&
    typeof first.text === 'string'
  ) {
    return first.text;
  }
  return '';
}

await describe('bundled scripts/mcp-server.mjs E2E over stdio', async () => {
  await it('registers all 5 tools, executes experiments, and serves live HTTP + SSE dashboard', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'agy-ar-mcp-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    writeFileSync(path.join(repo, 'val.txt'), '100\n', 'utf8');
    execFileSync('git', ['add', 'val.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

    const transport = new StdioClientTransport({
      args: [MCP_SERVER],
      command: 'node',
      env: { ...process.env, PLUGIN_ROOT },
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        'experiment',
        'experiment_clear',
        'experiment_export',
        'experiment_set',
        'experiment_status',
      ]);

      const setRes = await client.callTool({
        arguments: {
          conversation_id: 'mcp-conv-1',
          cwd: repo,
          direction: 'lower',
          metric_name: 'ms',
          metric_unit: 'ms',
          name: 'MCP E2E',
        },
        name: 'experiment_set',
      });
      assert.match(extractText(setRes), /MCP E2E/);

      const run1 = await client.callTool({
        arguments: {
          command: 'echo "METRIC ms=$(cat val.txt)"',
          conversation_id: 'mcp-conv-1',
          cwd: repo,
          description: 'baseline',
        },
        name: 'experiment',
      });
      assert.match(extractText(run1), /✓ KEEP #1/);

      // Start live dashboard via MCP tool
      const exportRes = await client.callTool({
        arguments: { cwd: repo },
        name: 'experiment_export',
      });
      const exportText = extractText(exportRes);
      const urlMatch = /http:\/\/127\.0\.0\.1:\d+\//.exec(exportText);
      assert.notEqual(urlMatch, null, `Expected dashboard URL in: ${exportText}`);
      const baseUrl = urlMatch?.[0] ?? '';

      const htmlResp = await fetch(baseUrl);
      assert.equal(htmlResp.status, 200);
      const html = await htmlResp.text();
      assert.match(html, /MCP E2E/);
      assert.doesNotMatch(html, /__AUTORESEARCH_TITLE__/);

      const viewResp = await fetch(`${baseUrl}view.json`);
      assert.equal(viewResp.status, 200);
      const viewJson = await viewResp.text();
      assert.match(viewJson, /"metric":100/);

      // Subscribe to SSE /events and trigger run #2 to confirm live notification
      const ac = new AbortController();
      const sseResp = await fetch(`${baseUrl}events`, { signal: ac.signal });
      assert.equal(sseResp.status, 200);
      const reader = sseResp.body?.getReader();
      assert.notEqual(reader, undefined);

      writeFileSync(path.join(repo, 'val.txt'), '60\n', 'utf8');
      const run2 = await client.callTool({
        arguments: {
          command: 'echo "METRIC ms=$(cat val.txt)"',
          conversation_id: 'mcp-conv-1',
          cwd: repo,
          description: 'faster',
        },
        name: 'experiment',
      });
      assert.match(extractText(run2), /✓ KEEP #2/);

      let sseBuffer = '';
      const decoder = new TextDecoder();
      for (let i = 0; i < 6 && !sseBuffer.includes('jsonl-updated'); i += 1) {
        const chunk = await reader?.read();
        if (chunk === undefined || chunk.done) {
          break;
        }
        sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
      ac.abort();
      assert.match(sseBuffer, /event: jsonl-updated/);

      const statusRes = await client.callTool({
        arguments: { conversation_id: 'mcp-conv-1', cwd: repo },
        name: 'experiment_status',
      });
      assert.match(extractText(statusRes), /60ms/);
    } finally {
      await client.close();
      rmSync(repo, { force: true, recursive: true });
    }
  });
});

await describe('bundled scripts/headless-runner.mjs E2E with mock agy', async () => {
  await it('drives multi-turn stream-json and triggers lossless deterministic context reset at token threshold', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'agy-ar-headless-'));
    try {
      mkdirSync(path.join(tmp, '.auto'), { recursive: true });
      writeFileSync(
        path.join(tmp, '.auto', 'log.jsonl'),
        `${JSON.stringify({ bestDirection: 'lower', metricName: 'ms', metricUnit: 'ms', name: 'Overnight', type: 'config' })}\n`,
        'utf8',
      );
      writeFileSync(path.join(tmp, '.auto', 'prompt.md'), '# Overnight Rules\nKeep edits minimal.\n', 'utf8');

      // Mock agy binary: reads stream-json user message, records prompts, logs 1 run per turn,
      // reports 800k inputTokens on turn 1 so 70% of 1M triggers deterministic reset before turn 2!
      const mockAgy = path.join(tmp, 'mock-agy.mjs');
      const promptsLog = path.join(tmp, 'prompts.jsonl');
      writeFileSync(
        mockAgy,
        [
          '#!/usr/bin/env node',
          "import { appendFileSync, readFileSync } from 'node:fs';",
          "import path from 'node:path';",
          "const raw = readFileSync(0, 'utf8').trim();",
          'const msg = JSON.parse(raw);',
          `appendFileSync(${JSON.stringify(promptsLog)}, JSON.stringify({ argv: process.argv.slice(2), headlessEnv: process.env.AUTORESEARCH_HEADLESS, content: msg.message.content }) + '\\n');`,
          "const logPath = path.join(process.cwd(), '.auto', 'log.jsonl');",
          String.raw`const lines = readFileSync(logPath, 'utf8').trim().split('\n');`,
          'const runNum = lines.length;',
          String.raw`appendFileSync(logPath, JSON.stringify({ run: runNum, status: "keep", metric: 100 - runNum * 10, metrics: {}, description: "mock run " + runNum, commit: "abc" + runNum, confidence: null, timestamp: Date.now() }) + "\n");`,
          'const tokens = runNum === 1 ? 800000 : 120000;',
          String.raw`process.stdout.write(JSON.stringify({ type: "init", session_id: "sess-" + runNum }) + "\n");`,
          String.raw`process.stdout.write(JSON.stringify({ type: "step_update", step: { usage: { inputTokens: tokens, outputTokens: 500 } } }) + "\n");`,
          String.raw`process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" }) + "\n");`,
        ].join('\n') + '\n',
        'utf8',
      );
      chmodSync(mockAgy, 0o755);

      execFileSync(
        'node',
        [
          HEADLESS_RUNNER,
          '--cwd',
          tmp,
          '--agy-bin',
          mockAgy,
          '--max-iterations',
          '2',
          '--compact-at-percent',
          '70',
          '--context-window',
          '1000000',
        ],
        { cwd: PLUGIN_ROOT, encoding: 'utf8' },
      );

      const prompts = readFileSync(promptsLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => parseJsonObject(line));
      assert.equal(prompts.length, 2);
      const p0 = prompts[0];
      const p1 = prompts[1];
      assert.notEqual(p0, null);
      assert.notEqual(p1, null);
      assert.equal(p0?.headlessEnv, '1');
      assert.ok(Array.isArray(p0?.argv) && !p0.argv.includes('--resume'));
      // Turn 2 MUST start a fresh session (no --resume) seeded with deterministic compaction summary!
      assert.ok(Array.isArray(p1?.argv) && !p1.argv.includes('--resume'));
      assert.match(String(p1?.content ?? ''), /# Autoresearch Compaction Summary/);
      assert.match(String(p1?.content ?? ''), /Keep edits minimal/);
    } finally {
      rmSync(tmp, { force: true, recursive: true });
    }
  });
});
