# Git workflow

After every run that changes files in a git repository, finish by committing, pushing, and opening or updating a pull request. Use the `gh-pr-workflow` skill for the mechanics.

- Stage only the files this run changed. Leave unrelated working-tree changes alone.
- Never commit or push to the default branch (`main`/`master`). If on it, stop and ask for a branch name.
- Push with `git push -u origin HEAD`. Never force-push. Never bypass hooks with `--no-verify`.
- Open the PR as a draft (`gh pr create --draft`). Never mark it ready for review and never merge it until I ask in a prompt.
- If the branch already has a PR, the push updates it. Do not open a second one and do not change its draft state.
- Skip all of this when the run changed no files, or when my prompt says not to commit, push, or open a PR.
- If a step fails (no remote, `gh` not authenticated, hook failure), report the exact error and stop.
