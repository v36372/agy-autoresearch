import { StringDecoder } from 'node:string_decoder';
import { isJsonObject } from './json.ts';

export interface TimingSpan {
  endedAt: number;
  name: string;
  source: 'automatic' | 'custom';
  startedAt: number;
}

export interface ExperimentTiming {
  checksSeconds: number;
  longest?: { name: string; seconds: number };
  loopSeconds?: number;
  runSeconds: number;
  spans: Array<TimingSpan>;
  warnings?: Array<string>;
}

const RESERVED_SPAN_NAMES = new Set([
  'agent/other',
  'checks',
  'experiment',
  'experiment_run',
  'run_experiment',
]);

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '—';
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

export class TimingCollector {
  readonly spans: Array<TimingSpan> = [];
  readonly warnings: Array<string> = [];
  private readonly streams = new Map<string, { decoder: StringDecoder; pending: string }>();
  private readonly open = new Map<string, Array<number>>();
  private markers = 0;
  private readonly startedAt: number;

  constructor(startedAt: number) {
    this.startedAt = startedAt;
  }

  private warn(message: string): void {
    if (this.warnings.length < 8) {
      this.warnings.push(message);
    }
  }

  feed(chunk: Buffer | string, stream = 'stdout', now = Date.now()): void {
    let state = this.streams.get(stream);
    if (state === undefined) {
      state = { decoder: new StringDecoder('utf8'), pending: '' };
      this.streams.set(stream, state);
    }
    state.pending += typeof chunk === 'string' ? chunk : state.decoder.write(chunk);
    const lines = state.pending.split('\n');
    state.pending = lines.pop() ?? '';
    for (const line of lines) {
      this.line(line.trim(), now);
    }
    if (state.pending.length > 4096) {
      state.pending = '';
    }
  }

  private line(line: string, now: number): void {
    if (!line.startsWith('TIMING ')) {
      return;
    }
    this.markers += 1;
    if (this.markers > 512) {
      this.warn('TIMING marker limit reached (512)');
      return;
    }
    const match = /^TIMING (start|end) ([a-zA-Z0-9_.:/-]{1,80})(?: (\d+(?:\.\d+)?))?$/.exec(line);
    if (match === null) {
      this.warn('Ignored malformed TIMING marker');
      return;
    }
    const event = match[1];
    const name = match[2];
    const timestamp = match[3];
    if (event === undefined || name === undefined) {
      return;
    }
    if (RESERVED_SPAN_NAMES.has(name)) {
      this.warn(`Reserved TIMING span name: ${name}`);
      return;
    }
    const at = timestamp === undefined ? now : Number(timestamp);
    if (!Number.isFinite(at) || at < this.startedAt) {
      this.warn(`Invalid TIMING timestamp: ${name}`);
      return;
    }
    const stack = this.open.get(name) ?? [];
    if (event === 'start') {
      stack.push(at);
      this.open.set(name, stack);
      return;
    }
    const start = stack.pop();
    if (start === undefined || at < start) {
      this.warn(`Unmatched TIMING end: ${name}`);
      return;
    }
    this.spans.push({ endedAt: at, name, source: 'custom', startedAt: start });
  }

  finish(endedAt = Date.now()): Array<TimingSpan> {
    for (const state of this.streams.values()) {
      this.line((state.pending + state.decoder.end()).trim(), endedAt);
    }
    this.streams.clear();
    for (const [name, starts] of this.open) {
      if (starts.length > 0) {
        this.warn(`Unclosed TIMING span: ${name}`);
      }
    }
    this.open.clear();
    return this.spans.filter((span) => {
      if (span.endedAt <= endedAt) {
        return true;
      }
      this.warn(`TIMING span outside run: ${span.name}`);
      return false;
    });
  }
}

function unionMilliseconds(spans: ReadonlyArray<TimingSpan>, start: number, end: number): number {
  const intervals: Array<[number, number]> = [];
  for (const span of spans) {
    const a = Math.max(start, span.startedAt);
    const b = Math.min(end, span.endedAt);
    if (b > a) {
      intervals.push([a, b]);
    }
  }
  intervals.sort((left, right) => left[0] - right[0]);
  let covered = 0;
  let cursor = start;
  for (const [a, b] of intervals) {
    if (b > cursor) {
      covered += b - Math.max(a, cursor);
    }
    cursor = Math.max(cursor, b);
  }
  return covered;
}

