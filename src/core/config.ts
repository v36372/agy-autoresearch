import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { NumberMap } from './json.ts';
import { isJsonObject, parseJsonObject } from './json.ts';
import type { DirectionMap } from './jsonl.ts';
import type { ObjectiveDef, SelectionStrategy } from './pareto.ts';
import { sessionFileCandidates } from './paths.ts';

export interface HookStageConfig {
  onError?: 'abort' | 'warn';
  timeoutSeconds?: number;
}

export interface HooksConfig {
  after?: HookStageConfig;
  before?: HookStageConfig;
}

export interface AutoresearchFileConfig {
  autoApproveTools?: boolean;
  experimentTimeGoalSeconds?: number;
  hooks?: HooksConfig;
  maxIterations?: number;
  maxRegressionPercent?: number;
  minDeltaPercent?: number;
  objectiveDirections?: DirectionMap;
  objectiveWeights?: NumberMap;
  selectionStrategy?: SelectionStrategy;
  workingDir?: string;
}

function readJsonConfig(filePath: string): AutoresearchFileConfig {
  if (!existsSync(filePath)) {
    return {};
  }
  try {
    const raw = parseJsonObject(readFileSync(filePath, 'utf8'));
    if (raw === null) {
      return {};
    }
    const cfg: AutoresearchFileConfig = {};

    if (typeof raw.workingDir === 'string' && raw.workingDir.trim().length > 0) {
      cfg.workingDir = raw.workingDir.trim();
    }
    if (typeof raw.maxIterations === 'number' && Number.isFinite(raw.maxIterations) && raw.maxIterations > 0) {
      cfg.maxIterations = Math.floor(raw.maxIterations);
    }
    if (
      typeof raw.minDeltaPercent === 'number' &&
      Number.isFinite(raw.minDeltaPercent) &&
      raw.minDeltaPercent > 0
    ) {
      cfg.minDeltaPercent = raw.minDeltaPercent;
    }
    if (
      typeof raw.experimentTimeGoalSeconds === 'number' &&
      Number.isFinite(raw.experimentTimeGoalSeconds) &&
      raw.experimentTimeGoalSeconds > 0
    ) {
      cfg.experimentTimeGoalSeconds = raw.experimentTimeGoalSeconds;
    }
    if (
      typeof raw.maxRegressionPercent === 'number' &&
      Number.isFinite(raw.maxRegressionPercent) &&
      raw.maxRegressionPercent > 0
    ) {
      cfg.maxRegressionPercent = raw.maxRegressionPercent;
    }
    if (raw.selectionStrategy === 'geomean' || raw.selectionStrategy === 'pareto') {
      cfg.selectionStrategy = raw.selectionStrategy;
    }
    if (typeof raw.autoApproveTools === 'boolean') {
      cfg.autoApproveTools = raw.autoApproveTools;
    }
    if (isJsonObject(raw.objectiveWeights)) {
      const weights: NumberMap = {};
      for (const [k, v] of Object.entries(raw.objectiveWeights)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          weights[k] = v;
        }
      }
      if (Object.keys(weights).length > 0) {
        cfg.objectiveWeights = weights;
      }
    }
    if (isJsonObject(raw.objectiveDirections)) {
      const dirs: DirectionMap = {};
      for (const [k, v] of Object.entries(raw.objectiveDirections)) {
        if (v === 'lower' || v === 'higher') {
          dirs[k] = v;
        }
      }
      if (Object.keys(dirs).length > 0) {
        cfg.objectiveDirections = dirs;
      }
    }
    if (isJsonObject(raw.hooks)) {
      const hooks: HooksConfig = {};
      for (const stage of ['before', 'after'] as const) {
        const stageRaw = raw.hooks[stage];
        if (!isJsonObject(stageRaw)) {
          continue;
        }
        const stageCfg: HookStageConfig = {};
        if (
          typeof stageRaw.timeoutSeconds === 'number' &&
          Number.isFinite(stageRaw.timeoutSeconds) &&
          stageRaw.timeoutSeconds > 0
        ) {
          stageCfg.timeoutSeconds = stageRaw.timeoutSeconds;
        }
        if (stageRaw.onError === 'warn' || stageRaw.onError === 'abort') {
          stageCfg.onError = stageRaw.onError;
        }
        hooks[stage] = stageCfg;
      }
      if (hooks.before !== undefined || hooks.after !== undefined) {
        cfg.hooks = hooks;
      }
    }
    return cfg;
  } catch {
    return {};
  }
}

export function readConfig(dir: string): AutoresearchFileConfig {
  const candidates = sessionFileCandidates(dir, 'config');
  if (existsSync(candidates.current)) {
    return readJsonConfig(candidates.current);
  }
  return readJsonConfig(candidates.legacy);
}

export interface EffectiveConfig {
  config: AutoresearchFileConfig;
  workDir: string;
}

export function readEffectiveConfig(baseDir: string): EffectiveConfig {
  const baseCfg = readConfig(baseDir);
  const workDir =
    baseCfg.workingDir === undefined
      ? baseDir
      : path.isAbsolute(baseCfg.workingDir)
        ? baseCfg.workingDir
        : path.resolve(baseDir, baseCfg.workingDir);
  if (workDir === baseDir) {
    return { config: baseCfg, workDir };
  }
  const subCfg = readConfig(workDir);
  return {
    config: {
      ...baseCfg,
      ...subCfg,
      hooks:
        baseCfg.hooks !== undefined || subCfg.hooks !== undefined
          ? { ...baseCfg.hooks, ...subCfg.hooks }
          : undefined,
    },
    workDir,
  };
}

export function resolveWorkDir(baseDir: string): string {
  return readEffectiveConfig(baseDir).workDir;
}

export function applyConfigToObjectives(
  objectives: ReadonlyArray<ObjectiveDef>,
  cfg: AutoresearchFileConfig,
): Array<ObjectiveDef> {
  return objectives.map((obj) => {
    const next: ObjectiveDef = { ...obj };
    const weightOverride = cfg.objectiveWeights?.[obj.name];
    if (weightOverride !== undefined && weightOverride > 0) {
      next.weight = weightOverride;
    }
    const dirOverride = cfg.objectiveDirections?.[obj.name];
    if (dirOverride !== undefined) {
      next.direction = dirOverride;
    }
    if (next.minDeltaPercent === undefined && cfg.minDeltaPercent !== undefined) {
      next.minDeltaPercent = cfg.minDeltaPercent;
    }
    return next;
  });
}
