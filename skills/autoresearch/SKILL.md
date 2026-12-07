---
name: autoresearch
description: >-
  Set up, run, resume, pause, export, or clear an autonomous optimization
  experiment loop using the autoresearch MCP engine. Use when asked to
  "run autoresearch", "optimize X in a loop", "resume autoresearch",
  "pause autoresearch", "export autoresearch dashboard", or "start experiments".
  Don't use for finalizing kept commits into PR branches (use autoresearch-finalize)
  or authoring iteration hook scripts (use autoresearch-hooks).
---

# Autoresearch

Autonomous optimization experiment loop for Antigravity: try an idea, measure it, keep improvements, revert regressions cleanly, learn from dead ends, and repeat continuously.

## Command Routing

Inspect the user's request right after `/autoresearch`:

- **`pause`** → Call `experiment_set` with `mode: "paused"` and stop immediately. Confirm paused state.
- **`resume`** → Call `experiment_set` with `mode: "on"`, read `.auto/prompt.md`, `.auto/ideas.md` (if present), and call `experiment_status`, then immediately resume running experiments.
- **`status`** → Call `experiment_status` and present a concise summary without starting a loop.
- **`export`** → Call `experiment_export` to launch the live browser dashboard and report its URL.
- **`clear`** → Confirm or call `experiment_clear` to delete `.auto/log.jsonl` and reset state.
- **`off` / `stop`** → Call `experiment_set` with `mode: "off"` (or `"paused"` if `.auto/prompt.md` exists and the user wants to keep the playbook).
- **`<goal or context>`**:
  - If `.auto/prompt.md` already exists, call `experiment_set(mode: "on")`, read `.auto/prompt.md` + `experiment_status`, incorporate the user's new context, and resume the loop immediately.
  - Otherwise, follow **Setup** below to initialize a new session and start looping immediately.

## MCP Tools (Engine: `autoresearch_engine`)

- **`experiment_set`** — Configure or update the session: single primary metric (`name`, `metric_name`, `metric_unit`, `direction`) **or** 2+ co-equal Pareto `objectives` (`[{ name, unit?, direction, weight?, min_delta_percent? }]`), plus optional `strategy` (`"geomean"` or `"pareto"`), `mode` (`"on" | "paused" | "off"`), `max_iterations`, `max_regression_percent`, `time_goal_seconds`, `reset_baseline`, `ignore_runs`, `unignore_runs`. Auto-excludes `.auto/` via `.git/info/exclude`.
- **`experiment`** — Runs `.auto/measure.sh` (default) + optional `.auto/checks.sh`, tees full output from byte 0 to temp logs, parses `METRIC` & `TIMING` lines, decides `keep` / `discard` / `crash` / `checks_failed`, appends to `.auto/log.jsonl`, commits **pure code only** on `keep` (managing `autoresearch/frontier/run-<N>` branches in Pareto mode), and on non-keep saves the attempt under `refs/autoresearch/attempts/<N>` (`git cherry-pick -n <sha>` restores it) and reverts the working tree to the last kept code. Pass `description` plus optional `hypothesis`, `prev_learning`, `keep_on_tie`, `revisits_run`, or `asi`.
- **`experiment_status`** — Read-only snapshot of baseline, best/knee, Pareto frontier, confidence score, and recent runs.
- **`experiment_export`** — Start/reuse the live local HTTP + SSE browser dashboard and return the URL.
- **`experiment_clear`** — Delete `.auto/log.jsonl` and reset loop counters.

## Session Files (`.auto/`)

`.auto/` is auto-excluded in `.git/info/exclude`, so code branches contain pure code commits only and switching git branches never conflicts with session logs:

| File | Purpose |
| --- | --- |
| `.auto/prompt.md` | Living session playbook — objective, metrics, scope, constraints, what's been tried. |
| `.auto/measure.sh` | Executable benchmark script emitting `METRIC name=value` lines. |
| `.auto/log.jsonl` | Append-only experiment log (source of truth; written by the MCP engine). |
| `.auto/ideas.md` | Optional ideas backlog & dead-end notes. |
| `.auto/checks.sh` | Optional correctness checks (tests, types, lint). Failures log `checks_failed` and revert. |
| `.auto/config.json` | Optional limits & strategy settings (`maxIterations`, `experimentTimeGoalSeconds`, `workingDir`, `compactEvery`, `compactAtPercent`, `autoApproveTools`). |
| `.auto/hooks/{before,after}.sh` | Optional executable iteration hooks. |

