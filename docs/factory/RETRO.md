# Weekly retro

Runs Sunday 17:00 America/Chicago (after the Claude weekly reset) on a different model than daily work: an outside reader prunes better. The retro never merges and never changes more than three things. It never switches branches in this checkout: `~/.local/bin/factory` runs `src/factory/` from here, so every loop on the machine would run whatever branch is checked out. All writing happens in a throwaway worktree (RETRO_WT below).

## Procedure

1. `factory score --days 7` (a judge model grades a sample of the week's plan-worker runs; on exit 30 it ran out of fuel, carry on without it), then `factory scorecard --days 7`.
2. With the eval `archive` namespace, list the last 7 days of prompts across projects and count:
   - nudges: prompts containing `stuck`, `where are we`, `continue`, `retry`;
   - repeated asks: the same intent at least three times;
   - corrections that state a preference ("don't …", "always …", "I prefer …").
3. Read `docs/factory/FENCES.md`, `omp/RULES.md`, `.rulesync/commands/plan-loop.md`, `.rulesync/subagents/plan-worker.md`, `src/factory/` (skim), and the previous file in `docs/factory/retro/`, all as of `origin/main` (`git fetch origin`, then `git show origin/main:<path>`, or read them in RETRO_WT after step 4).
4. `git fetch origin && git worktree add -b jamescarr/retro-<ISO week, e.g. 2026-W47> ../omp-skills.retro-<ISO week> origin/main`; RETRO_WT is that directory. Every path and command from here on is in RETRO_WT. Write `docs/factory/retro/<ISO week>.md` with these sections:
   - `Scorecard`: the scorecard tables, plus one line comparing with last week.
   - `What stalled` (≤5): each with evidence (session, PR, run or worktree). Use the scorecard's `low:` lines as evidence where they apply.
   - `What you repeated` (≤5): prompt intent, count, example.
   - `Taste to encode` (≤3): preferences from corrections, with where each belongs (taste file, plan-authoring skill, RULES.md).
   - `Proposals` (≤3): concrete changes to the loop, the CLI, rules or docs. A proposal that changes which model a worker runs on cites a `factory bench report routing` table; without one, the proposal is to run `factory bench run routing`.
   - `Deletions` (≥1): a rule, doc, role, automation or worktree to delete, with the reason. Check `FENCES.md`: a fence nobody can name the incident for is deleted; the budgets (`RULES.md` ≤ 12 bullets, guard ≤ 4 block rules) are hard.
   - `Roles`: keep, add or retire each role by the role rule in `DOCTRINE.md` (add only when the same manual prompt appeared ≥3 times in two weeks; retire when its output was not acted on for four weeks).
   - `Worth writing about` (≤3): what happened this week that is worth a post, with links.
5. Implement each proposal and each deletion as its own commit on that branch (at most three changes in total), so the owner can drop any of them. Update `FENCES.md` in the same commit as any fence change.
6. In RETRO_WT: `git push -u origin HEAD`, open a draft PR (`gh pr create --draft`), run `factory notify info "Retro <ISO week>" --body "<PR url>"`, then from this checkout `git worktree remove ../omp-skills.retro-<ISO week>` (the branch stays on origin for the PR).

Reply with the PR URL and the Deletions section.
