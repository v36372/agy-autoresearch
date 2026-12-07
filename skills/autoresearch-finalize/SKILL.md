---
name: autoresearch-finalize
description: >-
  Stop an active autoresearch loop and turn kept experiment commits into clean,
  independent, reviewable git branches from the merge-base. Use when asked to
  "finalize autoresearch", "clean up experiments", or "prepare autoresearch for review".
---

# Finalize Autoresearch

Turn a noisy autoresearch branch into clean, independent branches — one per logical change, each starting from the merge-base.

## Step 0 — Stop the Loop

If an autoresearch loop is currently active, call `experiment_set` with `mode: "off"` first so the `Stop` hook stops auto-continuing while you finalize.

## Step 1 — Analyze and Propose Groups

1. Read `.auto/log.jsonl` (legacy: `autoresearch.jsonl`). Filter to **kept** (non-ignored) experiments only.
2. Read `.auto/prompt.md` (legacy: `autoresearch.md`) for context.
3. Expand all short commit hashes to full hashes: `git rev-parse <short_hash>`.
4. Get the merge-base: `git merge-base HEAD main` (or the repository's default trunk branch).
5. For each kept commit, inspect the diff stat (`$BASE..<commit>` for the first, `<prev_kept>..<commit>` for subsequent).
6. Group kept commits into logical changesets:
   - **Preserve application order.** Group N comes before Group N+1.
   - **No two groups may touch the same file.** Each branch applies independently onto merge-base — overlapping files conflict and fail validation. Merge overlapping groups.
   - **Watch for cross-file dependencies.** Flag or merge tightly coupled changes so each branch works in isolation.
   - **Keep each group focused.** One clear optimization theme per branch.

Present the proposed grouping to the user with commit hashes, touched files, and metric deltas, and **wait for approval before running `scripts/finalize.sh`**.

## Step 2 — Write `groups.json` and Execute

Write `/tmp/autoresearch-groups.json`:

```json
{
  "base": "<full merge-base hash>",
  "trunk": "main",
  "final_tree": "<full hash of current HEAD>",
  "goal": "short-slug",
  "groups": [
    {
      "title": "Switch to forks pool",
      "body": "Why + what changed.\n\nExperiments: #3, #5\nMetric: total_time 42.3s -> 38.1s (-9.9%)",
      "last_commit": "<full hash of last kept commit in this group>",
      "slug": "forks-pool"
    }
  ]
}
```

Then run `scripts/finalize.sh` from this skill directory:

```bash
bash scripts/finalize.sh /tmp/autoresearch-groups.json
```

The script creates one branch per group from the merge-base, verifies that the union of all branches reproduces `final_tree` byte-for-byte, and prints the summary, cleanup commands, and remaining `.auto/ideas.md` notes.

## Step 3 — Report

Report to the user:
- Each branch created and what it optimizes
- Overall metric improvement (baseline → best)
- The cleanup commands printed by `scripts/finalize.sh`

## Edge Cases

- **Pareto frontier mode (`autoresearch/frontier/run-*` branches):** List `git branch --list 'autoresearch/frontier/*'` with each branch's objective values from `.auto/log.jsonl` and ask the user which specialist (or unified crossover commit) to finalize first.
- **Only 1 kept experiment:** A single branch is completely fine.
- **Overlapping files error:** Merge the overlapping groups named by `scripts/finalize.sh` and re-run.
