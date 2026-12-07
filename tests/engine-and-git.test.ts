import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  runExperiment,
  runExperimentClear,
  runExperimentSet,
  runExperimentStatus,
} from '../src/core/engine.ts';
import { reconstructJsonlState } from '../src/core/jsonl.ts';
import { getExactConversationState } from '../src/core/loop-state.ts';

function createTempGitRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-ar-git-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(path.join(dir, 'app.js'), 'export const cost = 100;\n', 'utf8');
  execFileSync('git', ['add', 'app.js'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial commit'], { cwd: dir });
  return dir;
}

function writeMeasureScript(dir: string): void {
  mkdirSync(path.join(dir, '.auto'), { recursive: true });
  const scriptPath = path.join(dir, '.auto', 'measure.sh');
  writeFileSync(
    scriptPath,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'node -e "import(\'./app.js\').then(m => console.log(\'METRIC latency_ms=\' + m.cost))"',
    ].join('\n') + '\n',
    'utf8',
  );
  chmodSync(scriptPath, 0o755);
}

await describe('experiment engine + real git workflow', async () => {
  await it('commits keeps cleanly without .auto/, reverts discards with attempt refs, handles crashes & checks', async () => {
    const repo = createTempGitRepo();
    const convId = 'conv-engine-1';
    try {
      writeMeasureScript(repo);

      // Initialize session
      const initRes = await runExperimentSet({
        conversationId: convId,
        cwd: repo,
        direction: 'lower',
        maxIterations: 6,
        metricName: 'latency_ms',
        metricUnit: 'ms',
        name: 'Reduce app cost',
      });
      assert.equal(initRes.isError, undefined);
      assert.match(initRes.text, /Reduce app cost/);

      // Verify .auto/ is excluded in .git/info/exclude
      const excludeText = readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
      assert.match(excludeText, /\.auto\//);

      // Run #1: baseline (working tree clean)
      const r1 = await runExperiment({
        command: 'bash .auto/measure.sh',
        conversationId: convId,
        cwd: repo,
        description: 'baseline',
        hypothesis: 'establish baseline',
      });
      assert.match(r1.text, /✓ KEEP #1/);
      assert.match(r1.text, /nothing to commit/);

      // Run #2: improvement -> should commit ONLY app.js, even if .auto/ file was staged
      writeFileSync(path.join(repo, 'app.js'), 'export const cost = 75;\n', 'utf8');
      writeFileSync(path.join(repo, '.auto', 'notes.txt'), 'secret session note\n', 'utf8');
      execFileSync('git', ['add', '-f', '.auto/notes.txt'], { cwd: repo });

      const r2 = await runExperiment({
        command: 'bash .auto/measure.sh',
        conversationId: convId,
        cwd: repo,
        description: 'optimize cost to 75',
        finding: 'cut 25%',
        hypothesis: 'direct constant folding',
      });
      assert.match(r2.text, /✓ KEEP #2/);

      const committedFiles = execFileSync(
        'git',
        ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'],
        { cwd: repo, encoding: 'utf8' },
      )
        .trim()
        .split('\n');
      assert.deepEqual(committedFiles, ['app.js']);
      assert.equal(existsSync(path.join(repo, '.auto', 'notes.txt')), true);

      // Run #3: regression -> should revert app.js back to 75 and archive attempt ref #3
      writeFileSync(path.join(repo, 'app.js'), 'export const cost = 120;\n', 'utf8');
      writeFileSync(path.join(repo, 'temp-scratch.js'), 'export const junk = 1;\n', 'utf8');
      const r3 = await runExperiment({
        command: 'bash .auto/measure.sh',
        conversationId: convId,
        cwd: repo,
        description: 'worse approach',
      });
      assert.match(r3.text, /✗ DISCARD #3/);
      assert.match(r3.text, /git cherry-pick -n/);
      assert.equal(readFileSync(path.join(repo, 'app.js'), 'utf8'), 'export const cost = 75;\n');
      assert.equal(existsSync(path.join(repo, 'temp-scratch.js')), false);
      assert.equal(existsSync(path.join(repo, '.auto', 'log.jsonl')), true);

      // Verify attempt ref exists and holds the discarded code
      const attemptRef = execFileSync(
        'git',
        ['rev-parse', '--verify', 'refs/autoresearch/attempts/3'],
        { cwd: repo, encoding: 'utf8' },
      ).trim();
      assert.ok(attemptRef.length >= 7);
      const attemptContent = execFileSync('git', ['show', `${attemptRef}:app.js`], {
        cwd: repo,
        encoding: 'utf8',
      });
      assert.equal(attemptContent, 'export const cost = 120;\n');

      // Run #4: crash (non-zero exit)
      writeFileSync(path.join(repo, 'app.js'), 'throw new Error("boom");\n', 'utf8');
      const r4 = await runExperiment({
        command: 'bash .auto/measure.sh',
        conversationId: convId,
        cwd: repo,
        description: 'broken syntax',
      });
      assert.match(r4.text, /💥 CRASH #4/);
      assert.equal(readFileSync(path.join(repo, 'app.js'), 'utf8'), 'export const cost = 75;\n');

      // Run #5: checks_failed via .auto/checks.sh
      const checksPath = path.join(repo, '.auto', 'checks.sh');
      writeFileSync(checksPath, '#!/usr/bin/env bash\necho "unit test failed" >&2\nexit 1\n', 'utf8');
      chmodSync(checksPath, 0o755);
      writeFileSync(path.join(repo, 'app.js'), 'export const cost = 50;\n', 'utf8');
      const r5 = await runExperiment({
        command: 'bash .auto/measure.sh',
        conversationId: convId,
        cwd: repo,
        description: 'fast but fails checks',
      });
      assert.match(r5.text, /⚠️ CHECKS FAILED #5/);
      assert.equal(readFileSync(path.join(repo, 'app.js'), 'utf8'), 'export const cost = 75;\n');
      assert.equal(existsSync(path.join(repo, '.auto', 'last-checks.log')), true);

      // Run #6: passes checks and hits max_iterations (6) -> pauses loop automatically
      writeFileSync(checksPath, '#!/usr/bin/env bash\nexit 0\n', 'utf8');
      writeFileSync(path.join(repo, 'app.js'), 'export const cost = 50;\n', 'utf8');
      const r6 = await runExperiment({
        command: 'bash .auto/measure.sh',
        conversationId: convId,
        cwd: repo,
        description: 'fast and verified',
      });
      assert.match(r6.text, /✓ KEEP #6/);
      assert.match(r6.text, /Loop paused automatically/);

      const loopState = getExactConversationState(repo, convId);
      assert.equal(loopState.phase, 'paused');
      assert.match(loopState.pauseReason ?? '', /max_iterations/);

      // Status, resume, clear
      const statusRes = runExperimentStatus({ action: 'status', conversationId: convId, cwd: repo });
      assert.match(statusRes.text, /PAUSED/);
      assert.match(statusRes.text, /50ms/);

      const resumeRes = runExperimentStatus({ action: 'resume', conversationId: convId, cwd: repo });
      assert.match(resumeRes.text, /ON/);

      const clearRes = runExperimentClear({ conversationId: convId, cwd: repo });
      assert.match(clearRes.text, /Cleared/);
      assert.equal(existsSync(path.join(repo, '.auto', 'log.jsonl')), false);
      assert.equal(getExactConversationState(repo, convId).phase, 'paused');
    } finally {
      rmSync(repo, { force: true, recursive: true });
    }
  });

  await it('runs .auto/hooks/before.sh and after.sh and supports Pareto frontier branches', async () => {
    const repo = createTempGitRepo();
    const convId = 'conv-pareto-1';
    try {
      mkdirSync(path.join(repo, '.auto', 'hooks'), { recursive: true });
      const beforeHook = path.join(repo, '.auto', 'hooks', 'before.sh');
      const afterHook = path.join(repo, '.auto', 'hooks', 'after.sh');
      writeFileSync(
        beforeHook,
        '#!/usr/bin/env bash\ncat >/dev/null\necho "BEFORE_STEER_OK"\n',
        'utf8',
      );
      writeFileSync(
        afterHook,
        '#!/usr/bin/env bash\ncat >/dev/null\necho "AFTER_STEER_OK"\n',
        'utf8',
      );
      chmodSync(beforeHook, 0o755);
      chmodSync(afterHook, 0o755);

      await runExperimentSet({
        conversationId: convId,
        cwd: repo,
        direction: 'lower',
        metricName: 'latency',
        metricUnit: 'ms',
        name: 'Pareto test',
        objectives: [
          { direction: 'lower', name: 'latency', unit: 'ms' },
          { direction: 'higher', name: 'throughput', unit: 'ops' },
        ],
        selectionStrategy: 'pareto',
      });

      // Run #1: baseline (100ms, 100 ops)
      const r1 = await runExperiment({
        command: 'echo "METRIC latency=100"; echo "METRIC throughput=100"',
        conversationId: convId,
        cwd: repo,
        description: 'base',
      });
      assert.match(r1.text, /✓ KEEP #1/);
      assert.match(r1.text, /BEFORE_STEER_OK/);
      assert.match(r1.text, /AFTER_STEER_OK/);

      // Run #2: dominates #1 (80ms, 150 ops) -> should create frontier/run-2 and prune frontier/run-1
      writeFileSync(path.join(repo, 'app.js'), 'export const cost = 80;\n', 'utf8');
      const r2 = await runExperiment({
        command: 'echo "METRIC latency=80"; echo "METRIC throughput=150"',
        conversationId: convId,
        cwd: repo,
        description: 'strictly better',
      });
      assert.match(r2.text, /✓ KEEP #2/);
      assert.match(r2.text, /dominated #1/);

      const branches = execFileSync('git', ['branch', '--list', 'autoresearch/frontier/*'], {
        cwd: repo,
        encoding: 'utf8',
      });
      assert.match(branches, /autoresearch\/frontier\/run-2/);
      assert.doesNotMatch(branches, /autoresearch\/frontier\/run-1/);

      // Verify hook abort policy
      writeFileSync(
        path.join(repo, '.auto', 'config.json'),
        JSON.stringify({ hooks: { before: { onError: 'abort' } } }),
        'utf8',
      );
      writeFileSync(beforeHook, '#!/usr/bin/env bash\necho "blocked" >&2\nexit 1\n', 'utf8');
      const aborted = await runExperiment({
        command: 'echo "METRIC latency=50"; echo "METRIC throughput=200"',
        conversationId: convId,
        cwd: repo,
        description: 'should abort',
      });
      assert.equal(aborted.isError, true);
      assert.match(aborted.text, /Aborted before experiment #3/);

      const state = reconstructJsonlState(
        readFileSync(path.join(repo, '.auto', 'log.jsonl'), 'utf8'),
      );
      assert.equal(state.results.length, 2);
    } finally {
      rmSync(repo, { force: true, recursive: true });
    }
  });

  await it('kills timed-out subprocess trees cleanly, handles unborn git repos, and respects workingDir config', async () => {
    // 1. Timeout + unborn git repo (zero commits yet)
    const unborn = mkdtempSync(path.join(tmpdir(), 'agy-ar-unborn-'));
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: unborn });
      await runExperimentSet({
        conversationId: 'conv-timeout',
        cwd: unborn,
        direction: 'lower',
        metricName: 'ms',
        metricUnit: 'ms',
        name: 'Timeout test',
      });
      const t0 = Date.now();
      const timedOut = await runExperiment({
        command: 'bash -c "sleep 30"',
        conversationId: 'conv-timeout',
        cwd: unborn,
        description: 'hang forever',
        timeoutSeconds: 1,
      });
      const elapsedMs = Date.now() - t0;
      assert.match(timedOut.text, /💥 CRASH #1/);
      assert.match(timedOut.text, /timed out after 1s/);
      assert.ok(elapsedMs < 6000, `Expected timeout to finish quickly, took ${elapsedMs}ms`);
    } finally {
      rmSync(unborn, { force: true, recursive: true });
    }

    // 2. workingDir override in .auto/config.json
    const parent = mkdtempSync(path.join(tmpdir(), 'agy-ar-workdir-'));
    try {
      const subpkg = path.join(parent, 'packages', 'core');
      mkdirSync(subpkg, { recursive: true });
      mkdirSync(path.join(parent, '.auto'), { recursive: true });
      writeFileSync(
        path.join(parent, '.auto', 'config.json'),
        JSON.stringify({ maxIterations: 1, workingDir: './packages/core' }),
        'utf8',
      );
      writeFileSync(path.join(subpkg, 'marker.txt'), '42', 'utf8');

      await runExperimentSet({
        conversationId: 'conv-wd',
        cwd: parent,
        direction: 'lower',
        metricName: 'ms',
        metricUnit: 'ms',
        name: 'Monorepo subpkg',
      });
      const res = await runExperiment({
        command: 'echo "METRIC ms=$(cat marker.txt)"',
        conversationId: 'conv-wd',
        cwd: parent,
        description: 'reads from workingDir',
      });
      assert.match(res.text, /✓ KEEP #1/);
      assert.match(res.text, /42ms/);
      assert.match(res.text, /Loop paused automatically/);
      assert.equal(existsSync(path.join(subpkg, '.auto', 'log.jsonl')), true);
    } finally {
      rmSync(parent, { force: true, recursive: true });
    }
  });
});
