import { existsSync, readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { resolveWorkDir } from './config.ts';
import type { JsonObject } from './json.ts';
import { isJsonObject } from './json.ts';
import { hasAutoresearchConfigHeader, reconstructJsonlState } from './jsonl.ts';
import { getDisplayConversationState } from './loop-state.ts';
import {
  computeConfidence,
  currentSegmentResults,
  findBaselineMetric,
  findBestMetric,
  formatNum,
} from './metrics.ts';
import { loopStatePath, sessionFilePath } from './paths.ts';

const ANSI_RESET = '\u001B[0m';
const ANSI_BOLD = '\u001B[1m';
const ANSI_DIM = '\u001B[2m';
const ANSI_GREEN = '\u001B[32m';
const ANSI_YELLOW = '\u001B[33m';
const ANSI_RED = '\u001B[31m';
const ANSI_CYAN = '\u001B[36m';

function readString(obj: JsonObject, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function readNumber(obj: JsonObject, key: string): number | undefined {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function truncateLine(text: string, maxWidth: number): string {
  const plain = stripVTControlCharacters(text);
  if (maxWidth <= 0 || plain.length <= maxWidth) {
    return text;
  }
  return `${plain.slice(0, Math.max(1, maxWidth - 1))}…`;
}

export function formatStatusLine(payload: JsonObject): string {
  const cwd = readString(payload, 'cwd');
  if (cwd === undefined) {
    return '';
  }

  const workDir = resolveWorkDir(cwd);
  const logPath = sessionFilePath(workDir, 'log');
  const loopPath = loopStatePath(workDir);
  if (!existsSync(logPath) && !existsSync(loopPath)) {
    return '';
  }

  const rawLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  if (!hasAutoresearchConfigHeader(rawLog)) {
    return '';
  }

  const conversationId = readString(payload, 'conversation_id');
  const terminalWidth = readNumber(payload, 'terminal_width') ?? 120;
  const loop = getDisplayConversationState(workDir, conversationId);
  const state = reconstructJsonlState(rawLog);
  const seg = currentSegmentResults(state.results, state.currentSegment).filter(
    (r) => r.ignored !== true,
  );

  const counts = { checks_failed: 0, crash: 0, discard: 0, keep: 0 };
  for (const r of seg) {
    counts[r.status] += 1;
  }

  const baseline = findBaselineMetric(state.results, state.currentSegment);
  const best = findBestMetric(state.results, state.currentSegment, state.bestDirection);
  const confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);

  const phaseBadge =
    loop.phase === 'on'
      ? `${ANSI_GREEN}${ANSI_BOLD}ON${ANSI_RESET}`
      : `${ANSI_YELLOW}PAUSED${ANSI_RESET}`;

  const title = state.name !== null && state.name.length > 0 ? state.name.slice(0, 32) : 'session';

  let bestPart = `${ANSI_DIM}no baseline${ANSI_RESET}`;
  if (best !== null) {
    let deltaStr = '';
    if (baseline !== null && baseline !== 0 && best !== baseline) {
      const pct = ((best - baseline) / Math.abs(baseline)) * 100;
      const improved = state.bestDirection === 'lower' ? pct < 0 : pct > 0;
      const color = improved ? ANSI_GREEN : ANSI_RED;
      deltaStr = ` ${color}(${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)${ANSI_RESET}`;
    }
    bestPart = `${ANSI_BOLD}${state.metricName} ${formatNum(best, state.metricUnit)}${ANSI_RESET}${deltaStr}`;
  }

  let confPart = '';
  if (confidence !== null) {
    const cColor = confidence >= 2 ? ANSI_GREEN : confidence >= 1 ? ANSI_YELLOW : ANSI_RED;
    confPart = ` ${cColor}[${confidence.toFixed(1)}×MAD]${ANSI_RESET}`;
  }

  let ctxPart = '';
  if (isJsonObject(payload.context_window)) {
    const usedPct = readNumber(payload.context_window, 'used_percentage');
    if (usedPct !== undefined) {
      const pctColor = usedPct >= 75 ? ANSI_RED : usedPct >= 50 ? ANSI_YELLOW : ANSI_DIM;
      ctxPart = ` ${pctColor}ctx:${Math.round(usedPct)}%${ANSI_RESET}`;
    }
  }

  const countsPart = `${ANSI_GREEN}✓${counts.keep}${ANSI_RESET} ${ANSI_DIM}✗${counts.discard}${ANSI_RESET}${counts.crash + counts.checks_failed > 0 ? ` ${ANSI_RED}!${counts.crash + counts.checks_failed}${ANSI_RESET}` : ''}`;

  const line1 = truncateLine(
    `${ANSI_CYAN}🔬 autoresearch${ANSI_RESET} [${phaseBadge}] ${title} · #${seg.length} (${countsPart}) · ${bestPart}${confPart}${ctxPart}`,
    terminalWidth,
  );

  if (seg.length === 0) {
    return line1;
  }

  const recent = seg.slice(-6).map((r) => {
    const mark =
      r.status === 'keep'
        ? `${ANSI_GREEN}✓${ANSI_RESET}`
        : r.status === 'discard'
          ? `${ANSI_DIM}✗${ANSI_RESET}`
          : `${ANSI_RED}!${ANSI_RESET}`;
    const val = r.status === 'crash' && r.metric === 0 ? 'crash' : formatNum(r.metric, state.metricUnit);
    return `${mark}#${r.run}:${val}`;
  });

  const line2 = truncateLine(`${ANSI_DIM}recent:${ANSI_RESET} ${recent.join('  ')}`, terminalWidth);
  return `${line1}\n${line2}`;
}
