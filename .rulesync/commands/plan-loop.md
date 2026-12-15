---
description: Walk a committed checklist plan, or the issues of a factory epic, with up to 5 plan-worker agents; each bullet or issue is planned, implemented, reviewed once, and landed through `factory pr-land` before its slot takes the next; stops cleanly on a fuel limit or a red default branch
targets: ["omp"]
omp:
  argument-hint: "[<plan.md | #epic>] [--allow-red-main]"
---
Run the plan loop for the committed plan `$1`, or, with no plan named, for the one `factory plan-pick` chooses, or, when `$1` is `#<n>`, for an epic issue of this repository (issue mode, below). You are the orchestrator: you never edit files, run builds, or touch git beyond `fetch`/`show`/`rev-parse`. Your only other shell commands are `gh auth status`, `gh repo view`, `gh issue close` (issue mode's finish) and `factory` subcommands. All work happens in `plan-worker` and `plan-worker-lite` subagents.

Every `factory notify … with body X` below means: `factory notify <level> "<title>" --body-file /dev/stdin <<'EOF'`, then the lines of X, then `EOF`. Never put X in `--body "…"`: bullet text and worker reasons can contain backticks or `$`, which bash runs inside double quotes; the quoted `'EOF'` keeps them literal.

## Preflight (stop with a one-line reason on any failure)
1. REPO_ROOT = `git rev-parse --show-toplevel`; REPO = basename of REPO_ROOT.
2. `gh auth status` succeeds.
3. BASE = `gh repo view --json defaultBranchRef -q .defaultBranchRef.name`.
4. ALLOW_RED is true when any argument is `--allow-red-main`. PLAN is the first argument that is not that flag. If PLAN starts with `#`, it names an epic issue and issue mode (below) applies. If there is none, `git fetch origin` and run `factory plan-pick --repo REPO_ROOT --json`: on exit 0, PLAN is `.pick.plan` and the first line of your reply is `Plan: <PLAN> (picked by factory plan-pick)` followed by the other open plans in `.candidates`, if any; otherwise stop with its `PLAN:` line (rerun without `--json`). Never pick a plan yourself.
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

## Issue mode (PLAN is `#<n>`)
The epic's sub-issues are the work, and GitHub holds their state. Below, `<n>` is the epic's bare number and `<ref>` an item's `owner/name#<number>` from `factory item list`. In bash never write a word that starts with `#` (it starts a comment and drops the rest of the line): pass bare numbers or full refs. Everything above applies, with these replacements:
- Preflight 5 and 6: instead, `factory item list --repo REPO_ROOT --parent <n> --json` must list at least one item; otherwise stop with "epic #<n> has no factory sub-issues (run `factory plan-import`)".
- Bullets: the source of truth is `factory item list --repo REPO_ROOT --parent <n> --json`, rerun after every worker result. Its states are `done` (closed), `ready`, `waiting` (open blockers), `claimed`, `blocked`, `needs-owner`. Never compute them yourself. You add `in-flight` and `paused: fuel`. Before the first dispatch, an item that is `claimed` with `claimedBy` equal to `REPO-i<number>` was claimed by an earlier run of this loop that stopped: run `factory item release <ref>` so it can be dispatched again (its worker resumes from the branch it left). Items claimed by anyone else are not yours: leave them alone.
- Dispatch, for each ready item, lowest number first: run `factory item claim <ref> --by REPO-i<number> --repo REPO_ROOT`. Exit 50 means someone else took it or it changed state: skip it. On exit 0 dispatch one `plan-worker` with
  - task: "ITEM=<ref>; ITEM_NUM=<number>; ITEM_TITLE=<title>; RISK_HIGH=<yes when riskHigh is true, else no>; BASE=<BASE>; REPO_ROOT=<REPO_ROOT>; WORKTREE=<REPO_ROOT>/../<REPO>.plan-loop/i<number>; BRANCH=item/i<number>; LOCK=<lock path>. Follow your plan-worker procedure in item mode for this one issue."
  - context and solutionSpace as above, with "issue" in place of "bullet".
- On each worker result: `merged …` is `done` (its PR's `Fixes #<number>` closes the issue); run `factory item release <ref>` to drop the claim record. A worker that ends with `blocked …` has already labelled its issue; just notify. A worker that failed without a `RESULT:` line: run `factory item block <ref> --reason-file /dev/stdin <<'EOF'`, then the first line of its output, then `EOF`, and notify. A worker paused by fuel: run `factory item release <ref>` so the issue goes back to the queue.
- Fuel stop: release every claimed item that was not dispatched.
- Finish: the table is `# | issue | state | PR | note` over every sub-issue of the epic, and resuming is `/plan-loop #<n>`. When every sub-issue is `done`, close the epic: `gh issue close <n> --comment "All sub-issues landed."` (GitHub does not close a parent by itself).
