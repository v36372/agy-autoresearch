# Agent Maintenance Guide: `agy-autoresearch`

This document is for coding agents maintaining, debugging, extending, or upgrading the `agy-autoresearch` plugin for Google Antigravity CLI (`agy`).

Read `docs/DESIGN.md` for architectural rationale and `pi-autoresearch` parity boundaries.

---

## 1. Repository Layout & Module Ownership

```text
agy-autoresearch/
├── plugin.json                        # Antigravity v1 plugin manifest (additionalProperties: false)
├── mcp_config.json                    # Bundled stdio MCP server ("engine" -> autoresearch_engine)
├── hooks.json                         # Named hook group ("autoresearch-loop") -> ./scripts/hook-runner.mjs
├── assets/
│   ├── logo.svg                       # 1:1 square plugin icon (light + dark legible)
│   ├── logo.webp                      # Share card icon embedded into template.html
│   └── template.html                  # Live HTTP + SSE browser dashboard UI
├── skills/
│   ├── autoresearch/SKILL.md          # /autoresearch setup & loop guide
│   ├── autoresearch-finalize/         # /autoresearch-finalize + scripts/finalize.sh (0755)
│   └── autoresearch-hooks/            # /autoresearch-hooks + non-executable reference examples/
├── src/
│   ├── mcp-server.ts                  # Entrypoint -> scripts/mcp-server.mjs
│   ├── hook-runner.ts                 # Entrypoint -> scripts/hook-runner.mjs
│   ├── statusline.ts                  # Entrypoint -> scripts/statusline.mjs
│   ├── headless-runner.ts             # Entrypoint -> scripts/headless-runner.mjs
│   └── core/
│       ├── json.ts                    # Typed JsonValue/JsonObject/NumberMap + runtime guards
│       ├── paths.ts                   # .auto/ + legacy flat layout path resolution
│       ├── config.ts                  # .auto/config.json loader + workingDir merging
│       ├── timing.ts                  # TIMING start/end parser + exclusive phase summary
│       ├── pareto.ts                  # Pareto frontier, dominance, crossover, weighted geomean
│       ├── jsonl.ts                   # .auto/log.jsonl parser & state reconstructor
│       ├── metrics.ts                 # METRIC line parser, MAD confidence, formatting
│       ├── projection.ts              # ViewModel & ObjectivesView reducer for dashboard /view.json
│       ├── tips.ts                    # Situational throttled post-run coaching tips
│       ├── compaction.ts              # Deterministic lossless .auto/ compaction summary builder
│       ├── attempts.ts                # Git commit/revert, refs/autoresearch/attempts/<N>, frontier branches
│       ├── hooks.ts                   # .auto/hooks/{before,after}.sh runner with process-group kill & EPIPE guard
│       ├── loop-state.ts              # Atomic .auto/agy-loop.json persistence keyed by conversationId
│       ├── dashboard.ts               # Local 127.0.0.1 HTTP + SSE server for live dashboard
│       ├── engine.ts                  # Core implementation of all 5 MCP tools
│       ├── hook-handlers.ts           # Pure handlers for PreToolUse, PreInvocation, PostInvocation, Stop
│       └── statusline-format.ts       # Multi-line ANSI status widget renderer
├── tools/
│   ├── build.mjs                      # esbuild bundler for scripts/*.mjs (chmod 0755)
│   └── validate-plugin.mjs            # Offline validator enforcing Antigravity v1 plugin contracts
├── scripts/                           # GENERATED self-contained ESM executables (0755) — commit after build!
│   ├── mcp-server.mjs
│   ├── hook-runner.mjs
│   ├── statusline.mjs
│   └── headless-runner.mjs
├── tests/
│   ├── core.test.ts                   # Pure module unit tests
│   ├── engine-and-git.test.ts         # Real git repos, commits/reverts, hooks, Pareto, timeouts, workingDir
│   ├── hooks-and-statusline.test.ts   # Subprocess tests against bundled scripts/hook-runner.mjs & statusline.mjs
│   └── mcp-and-headless.test.ts       # Real MCP stdio + HTTP/SSE + mock agy stream-json headless tests
├── oxlint.config.ts                   # @cloudflare/oxlint-config strict linting config
├── tsconfig.json                      # Strict TS (NodeNext, noEmit)
└── package.json
```

