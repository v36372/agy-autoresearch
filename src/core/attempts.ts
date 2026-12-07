import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { FRONTIER_BRANCH_PREFIX, frontierBranchName } from './pareto.ts';
import { AUTO_DIR } from './paths.ts';

export interface ExecResult {
  code: number;
  stderr: string;
  stdout: string;
}

export type Exec = (
  cmd: string,
  args: ReadonlyArray<string>,
  opts: { cwd: string; timeout: number },
) => Promise<ExecResult>;

type Git = (...args: Array<string>) => Promise<ExecResult>;

export const SESSION_FILE_EXCLUDES = [
  `:(exclude,glob)**/${AUTO_DIR}`,
  `:(exclude,glob)**/${AUTO_DIR}/**`,
  ':(exclude,glob)**/autoresearch.*',
  ':(exclude,glob)**/autoresearch.*/**',
];

const SESSION_FILE_CLEAN_EXCLUDES = [
  '-e',
  AUTO_DIR,
  '-e',
  `**/${AUTO_DIR}/**`,
  '-e',
  'autoresearch.*',
  '-e',
  '**/autoresearch.*/**',
];

const CODE = ['--', '.', ...SESSION_FILE_EXCLUDES];
export const ATTEMPT_REF_PREFIX = 'refs/autoresearch/attempts';
const GIT_STEP_TIMEOUT_MS = 10_000;

export function defaultExec(
  cmd: string,
  args: ReadonlyArray<string>,
  opts: { cwd: string; timeout: number },
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve) => {
    const child = spawn(cmd, [...args], {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeout,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      resolve({ code: 1, stderr: err.message, stdout });
    });
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stderr, stdout });
    });
  });
}

export function restoreAttemptCommand(sha: string): string {
  return `git cherry-pick -n ${sha}`;
}

async function isGitWorkTree(git: Git): Promise<boolean> {
  return (await git('rev-parse', '--is-inside-work-tree')).code === 0;
}

async function hasHeadCommit(git: Git): Promise<boolean> {
  return (await git('rev-parse', '--verify', 'HEAD')).code === 0;
}

export async function currentGitSha(exec: Exec, workDir: string): Promise<string> {
  const res = await exec('git', ['rev-parse', '--short=7', 'HEAD'], {
    cwd: workDir,
    timeout: GIT_STEP_TIMEOUT_MS,
  });
  return res.code === 0 ? res.stdout.trim() : '0000000';
}

export async function ensureGitInfoExclude(exec: Exec, workDir: string): Promise<void> {
  const res = await exec('git', ['rev-parse', '--git-path', 'info/exclude'], {
    cwd: workDir,
    timeout: GIT_STEP_TIMEOUT_MS,
  });
  if (res.code !== 0) {
    return;
  }
  const rawPath = res.stdout.trim();
  if (rawPath.length === 0) {
    return;
  }
  const excludePath = path.isAbsolute(rawPath) ? rawPath : path.resolve(workDir, rawPath);
  try {
    mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    const lines = new Set(existing.split('\n').map((l) => l.trim()));
    if (lines.has(`${AUTO_DIR}/`) || lines.has(AUTO_DIR)) {
      return;
    }
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    appendFileSync(excludePath, `${prefix}# autoresearch session artifacts\n${AUTO_DIR}/\n`);
  } catch {
    // Non-fatal: exclude file may be read-only
  }
}

