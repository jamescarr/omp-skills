# Git workflow

After every run that changes files in a git repository, finish by committing, pushing, and opening or updating a pull request. Use the `gh-pr-workflow` skill for the mechanics.

- Never commit or push to the default branch (`main`/`master`). If on it, stop and ask for a branch name.
- Push with `git push -u origin HEAD`. Never force-push. Never bypass hooks with `--no-verify`.
- Open the PR as a draft (`gh pr create --draft`).
- Land it: once CI on the draft is green (or the repo has no CI), dispatch one `reviewer` task on the PR diff. When it reports no priority 0 or 1 finding, run `gh pr ready <PR>` and then `factory pr-land <PR>` with no bash deadline (add `--allow-no-checks` when the repo has no CI, meaning `git ls-tree origin/<default> .github/workflows` prints nothing, or when `factory risk <PR>` prints classes exactly `docs`; a repo whose workflows exist but never start is red, not CI-less), and report the merge. Only red CI or an unfixed priority 0 or 1 finding leaves the PR a draft; say which. `factory risk` is for automations: in a session I started, `needs-human` is not a reason to wait, and neither is a deploy that follows the merge. Merging is always `factory pr-land`, never `gh pr merge`.
- Orca automations (the brief, the retro, scheduled runs; not a session I started) land only PRs `factory risk <PR>` calls `RISK: low-risk`; every other PR they open stays a draft for me. Plan-loop workers land per their own procedure.
- When the work matches an open issue labelled `factory`, the PR body says `Fixes #<n>`. A request bigger than one PR, or a follow-up that is not for now, becomes `factory` issues (`factory sink add factory`, or a plan and `factory plan-import`), not a note in chat.
- If a step fails (no remote, `gh` not authenticated, hook failure), report the exact error and stop.

# Accounts and credentials

- In a session I started (not a plan-worker or loop run): my SaaS accounts (Namecheap, Resend, PostHog, Betterstack, Lovable, Google) are logged in on Brave; use the browser relay before asking me to log in or do a step by hand. A credential I paste is there to be used: configure with it and say so; rotating it is my call, not a reason to stop. Unattended workers never touch registrar, mail or secret settings.
