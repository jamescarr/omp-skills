# Factory doctrine

How this software factory is built and tended. Read before changing the loop, adding a fence, or adding a role. Baseline numbers are from 2026-11-19. The next structure (a queue of tracker items, a dispatcher, an event-driven landing step and a few bots) and its phases are in [V2.md](V2.md).

## 1. Two layers

Steve Yegge's frame: a factory has a **mechanical layer** ("your merge queue and your CI/CD and all of your reviews and your loops ... Claude can build it for you in an afternoon. I don't think you should buy it") and a **grown layer**, the "entourage": a chief of staff plus long-running role agents, bespoke to the operator.

Mechanical here, all in this repository and installed by `bun run sync`:

| Piece | Where | Job |
| --- | --- | --- |
| `/plan-loop` | `.rulesync/commands/plan-loop.md` | Walks a committed checklist plan, five bullets in flight |
| `plan-worker` | `.rulesync/subagents/plan-worker.md` | One bullet end to end: plan on the `plan` role (Fable), build on the `executor` role (Opus), one review, PR, land |
| `plan-worker-lite` | `.rulesync/subagents/plan-worker-lite.md` | The same procedure and models for bullets tagged `[lite]`; a separate agent so the lane can get a cheaper apply model again |
| `/sink-loop` | `.rulesync/commands/sink-loop.md` | Works a sink (a GitHub issue list or a Linear project), five items in flight; settles every outcome back into the tracker |
| `sink-worker` | `.rulesync/subagents/sink-worker.md` | One item end to end on the same models as `plan-worker`; opens or revises the PR, lands it by the sink's policy, records a typed outcome |
| `factory-inspector` | `.rulesync/subagents/factory-inspector.md` | After a sink run, checks the finished work against each item's *Done when* and files follow-ups and epics into the sink |
| `factory` CLI | `src/factory/` | Deterministic nodes: `plan-lint`, `plan-state`, `plan-pick`, `plan-import`, `sink`, `pr-land`, `main-health`, `fuel`, `notify`, `risk`, `status`, `doctor`, `gc`, `scorecard`, `brief`, `adopt`, `score`, `bench`, `spec-check` |
| `factory-guard` | `omp/extensions/factory-guard.ts` | Blocks `gh pr merge` and force-push in plan-workers and sink-workers; writes heartbeats |
| `factory-sink` | `omp/extensions/factory-sink.ts` | The typed tools `sink_report` (sink-worker) and `sink_add` (factory-inspector), each calling `factory sink`; marks tracker text as data |
| `RULES.md` | `omp/RULES.md` | Git workflow and the landing lane for every session |

Rule: when a step is deterministic, it is a `factory` subcommand with an exit code, not a paragraph in a prompt. Agents obey mechanical constraints (governors, quotas, gates), not appeals to common sense. Cursor's version: "constraints are more effective than instructions". Stripe's Minions interleave deterministic nodes with agent nodes; so does the loop.

Grown: roles (section 5). Today there is one: the inspector.

## 2. Bottlenecks and their governors

Speed moves the bottleneck downstream. Merged PRs per week (author:@me) went 16 → 91 → 55 → 74 → 92 → 53 → 268 → 8 → 41 (W39–W47 2026). The week after 268 was 8: the factory stalled on fuel and a red default branch, not on agents. Measure outcomes (green default branch, features a user can use), not outputs (PR count).

