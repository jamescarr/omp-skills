# Git workflow

After every run that changes files in a git repository, finish by committing, pushing, and opening or updating a pull request. Use the `gh-pr-workflow` skill for the mechanics.

- Never commit or push to the default branch (`main`/`master`). If on it, stop and ask for a branch name.
- Push with `git push -u origin HEAD`. Never force-push. Never bypass hooks with `--no-verify`.
- Open the PR as a draft (`gh pr create --draft`).
- Land it: once CI on the draft is green (or the repo has none), dispatch one `reviewer` task on the PR diff. When it reports no priority 0 or 1 finding, run `gh pr ready <PR>` and then `factory pr-land <PR>` with no bash deadline (add `--allow-no-checks` only when `factory risk <PR>` prints classes exactly `docs`), and report the merge. Any other outcome leaves the PR a draft; say why. Merging is always `factory pr-land`, never `gh pr merge`.
- Orca automations (the brief, the retro, scheduled runs; not a session I started) land only PRs `factory risk <PR>` calls `RISK: low-risk`; every other PR they open stays a draft for me. Plan-loop workers land per their own procedure.
- When the work matches an open issue labelled `factory`, the PR body says `Fixes #<n>`. A request bigger than one PR, or a follow-up that is not for now, becomes `factory` issues (`factory sink add factory`, or a plan and `factory plan-import`), not a note in chat.
- In a session I started, a failing step or an open question is not a stop. Fix what is reachable (restart a runner, merge the base, retry a flaky job), take the recommended option on a reversible decision and say which one you took, and stop only when the fix needs my money, my credentials, or a step that cannot be undone; then report the exact error. A worker's or loop's own stop conditions (a red default branch, a `blocked` result, a `risk:high` hold) still win.

# Accounts and credentials

- In a session I started (not a plan-worker or loop run): my SaaS accounts (Namecheap, Resend, PostHog, Betterstack, Lovable, Google) are logged in on Brave; use the browser relay before asking me to log in or do a step by hand. A credential I paste is there to be used: configure with it and say so; rotating it is my call, not a reason to stop. Unattended workers never touch registrar, mail or secret settings.
