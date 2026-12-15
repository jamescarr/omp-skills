---
name: Efficiency
description: Whether the run went straight to its result, or spent fuel and time on rework, repeated checks and waiting.
workers:
  - plan-worker
  - plan-worker-lite
model: anthropic/claude-sonnet-5-5
labels:
  - value: direct
    score: 1
    description: No avoidable rework. One planning pass, checks run when needed, landed in one or two rounds.
  - value: minor_waste
    score: 0.7
    description: One or two slips with no knock-on cost, such as a repeated read, an early retry, or one avoidable check run.
  - value: rework
    score: 0.3
    description: Repeated waste, or a round of rework an earlier check would have prevented, such as several red CI rounds or the full check rerun with nothing changed.
  - value: thrash
    score: 0
    description: Waste dominates the run. Looping on one failure, many landing rounds, or a blocked result after long effort.
passingScore: 0.6
samplingRate: 25
---
# Rubric

Judge the cost of reaching the result from the header (duration, cost, tool calls) and the timeline. Compare with what a competent engineer with the same tools would have needed for a change of this size; the diff shows the size.

Count:

- **Landing rounds.** Each `factory pr-land` call after the first. A round caused by exit 10 (red checks) that the local gate would have caught is the worker's waste. A round caused by exit 11 (the base branch moved) is the factory's, not the worker's: mention it, but do not lower the label for it alone.
- **Check runs.** The repository's gate (for example `mise run check`) run again with no file changed since its last green run.
- **Rework.** Files edited, reverted and edited again; a review finding or CI failure fixed more than once.
- **Information gathering.** The same file read or the same search run several times; whole large files read where a search would do.
- **Flailing.** A failing command retried unchanged; guessing where the code or docs would have answered.
- **Waiting.** Long stretches of polling instead of one blocking wait.

A long run is not waste by itself: a fresh worktree compiles from scratch and CI takes the time it takes.

# Reason

One to three sentences naming the main source of waste with a rough count (three landing rounds, four repeated reads) and the likely fixable cause: a missing check, an unclear plan step, a flaky test.
