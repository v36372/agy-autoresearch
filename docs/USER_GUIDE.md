# User Guide: Autoresearch Plugin for Google Antigravity CLI (`agy`)

This guide explains how to install, configure, and run autonomous optimization loops with **agy-autoresearch** inside Google Antigravity CLI (`agy`).

---

## 1. What It Does

Autoresearch turns `agy` (especially **Gemini 4 Neon** / `gemini-4-neon-xhigh`) into an autonomous scientific optimization loop:

1. You describe what to optimize (e.g., test runtime, build latency, bundle size, throughput, loss, memory).
2. The agent creates a benchmark script (`.auto/measure.sh`), optional correctness checks (`.auto/checks.sh`), session rules (`.auto/prompt.md`), and an ideas backlog (`.auto/ideas.md`).
3. On every iteration, the agent edits code and calls the `experiment` MCP tool, which:
   - runs your benchmark and parses `METRIC <name>=<value>` lines,
   - runs `.auto/checks.sh` (if present) to verify correctness,
   - automatically decides **keep**, **discard**, **crash**, or **checks_failed**,
   - **commits** kept changes cleanly (excluding `.auto/`), or **archives** rejected changes under `refs/autoresearch/attempts/<run>` and reverts your working tree to the last kept commit,
   - computes **MAD statistical confidence**, timing breakdowns, secondary metric regressions, and Pareto frontier updates,
   - appends the result to `.auto/log.jsonl` and refreshes the live browser dashboard.
4. Antigravity's `Stop` hook keeps the loop moving across turns automatically until you press **`Esc`**, pause manually, or hit `max_iterations`.

---

## 2. Prerequisites

- **Google Antigravity CLI (`agy`)** installed and authenticated.
- **Node.js `>= 22.18`** on `PATH` (for hook scripts, status line, and headless runner; Antigravity also falls back to its bundled Node runtime for the MCP server).
- A **git repository** is recommended (the plugin still works in non-git folders, skipping commits/reverts).

---

## 3. Installation

### Install from a local directory

```bash
git clone <repo-url> ~/agy-autoresearch
agy plugin install ~/agy-autoresearch
```

No `npm install` or build step is required to use the plugin — all four runtime bundles in `scripts/*.mjs` are pre-built and self-contained.

### Verify installation

```bash
agy plugin validate --strict ~/agy-autoresearch
agy plugin list
```

Inside `agy`, run `/hooks` and `/mcp` to confirm:
- MCP server **`autoresearch_engine`** is connected with `experiment_set` and `experiment` eagerly loaded.
- Hook group **`autoresearch-loop`** is enabled (`PreToolUse`, `PreInvocation`, `PostInvocation`, `Stop`).
- Slash skills **`/autoresearch`**, **`/autoresearch-finalize`**, and **`/autoresearch-hooks`** are available.

---

## 4. Starting Your First Optimization Loop

Launch `agy` inside the project you want to optimize. For best results on long autonomous loops, use **Gemini 4 Neon** with auto-approval enabled for edits:

```bash
agy --model gemini-4-neon-xhigh --approval-mode auto
```