export function summarizeTiming(
  spans: Array<TimingSpan>,
  loopStart?: number,
  loopEnd?: number,
): ExperimentTiming {
  const seconds = (name: string): number =>
    spans
      .filter((span) => span.source === 'automatic' && span.name === name)
      .reduce((sum, span) => sum + Math.max(0, span.endedAt - span.startedAt) / 1000, 0);

  const hasLoop = loopStart !== undefined && loopEnd !== undefined && loopEnd >= loopStart;
  const phases = new Map<string, number>();
  const exclusiveIntervals = new Map<string, Array<TimingSpan>>();

  for (const span of spans) {
    const children = spans.filter(
      (other) =>
        other !== span &&
        other.startedAt >= span.startedAt &&
        other.endedAt <= span.endedAt &&
        (other.startedAt > span.startedAt ||
          other.endedAt < span.endedAt ||
          (span.source === 'automatic' && other.source === 'custom')),
    );
    const intervals = exclusiveIntervals.get(span.name) ?? [];
    let cursor = span.startedAt;
    for (const child of children.sort((a, b) => a.startedAt - b.startedAt)) {
      if (child.startedAt > cursor) {
        intervals.push({ ...span, endedAt: child.startedAt, startedAt: cursor });
      }
      cursor = Math.max(cursor, child.endedAt);
    }
    if (cursor < span.endedAt) {
      intervals.push({ ...span, startedAt: cursor });
    }
    exclusiveIntervals.set(span.name, intervals);
  }

  for (const [name, intervals] of exclusiveIntervals) {
    phases.set(name, unionMilliseconds(intervals, -Infinity, Infinity) / 1000);
  }

  if (hasLoop) {
    const remainder = Math.max(
      0,
      loopEnd - loopStart - unionMilliseconds(spans, loopStart, loopEnd),
    );
    phases.set('agent/other', remainder / 1000);
  }

  const longest = [...phases.entries()].sort((a, b) => b[1] - a[1])[0];
  const summary: ExperimentTiming = {
    checksSeconds: seconds('checks'),
    runSeconds: seconds('experiment') || seconds('experiment_run') || seconds('run_experiment'),
    spans,
  };
  if (hasLoop) {
    summary.loopSeconds = (loopEnd - loopStart) / 1000;
  }
  if (longest !== undefined) {
    summary.longest = { name: longest[0], seconds: longest[1] };
  }
  return summary;
}

export function parseTiming(value: unknown): ExperimentTiming | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const runSeconds = value.runSeconds;
  const checksSeconds = value.checksSeconds;
  const rawSpans = value.spans;
  if (
    typeof runSeconds !== 'number' ||
    !Number.isFinite(runSeconds) ||
    runSeconds < 0 ||
    typeof checksSeconds !== 'number' ||
    !Number.isFinite(checksSeconds) ||
    checksSeconds < 0 ||
    !Array.isArray(rawSpans)
  ) {
    return undefined;
  }

  const spans: Array<TimingSpan> = [];
  for (const item of rawSpans) {
    if (!isJsonObject(item)) {
      continue;
    }
    const name = item.name;
    const startedAt = item.startedAt;
    const endedAt = item.endedAt;
    const source = item.source;
    if (
      typeof name === 'string' &&
      typeof startedAt === 'number' &&
      Number.isFinite(startedAt) &&
      typeof endedAt === 'number' &&
      Number.isFinite(endedAt) &&
      endedAt >= startedAt &&
      (source === 'custom' || source === 'automatic')
    ) {
      spans.push({ endedAt, name, source, startedAt });
    }
  }

  const result: ExperimentTiming = {
    checksSeconds,
    runSeconds,
    spans,
  };

  if (
    typeof value.loopSeconds === 'number' &&
    Number.isFinite(value.loopSeconds) &&
    value.loopSeconds >= 0
  ) {
    result.loopSeconds = value.loopSeconds;
  }

  if (
    isJsonObject(value.longest) &&
    typeof value.longest.name === 'string' &&
    typeof value.longest.seconds === 'number' &&
    Number.isFinite(value.longest.seconds) &&
    value.longest.seconds >= 0
  ) {
    result.longest = { name: value.longest.name, seconds: value.longest.seconds };
  }

  if (Array.isArray(value.warnings)) {
    const warnings = value.warnings.filter((w): w is string => typeof w === 'string').slice(0, 8);
    if (warnings.length > 0) {
      result.warnings = warnings;
    }
  }

  return result;
}

export function timingSummary(timing: ExperimentTiming): string {
  const loop = timing.loopSeconds === undefined ? '' : `Loop ${formatDuration(timing.loopSeconds)} · `;
  const checks = timing.checksSeconds > 0 ? ` · checks ${formatDuration(timing.checksSeconds)}` : '';
  const longest =
    timing.longest !== undefined
      ? ` · longest: ${timing.longest.name} ${formatDuration(timing.longest.seconds)}`
      : '';
  return `${loop}run ${formatDuration(timing.runSeconds)}${checks}${longest}`;
}
