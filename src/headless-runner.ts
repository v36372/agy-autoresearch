import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  autoresearchSummaryPathsFor,
  buildAutoresearchCompactionSummary,
} from './core/compaction.ts';
import { resolveWorkDir } from './core/config.ts';
import { isJsonObject, parseJsonObject } from './core/json.ts';
import { reconstructJsonlState } from './core/jsonl.ts';
import { sessionFilePath } from './core/paths.ts';

export interface HeadlessRunnerOptions {
  agyBin: string;
  compactAtPercent: number;
  compactEvery: number;
  contextWindow: number;
  cwd: string;
  maxIterations: number;
  model: string;
  prompt: string;
}

export interface StreamTurnResult {
  exitCode: number | null;
  inputTokens: number;
  isError: boolean;
  outputTokens: number;
  resultText: string;
  sessionId: string | null;
}

const DEFAULT_MODEL = 'gemini-4-neon-xhigh';
const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const DEFAULT_COMPACT_AT_PERCENT = 70;
const DEFAULT_COMPACT_EVERY = 20;

export function parseArgs(argv: ReadonlyArray<string>): HeadlessRunnerOptions | 'help' {
  const opts: HeadlessRunnerOptions = {
    agyBin: 'agy',
    compactAtPercent: DEFAULT_COMPACT_AT_PERCENT,
    compactEvery: DEFAULT_COMPACT_EVERY,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    cwd: process.cwd(),
    maxIterations: 0,
    model: DEFAULT_MODEL,
    prompt:
      'Continue the autoresearch optimization loop in this workspace. Read .auto/prompt.md and .auto/ideas.md if needed, make one focused change, and call experiment.',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--help' || arg === '-h') {
      return 'help';
    }
    if (arg === '--cwd' && next !== undefined) {
      opts.cwd = path.resolve(next);
      i += 1;
    } else if (arg === '--model' && next !== undefined) {
      opts.model = next;
      i += 1;
    } else if (arg === '--agy-bin' && next !== undefined) {
      opts.agyBin = next;
      i += 1;
    } else if (arg === '--prompt' && next !== undefined) {
      opts.prompt = next;
      i += 1;
    } else if (arg === '--max-iterations' && next !== undefined) {
      opts.maxIterations = Math.max(0, Number.parseInt(next, 10) || 0);
      i += 1;
    } else if (arg === '--compact-every' && next !== undefined) {
      opts.compactEvery = Math.max(0, Number.parseInt(next, 10) || 0);
      i += 1;
    } else if (arg === '--compact-at-percent' && next !== undefined) {
      opts.compactAtPercent = Math.max(10, Math.min(98, Number.parseInt(next, 10) || 70));
      i += 1;
    } else if (arg === '--context-window' && next !== undefined) {
      opts.contextWindow = Math.max(32_000, Number.parseInt(next, 10) || DEFAULT_CONTEXT_WINDOW);
      i += 1;
    }
  }

  return opts;
}

function readCurrentRunCount(workDir: string): number {
  const logPath = sessionFilePath(workDir, 'log');
  if (!existsSync(logPath)) {
    return 0;
  }
  try {
    const state = reconstructJsonlState(readFileSync(logPath, 'utf8'));
    return state.results.filter((r) => r.segment === state.currentSegment).length;
  } catch {
    return 0;
  }
}

export function runAgyStreamTurn(
  options: HeadlessRunnerOptions,
  promptText: string,
  resumeSessionId: string | null,
  onLog: (line: string) => void,
): Promise<StreamTurnResult> {
  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--model',
    options.model,
    '--approval-mode',
    'yolo',
    '--sandbox-mode',
    'off',
  ];
  if (resumeSessionId !== null) {
    args.push('--resume', resumeSessionId);
  }

  return new Promise<StreamTurnResult>((resolve) => {
    const child = spawn(options.agyBin, args, {
      cwd: options.cwd,
      env: { ...process.env, AUTORESEARCH_HEADLESS: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let sessionId: string | null = resumeSessionId;
    let inputTokens = 0;
    let outputTokens = 0;
    let resultText = '';
    let isError = false;
    let settled = false;

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const event = parseJsonObject(line);
      if (event === null) {
        return;
      }
      if (typeof event.session_id === 'string' && event.session_id.length > 0) {
        sessionId = event.session_id;
      }
      if (event.type === 'step_update' && isJsonObject(event.step)) {
        const usage = event.step.usage;
        if (isJsonObject(usage)) {
          if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) {
            inputTokens = Math.max(inputTokens, usage.inputTokens);
          }
          if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) {
            outputTokens = Math.max(outputTokens, usage.outputTokens);
          }
        }
      } else if (event.type === 'result') {
        if (typeof event.result === 'string') {
          resultText = event.result;
        }
        if (event.is_error === true || event.subtype === 'error') {
          isError = true;
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text.length > 0) {
        onLog(`[agy stderr] ${text}`);
      }
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE on early exit
    });

    const finish = (exitCode: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      rl.close();
      resolve({
        exitCode,
        inputTokens,
        isError: isError || (exitCode !== null && exitCode !== 0),
        outputTokens,
        resultText,
        sessionId,
      });
    };

    child.on('error', (error) => {
      onLog(`[headless-runner] Failed to spawn ${options.agyBin}: ${error.message}`);
      isError = true;
      finish(1);
    });
    child.on('close', (code) => {
      finish(code);
    });

    const userMsg = JSON.stringify({
      message: { content: promptText, role: 'user' },
      type: 'user',
    });
    child.stdin.write(`${userMsg}\n`);
    child.stdin.end();
  });
}