*(The plugin's `PreToolUse` hook automatically approves its own `experiment*` MCP tools unless you set `"autoApproveTools": false` in `.auto/config.json`. Using `--approval-mode auto` or `--approval-mode yolo` avoids prompts on file edits while you step away.)*

### Start a single-metric session

```text
/autoresearch optimize unit test runtime (lower is better), keep all tests passing
```

### Start a multi-objective Pareto session

```text
/autoresearch optimize API p95 latency (lower) and throughput ops/s (higher) using Pareto frontier selection
```

The agent will inspect your repo, create a dedicated git branch (e.g., `autoresearch/<goal>-<date>`), write `.auto/prompt.md`, `.auto/measure.sh`, and `.auto/checks.sh`, call `experiment_set`, run the baseline measurement, and begin iterating autonomously.

---

## 5. Controlling a Running Session

| Action | How |
| --- | --- |
| **Pause the loop immediately** | Press **`Esc`** in `agy` (triggers `USER_CANCELED` → loop transitions to `PAUSED`). |
| **Pause cleanly via chat** | Type `/autoresearch pause` (or ask the agent to call `experiment_status` with `action: "pause"`). |
| **Resume a paused session** | Type `/autoresearch resume` (or ask the agent to resume autoresearch). |
| **Check current metrics & runs** | Type `/autoresearch status`. |
| **Open live browser dashboard** | Type `/autoresearch export` — starts a local HTTP + SSE server on `http://127.0.0.1:<port>/` with real-time charts, Pareto view, and PNG share-card export. |
| **Clear run history** | Type `/autoresearch clear` — removes `.auto/log.jsonl` and pauses the loop while keeping `.auto/prompt.md`, `.auto/measure.sh`, and `.auto/ideas.md`. |
| **Prepare kept commits for PRs** | Type `/autoresearch-finalize` — groups kept experiments into clean, independent reviewable branches from your merge-base. |

> **Note on concurrent tabs**: Loop state in `.auto/agy-loop.json` is keyed by Antigravity `conversationId`. Opening a second `agy` conversation in the same repository will **not** accidentally trigger the autonomous loop.

---

## 6. Optional: Live Terminal Status Bar

`agy` supports a multi-line ANSI status line rendered above the input box. To show live autoresearch progress (phase, goal, keep/discard/crash counts, best metric, delta %, MAD confidence, context %, and recent runs), add this to `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "statusLine": {
    "command": "node ~/.gemini/config/plugins/autoresearch/scripts/statusline.mjs",
    "stack_with_default": true
  }
}
```

*(If you installed from a custom path or symlink, point `command` at that path's `scripts/statusline.mjs`.)*

When you are in a normal repository without `.auto/log.jsonl`, `statusline.mjs` prints nothing, so your default status bar stays completely clean.

---

## 7. Optional: Overnight Headless Runner (Lossless Context Resets)

In interactive `agy`, context compaction is handled by Antigravity's built-in compactor, after which our `PreInvocation` hook injects a deterministic recovery summary from `.auto/`.

For very long unattended or overnight runs where you want **true lossless deterministic context resets** (starting a fresh context window seeded directly from `.auto/` whenever input tokens cross a threshold or every N runs), use the bundled headless runner:

1. Initialize `.auto/prompt.md`, `.auto/measure.sh`, and `.auto/log.jsonl` first (e.g., via one quick interactive `/autoresearch` setup + baseline run, or by creating `.auto/` manually).
2. Run:

```bash
node ~/.gemini/config/plugins/autoresearch/scripts/headless-runner.mjs \
  --cwd /path/to/your/repo \
  --model gemini-4-neon-xhigh \
  --max-iterations 100 \
  --compact-every 20 \
  --compact-at-percent 70
```

### Headless runner flags

| Flag | Default | Description |
| --- | --- | --- |
| `--cwd <dir>` | current dir | Target workspace directory. |
| `--model <model>` | `gemini-4-neon-xhigh` | Antigravity model ID. |
| `--max-iterations <N>` | `0` (unlimited) | Stop after `N` experiments in the current segment. |
| `--compact-every <N>` | `20` | Start a fresh session seeded with `.auto/` summary every `N` experiments. |
| `--compact-at-percent <P>` | `70` | Start a fresh session when `usage.inputTokens` reaches `P%` of `--context-window`. |
| `--context-window <tokens>` | `1000000` | Model context window size used for percentage calculation. |
| `--agy-bin <path>` | `agy` | Path to the `agy` binary. |
| `--prompt <text>` | built-in | Custom initial prompt for turn 1. |

Press `Ctrl+C` (`SIGINT`) to stop cleanly after the current turn completes.

---

## 8. Configuration Reference (`.auto/config.json`)

Create an optional `.auto/config.json` in your repository root (or inside `workingDir`) to customize behavior:

```json
{
  "workingDir": ".",
  "maxIterations": 50,
  "minDeltaPercent": 1.0,
  "experimentTimeGoalSeconds": 300,
  "selectionStrategy": "geomean",
  "maxRegressionPercent": 5.0,
  "objectiveWeights": {
    "latency_ms": 2,
    "throughput": 1
  },
  "objectiveDirections": {
    "latency_ms": "lower",
    "throughput": "higher"
  },
  "autoApproveTools": true,
  "hooks": {
    "before": {
      "timeoutSeconds": 30,
      "onError": "warn"
    },
    "after": {
      "timeoutSeconds": 30,
      "onError": "warn"
    }
  }
}
```

### Key options

- **`workingDir`**: Subdirectory for monorepos. Benchmarks, git commits/reverts, and `.auto/log.jsonl` run inside `workingDir` while inheriting settings from the root `.auto/config.json`.
- **`maxIterations`**: Automatically pauses the loop after `N` runs in the current segment.
- **`minDeltaPercent`**: Minimum relative improvement required to keep a change (filters out benchmark noise).
- **`experimentTimeGoalSeconds`**: Target max seconds per experiment; slower runs emit timing coaching tips.
- **`selectionStrategy`**: `"geomean"` (weighted geometric mean across objectives) or `"pareto"` (full non-dominated Pareto frontier).
- **`maxRegressionPercent`**: Per-objective regression ceiling in `geomean` mode.
- **`autoApproveTools`**: Set to `false` if you want Antigravity to prompt before each `experiment*` MCP tool call.
- **`hooks.before` / `hooks.after`**: Configure timeouts and error policy (`"warn"` or `"abort"`).

---

## 9. Writing Benchmarks, Checks, Timing Markers, and Session Hooks

### Benchmark script (`.auto/measure.sh`)

Your benchmark command must exit `0` and emit one or more `METRIC` lines on stdout:

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "TIMING start build"
npm run build >/dev/null
echo "TIMING end build"

echo "TIMING start bench"
ms=$(node bench.mjs)
echo "TIMING end bench"

echo "METRIC latency_ms=${ms}"
echo "METRIC bundle_kb=$(du -k dist/app.js | cut -f1)"
```

- `METRIC <name>=<number>` lines feed primary and secondary metrics directly into `.auto/log.jsonl`.
- Optional `TIMING start <stage>` / `TIMING end <stage>` markers break down where time is spent and surface the longest pole in coaching tips.

### Correctness gate (`.auto/checks.sh`)

If `.auto/checks.sh` exists, `experiment` runs it automatically after every passing benchmark. Any non-zero exit marks the run `checks_failed` and reverts the code even if the benchmark metric improved.

### Session hooks (`.auto/hooks/before.sh` & `.auto/hooks/after.sh`)

Use `/autoresearch-hooks` to set up pre- and post-experiment shell hooks (e.g., anti-thrash alerts, idea rotation, desktop notifications, git tagging, learnings journal). Ready-to-adapt examples live in `skills/autoresearch-hooks/examples/`.

---

## 10. Git Safety, Attempt Recovery, and Pareto Branches

- **Session artifacts stay untracked**: `experiment_set` adds `.auto/` to `.git/info/exclude`, and commits explicitly exclude `.auto/` even if staged.
- **Recover any discarded attempt**: Every `discard`, `crash`, or `checks_failed` run saves the uncommitted code snapshot under `refs/autoresearch/attempts/<run>` before reverting `HEAD`. To inspect or restore run `#7`:
  ```bash
  git show refs/autoresearch/attempts/7
  git cherry-pick -n refs/autoresearch/attempts/7
  ```
- **Combine Pareto frontier specialists**: In `pareto` mode, non-dominated frontier points are tracked on `autoresearch/frontier/run-<N>` branches (and dominated branches are pruned automatically). Inspect differences between two specialists with:
  ```bash
  git diff autoresearch/frontier/run-4..autoresearch/frontier/run-9
  ```

---

## 11. Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| Loop stops after a high number of steps with `MAX_INVOCATIONS` or `MAX_FORCED_INVOCATIONS` | Antigravity enforces an internal turn/continuation budget per user turn. Type `continue` or `/autoresearch resume` to start a fresh turn budget, or use `scripts/headless-runner.mjs` for overnight runs. |
| `experiment` says session is not initialized | Run `experiment_set` first (or invoke `/autoresearch`). |
| `experiment` crashes with `missing required METRIC <name>=<value>` | Ensure `.auto/measure.sh` prints `METRIC <exact_metric_name>=<finite_number>` to stdout. Inspect `.auto/last-run.log`. |
| MCP tool timed out | Verify `mcp_config.json` has `"timeoutSeconds": -1` and restart the MCP server from `/mcp`. Pass a larger `timeout_seconds` to `experiment` if your benchmark exceeds 10 minutes. |
| Status bar doesn't appear | Verify `statusLine.command` in `~/.gemini/antigravity-cli/settings.json` points to the installed `scripts/statusline.mjs` and that `.auto/log.jsonl` has a config header. |
| Want interactive approvals for `experiment` calls | Set `"autoApproveTools": false` in `.auto/config.json`. |
