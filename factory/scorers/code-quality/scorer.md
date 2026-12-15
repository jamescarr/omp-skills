---
name: Code quality
description: Whether the diff is something a careful maintainer of that repository would approve as it stands.
workers:
  - plan-worker
  - plan-worker-lite
model: anthropic/claude-sonnet-5-5
labels:
  - value: approve
    score: 1
    description: A maintainer would merge the diff as it is, with at most trivial nits.
  - value: insufficient_evidence
    score: 0.5
    description: There is no diff, or too little of it is shown to judge.
  - value: block
    score: 0.2
    description: At least one defect a maintainer would insist on fixing before merge.
passingScore: 0.5
samplingRate: 25
---
# Rubric

Judge the diff, not the process. The standard is the repository's own conventions, visible in the lines around each change. One real defect is enough for `block`.

Look for:

- **Correctness.** The change does what its title says, including empty input, boundaries, failure paths and concurrent callers.
- **Scope.** Nothing unrelated to the bullet, no speculative abstraction, no leftover scaffolding, debug output or scratch files.
- **Tests.** Present for new behavior, would fail if the implementation were broken, and cover an error or edge path. A test that asserts wording, mocks the logic under test, or was loosened to pass is a defect.
- **Conventions.** Error handling, naming and module placement match neighbouring code. An unexplained departure from a clear local pattern is a defect even when it works.
- **Comments and docs.** Comments explain why, not what. Docs change in the same diff when behavior a user sees changes.
- **Review notes.** A priority 0 or 1 finding listed under "Review notes" in the pull request body and left unfixed is a defect.

The diff may be truncated; judge what is shown and say so in the reason. Do not judge whether the bullet's acceptance was met (Acceptance) or how long the run took (Efficiency).

# Reason

One to three sentences citing the file and the defect, or the strongest reason to approve, and what would have caught the defect: a test, a lint rule, a convention to search for.