> **Do NOT place an `AGENTS.md` file at the repository root or under `rules/`.**
> - A root `AGENTS.md` triggers multi-tool warnings in `agy plugin validate --strict`.
> - A `rules/AGENTS.md` is injected into every end-user Antigravity conversation as an always-on rule.
> Keep maintainer guidance in `docs/AGENT_MAINTENANCE.md`.

---

## 2. Standard Verification Command

Always run the full check pipeline before committing:

```bash
npm run check
```

This runs five gates in order:
1. `npm run lint` — `oxlint .` with `@cloudflare/oxlint-config` (232 rules; **must pass with 0 warnings and 0 errors**).
2. `npm run typecheck` — `tsc --noEmit` with `strict: true`.
3. `npm run build` — bundles all four `src/*.ts` entrypoints into executable `scripts/*.mjs` (`0755`).
4. `npm run validate` — runs `tools/validate-plugin.mjs` against Antigravity plugin schema & file-permission rules.
5. `npm test` — runs all unit and subprocess E2E tests via `node --test tests/*.test.ts`.

Also syntax-check any modified shell scripts:

```bash
find skills -name '*.sh' -exec bash -n {} +
```

If `agy` is available in your environment, also run:

```bash
agy plugin validate --strict .
```

---

## 3. Hard Invariants (Do Not Break)

### 3.1 Antigravity Plugin Schema Invariants

1. **`plugin.json` uses `"additionalProperties": false`** in `https://antigravity.google/schemas/v1/plugin.json`. Only use fields present in the official schema (`$schema`, `name`, `displayName`, `description`, `version`, `disabled`, `logo`, `suggestedPrompts` (max 3), `skills`, `author`, `homepage`, `repository`, `license`, `keywords`, `extensions`).
2. **`mcp_config.json` path variables**:
   - Use `${PLUGIN_ROOT}` in `args` and keep `"command": "node"` so Antigravity can fall back to its bundled Node runtime.
   - **Never** add `PLUGIN_ROOT` or `PLUGIN_DATA` inside `"env"` — Antigravity injects them automatically and warns/rejects duplicates.
   - Keep `"timeoutSeconds": -1` and `"background": "off"` on `experiment_set` and `experiment` so long benchmarks never time out at 180s or run asynchronously while the agent edits files.
3. **`hooks.json` structure**:
   - Top-level keys are **named hook groups** (currently `"autoresearch-loop"`), NOT a `"hooks"` wrapper.
   - `PreToolUse` and `PostToolUse` take matcher-wrapped objects: `[{ "matcher": "...", "hooks": [{ "type": "command", ... }] }]`.
   - `SessionStart`, `PreInvocation`, `PostInvocation`, and `Stop` take **flat handler arrays** (no `"matcher"`).
   - Commands execute with `cwd = <plugin-root>` and MUST use relative paths (`node ./scripts/hook-runner.mjs`), NOT `${PLUGIN_ROOT}`.
   - Hook scripts MUST always exit `0` and emit a valid JSON object to `stdout` (Antigravity fails open and logs errors on non-zero exit).
4. **`PreInvocation` `injectSteps` schema**:
   - `systemMessage` is a **nested object**, NOT a plain string:
     ```json
     {
       "injectSteps": [
         {
           "systemMessage": {
             "systemMessage": "<markdown>",
             "metadata": { "source": "autoresearch-compaction" }
           }
         }
       ]
     }
     ```
   - Never inject on every invocation; `handlePreInvocation` records baseline `lastInitialNumSteps` and `lastCompactionCount` on its first observation and injects **once** only when `initialNumSteps` drops or a new checkpoint marker appears in `transcriptPath`.