export async function commitKeptCode(
  exec: Exec,
  workDir: string,
  description: string,
  resultTrailer: string,
): Promise<{ commit: string; note: string }> {
  const git: Git = (...args) => exec('git', args, { cwd: workDir, timeout: GIT_STEP_TIMEOUT_MS });
  if (!(await isGitWorkTree(git))) {
    return { commit: '0000000', note: '' };
  }

  const hasHead = await hasHeadCommit(git);
  // Ensure session artifacts in .auto/ are never accidentally committed even if previously staged
  if (hasHead) {
    await git('reset', '-q', 'HEAD', '--', AUTO_DIR);
  } else {
    await git('rm', '-rfq', '--cached', '--ignore-unmatch', AUTO_DIR);
  }
  await git('add', '-A', ...CODE);
  const diffCheck = hasHead
    ? await git('diff', '--cached', '--quiet', ...CODE)
    : await git('ls-files', '--cached', '--error-unmatch', '.');
  const nothingStaged = hasHead ? diffCheck.code === 0 : diffCheck.code !== 0;

  if (nothingStaged) {
    const sha = hasHead ? await currentGitSha(exec, workDir) : '0000000';
    return { commit: sha, note: '\n📝 Git: nothing to commit (working tree clean)' };
  }

  const message = `${description}\n\nResult: ${resultTrailer}`;
  const commitRes = await git('commit', '-m', message);
  if (commitRes.code !== 0) {
    const err = `${commitRes.stdout} ${commitRes.stderr}`.trim().slice(0, 200);
    const sha = hasHead ? await currentGitSha(exec, workDir) : '0000000';
    return { commit: sha, note: `\n⚠️ Git commit failed: ${err}` };
  }

  const sha = await currentGitSha(exec, workDir);
  return { commit: sha, note: `\n📝 Git: committed \`${sha}\`` };
}

async function saveAttempt(git: Git, run: number, status: string): Promise<string> {
  if (!(await hasHeadCommit(git))) {
    return '';
  }
  await git('add', '-A', ...CODE);
  const nothingStaged = (await git('diff', '--cached', '--quiet', ...CODE)).code === 0;
  if (nothingStaged) {
    return '';
  }
  const tree = await git('write-tree');
  if (tree.code !== 0) {
    return '';
  }
  const commit = await git(
    'commit-tree',
    tree.stdout.trim(),
    '-p',
    'HEAD',
    '-m',
    `autoresearch #${run} ${status} (not kept)`,
  );
  const sha = commit.code === 0 ? commit.stdout.trim() : '';
  if (sha.length === 0) {
    return '';
  }
  await git('update-ref', `${ATTEMPT_REF_PREFIX}/${run}`, sha);
  return sha.slice(0, 7);
}

async function discardUncommittedCode(git: Git): Promise<string> {
  const hasHead = await hasHeadCommit(git);
  const steps: Array<Array<string>> = hasHead
    ? [
        ['reset', '-q', 'HEAD', ...CODE],
        ['checkout', ...CODE],
        ['clean', '-fdq', ...SESSION_FILE_CLEAN_EXCLUDES],
      ]
    : [
        ['rm', '-rfq', '--cached', '--ignore-unmatch', ...CODE],
        ['clean', '-fdq', ...SESSION_FILE_CLEAN_EXCLUDES],
      ];

  for (const step of steps) {
    const result = await git(...step);
    if (result.code !== 0) {
      return `git ${step[0] ?? ''}: ${(result.stdout + result.stderr).trim().slice(0, 200)}`;
    }
  }
  return '';
}

export async function restoreLastKeptCode(
  exec: Exec,
  workDir: string,
  run: number,
  status: string,
): Promise<string> {
  const git: Git = (...args) => exec('git', args, { cwd: workDir, timeout: GIT_STEP_TIMEOUT_MS });
  try {
    if (!(await isGitWorkTree(git))) {
      return '';
    }
    const attempt = await saveAttempt(git, run, status);
    const failure = await discardUncommittedCode(git);
    if (failure.length > 0) {
      return `\n⚠️ Git revert failed: ${failure}`;
    }
    return attempt.length > 0
      ? `\n📝 Git: reverted to the last kept code (${status}). Attempt saved: \`${restoreAttemptCommand(attempt)}\` brings it back.`
      : `\n📝 Git: reverted to the last kept code (${status}).`;
  } catch (error) {
    return `\n⚠️ Git revert failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function syncFrontierBranches(
  exec: Exec,
  workDir: string,
  keepRun: number,
  commitSha: string,
  dominatedRuns: ReadonlyArray<number>,
): Promise<void> {
  const git: Git = (...args) => exec('git', args, { cwd: workDir, timeout: GIT_STEP_TIMEOUT_MS });
  if (!(await isGitWorkTree(git))) {
    return;
  }
  if (commitSha.length > 0 && commitSha !== '0000000') {
    await git('branch', '-f', frontierBranchName(keepRun), commitSha);
  }
  for (const dom of dominatedRuns) {
    const branch = frontierBranchName(dom);
    if (branch.startsWith(FRONTIER_BRANCH_PREFIX)) {
      await git('branch', '-D', branch);
    }
  }
}
