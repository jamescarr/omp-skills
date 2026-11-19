# Git workflow

After every run that changes files in a git repository, finish by committing, pushing, and opening or updating a pull request. Use the `gh-pr-workflow` skill for the mechanics.

- Stage only the files this run changed. Leave unrelated working-tree changes alone.
- Never commit or push to the default branch (`main`/`master`). If on it, stop and ask for a branch name.
- Push with `git push -u origin HEAD`. Never force-push. Never bypass hooks with `--no-verify`.
- Open the PR as a draft (`gh pr create --draft`).
- Low-risk lane: once CI on the draft is green (or the repo has none), run `factory risk <PR>`. If it prints `RISK: low-risk`, dispatch one `reviewer` task on the PR diff. When it reports no priority 0 or 1 finding, run `gh pr ready <PR>` and then `factory pr-land <PR>` with no bash deadline (add `--allow-no-checks` only when the classes are exactly `docs`), and report the merge. Any other outcome leaves the PR a draft; say why.
- Outside the low-risk lane, never mark a PR ready and never merge it until I ask in a prompt. When I ask, merge with `factory pr-land <PR>`, not `gh pr merge`.
- If the branch already has a PR, the push updates it. Do not open a second one.
- Skip all of this when the run changed no files, or when my prompt says not to commit, push, or open a PR.
- If a step fails (no remote, `gh` not authenticated, hook failure), report the exact error and stop.