5. **Skill constraints**:
   - Each `skills/<dir>/SKILL.md` frontmatter `name` must match `<dir>` exactly, `description` must be 1–1024 chars, and file size must stay `<= 24 KiB`.
   - Operational helper scripts under `skills/<dir>/scripts/` must be `0755`; reference templates under `skills/autoresearch-hooks/examples/` are intentionally non-executable.

### 3.2 Bundled Distribution Invariant

Installed plugins run directly from `<plugin-root>/scripts/*.mjs` with **no `node_modules`**. Whenever you edit anything under `src/`, you **must** run `npm run build` and commit the updated `scripts/*.mjs` files. Never add runtime dependencies that cannot be cleanly bundled by `esbuild` into ESM for Node >= 22.

### 3.3 Git & `.auto/` Safety Invariants

- `.auto/` session files (`log.jsonl`, `prompt.md`, `measure.sh`, `checks.sh`, `ideas.md`, `config.json`, `agy-loop.json`, `last-run.log`, `last-checks.log`, `hooks/`) are **never** committed with experiment code and **never** deleted on revert.
- `commitKeptCode` (`src/core/attempts.ts`) explicitly unstages `.auto/` before staging code via `SESSION_FILE_EXCLUDES`, protecting against accidentally staged session files.
- `restoreLastKeptCode` saves uncommitted code to `refs/autoresearch/attempts/<run>` using `git write-tree` + `git commit-tree` + `git update-ref` before resetting/cleaning, and gracefully handles unborn git repos (zero commits yet) and non-git directories.
- All benchmark, checks, and session hook child processes spawn with `detached: true` and are terminated by negative-PID process group kill (`process.kill(-pid, 'SIGTERM')` → `SIGKILL`) on timeout so child process trees never leak.
- Session hooks (`src/core/hooks.ts`) attach a no-op `child.stdin.on('error', ...)` listener to prevent unhandled `EPIPE` crashes when a hook exits before reading stdin.

### 3.4 Loop & Conversation Isolation Invariants

- `.auto/agy-loop.json` is written atomically via temp file + `renameSync` because `mcp-server.mjs`, `hook-runner.mjs`, and `statusline.mjs` run in separate processes.
- `hook-handlers.ts` and `engine.ts` MUST use `getExactConversationState(workDir, conversationId)` — **never** fall back to another conversation's state, or a second `agy` tab in the same repo would hijack or be hijacked by an active loop.
- `statusline-format.ts` uses `getDisplayConversationState` (read-only fallback to `lastActiveConversationId`) so the status bar works even if a statusLine payload omits `conversation_id`.
- `handleStop` checks `process.env.AUTORESEARCH_HEADLESS === '1'` first and yields `{}` so `scripts/headless-runner.mjs` retains control between turns for token-budgeted lossless context resets.
- `handlePreToolUse` supports both eager (`mcp_<server>_<tool>`) and lazy (`call_mcp_tool` with object or stringified `Arguments`) invocations, preserving existing `Arguments` keys when injecting `cwd` and `conversation_id`.
- `readEffectiveConfig(baseCwd)` merges root `.auto/config.json` with `<workingDir>/.auto/config.json` so monorepo configs work consistently across `engine.ts` and `hook-handlers.ts`.

### 3.5 `@cloudflare/oxlint-config` Coding Conventions

This repo enforces `@cloudflare/oxlint-config` strictly. Follow these rules in `src/`, `tools/`, and `tests/`:

- Use `Array<T>` and `ReadonlyArray<T>` (not `T[]` or `readonly T[]`).
- Use named or default imports (no `import * as ...`).
- Use `'utf8'` (not `'utf-8'`).
- Name catch parameters `error` (not `err` or `e`).
- Never use `Record<string, unknown>` or unsafe `as` casts from `any`; use `JsonObject`, `JsonValue`, `NumberMap`, and `isJsonObject` / `parseJsonObject` from `src/core/json.ts`.
- Never write conditional empty object spreads (`...(cond ? { a } : {})`); mutate optional fields explicitly.
- Avoid `.filter(...).map(...)` chains; use a single `for` loop.
- Use `String.raw` when strings contain escaped backslashes.
- Use `stripVTControlCharacters` from `node:util` instead of control-character regexes.
- In `tests/*.test.ts`, `await describe(...)` and `await it(...)` to satisfy `no-floating-promises`.
- Never write to `stdout` in `src/mcp-server.ts` (stdout is reserved exclusively for MCP JSON-RPC frames); log fatal errors to `process.stderr`.

