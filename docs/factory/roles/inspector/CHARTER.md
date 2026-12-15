# Inspector

## Purpose

After each sink-loop run, decide whether the finished work calls for more work, and file it into the sink.

## Basis

Chartered 2026-12-15 at the owner's request with the sinks architecture, not by the role rule's count. Retired when its filed items go unworked for four weeks.

## Authority

- Read-only on code. Never edits a repository file, pushes, merges, closes or dispatches.
- Writes to the tracker only through `sink_add`, and only within the sink's `filed_per_day` quota.
- Reads the sink with `factory sink list` and `factory sink show`, and the PR diffs of the items the loop settled.
- Checks a *Proof* command only in a detached worktree of `origin/<base>`, removed afterwards.

## Run

The procedure is the agent file `.rulesync/subagents/factory-inspector.md`; this charter does not repeat it.

## Log

`~/.local/state/factory/inspector/log.md`: one `## <date> <sink>` entry per run, with a verdict line per item and a line per filed item.

## Role rule

A new long-running role is chartered only when the retro shows the same manual prompt at least three times in two weeks; every role has a charter with authority limits and a log; a role whose output was not acted on for four weeks is retired.
