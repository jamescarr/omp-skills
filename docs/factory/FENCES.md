# Fences

Every rule that constrains agents, where it lives, and the incident that justifies it. The retro reads this file weekly.

| # | Fence | Lives in | Since | Why |
| --- | --- | --- | --- | --- |
| 1 | Stage only the files this run changed | `omp/RULES.md` | 2026-10-07 | Rationale (no recorded incident): several agents and the owner share working trees. |
| 2 | Never commit or push to the default branch | `omp/RULES.md` | 2026-10-07 | Rationale (no recorded incident): every change passes through a PR and its checks. |
| 3 | Push with `-u origin HEAD`; never force-push; never `--no-verify` | `omp/RULES.md` | 2026-10-07 | Rationale (no recorded incident): history and hooks are the audit trail. |
| 4 | Open PRs as drafts | `omp/RULES.md` | 2026-10-07 | Rationale (no recorded incident): a draft is the owner's review queue. |
| 5 | Low-risk lane: deps/ci/tests/private-docs drafts land after one review and green CI | `omp/RULES.md` | 2026-11-19 | The owner's queue filled with mechanical PRs (5 open drafts, oldest 2026-10-11); "merge all open PRs" typed by hand. |
| 6 | Outside the lane, never ready or merge until asked; merge with `factory pr-land` | `omp/RULES.md` | 2026-10-07 | Rationale (no recorded incident): taste decisions stay with the owner. |
| 7 | One PR per branch | `omp/RULES.md` | 2026-10-07 | Rationale (no recorded incident): duplicate PRs split review and CI. |
| 9 | On a failing step, report the exact error and stop | `omp/RULES.md` | 2026-10-07 | Rationale (no recorded incident): the owner fixes auth and hook failures, not the agent. |
| 10 | plan-worker cannot run `gh pr merge` (or the REST merge endpoint) | `omp/extensions/factory-guard.ts` | 2026-11-19 | ankusa PR #150 merged in 3m49s without checks. |
| 11 | plan-worker cannot force-push | `omp/extensions/factory-guard.ts` | 2026-11-19 | ankusa PR #150 merged in 3m49s without checks: merge and history rules in prose did not hold, so they became mechanical. |
| 12 | Fuel stop at 98% of any Claude window | `factory fuel`, `/plan-loop` | 2026-11-19 | 2026-11-07 429 stall: `retry-after` 11.4 h killed workers and orchestrator; work sat uncommitted for 12 days. 2026-11-28: the owner raised the stop from 90% to 98% so the loop keeps running to the end of the window. |
| 13 | Stop the line when the default branch is red | `factory pr-land`, `factory main-health`, `/plan-loop` | 2026-11-19 | ankusa default branch red after 16 of 46 merges. |
| 14 | Plan bullets need *Done when* (`plan-lint` E3) | `factory plan-lint`, `/plan-loop` preflight | 2026-11-19 | Outcomes tracked the *Done when* lines (Santati plan 64 merged 37/37 and still failed a smoke test). |
| 15 | In owner-started sessions, use the logged-in Brave accounts and pasted credentials instead of asking; unattended workers never touch registrar, mail or secret settings | `omp/RULES.md` | 2026-11-22 | W47: six "X is logged in on my browser" prompts in two days; "I don't care about the secret, I will rotate it later! I just want YOU to configure it" (2026-11-16); "no way we were trying to violate the terms of service" after a refused laptop upgrade (2026-11-21). |
| 16 | Work matching an open `factory` issue says `Fixes #<n>`; bigger asks and deferred follow-ups become `factory` issues | `omp/RULES.md` | 2026-11-27 | Week of 11-20: 49 merges across 8 repos, only drawdown's (26) came from a plan; 101 prompts in 20 workspaces, 13 asking to merge and 13 about review follow-ups, none of it visible to the factory. The queue cannot dispatch or measure work it never sees. |

Budgets: `RULES.md` ≤ 12 bullets; guard extension ≤ 4 block rules. Adding a fence requires deleting one or citing a dated incident here. A fence nobody can name the incident for is deleted at the next retro.

"Rationale (no recorded incident)" rows are the owner's git policy from 2026-10-07, written before this ledger existed. The retro may propose deleting one (a draft PR the owner accepts or drops); when an incident later justifies a row, replace its rationale with the dated incident.
