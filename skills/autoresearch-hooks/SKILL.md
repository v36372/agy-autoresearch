---
name: autoresearch-hooks
description: >-
  Author pre- and post-iteration shell hooks (.auto/hooks/before.sh and
  .auto/hooks/after.sh) for an autoresearch session to add external search,
  learnings journals, notifications, git tagging, anti-thrash, or idea rotation.
---

# Autoresearch Iteration Hooks

Optional executable shell scripts that run at autoresearch iteration boundaries (inside the MCP experiment engine, separate from Antigravity's `hooks.json`):

```text
.auto/hooks/
  before.sh    # fires before the next iteration (after experiment_set and after each logged experiment)
  after.sh     # fires immediately after each logged experiment
```

Both scripts are optional and must have the executable bit (`chmod +x`). Non-executable files are ignored. Entire `.auto/` survives git reverts.

## Contract

- **Stdin:** One JSON line (parse with `jq`).
- **Stdout:** Delivered back to the agent as a steer block (capped at 8 KB). Empty stdout = silent.
- **Timeout:** 30 seconds. Non-zero exit or timeout surfaces a warning note.
- **Logging:** Every hook invocation appends `{"type":"hook",...}` to `.auto/log.jsonl`.

### `before.sh` Stdin

```json
{
  "event": "before",
  "cwd": "/path/to/workdir",
  "next_run": 6,
  "last_run": {
    "run": 5,
    "status": "discard",
    "metric": 42.1,
    "description": "...",
    "asi": { "hypothesis": "..." }
  },
  "session": {
    "metric_name": "total_ms",
    "metric_unit": "ms",
    "direction": "lower",
    "baseline_metric": 40.7,
    "best_metric": 33.5,
    "run_count": 5,
    "goal": "optimize sort speed"
  }
}
```

### `after.sh` Stdin

```json
{
  "event": "after",
  "cwd": "/path/to/workdir",
  "run_entry": {
    "run": 6,
    "status": "keep",
    "metric": 31.2,
    "description": "...",
    "asi": { "hypothesis": "..." }
  },
  "session": {
    "metric_name": "total_ms",
    "metric_unit": "ms",
    "direction": "lower",
    "baseline_metric": 40.7,
    "best_metric": 31.2,
    "run_count": 6,
    "goal": "optimize sort speed"
  }
}
```

## Reference Examples

Browse `examples/README.md`, `examples/before/`, and `examples/after/` in this skill directory for ready-to-adapt scripts:
- **Before hooks:** `anti-thrash.sh`, `context-rotation.sh`, `external-search.sh`, `hypothesis-reflection.sh`, `idea-rotator.sh`, `qmd-search.sh`
- **After hooks:** `auto-tag-winners.sh`, `learnings-journal.sh`, `macos-notify.sh`

Copy an example into `.auto/hooks/before.sh` or `.auto/hooks/after.sh`, adapt it to the project, and run `chmod +x`.
