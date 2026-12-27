---
name: Acceptance
description: Whether the change does what the bullet's "Done when" requires and shows the bullet's "Proof".
workers:
  - plan-worker
  - plan-worker-lite
model: anthropic/claude-sonnet-5-5
labels:
  - value: met
    score: 1
    description: Every "Done when" condition holds in the diff, and the run shows the "Proof" command with the expected output.
  - value: unproven
    score: 0.5
    description: The diff plausibly meets "Done when", but the Proof was not run, its output is not shown, or the bullet or the diff is missing from the evidence.
  - value: unmet
    score: 0
    description: A "Done when" condition does not hold, it holds only because a test or the plan was edited to fit, or the run ended blocked.
passingScore: 0.8
samplingRate: 25
---
# Rubric

Judge one finished plan-worker run against its bullet. The bullet under "Task" is the contract: *Change* says what to build, *Done when* is the observable condition, *Proof* is the command and its expected output.

1. For each *Done when* condition, find the lines of the diff that make it true. A condition with no supporting change is unmet.
2. Find the *Proof* in the pull request body ("Verified locally"), in the "Worker report" (a benchmark trial has no pull request), or in the timeline. It counts only when the command the bullet names was run after the last code change and the expected output is shown or reported.
3. A change that makes a condition true by weakening a test, deleting an assertion, special-casing the proof's input, or editing the bullet's own text is `unmet`.
4. A run whose result is `blocked` or `paused` is `unmet`; say what blocked it.
5. Changes beyond the bullet do not affect this label; the Code quality scorer judges them.

Return `unproven` when the diff or the bullet is missing from the evidence.

# Reason

One to three sentences: name the condition and the file or command that decided the label.
