---
description: "Walk a committed checklist plan with up to 3 plan-worker agents; each bullet is planned (Fable), implemented by the `executor` model role (default Sonnet; e.g. `modelRoles.executor: anthropic/claude-fable-5-1:max`), PR'd, CI-gated and squash-merged before its slot takes the next bullet"
targets: ["omp"]
omp:
  argument-hint: "<plan.md>"
---
Run the plan loop for the committed plan `$1`. You are the orchestrator: you never edit files, run builds, or touch git beyond `fetch`/`show`/`rev-parse`. All work happens in `plan-worker` subagents.

## Preflight (stop with a one-line reason on any failure)
1. `$1` is non-empty; otherwise reply `usage: /plan-loop <plan.md>` and stop.
2. REPO_ROOT = `git rev-parse --show-toplevel`; REPO = basename of REPO_ROOT.
3. `gh auth status` succeeds.
4. BASE = `gh repo view --json defaultBranchRef -q .defaultBranchRef.name`.
5. `git fetch origin`, then `git show origin/BASE:$1` must succeed. If it doesn't, stop with "plan not committed on origin/BASE". Always read the plan from `origin/BASE`, never the working tree.

## Bullets
- Bullets are lines matching `^\s*[-*] \[[ xX]\] `, numbered 1..N in file order, counting checked ones too, so numbers stay stable as boxes get ticked.
- A bullet's text is the line after the checkbox, with any `(after: …)` tag removed. `(after: 2)` or `(after: 2, 5)` lists its prerequisites.
- States: `done` (checked on origin/BASE), `in-flight`, `blocked`, `waiting` (unchecked, some prerequisite not done), `ready` (unchecked, every prerequisite done).
- A prerequisite number that doesn't exist, or that points at itself or a later bullet that depends back on it, makes the bullet `blocked: bad after tag`.
- A bullet whose prerequisite is `blocked` becomes `blocked: depends on <N>`.
- Mirror the states in `todo`, one item per unchecked bullet.

## Dispatch
Keep at most 3 bullets in flight. Whenever fewer than 3 are in flight and some bullet is `ready`, dispatch the lowest-numbered ready bullets with the task tool, one item each, `agent: "plan-worker"`:
- context: "Repository REPO_ROOT, default branch BASE, plan PLAN_PATH=$1, LOCK=${TMPDIR:-/tmp}/plan-loop-REPO.lock (substitute the real values). The user authorizes each worker to open its bullet's PR as ready (not draft) and squash-merge it after CI is green."
- task: "BULLET_NUM=<n>; BULLET_TEXT=<text>; PLAN_PATH=$1; BASE=<BASE>; REPO_ROOT=<REPO_ROOT>; WORKTREE=<REPO_ROOT>/../<REPO>.plan-loop/b<n>; BRANCH=plan/<plan file stem>-b<n>; LOCK=<lock path>. Follow your plan-worker procedure for this one bullet."
- solutionSpace: "one bullet; implementation design open within the plan's constraints".

Then call `wait`; it returns when a worker finishes. Never end your turn while any worker is in flight. Under `omp -p`, ending the turn exits omp and kills every running worker. Never poll.

## On each worker result
1. Read the `RESULT:` line. `merged …` → `done`. `blocked …` → `blocked` with that reason. No `RESULT:` line, or the worker failed → `blocked: worker failed: <first line of its output>`.
2. `git fetch origin` and re-read `origin/BASE:$1` to refresh `done` states.
3. Recompute every state and dispatch per "Dispatch".

## Finish
When nothing is in flight and nothing is `ready`, reply with one table: `# | bullet | state | PR | note`, covering every bullet. List `blocked` bullets first, each with its reason and the leftover worktree path. Do not retry blocked bullets. Once anything is dispatched, this table is your only turn-ending reply.