---

## 4. Maintenance Playbooks

### Adding or Modifying an MCP Tool

1. Implement the logic in `src/core/engine.ts` (keep it pure/testable without MCP SDK coupling).
2. Register the Zod input schema and handler in `src/mcp-server.ts`.
3. Update `mcp_config.json` if the tool should be `eager: true` or `background: "off"`.
4. Add the tool name to `AUTORESEARCH_TOOLS` and `EAGER_TOOL_RE` in `src/core/hook-handlers.ts` so `PreToolUse` injects `cwd` & `conversation_id` and auto-approves it.
5. Document the tool in `skills/autoresearch/SKILL.md` and `docs/USER_GUIDE.md`.
6. Add E2E coverage in `tests/mcp-and-headless.test.ts` and `tests/hooks-and-statusline.test.ts`.
7. Run `npm run check`.

### Adapting to Antigravity CLI Hook or Schema Changes

1. Re-fetch the current Antigravity docs (`https://antigravity.google/docs/hooks`, `https://antigravity.google/docs/build-plugins`, `https://antigravity.google/schemas/v1/plugin.json`).
2. Update `tools/validate-plugin.mjs` first so validation reflects the new contract.
3. Update `plugin.json`, `mcp_config.json`, `hooks.json`, and `src/core/hook-handlers.ts`.
4. Update subprocess payload tests in `tests/hooks-and-statusline.test.ts` and run `npm run check`.

### Modifying the Live Browser Dashboard

- `assets/template.html` expects:
  - placeholders `__AUTORESEARCH_TITLE__` and `__AUTORESEARCH_LOGO__` replaced on `GET /`,
  - raw JSONL at `GET /autoresearch.jsonl`,
  - `{ ...AutoresearchView, objectives: ObjectivesView | null }` at `GET /view.json`,
  - SSE event `event: jsonl-updated\ndata: {}\n\n` at `GET /events`.
- Always test dashboard changes via the live HTTP + SSE assertions in `tests/mcp-and-headless.test.ts`.

### Syncing Upstream `pi-autoresearch` Changes

Core modules in `src/core/` (`attempts`, `compaction`, `hooks`, `jsonl`, `pareto`, `paths`, `projection`, `timing`, `tips`) and `assets/template.html` / `skills/` derive from `davebcn87/pi-autoresearch` (MIT — attributed in `THIRD_PARTY_NOTICES.md`). When porting upstream changes:
- Preserve our bug fixes:
  - `minDeltaPercent` preservation in `src/core/jsonl.ts:objectivesFrom`,
  - `child.stdin.on('error', () => {})` EPIPE guard + process-group timeout kill in `src/core/hooks.ts`,
  - unborn-HEAD handling + `.auto/` unstaging guard in `src/core/attempts.ts`,
  - `metric === 0` support for kept runs in `src/core/projection.ts`.
- Keep all Pi-specific references (`log_experiment`, `init_experiment`, `run_experiment`, `Ctrl+X`, `pi.sendMessage`) out of `skills/` and user-facing strings.

### Cutting a Release

1. Bump `version` in both `plugin.json` and `package.json`.
2. Update `version` in `src/mcp-server.ts` (`new McpServer({ name: 'autoresearch-engine', version: '...' })`).
3. Run `npm run check` (rebuilds `scripts/*.mjs` and verifies lint, types, schema, and all tests).
4. Verify `git status` shows updated `scripts/*.mjs` cleanly committed alongside `src/`.
5. If `agy` is installed locally, run `agy plugin validate --strict .` and smoke-test `agy plugin install .`.
