---
name: plan-authoring
description: Use when writing or revising a checklist plan that /plan-loop will execute, or when asked to plan a plan-loop.
targets: ["omp"]
---

# Plan authoring for /plan-loop

A plan is the only thing the owner reviews before agents spend hours on it. `/plan-loop` hands each unchecked bullet to a `plan-worker` that sees the bullet, the plan preamble and the repo, nothing else. Write every bullet so a worker that never talked to the owner can finish it, and so nobody can claim it is done without it being done.

## File shape

Commit the plan under `docs/plans/<name>.md` (or where the repo's AGENTS.md says), in this order:

1. `# <Title>`, then one paragraph stating what exists after the last bullet merges: what a user can do that they cannot do today.
2. `## Rules for every bullet`:
   - The gate command, copied from the repo's AGENTS.md (for example `mise run check`). Workers run it before every push.
   - What the PR body must show (commands run, screenshots for UI, the proof output).
   - Constraints that apply everywhere (no new dependencies, migrations reversible, …).
3. `## Taste`, only when `docs/product/taste.md` exists: link it and quote the lines that bind this plan (voice, look, the "never" list). Missing taste file and UI work in the plan: run `/taste` first.
4. `## Architecture`, only when `docs/product/architecture.md` exists: link it and quote the lines that bind this plan (the load model's rows, and the rules its bullets touch). Then, for every read, page, job, table and call between contexts the plan adds, one line saying how it is bounded: what the database groups or pages, which index serves it, what runs outside the request. `factory plan-lint` refuses a plan there that has no ticked bullet and lacks the section (`E5`).
5. `## Checklist`: the bullets.

## Bullet grammar (exact)

```
- [ ] **<ID> — <Title>** (after: 2, 5)
  *Change:* files and behavior.
  *Done when:* an observable condition the worker cannot satisfy by editing a test.
  *Proof:* exact command → expected output line.
```

- Bullets are numbered 1..N in file order, checked ones included; the numbers never change as boxes get ticked.
- `(after: …)` lists prerequisite bullet ordinals and is the only ordering `/plan-loop` reads. Without it, bullets run in parallel (five at a time). Add it whenever a bullet needs another's code, schema or migration.
- `[lite]` after the title marks a bullet with no design choice left (a pure function, a table of rows, a rename). `/plan-loop` hands it to `plan-worker-lite`, which runs the same procedure on the same models as `plan-worker` (the `plan` role plans, the `executor` role applies), so today the tag changes nothing. Leave the tag off when unsure.
- One bullet = one PR that leaves the default branch green and stands alone. If a bullet needs a follow-up PR to be correct, merge the two bullets or reorder.
- `*Change:*` names files, modules and behavior; it may say how, but must say what.
- `*Done when:*` is checked from outside the diff: a page renders a value, a command prints a line, a request returns a status, a job runs on a schedule. A test passing is evidence, not the condition.
- `*Proof:*` is one command a reviewer can paste and the line it must print, for example `mise exec -- mix run -e 'IO.inspect(Drawdown.Budget.month(~D[2026-11-01]).cash)'` → `Decimal.new("1240.00")`.
- A bullet that adds or changes a read of a table that grows, a page's load, a subscriber or a job says in *Change* how the read is bounded, and its *Proof* includes the repository's proof-at-scale command (the architecture file names it) with the line it must print. Without an architecture file, the plan's `## Rules for every bullet` states the size the table is designed for.
- Size: a bullet a worker can plan, build, verify and land in under an hour. Split anything bigger.
- Longer context for one bullet goes under a heading `### <n>. <Title>` in a `## Bullet details` section after the checklist; the worker reads it. A bullet with such a heading may skip the inline *Done when*, but the heading must state it.

## Last bullet: the demo

The last bullet is an end-to-end pass along a user path: run the app, exercise the story the title paragraph promised, fix what breaks. Its PR body carries the evidence (screenshots or a command transcript) and five lines of "what a user can now do". The owner reviews this PR, not the diffs, so make it the bullet that depends on every other: `(after: 1, 2, …, N-1)`.

```
- [ ] **D1 — Demo: import a statement and see the month** (after: 1, 2, 3, 4, 5)
  *Change:* fix whatever the walk-through breaks; no new features.
  *Done when:* a fresh `mise run setup` app imports `test/fixtures/chase.csv` at `/drop` and `/budget` shows its November totals.
  *Proof:* PR body has three screenshots (drop, entries, budget) and the five "a user can now" lines.
```

## Before committing

1. `factory plan-lint <plan>` prints `LINT: ok <N> bullets (0 done)`. Fix every `LINT: error` line:
   - `E1` no bullets: the checklist syntax is wrong (`- [ ] ` with a space inside the brackets).
   - `E2` bad `after`: a number that does not exist, points at itself, or forms a cycle.
   - `E3` an unchecked bullet with neither `Done when` in its block nor a `### <n>. ` heading.
   - `E5` no `## Architecture` section, in a repository that has `docs/product/architecture.md`, while no bullet is ticked.
2. Design review, when the repository has an architecture file and the plan adds or changes a read, a page, a job, a table or a call between contexts. With the task tool dispatch `scalability-advisor` and, in an Elixir repository, `ddd-advisor`, each given the plan's path and the architecture file's path and asked for its verdict on the design the bullets describe. Rewrite the bullets until neither reports a critical or high finding, or take the open finding to the owner with the `ask` tool. What was decided goes under `## Architecture`.
3. Read the bullets as a worker would: could you start each one without asking a question? If not, ask the owner now, with the `ask` tool, before committing.
4. Commit and push the plan to the default branch (or merge its PR): everything downstream reads `origin/<default branch>`.
5. Turn it into the queue: `factory plan-import <plan> --committed` creates an epic issue, one sub-issue per unchecked bullet, and a blocked-by link for each `(after: …)`; rerunning it creates only what is missing. Then run `/sink-loop factory --epic <n>`. `/plan-loop <plan>` still walks the file directly, but issues are where the owner, the scorecard and later dispatchers see the work.

## Small asks become issues too

A request that is one PR but not now (a follow-up, a review finding, an idea) goes in the queue instead of a note: `factory sink add factory --title <t> --body-file <file> [--after <refs>] [--risk-high]`, with the same *Change* / *Done when* / *Proof* body. Add `--risk-high` when the owner must merge it (schema or data changes, pricing, public copy, anything hard to undo).

## Don't

- Acceptance that restates the change ("*Done when:* the function is added"). It must be checkable by someone who did not read the diff.
- Bullets that hide an undecided product question ("pick a good layout", "decide on pricing"). Ask the owner first, then write the decision into the bullet.
- UI bullets without a screenshot in *Proof*.
- Proof that only runs tests (`mix test` → `0 failures`): the worker wrote those tests.
- Ordering by position alone: the loop ignores order without `(after: …)`.
- Bullets that edit the plan file or other bullets' files on purpose: parallel workers will conflict.
- Plans over ~40 bullets: split into phases with their own demo bullet.
- A bullet that reads a table that grows and does not say how the read is bounded.
