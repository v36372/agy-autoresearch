# `agy-autoresearch` — Core Idea & Implementation Choices

> Design record written before implementation to document the problem, architectural tradeoffs, Antigravity (`agy`) integration contracts, and parity boundaries with `pi-autoresearch`.

## 1. Core Idea

Port [`davebcn87/pi-autoresearch`](https://github.com/davebcn87/pi-autoresearch) (v2.4.0, inspired by `karpathy/autoresearch`) onto **Google Antigravity CLI (`agy`)** as a first-class Antigravity plugin so that **Gemini 4 Neon** (`--model gemini-4-neon-xhigh`, `high`, `medium`, or `Orchestrator (Neon)`) can run disciplined, autonomous optimization loops:

```text
edit code → measure → check correctness → decide keep/discard → clean git commit or revert → repeat
```

Unlike prompt-only autoresearch skills (where the model manually runs shell commands and can easily forget to revert, pollute git history with session logs, mis-evaluate noisy metrics, or drift across long runs), `agy-autoresearch` wraps the exact mechanical experiment engine in deterministic MCP tools and Antigravity lifecycle hooks.

## 2. Why an Antigravity Plugin (plus Optional Headless Runner)

Antigravity plugins (`plugin.json`) bundle five native primitives into a single installable directory (`agy plugin install <path-or-url>`):

| Antigravity Primitive | Role in `agy-autoresearch` |
| --- | --- |
| **MCP server** (`mcp_config.json`) | Exposes deterministic `experiment_set`, `experiment`, `experiment_status`, `experiment_export`, and `experiment_clear` tools over local `stdio`. |
| **Lifecycle hooks** (`hooks.json`) | Automates workspace `cwd` + `conversationId` injection (`PreToolUse`), optional tool auto-approval (`PreToolUse`), post-compaction state rehydration (`PreInvocation`), immediate stop on limits (`PostInvocation`), and autonomous loop continuation + `Esc = pause` semantics (`Stop`). |
| **Agent skills** (`skills/*/SKILL.md`) | Automatically converted to `/autoresearch`, `/autoresearch-finalize`, and `/autoresearch-hooks` slash commands in `agy` CLI and Antigravity App. |
| **Status line script** (`scripts/statusline.mjs`) | Optional multi-line ANSI widget for `~/.gemini/antigravity-cli/settings.json` (`stack_with_default: true`) that renders live progress, best metric, MAD confidence, and recent runs beneath the CLI prompt. |
| **Headless runner** (`scripts/headless-runner.mjs`) | Optional outer-loop CLI driving `agy --input-format stream-json --output-format stream-json` for unattended overnight runs with unlimited iterations and lossless deterministic context resets. |

### Why this matters for Gemini 4 Neon

- Runs on the user's authenticated `agy` Google AI Pro / Ultra / Enterprise quota (whereas `google-antigravity` Python SDK requires a billed `GEMINI_API_KEY` or Vertex AI project).
- Works with both standalone **Gemini 4 Neon** (512K context window, `low`/`medium`/`high`/`xhigh`) and **Orchestrator (Neon)** (Neon planning + Hydrogen execution).
- Works across `agy` CLI, Antigravity App, and IDE extensions using a single plugin package.

## 3. Key Implementation Choices

### 3.1 Language, Runtime, and Zero-Install Packaging

- **TypeScript (`strict: true`) targeting Node.js `>= 22.18` / `24+`**, linted with [`@cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config) (`oxlint` + `tsrs`).
- **Self-contained ESM bundles via `esbuild`**: `npm run build` compiles `src/` into standalone executable `.mjs` scripts under `scripts/` (`mcp-server.mjs`, `hook-runner.mjs`, `statusline.mjs`, `headless-runner.mjs`, `chmod 0755`).
- **Rationale**:
  1. Direct reuse of `pi-autoresearch`'s 11 Pi-independent core modules (Pareto dominance, weighted geomean knee, MAD confidence, timing spans, attempt refs, coaching tips, JSONL reconstruction, compaction summary, `.auto/hooks/`).
  2. Antigravity's plugin guide explicitly recommends `"command": "node"` for cross-platform local `stdio` MCP servers and hooks.
  3. Bundled `.mjs` outputs mean `agy plugin install` needs zero `npm install` step on the user's machine and keeps hook startup fast (~30–40ms).

### 3.2 Shared `.auto/` Disk Format (100% Compatible with `pi-autoresearch`)

All per-repository session artifacts live under `<workdir>/.auto/`, which is automatically excluded via `.git/info/exclude` (including git worktree `commondir` support) so code branches stay 100% pure code commits:

- `.auto/prompt.md` — living playbook (objective, metrics, files in scope, off-limits, constraints, what's been tried).
- `.auto/measure.sh` — benchmark script emitting `METRIC name=value` and optional `TIMING start/end <stage>` lines.
- `.auto/checks.sh` — optional correctness backpressure (tests, typecheck, lint); failures log as `checks_failed` and revert cleanly.
- `.auto/log.jsonl` — append-only source of truth for config snapshots, experiment runs, ignore/unignore audit events, and session hook logs.
- `.auto/ideas.md` — optional deferred hypotheses and dead ends.
- `.auto/config.json` — optional limits (`maxIterations`, `experimentTimeGoalSeconds`, `workingDir`, `compactEvery`, `compactAtPercent`, `compactAtTokens`, `selectionStrategy`, `objectiveWeights`, `objectiveDirections`, `maxRegressionPercent`, `autoApproveTools`).
- `.auto/hooks/{before,after}.sh` — optional user iteration hooks receiving JSON on stdin; stdout is returned as steer context.
- `.auto/agy-loop.json` — `agy`-specific loop state file keyed by `conversationId` (phase `on`/`paused`/`off`, `resumes`, `loggedSinceLastContinue`, `sinceCompaction`, `lastNumSteps`, `pendingTerminate`, `pauseReason`). Written atomically (write-temp + rename) to prevent partial reads between the MCP server, hooks, and status line.

Legacy flat `autoresearch.*` files remain readable when no `.auto/` layout exists yet.

### 3.3 MCP Server Design (`mcp_config.json` → `scripts/mcp-server.mjs`)

- **Plugin name**: `autoresearch` (kebab-case per `https://antigravity.google/schemas/v1/plugin.json`, no banned brand prefixes).
- **Server key**: `engine` → Antigravity namespaces this at runtime as `autoresearch_engine`.
- **Eager vs. Lazy tool loading**:
  - `experiment_set` and `experiment` are configured with `"eager": true` so Neon invokes them directly in one turn (`mcp_autoresearch_engine_experiment`) without lazy-schema file reads.
  - `experiment_status`, `experiment_export`, and `experiment_clear` stay lazy-loaded to minimize per-turn system-prompt token footprint.
- **Timeouts**: `"timeoutSeconds": -1` disables Antigravity's default 180s MCP tool timeout because `experiment` enforces its own per-call `timeout_seconds` (default 600s) and `checks_timeout_seconds` (default 300s) with process-group `killTree`.
- **Workspace resolution**: Every tool accepts an optional `cwd` and `conversation_id` argument. In `agy`, `PreToolUse` automatically injects both from the hook event's `cwd` / `workspacePaths[0]` / `conversationId`. If invoked standalone without hooks, tools fall back to an explicit `cwd` argument or `process.cwd()`.
- **`.auto/hooks/{before,after}.sh` delivery**: Returned directly inside the `experiment` / `experiment_set` tool text output (delimited clearly as a steer block) rather than piling extra `injectSteps` into conversation history.
- **Browser live dashboard**: `experiment_export` starts a local `127.0.0.1` HTTP server (ephemeral port) serving `assets/template.html` with `/autoresearch.jsonl`, `/view.json`, and `/events` (SSE live reload whenever `experiment` / `experiment_set` / `experiment_clear` updates the log).

### 3.4 Antigravity Lifecycle Hooks (`hooks.json` → `scripts/hook-runner.mjs`)

All hooks invoke a single bundled entrypoint `node ./scripts/hook-runner.mjs`, dispatching on stdin `hookEventName` and always failing open (exiting `0` with `{}` on unexpected errors so a hook never breaks unrelated user sessions):

1. **`PreToolUse`** (matcher: `call_mcp_tool|mcp_.*`):
   - Recognizes both eager plugin tools (`mcp_autoresearch_engine_<tool>` / `mcp_engine_<tool>`) and lazy `call_mcp_tool` invocations targeting `autoresearch_engine` / `engine`.
   - Injects `cwd` and `conversation_id` via `overwrite`:
     - Eager tool: `{ "cwd": resolvedCwd, "conversation_id": conversationId }` (shallow merge into top-level args).
     - Lazy `call_mcp_tool`: `{ "Arguments": { ...(existingArgs), "cwd": resolvedCwd, "conversation_id": conversationId } }` (preserving all existing nested arguments).
   - Returns `"decision": "auto_approve"` unless `.auto/config.json` sets `"autoApproveTools": false` (then `"allow"`).
2. **`PreInvocation`**:
   - Active only when `.auto/agy-loop.json` has `phase === "on"` for the current `conversationId`.
   - Tracks `initialNumSteps` and optional compaction checkpoint markers in `transcriptPath`. When a drop in step count or a new compaction event is detected, injects **once** a lossless deterministic `systemMessage` built via `buildAutoresearchCompactionSummary()` (`.auto/prompt.md`, `.auto/ideas.md`, milestones, last 50 runs). Never repeats on normal turns, avoiding context bloat.
3. **`PostInvocation`**:
   - If `experiment` just hit `maxIterations` or the failure streak limit (`pendingTerminate === true`), clears the flag and returns `{ "terminationBehavior": "terminate" }` to halt the turn immediately.
4. **`Stop`**:
   - Active only when `.auto/agy-loop.json` has `phase === "on"` for the current `conversationId`.
   - Implements the `pi-autoresearch` loop safety invariants:
     - `terminationReason === "USER_CANCELED"` → persists `phase = "paused"` (`Esc = pause`), returns `{}`.
     - `terminationReason === "ERROR"` → persists `phase = "paused"` (never restarts exhausted retry budgets), returns `{}`.
     - `terminationReason` in `["MAX_INVOCATIONS", "MAX_FORCED_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED"]` → persists `phase = "paused"` with `pauseReason = terminationReason`, returns `{}`.
     - `fullyIdle === false` → returns `{}` so running background tasks or subagents settle cleanly.
     - Chat-only guard: if neither `loggedSinceLastContinue` nor `initializedJustNow` is set, returns `{}` so normal Q&A does not spin.
     - Safety caps: `resumes >= 200` or `failureStreak > 20` or `maxIterations` reached → transitions to `paused`, returns `{}`.
     - Otherwise increments `resumes`, resets `loggedSinceLastContinue = false`, persists state, and returns `{ "decision": "continue", "reason": "<compact state summary + next-iteration instruction>" }`.

### 3.5 Skills (`skills/`)

- `skills/autoresearch/SKILL.md` → `/autoresearch` (setup, resume, pause, export, clear, multi-objective Pareto guidance, loop discipline).
- `skills/autoresearch-finalize/SKILL.md` + `scripts/finalize.sh` → `/autoresearch-finalize` (group kept commits into non-overlapping reviewable branches from merge-base).
- `skills/autoresearch-hooks/SKILL.md` + `examples/{before,after}/*.sh` → `/autoresearch-hooks` (authoring `.auto/hooks/{before,after}.sh`).

Each `SKILL.md` respects Antigravity's size budgets (`name` matches parent folder, `description` <= 1,024 chars, body well under 24 KB).

### 3.6 Optional Headless Overnight Runner (`scripts/headless-runner.mjs`)

For 100+ iteration unattended runs with Gemini 4 Neon, the headless runner spawns `agy --input-format stream-json --output-format stream-json` directly:

- Reuses the exact same installed plugin, MCP tools, and `.auto/` directory.
- Tracks cumulative token usage from `step_update` / `result` NDJSON events.
- When `sinceCompaction >= compactEvery` or context usage reaches `compactAtPercent` (default 70% of 512K for Neon, or `compactAtTokens`), cleanly closes the current `agy` process and starts a fresh `agy` conversation seeded with `buildAutoresearchCompactionSummary()`.
- Completely eliminates single-turn `MAX_FORCED_INVOCATIONS` caps and gives 100% lossless deterministic resets.

## 4. Known Parity Differences vs. `pi-autoresearch`

| Area | `pi-autoresearch` | `agy-autoresearch` |
| --- | --- | --- |
| Experiment engine, git commits/reverts, attempt refs, Pareto/geomean, MAD confidence, `TIMING`, `checks.sh`, `.auto/hooks/` | Full | **1:1 parity** |
| Pre-compaction hook (`session_before_compact`) | Replaces LLM compaction deterministically | Interactive mode uses `agy`'s built-in LLM compaction + `PreInvocation` post-compaction `.auto/` rehydration; **headless runner achieves full lossless deterministic resets** |
| Single-turn forced continuations | Up to 200 resumes natively | Interactive `Stop` hook subject to `agy`'s `MAX_INVOCATIONS` / `MAX_FORCED_INVOCATIONS` cap; **headless runner has no cap** |
| Slash command execution | Instant local TS callbacks (0 tokens) | Plugin `/skills` are prompt-level turns; `Esc` still pauses instantly via `Stop` hook (`USER_CANCELED`) |
| TUI widgets & overlays | Inline editor widget + fullscreen TUI overlay + `/autoresearch config` modal | Multi-line ANSI `statusLine` script (`settings.json`) + live local HTTP/SSE browser dashboard (`template.html`) |
| History storage & branching | Pi session tree (`/tree`, `/fork`) + `.auto/log.jsonl` mirror | `.auto/log.jsonl` on disk is the primary source of truth |
| Remote Agents (cloud) | N/A | Local `stdio` MCP plugins run on local `agy` CLI, App, and IDE extensions (not cloud Remote Agents) |
