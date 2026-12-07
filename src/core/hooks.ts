import { spawn } from 'node:child_process';
import { accessSync, appendFileSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import type { JsonObject } from './json.ts';
import { hasAutoresearchConfigHeader } from './jsonl.ts';
import type { Direction } from './pareto.ts';
import type { HookStage } from './paths.ts';
import { hookScriptPath } from './paths.ts';

const DEFAULT_TIMEOUT_MS = 30_000;
const STDOUT_MAX_BYTES = 8 * 1024;
const TRUNCATION_MARKER = '\n…[truncated: hook stdout exceeded 8KB]';

const NEWLINE = 0x0a;
const UTF8_CONT_MASK = 0xc0;
const UTF8_CONT = 0x80;
const UTF8_LEAD = 0xc0;

function truncateAtBoundary(buf: Buffer): Buffer {
  const newlineEnd = buf.lastIndexOf(NEWLINE);
  if (newlineEnd >= 0) {
    return buf.subarray(0, newlineEnd + 1);
  }
  let end = buf.length;
  while (end > 0 && ((buf[end - 1] ?? 0) & UTF8_CONT_MASK) === UTF8_CONT) {
    end -= 1;
  }
  if (end > 0 && ((buf[end - 1] ?? 0) & UTF8_CONT_MASK) === UTF8_LEAD) {
    end -= 1;
  }
  return buf.subarray(0, end);
}

export interface SessionSnapshot {
  baseline_metric: number | null;
  best_metric: number | null;
  direction: Direction;
  goal: string;
  metric_name: string;
  metric_unit: string;
  run_count: number;
}

export interface BeforeHookPayload {
  cwd: string;
  event: 'before';
  last_run: JsonObject | null;
  next_run: number;
  session: SessionSnapshot;
}

export interface AfterHookPayload {
  cwd: string;
  event: 'after';
  run_entry: JsonObject;
  session: SessionSnapshot;
}

export type HookPayload = AfterHookPayload | BeforeHookPayload;

export interface HookResult {
  durationMs: number;
  exitCode: number | null;
  fired: boolean;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

const NOT_FIRED: HookResult = {
  durationMs: 0,
  exitCode: null,
  fired: false,
  stderr: '',
  stdout: '',
  timedOut: false,
};

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function runSessionHook(
  payload: HookPayload,
  timeoutSeconds?: number,
): Promise<HookResult> {
  const script = hookScriptPath(payload.cwd, payload.event);
  if (!isExecutableFile(script)) {
    return Promise.resolve(NOT_FIRED);
  }

  const timeoutMs =
    typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
      ? Math.round(timeoutSeconds * 1000)
      : DEFAULT_TIMEOUT_MS;

  const t0 = Date.now();
  return new Promise<HookResult>((resolve) => {
    const child = spawn('bash', [script], {
      cwd: payload.cwd,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stdoutBytes = 0;
    let stdoutFull = false;
    let stderr = '';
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
      }, 1500).unref();
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutFull) {
        return;
      }
      const remaining = STDOUT_MAX_BYTES - stdoutBytes;
      if (chunk.length <= remaining) {
        stdout += chunk.toString('utf8');
        stdoutBytes += chunk.length;
        return;
      }
      const kept = truncateAtBoundary(chunk.subarray(0, remaining));
      stdout += kept.toString('utf8') + TRUNCATION_MARKER;
      stdoutFull = true;
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when a hook exits without reading stdin
    });

    const finish = (exitCode: number | null, extraErr = ''): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const combinedStderr =
        extraErr.length > 0 ? (stderr.length > 0 ? `${stderr}\n${extraErr}` : extraErr) : stderr;
      resolve({
        durationMs: Date.now() - t0,
        exitCode,
        fired: true,
        stderr: combinedStderr,
        stdout,
        timedOut,
      });
    };

    child.on('error', (err) => {
      finish(null, err.message);
    });
    child.on('close', (code) => {
      finish(code);
    });

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

export function steerMessageFor(
  stage: HookStage,
  result: HookResult,
  timeoutSeconds?: number,
): string | null {
  if (!result.fired) {
    return null;
  }
  const effectiveTimeout =
    typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
      ? timeoutSeconds
      : DEFAULT_TIMEOUT_MS / 1000;
  if (result.timedOut) {
    return `[${stage} hook timed out after ${effectiveTimeout}s]`;
  }
  if (result.exitCode !== 0) {
    const parts = [`[${stage} hook exited ${result.exitCode ?? 'unknown'}]`];
    const err = result.stderr.trim();
    const out = result.stdout.trim();
    if (err.length > 0) {
      parts.push(err);
    }
    if (out.length > 0) {
      parts.push(out);
    }
    return parts.join('\n');
  }
  const trimmed = result.stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function hookLogEntry(stage: HookStage, result: HookResult): JsonObject {
  return {
    duration_ms: result.durationMs,
    exit_code: result.exitCode,
    stage,
    stdout_bytes: Buffer.byteLength(result.stdout, 'utf8'),
    timed_out: result.timedOut,
    type: 'hook',
  };
}

function hasConfigHeader(jsonlPath: string): boolean {
  if (!existsSync(jsonlPath)) {
    return false;
  }
  try {
    return hasAutoresearchConfigHeader(readFileSync(jsonlPath, 'utf8'));
  } catch {
    return false;
  }
}

export function appendHookLogEntryIfConfigured(
  jsonlPath: string,
  stage: HookStage,
  result: HookResult,
): boolean {
  if (!result.fired || !hasConfigHeader(jsonlPath)) {
    return false;
  }
  try {
    appendFileSync(jsonlPath, `${JSON.stringify(hookLogEntry(stage, result))}\n`);
    return true;
  } catch {
    return false;
  }
}