export async function runHeadlessLoop(
  options: HeadlessRunnerOptions,
  onLog: (line: string) => void,
): Promise<{ completedTurns: number; resets: number; totalRuns: number }> {
  const workDir = resolveWorkDir(options.cwd);
  let sessionId: string | null = null;
  let completedTurns = 0;
  let resets = 0;
  let runsAtLastReset = readCurrentRunCount(workDir);
  let stopRequested = false;

  const onSignal = (): void => {
    stopRequested = true;
    onLog('[headless-runner] Stop requested; finishing cleanly after current turn.');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    while (!stopRequested) {
      const runsBefore = readCurrentRunCount(workDir);
      if (options.maxIterations > 0 && runsBefore >= options.maxIterations) {
        onLog(`[headless-runner] Reached max iterations (${options.maxIterations}). Stopping.`);
        break;
      }

      const prompt =
        sessionId === null && runsBefore > 0
          ? buildAutoresearchCompactionSummary(autoresearchSummaryPathsFor(workDir))
          : completedTurns === 0
            ? options.prompt
            : 'Continue the autoresearch loop: pick the next hypothesis, edit the code, and call experiment.';

      onLog(
        `[headless-runner] Turn #${completedTurns + 1} (runs=${runsBefore}, session=${sessionId ?? 'fresh'})`,
      );
      const turn = await runAgyStreamTurn(options, prompt, sessionId, onLog);
      completedTurns += 1;

      if (turn.isError) {
        onLog(
          `[headless-runner] Turn exited with error (code=${turn.exitCode ?? 'null'}). Stopping.`,
        );
        break;
      }

      sessionId = turn.sessionId;
      const runsAfter = readCurrentRunCount(workDir);
      const tokenPct = (turn.inputTokens / options.contextWindow) * 100;
      const runsSinceReset = runsAfter - runsAtLastReset;

      if (runsAfter === runsBefore && completedTurns >= 2) {
        onLog('[headless-runner] No new experiment logged this turn. Stopping cleanly.');
        break;
      }

      const hitTokenBudget = tokenPct >= options.compactAtPercent;
      const hitRunCadence = options.compactEvery > 0 && runsSinceReset >= options.compactEvery;

      if (hitTokenBudget || hitRunCadence) {
        resets += 1;
        sessionId = null;
        runsAtLastReset = runsAfter;
        onLog(
          `[headless-runner] Lossless deterministic context reset #${resets} triggered (tokens=${Math.round(tokenPct)}%, runsSinceReset=${runsSinceReset}).`,
        );
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }

  return {
    completedTurns,
    resets,
    totalRuns: readCurrentRunCount(workDir),
  };
}

function printUsage(): void {
  process.stdout.write(
    [
      'Usage: node scripts/headless-runner.mjs [options]',
      '',
      'Options:',
      '  --cwd <dir>                 Workspace directory (default: current directory)',
      '  --model <model>             Antigravity model (default: gemini-4-neon-xhigh)',
      '  --max-iterations <N>        Stop after N segment experiments (0 = unlimited)',
      '  --compact-every <N>         Reset context deterministically every N experiments (default: 20)',
      '  --compact-at-percent <P>    Reset context when input tokens reach P% of context window (default: 70)',
      '  --context-window <tokens>   Model context window size (default: 1000000)',
      '  --agy-bin <path>            Path to agy binary (default: agy)',
      '  --prompt <text>             Initial prompt text',
      '  -h, --help                  Show this help',
      '',
    ].join('\n'),
  );
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('headless-runner.mjs') ||
    process.argv[1].endsWith('headless-runner.ts'));

if (isDirectEntry) {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === 'help') {
    printUsage();
    process.exit(0);
  }
  try {
    const summary = await runHeadlessLoop(parsed, (line) => {
      process.stderr.write(`${line}\n`);
    });
    process.stderr.write(
      `[headless-runner] Done: turns=${summary.completedTurns}, runs=${summary.totalRuns}, resets=${summary.resets}\n`,
    );
  } catch (error: unknown) {
    process.stderr.write(
      `[headless-runner] Fatal: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}
