import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isJsonObject, parseJsonObject } from './json.ts';
import { ensureParentDir, loopStatePath } from './paths.ts';

export type LoopPhase = 'off' | 'on' | 'paused';

export const MAX_STOP_RESUMES = 200;
export const MAX_FAILURE_STREAK = 20;
export const DEFAULT_CONVERSATION_KEY = 'default';

export interface ConversationLoopState {
  consecutiveCrashes: number;
  consecutiveNonKeep: number;
  failureStreak: number;
  initializedJustNow: boolean;
  lastCompactionCount: number;
  lastInitialNumSteps: number | null;
  lastRunEndedAt: number | null;
  loggedSinceLastContinue: boolean;
  pauseReason: string | null;
  pendingTerminate: boolean;
  phase: LoopPhase;
  resumes: number;
  slowRunCount: number;
  updatedAt: number;
}

export interface LoopStateFile {
  conversations: Record<string, ConversationLoopState>;
  lastActiveConversationId: string | null;
  version: 1;
}

export function createDefaultConversationState(phase: LoopPhase = 'off'): ConversationLoopState {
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
    updatedAt: Date.now(),
  };
}

function parsePhase(value: unknown): LoopPhase {
  if (value === 'on' || value === 'paused' || value === 'off') {
    return value;
  }
  return 'off';
}

function numOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nullableNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseConversationState(raw: unknown): ConversationLoopState | null {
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
    pauseReason: typeof raw.pauseReason === 'string' ? raw.pauseReason : null,
    pendingTerminate: raw.pendingTerminate === true,
    phase: parsePhase(raw.phase),
    resumes: numOr(raw.resumes, 0),
    slowRunCount: numOr(raw.slowRunCount, 0),
    updatedAt: numOr(raw.updatedAt, 0),
  };
}

export function readLoopStateFile(workDir: string): LoopStateFile {
  const filePath = loopStatePath(workDir);
  if (!existsSync(filePath)) {
    return { conversations: {}, lastActiveConversationId: null, version: 1 };
  }
  try {
    const parsed = parseJsonObject(readFileSync(filePath, 'utf8'));
    if (parsed === null) {
      return { conversations: {}, lastActiveConversationId: null, version: 1 };
    }
    const conversations: Record<string, ConversationLoopState> = {};
    if (isJsonObject(parsed.conversations)) {
      for (const [id, entry] of Object.entries(parsed.conversations)) {
        if (id === '__proto__' || id === 'constructor' || id === 'prototype') {
          continue;
        }
        const conv = parseConversationState(entry);
        if (conv !== null) {
          conversations[id] = conv;
        }
      }
    }
    const lastActive =
      typeof parsed.lastActiveConversationId === 'string' ? parsed.lastActiveConversationId : null;
    return { conversations, lastActiveConversationId: lastActive, version: 1 };
  } catch {
    return { conversations: {}, lastActiveConversationId: null, version: 1 };
  }
}

export function writeLoopStateFile(workDir: string, state: LoopStateFile): void {
  const filePath = loopStatePath(workDir);
  ensureParentDir(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

export function normalizeConversationId(conversationId?: string | null): string {
  const trimmed = conversationId?.trim();
  if (
    trimmed === undefined ||
    trimmed.length === 0 ||
    trimmed === '__proto__' ||
    trimmed === 'constructor' ||
    trimmed === 'prototype'
  ) {
    return DEFAULT_CONVERSATION_KEY;
  }
  return trimmed;
}

export function getExactConversationState(
  workDir: string,
  conversationId?: string | null,
): ConversationLoopState {
  const file = readLoopStateFile(workDir);
  const key = normalizeConversationId(conversationId);
  return file.conversations[key] ?? createDefaultConversationState('off');
}

export function getDisplayConversationState(
  workDir: string,
  conversationId?: string | null,
): ConversationLoopState {
  const file = readLoopStateFile(workDir);
  if (conversationId !== undefined && conversationId !== null && conversationId.trim().length > 0) {
    const exact = file.conversations[normalizeConversationId(conversationId)];
    if (exact !== undefined) {
      return exact;
    }
  }
  if (file.lastActiveConversationId !== null) {
    const active = file.conversations[file.lastActiveConversationId];
    if (active !== undefined) {
      return active;
    }
  }
  return file.conversations[DEFAULT_CONVERSATION_KEY] ?? createDefaultConversationState('off');
}

export function updateConversationState(
  workDir: string,
  conversationId: string | null | undefined,
  updater: (current: ConversationLoopState) => ConversationLoopState,
): ConversationLoopState {
  const file = readLoopStateFile(workDir);
  const key = normalizeConversationId(conversationId);
  const existing = file.conversations[key] ?? createDefaultConversationState('off');
  const next = updater({ ...existing });
  next.updatedAt = Date.now();
  file.conversations[key] = next;
  file.lastActiveConversationId = key;
  writeLoopStateFile(workDir, file);
  return next;
}