## Setup (New Session)

1. Determine the **Goal** and **Metric(s)** — single primary metric, OR 2–4 co-equal `objectives` (leave `min_delta_percent` unset on clean benchmarks, or keep it small at `0.5`–`2.0`% matching real A/A jitter). **Call `experiment_set` immediately** before lengthy exploration or editing. Never replace `experiment` with manual shell loops or handwritten logs.
2. Infer **Command**, **Files in scope**, **Off limits**, and **Constraints**. Create a dedicated git branch `autoresearch/<goal-slug>-<YYYYMMDD>` if appropriate, preserving any existing user work.
3. Read enough source code to build a fast, representative benchmark. Write `.auto/prompt.md`, `.auto/measure.sh` (`chmod +x`), and `.auto/checks.sh` (`chmod +x`) if correctness checks are needed.
4. Run the unmodified baseline via `experiment` with `description: "baseline"`. Crashes and failed checks never anchor a baseline. If a passing command omits a required `METRIC` line, fix `.auto/measure.sh` and re-run. The **first successful run** establishes the baseline.
5. Begin optimizing immediately and continue the tool-managed loop without pausing.

### `.auto/prompt.md` Template

```markdown
# Autoresearch: <goal>

## Objective
<Specific description of what we're optimizing and the workload.>

## Metrics
- **Primary / Objectives**: <name(s)> (<unit>, lower/higher is better)
- **Secondary**: <name>, <name> — independent tradeoff monitors

## How to Run
`./.auto/measure.sh` — outputs `METRIC name=number` lines.

## Files in Scope
<Every file the agent may modify, with a brief note on what it does.>

## Off Limits
<What must NOT be touched.>

## Constraints
<Hard rules: tests must pass, preserve precision/quality, no benchmark overfitting.>

## What's Been Tried
<Update periodically with key wins, architectural insights, and dead ends.>
```

### `.auto/measure.sh` Contract

- `#!/usr/bin/env bash` with `set -euo pipefail`.
- Keep fast (default target: `300s` / 5 minutes). For fast, noisy benchmarks (< 5s), run multiple iterations inside the script and emit the median.
- Emit `METRIC <name>=<finite-number>` lines to stdout for the primary metric (or all Pareto objectives) plus optional secondary metrics.
- Optional timing spans: emit `TIMING start <stage>` and `TIMING end <stage>` (avoid reserved names `experiment`, `checks`, `agent/other`).

### Multi-Objective & Pareto Mode

- Pass `objectives: [{ name, unit, direction, weight?, min_delta_percent? }, ...]` to `experiment_set`.
- **`strategy: "geomean"` (default):** Weighted geometric-mean Pareto knee on a single linear branch.
- **`strategy: "pareto"`:** Full non-dominated frontier with per-objective epsilon dominance. Each non-dominated `keep` creates `autoresearch/frontier/run-<N>` and prunes strictly dominated branches. Use `git diff autoresearch/frontier/run-A..autoresearch/frontier/run-B` to synthesize crossover commits.

## Loop Discipline

- **LOOP CONTINUOUSLY.** Do not ask "should I continue?" — the `Stop` hook will keep the loop running until paused (`Esc`), finalized, or a safety cap (`maxIterations`, failure streak, or Antigravity invocation limit) is reached.
- **Do not overfit to the benchmark.** Prefer general, principled improvements that transfer to real workloads.
- **Record `hypothesis` and `prev_learning`** on every `experiment` call so knowledge survives reverts and context compactions.
- **Every run starts on the last kept code.** To salvage and fix a discarded/crashed attempt, run the `git cherry-pick -n <sha>` command printed by `experiment`, tweak it, and call `experiment` again.
- **Maintain `.auto/ideas.md`** for deferred hypotheses and dead ends; prune tried items.
- **Respect pause/stop signals.** If `experiment` reports `🛑 Maximum experiments reached`, stop immediately and summarize results.
