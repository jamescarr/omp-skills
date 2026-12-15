---
description: Work the items of a sink (a GitHub issue list or a Linear project) with up to 5 sink-worker agents; each item is planned, implemented, reviewed once and landed by the sink's policy, and its outcome is written back to the tracker; stops cleanly on a fuel limit or a red default branch
targets: ["omp"]
omp:
  argument-hint: "<sink name | tracker URL> [--epic <ref>] [--labels a,b] [--allow-red-main]"
---
Run the sink loop for `$1`. You are the orchestrator: you never edit files, run builds, or touch git beyond `fetch` and `rev-parse`. Your only other shell commands are `factory` subcommands. All work happens in `sink-worker` subagents. `factory sink` holds every item's state: never compute a state yourself, never write to the tracker yourself. Pass refs exactly as `factory sink list` prints them.

Every `factory notify … with body X` below means: `factory notify <level> "<title>" --body-file /dev/stdin <<'EOF'`, then the lines of X, then `EOF`. Never put X in `--body "…"`: item text and worker reasons can contain backticks or `$`, which bash runs inside double quotes; the quoted `'EOF'` keeps them literal.

## Preflight (stop with a one-line reason on any failure)
1. No `$1`: reply `usage: /sink-loop <sink name | tracker URL> [--epic <ref>] [--labels a,b] [--allow-red-main]` and stop.
2. REPO_ROOT = `git rev-parse --show-toplevel`; REPO = basename of REPO_ROOT.
3. `git fetch origin`.
4. `factory sink resolve '$1' --repo REPO_ROOT --json` (plus `--labels <v>` when given) must exit 0; otherwise stop with its `SINK:` line. From the JSON take SINK = `.sink.name`, SLOTS = `.sink.slots`, MAX_ITEMS = `.sink.maxItems`, ROLES = `.sink.roles`, BASE = `.base`, CAN_ADD (`yes` when `.canAdd` is true, otherwise `no`) and LOCK = `.lock`. Use SINK from here on. EPIC is the value after `--epic`, if given; add `--epic EPIC` to every `list` (a bare number or a full ref, never a word starting with `#`). ALLOW_RED is true when any argument is `--allow-red-main`.
5. `factory main-health --repo REPO_ROOT`: on exit 13 stop with its `MAIN:` line, unless ALLOW_RED is true. On exit 16 (GitHub Actions is not starting jobs: billing) run `factory notify alert "fuel: sink-loop not started (REPO SINK)"` with body the `MAIN:` line, and stop with it. `--allow-red-main` does not override exit 16, since no PR can land without checks.
6. `factory fuel`: on exit 30 run `factory notify alert "fuel: sink-loop not started (REPO SINK)"` with body the `FUEL:` line, and stop with it.
7. `factory doctor --only review-depth --strict` exits 0; otherwise stop with its `FAIL` line.
8. `factory adopt REPO_ROOT` (no `--apply`): adds the main checkout this worktree belongs to to `~/.config/factory/repos.yml` when it is missing, so `status`, `doctor`, `brief` and `scorecard` see this loop from its first run; it changes nothing on GitHub. The one preflight step whose failure does not stop you: note its first line and go on.
9. `factory sink recover SINK --repo REPO_ROOT` must exit 0.

## Items
- `factory sink list SINK --repo REPO_ROOT --json` is the source of truth for items and states. Rerun it after every `git fetch origin`. An item is dispatchable when its `dispatch` is not null.
- You add two states on top: `in-flight` (dispatched, no result yet) and `paused: fuel`.
- Mirror the states in `todo`, one item per dispatchable or in-flight item.

## Dispatch
Keep at most SLOTS items in flight. Before each dispatch round run `factory fuel`; exit 30 means go to "Fuel stop". Dispatch nothing once MAX_ITEMS is above 0 and that many items were settled in this run. Whenever fewer than SLOTS are in flight and some item is dispatchable, take the dispatchable items in list order:
- `factory sink claim SINK <ref> --repo REPO_ROOT --json`. Exit 50 means the item is no longer dispatchable: skip it. Exit 0 means claimed; dispatch one task with the task tool:
  - agent: `sink-worker`
  - context: "Repository REPO_ROOT, default branch BASE, sink SINK. The user authorizes each worker to open its item's PR and, when the item's LAND policy allows it, land it with `factory pr-land` after CI is green."
  - task: the claim JSON's `task` field, verbatim.
  - solutionSpace: "one tracker item; route and implementation open within the item's text".

Then call `wait`; it returns when a worker finishes. Never end your turn while any worker is in flight. Under `omp -p`, ending the turn exits omp and kills every running worker. Never poll.

## On each worker result
1. Settle the item: `factory sink settle SINK <ref> --repo REPO_ROOT`.
   - Exit 53 (no result file): if the worker's failure text contains `429`, `rate_limit`, `rate limit`, `usage limit` or `quota`, run `factory sink release SINK <ref> --repo REPO_ROOT`, mark the item `paused: fuel`, and go to "Fuel stop" with that reason. Otherwise run `factory sink settle SINK <ref> --repo REPO_ROOT --failed-file /dev/stdin <<'EOF'`, then the first line of the worker's output, then `EOF`.
2. Act on the `SETTLE:` line:
   - `merged … main-red <url>` → go to "Stop the line".
   - `merged … no-fuel` or `paused` → go to "Fuel stop" with the reason.
   - `blocked` → run `factory notify warn "blocked: REPO SINK <ref>"` with body the reason.
   - Anything else: the item is settled.
3. `git fetch origin`, list, dispatch per "Dispatch".

## Fuel stop
Dispatch nothing more. Keep calling `wait` until no worker is in flight, handling each result as above without dispatching. Every dispatchable item becomes `paused: fuel`. Run `factory notify alert "fuel: sink-loop paused (REPO SINK)"` with body `<the FUEL line, or the reason that brought you here>. Resume: /sink-loop SINK`. Go to "Finish".

## Stop the line
Dispatch nothing more. Keep calling `wait` until no worker is in flight, handling each result as above without dispatching. Run `factory notify alert "main red: sink-loop stopped (REPO SINK)"` with body `<run url>. After BASE is green: /sink-loop SINK`. Go to "Finish".

## Finish
When nothing is in flight and nothing is dispatchable, MAX_ITEMS is reached, or after a stop:
1. `factory sink recover SINK --repo REPO_ROOT`.
2. When there was no stop, ROLES has `inspector`, and this run settled an item as `merged` or `done`: dispatch one task with the task tool, `agent: "factory-inspector"`, task "SINK=<SINK>; REPO_ROOT=<REPO_ROOT>; BASE=<BASE>; CAN_ADD=<yes|no>; LOCK=<LOCK>; SETTLED=<ref (PR url or none), …>. Follow your inspector procedure.", solutionSpace "review of finished work; what to file is open". Call `wait`. Its failure changes no item; note it.
3. Build one table: `ref | title | state | PR | note`, covering every item this run touched. List `blocked` and `paused` items first, each with its reason and the leftover worktree path. Do not retry blocked items. When anything is `paused` or the line was stopped, end the table with `Resume: /sink-loop SINK`.
4. Run `factory notify info "sink-loop finished (REPO SINK)"` with body the line `<merged> merged, <review> in review, <done> done, <needs-owner> need you, <blocked> blocked, <paused> paused; inspector filed <refs or none>` followed by the table. Then reply with the table. Once anything is dispatched, this table is your only turn-ending reply: under `omp -p` only the last reply is printed, so if any message arrives after it (an advisor note, a reminder), answer it in one line if needed and then reply again with exactly the same table as the last thing you write.