| Bottleneck | Evidence (baseline) | Governor |
| --- | --- | --- |
| Fuel | One Claude Max 20x account; 7-day usage hit 100% twice in 30 days. 2026-11-07: a `429` with `retry-after` 11.4 h killed workers and orchestrator; cycle-54 work sat uncommitted for 12 days. | `factory fuel` stops the loop at 98% of any Claude window (`FACTORY_FUEL_STOP_PCT`), alerts, and prints the resume command. Workers that hit a limit pause instead of failing. Interrupted work is committed as a resume point. |
| Validation | Santati rewrite plan 64: 37/37 bullets merged, then a smoke test found consumer boot, blank env and `.env` loading failures. Outcomes tracked the *Done when* lines. | `factory plan-lint` (E3) refuses bullets without *Done when*; the plan-authoring skill requires *Proof* and a demo bullet last; Tinderbox apps gate on a dev boot. |
| Human queue | 5 open draft PRs (oldest 2026-10-11); "merge all open PRs" typed by hand; then 7, 17, 19 "merge it" prompts in W47–W49. | Landing lane in `RULES.md`: a PR from an owner-started session lands after one review and green CI; Orca automations land only `factory risk` low-risk classes; plan-loop and sink-loop workers land per `plan-worker.md` and `sink-worker.md` (a sink's `land` policy, and `risk:high` items wait for the owner). The queue holds only what automations could not land. |
| Red default branch | ankusa: last 40 push `CI` runs 18 success, 13 failure, 9 cancelled; red after 16 of 46 merges; PR #150 merged 3m49s after opening, with no checks, then 4 jobs failed. | `factory pr-land` cannot merge without checks (exit 12), merges with `--match-head-commit`, then watches the default branch; the worker repairs once, then the loop stops the line. Preflight refuses a red default branch. |
| Liveness | 10 archived "are we stuck?" prompts. | Heartbeats from `factory-guard`; `factory status` flags STALLED; `!factory status` in any session. |

Fuel is the first constraint ("every problem is a fuel problem"): allocate intelligence, do not assume it is free. Cheap models do routine roles (Haiku for labels, captions and other side calls); Opus/Fable plan and review.

## 3. Tending

"Everything that you say becomes the word of law and they write it down ... append only record and nobody ever cleans it up." Over-fencing left Yegge's factory with "no legal work"; a newer model cut ~40% of it and reduced 100+ gates to 14.

- `factory doctor`: read-only health (red branches, failing schedules, stale drafts, dirty or merged worktrees, failing launchd jobs, dead cron jobs, orphaned compose projects, disk, fuel, fence budget, undelivered notifications, unsynced installs).
- `factory gc`: dry run by default; removes merged-clean worktrees and their branches, orphaned compose projects, old heartbeats, omp blobs. Never touches a dirty worktree.
- Fence budget (`FENCES.md`): `RULES.md` ≤ 12 bullets, guard ≤ 4 block rules. A new fence deletes one or cites a dated incident.
- **Delete before add.** The weekly retro must propose at least one deletion, and runs on a different model than daily work: an outside reader prunes better.
- Quality is a budget, not a phase: "if you don't spend 40% of your effort on code quality, you end up spending 60%." Every loop PR is reviewed once inside the worker, where the code is written.
- Heresies: a wrong belief written into a doc or prompt spreads and returns. When docs and agent files disagree, the agent file wins and the doc is fixed or deleted the same day.

Baseline clutter: `local.upmarket.santati-autodeploy` failing every 60 s since 2026-10-17; 29 registered ankusa worktrees and 30+ stale `ci/*`, `probe/*`, `plan/*` refs; `~/.omp/agent/sessions` 3.1 GB; 76 Orca worktrees (33 never active, 22 idle >14 days).

## 4. Taste

Taste gets more valuable as output gets cheaper: Yegge's players rejected AI art, so direction, stories and roadmap stay human. The owner decides in exactly four places:

1. **Plan approval.** Nothing runs until a plan is committed; the plan states what exists after the last bullet.
2. **The taste file** (`docs/product/taste.md`, written by `/taste`): audience, voice, look, the "never" list, what needs the owner's eyes. Plans quote it; UI work reads it first.
3. **The demo bullet.** The last bullet of every plan walks a user path and attaches evidence and five "a user can now" lines. The owner reviews this, not diffs.
4. **The retro.** Its Proposals (at most three a week, each with evidence, each a commit he can drop) and the owner's list in its Deletions section.

Everything else is mechanical or delegated.

## 5. Grown, not installed

Yegge's factory is bespoke to his game ("the alien face hugger"); his roles carry predecessor notes and doctrine, which buys trust and saves tokens. Roles here are grown from repeated manual work.

**Role rule.** A new long-running role is chartered only when the retro shows the same manual prompt at least three times in two weeks. Every role has a charter (`roles/<name>/CHARTER.md`) with authority limits and a log. A role whose output was not acted on for four weeks is retired.

The first role, the **chief of staff**, was chartered 2026-11-19 because "are we stuck?" (10), stale drafts and red branches were already checked by hand, and retired 2026-12-20: seven briefs in its first ten days reached nobody (no webhook), then 32 scheduled runs on a model with no balance wrote none, and the owner never had an output to act on. Its deterministic half, `factory brief`, has no scheduled consumer now: the owner runs it by hand, or it is the next deletion.

The **inspector** (`roles/inspector/CHARTER.md`) was chartered on 2026-12-15 at the owner's request with the sinks architecture, not by the count: after a sink run it files the follow-up items and epics the finished work calls for, within each sink's `filed_per_day` quota. Roles file dispatchable work without approval and the brief shows what they filed.

No candidate is waiting on the rule: "plan a plan-loop to…" (W48–W51) is the plan-authoring and sink-authoring skills, and "credits are back, resume" (W51, 3) is a command if it repeats.

Tool roles:

| Tool | Role |
| --- | --- |
| omp | Workers and the loop; extensions (`factory-guard`), rules, commands, agents. |
| Orca | Cockpit: worktrees, terminals, schedules (brief, retro), phone access. |
| Pi | The extension and rulesync substrate omp inherits; nothing separate to run. |
| Hermes | Parked. Revive only when a role needs two-way chat or must act while this Mac is asleep. |

## 6. Many projects

New apps are born harnessed (Tinderbox): an agent map at the top of `AGENTS.md`, a `mise run check` gate that boots the app, per-worktree ports (`bin/worktree-env`), and `Checks are worktree-isolated: yes` so parallel workers do not share a lock. Existing repos join with `factory adopt <dir> --apply`, which registers them for status, doctor, brief and scorecard and reports what they lack; `/plan-loop` and `/sink-loop` run `factory adopt` (without `--apply`) in preflight, so a repository is registered by its first loop at the latest (W49: dark-factory merged 115 PRs before anyone ran it by hand).

## 7. Sources

- Yegge, "Software Factories: Escape from Trash Mountain", AI Engineer CODE, 2026-11-11: https://ai.engineer/code/2026/talks/steve-yegge
- Yegge, "Inside Steve Yegge's Software Factory", re:cinq podcast, 2026-09-20: https://re-cinq.com/podcast/steve-yegge-software-factory
- StrongDM, "Software Factories and the Agentic Moment", 2026-02-06: https://factory.strongdm.ai/ (cost caveat: https://simonwillison.net/2026/feb/7/software-factory/)
- OpenAI, "Harness engineering", 2026-02-11: https://openai.com/index/harness-engineering/
- Böckeler, "Harness engineering for coding agent users", 2026-04-02: https://martinfowler.com/articles/harness-engineering.html
- Stripe, "Minions" part 2, 2026-02: https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2
- Anthropic, "Effective harnesses for long-running agents" (2025-11-26) and "Building a C compiler with a team of parallel Claudes" (2026-02-05)
- Cursor, "Scaling long-running autonomous coding" (2026-01-14) and "Towards self-driving codebases" (2026-02-05)
- Shapiro, "The Five Levels", 2026-01-23: https://www.danshapiro.com/blog/2026/01/the-five-levels-from-spicy-autocomplete-to-the-software-factory/
