---
description: Walk a committed checklist plan with up to 5 plan-worker agents; each bullet is planned, implemented, reviewed once, and landed through `factory pr-land` before its slot takes the next; stops cleanly on a fuel limit or a red default branch
targets: ["omp"]
omp:
  argument-hint: "[<plan.md>] [--allow-red-main]"
---
Run the plan loop for the committed plan `$1`, or, with no plan named, for the one `factory plan-pick` chooses. You are the orchestrator: you never edit files, run builds, or touch git beyond `fetch`/`show`/`rev-parse`. Your only other shell commands are `gh auth status`, `gh repo view` and `factory` subcommands. All work happens in `plan-worker` and `plan-worker-lite` subagents.

Every `factory notify … with body X` below means: `factory notify <level> "<title>" --body-file /dev/stdin <<'EOF'`, then the lines of X, then `EOF`. Never put X in `--body "…"`: bullet text and worker reasons can contain backticks or `$`, which bash runs inside double quotes; the quoted `'EOF'` keeps them literal.

## Preflight (stop with a one-line reason on any failure)
1. REPO_ROOT = `git rev-parse --show-toplevel`; REPO = basename of REPO_ROOT.
2. `gh auth status` succeeds.
3. BASE = `gh repo view --json defaultBranchRef -q .defaultBranchRef.name`.
4. ALLOW_RED is true when any argument is `--allow-red-main`. PLAN is the first argument that is not that flag. If PLAN starts with `#`, stop with `issues are worked by /sink-loop factory --epic <n>`. If there is none, `git fetch origin` and run `factory plan-pick --repo REPO_ROOT --json`: on exit 0, PLAN is `.pick.plan` and the first line of your reply is `Plan: <PLAN> (picked by factory plan-pick)` followed by the other open plans in `.candidates`, if any; otherwise stop with its `PLAN:` line (rerun without `--json`). Never pick a plan yourself.
5. `git fetch origin`, then `git show origin/BASE:PLAN` must succeed. If it doesn't, stop with "plan not committed on origin/BASE". Always read the plan from `origin/BASE`, never the working tree.
6. `factory plan-lint PLAN --committed --repo REPO_ROOT` exits 0; otherwise stop with its first `LINT: error` line.
7. `factory main-health --repo REPO_ROOT`: on exit 13 stop with its `MAIN:` line, unless ALLOW_RED is true. On exit 16 (GitHub Actions is not starting jobs: billing) run `factory notify alert "fuel: plan-loop not started (REPO)"` with body the `MAIN:` line, and stop with it; `--allow-red-main` does not override this, since no PR can land without checks.
8. `factory fuel`: on exit 30 run `factory notify alert "fuel: plan-loop not started (REPO)"` with body the FUEL line, and stop with the `FUEL:` line.
9. `factory doctor --only review-depth --strict` exits 0; otherwise stop with its `FAIL` line.
10. `factory adopt REPO_ROOT` (no `--apply`): adds the main checkout this worktree belongs to to `~/.config/factory/repos.yml` when it is missing, so `status`, `doctor`, `brief` and `scorecard` see this loop from its first run; it changes nothing on GitHub. The one preflight step whose failure does not stop you: note its first line and go on.

## Bullets
- `factory plan-state PLAN --repo REPO_ROOT --json` is the source of truth for bullet numbers, text, prerequisites and the states `done`, `ready`, `waiting`, `blocked: bad after tag`, `blocked: depends on <N>`. Never compute these yourself. Run it after every `git fetch origin`.
- You add three states on top: `in-flight` (dispatched, no result yet), `blocked: <worker reason>` and `paused: fuel`.
- Mirror the states in `todo`, one item per unchecked bullet.

## Dispatch
Keep at most 5 bullets in flight. Before each dispatch round run `factory fuel`; exit 30 means go to "Fuel stop". Whenever fewer than 5 are in flight and some bullet is `ready`, dispatch the lowest-numbered ready bullets with the task tool, one item each, `agent: "plan-worker-lite"` when the bullet's `lite` is true in the plan-state JSON, else `agent: "plan-worker"`:
- context: "Repository REPO_ROOT, default branch BASE, plan PLAN_PATH=PLAN, LOCK=${TMPDIR:-/tmp}/plan-loop-REPO.lock (substitute the real values). The user authorizes each worker to open its bullet's PR as ready (not draft) and land it with `factory pr-land` after CI is green."
- task: "BULLET_NUM=<n>; BULLET_TEXT=<text>; PLAN_PATH=PLAN; BASE=<BASE>; REPO_ROOT=<REPO_ROOT>; WORKTREE=<REPO_ROOT>/../<REPO>.plan-loop/b<n>; BRANCH=plan/<plan file stem>-b<n>; LOCK=<lock path>. Follow your plan-worker procedure for this one bullet."
- solutionSpace: "one bullet; implementation design open within the plan's constraints".

Then call `wait`; it returns when a worker finishes. Never end your turn while any worker is in flight. Under `omp -p`, ending the turn exits omp and kills every running worker. Never poll.

## On each worker result
1. Read the `RESULT:` line.
   - `merged <url> <sha>` or `merged <url> <sha> main-pending` → `done`.
   - `merged <url> <sha> main-red <run url>` → `done`, then go to "Stop the line".
   - `merged <url> <sha> no-fuel` → `done`, then go to "Fuel stop" with reason `GitHub Actions is not starting jobs (billing)`.
   - `paused <reason>` → `paused: fuel`, then go to "Fuel stop" with that reason. The worker left its PR open; a resumed loop lands it.
   - `blocked …` → `blocked` with that reason; run `factory notify warn "blocked: REPO b<n>"` with body the reason.
   - No `RESULT:` line, or the worker failed: if the failure text contains `429`, `rate_limit`, `rate limit`, `usage limit` or `quota`, mark the bullet `paused: fuel` and go to "Fuel stop". Otherwise `blocked: worker failed: <first line of its output>` and notify as above.
2. `git fetch origin` and rerun `factory plan-state` to refresh states.
3. Dispatch per "Dispatch".

## Fuel stop
Dispatch nothing more. Keep calling `wait` until no worker is in flight, handling each result as above without dispatching. Every `ready` bullet becomes `paused: fuel`. Run `factory notify alert "fuel: plan-loop paused (REPO)"` with body `<the FUEL line, or the reason that brought you here>. Resume: /plan-loop PLAN`. Go to "Finish".

## Stop the line
Dispatch nothing more. Keep calling `wait` until no worker is in flight, handling each result as above without dispatching. Run `factory notify alert "main red: plan-loop stopped (REPO)"` with body `<run url>. After BASE is green: /plan-loop PLAN`. Go to "Finish".

## Finish
When nothing is in flight and nothing is `ready`, or after a stop, build one table: `# | bullet | state | PR | note`, covering every bullet. List `blocked` and `paused` bullets first, each with its reason and the leftover worktree path. Do not retry blocked bullets. When anything is `paused` or the line was stopped, end it with `Resume: /plan-loop PLAN`. Run `factory notify info "plan-loop finished (REPO)"` with body the line `<done>/<total> done, <blocked> blocked, <paused> paused` followed by the table. Then reply with the table. Once anything is dispatched, this table is your only turn-ending reply: under `omp -p` only the last reply is printed, so if any message arrives after it (an advisor note, a reminder), answer it in one line if needed and then reply again with exactly the same table as the last thing you write.

