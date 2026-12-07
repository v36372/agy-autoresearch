import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export const AUTO_DIR = '.auto';

export type SessionFileKind = 'checks' | 'config' | 'ideas' | 'log' | 'measure' | 'prompt';
export type HookStage = 'after' | 'before';

const CURRENT_HOOKS_DIR = 'hooks';
const LEGACY_HOOKS_DIR = 'autoresearch.hooks';

const SESSION_FILE_NAMES: Record<SessionFileKind, { current: string; legacy: string }> = {
  checks: { current: 'checks.sh', legacy: 'autoresearch.checks.sh' },
  config: { current: 'config.json', legacy: 'autoresearch.config.json' },
  ideas: { current: 'ideas.md', legacy: 'autoresearch.ideas.md' },
  log: { current: 'log.jsonl', legacy: 'autoresearch.jsonl' },
  measure: { current: 'measure.sh', legacy: 'autoresearch.sh' },
  prompt: { current: 'prompt.md', legacy: 'autoresearch.md' },
};

const SESSION_FILE_KINDS: ReadonlyArray<SessionFileKind> = [
  'log',
  'prompt',
  'ideas',
  'checks',
  'measure',
  'config',
];

export interface SessionFileCandidates {
  current: string;
  legacy: string;
}

function currentSessionPath(dir: string, kind: SessionFileKind): string {
  return path.join(dir, AUTO_DIR, SESSION_FILE_NAMES[kind].current);
}

function legacySessionPath(dir: string, kind: SessionFileKind): string {
  return path.join(dir, SESSION_FILE_NAMES[kind].legacy);
}

function currentHookPath(workDir: string, stage: HookStage): string {
  return path.join(workDir, AUTO_DIR, CURRENT_HOOKS_DIR, `${stage}.sh`);
}

function legacyHookPath(workDir: string, stage: HookStage): string {
  return path.join(workDir, LEGACY_HOOKS_DIR, `${stage}.sh`);
}

function currentLayoutExists(dir: string): boolean {
  for (const kind of SESSION_FILE_KINDS) {
    if (existsSync(currentSessionPath(dir, kind))) {
      return true;
    }
  }
  return existsSync(path.join(dir, AUTO_DIR, CURRENT_HOOKS_DIR));
}

export function sessionFileCandidates(dir: string, kind: SessionFileKind): SessionFileCandidates {
  return {
    current: currentSessionPath(dir, kind),
    legacy: legacySessionPath(dir, kind),
  };
}

export function sessionFilePath(dir: string, kind: SessionFileKind): string {
  const candidates = sessionFileCandidates(dir, kind);
  if (currentLayoutExists(dir)) {
    return candidates.current;
  }
  return existsSync(candidates.legacy) ? candidates.legacy : candidates.current;
}

export function hookScriptPath(workDir: string, stage: HookStage): string {
  const current = currentHookPath(workDir, stage);
  const legacy = legacyHookPath(workDir, stage);
  if (currentLayoutExists(workDir)) {
    return current;
  }
  return existsSync(legacy) ? legacy : current;
}

export function loopStatePath(workDir: string): string {
  return path.join(workDir, AUTO_DIR, 'agy-loop.json');
}

export function ensureParentDir(filePath: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
}
