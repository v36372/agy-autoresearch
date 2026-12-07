# Autoresearch for Google Antigravity CLI (`agy`)

Autonomous optimization experiment loops for Google Antigravity CLI (`agy`), ported from [`pi-autoresearch`](https://github.com/davebcn87/pi-autoresearch) and tuned for **Gemini 4 Neon** (`Orchestrator (Neon)` / `gemini-4-neon-xhigh`).

Give `agy` a metric to optimize and a benchmark command — it iteratively edits code, runs benchmarks and correctness checks, auto-commits improvements, reverts and archives failed attempts, tracks MAD statistical confidence and Pareto frontiers, and keeps iterating until you press `Esc` or hit an iteration limit.

## Features

- **5 MCP tools (`engine`)**: `experiment_set`, `experiment` (both eager-loaded & foreground-locked), `experiment_status`, `experiment_export`, and `experiment_clear` — with `timeoutSeconds: -1` so long benchmarks never trip Antigravity's 3-minute default MCP timeout.
- **Native Antigravity lifecycle hooks (`hooks.json`)**:
  - `PreToolUse`: injects `cwd` & `conversation_id` and auto-approves the plugin's own experiment tools.
  - `Stop`: drives the autonomous experiment loop across turns (`Esc` pauses cleanly, chat-only replies never trap, concurrent conversations stay isolated).
  - `PreInvocation`: detects Antigravity context compaction and injects a lossless deterministic summary from `.auto/`.
- **Clean git history**: kept experiments auto-commit only code (`.auto/` is excluded via `.git/info/exclude`), and rejected experiments revert cleanly after archiving under `refs/autoresearch/attempts/<run>` (`git cherry-pick -n <sha>` recovers any discarded attempt).
- **Single- and multi-objective optimization**: supports primary metric + secondary metrics, weighted geometric mean (`geomean`) with regression floors, and full **Pareto frontier** tracking with `autoresearch/frontier/run-<N>` specialist branches.
- **3 bundled slash skills**: `/autoresearch`, `/autoresearch-finalize`, and `/autoresearch-hooks`.
- **Live browser dashboard + optional terminal status bar + overnight headless runner** (`scripts/statusline.mjs` & `scripts/headless-runner.mjs`).

## Quick Install

```bash
# Install directly from a local checkout
agy plugin install /path/to/agy-autoresearch

# Validate plugin structure (optional)
agy plugin validate --strict /path/to/agy-autoresearch
```

Then start an interactive session in any git repository:

```bash
agy --model gemini-4-neon-xhigh --approval-mode auto
```

And invoke:

```text
/autoresearch speed up unit test runtime while keeping all tests passing
```

## Documentation

- **Human usage guide**: [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md) — installation, `/autoresearch` walkthroughs, status bar setup, overnight headless mode, `.auto/config.json`, hooks, and troubleshooting.
- **Agent maintenance guide**: [`docs/AGENT_MAINTENANCE.md`](docs/AGENT_MAINTENANCE.md) — architecture map, Antigravity schema invariants, `@cloudflare/oxlint-config` rules, build/test pipeline, and extension playbooks.
- **Design & architecture choices**: [`docs/DESIGN.md`](docs/DESIGN.md) — core design rationale and `agy` vs `pi` parity boundaries.

## License

MIT — see [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
