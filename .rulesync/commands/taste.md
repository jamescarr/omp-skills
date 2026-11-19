---
description: Interview me and write this repo's product taste file that plans and UI work must follow
targets: ["omp"]
omp:
  argument-hint: "[output path]"
---
Write this repository's product taste file to `$1` (default `docs/product/taste.md` when `$1` is empty). Plans, UI work and copy in this repository must follow it, so every line must be a decision, not a description.

## 1. Read first
Before asking anything, read: README, `concept.exs` if present, the router (`lib/*_web/router.ex` or the framework's equivalent), and the titles of the ten most recently merged PRs (`gh pr list --state merged --limit 10 --json title,mergedAt`). If the output file already exists, read it too and treat this run as a revision: keep its decisions unless an answer changes them.

## 2. Interview
Ask at most 8 questions with the `ask` tool (several per form is fine). Each question offers 2–4 concrete options drawn from what you read, never generic ones:
1. Audience and the one job they hire this product for.
2. Voice: show two sample rewrites of an existing piece of copy (a heading, an empty state, an error) and ask which is right.
3. Visual direction, with named references (products or sites) for each option.
4. Density: how much on one screen (dashboard-dense, calm and spacious, document-like).
5. What "done" must feel like for a user finishing the main flow.
6. Three things this product never does (dark patterns, jargon, features out of scope).
7. What needs the owner's eyes before shipping (copy, pricing, onboarding, anything touching money or data).
8. Anything the answers above left open.

## 3. Write the file
At most 80 lines, every line a decision, these sections in order:
- `Audience and job`
- `Voice`: do/don't pairs, each with a short example.
- `Look`: references, palette or theme, type, density.
- `Never`: the three or more things this product never does.
- `Review by demo`: the evidence a UI or copy PR must attach (screenshots of which pages, a transcript of which flow).
- `Decisions log`: dated one-liners (`YYYY-MM-DD — decision`), newest last; append when revising.

## 4. Finish
Follow the git workflow rules: commit the file on a branch, push, open the PR.
