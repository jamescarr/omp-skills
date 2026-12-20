---
name: sink-authoring
description: Use when pointing a factory at a GitHub issue list or a Linear project, writing or changing .factory/sinks.yml, or writing an issue that /sink-loop will work.
targets: ["omp"]
---

# Sink authoring

A sink is a GitHub issue list or a Linear project that `/sink-loop` works through. Each item is planned, implemented, reviewed once and landed by the sink's policy; its outcome is written back to the tracker.

## Point at something

- `/sink-loop <name | URL>` works a sink once. `--epic <ref>` limits it to an epic's children; `--labels a,b` adds labels to a URL sink.
- `factory sink run <name | URL> [--watch]` makes unattended passes; an idle pass starts no agent.
- `factory sink resolve <name | URL>` checks what a name or URL resolves to, without changing anything.
- The built-in sink `factory` is the open issues of this repository labelled `factory`.
- A URL is accepted as: `https://github.com/<owner>/<repo>` (all open issues), `…/issues?q=…`, `…/labels/<label>`, `…/milestone/<n>`, `https://linear.app/<workspace>/project/<slug>`, `https://linear.app/<workspace>/team/<KEY>`.

## `.factory/sinks.yml`

Commit it to the default branch. The factory reads `origin/<base>:.factory/sinks.yml`, not the working tree.

```yaml
sinks:
  bugs:
    kind: github
    labels: [bug]
    trust_label: triaged
    slots: 3
  launch:
    kind: linear
    team: ENG
    project: https://linear.app/acme/project/launch-1a2b3c4d5e6f
    states: [backlog, unstarted]
    land: low-risk
```

| Key | Kinds | Default | Rule |
| --- | --- | --- | --- |
| `kind` | both | required | `github` or `linear` |
| `repo` | github | this repository | `owner/name` |
| `labels` | both | `[]` | github: every label required; linear: any of them |
| `milestone` | github | none | milestone number |
| `query` | github | none | extra issue-search qualifiers, one line |
| `team` | linear | none | team key; `team` or `project` is required |
| `project` | linear | none | project URL, slug or UUID |
| `states` | linear | `[backlog, unstarted]` | dispatchable workflow-state types: `triage`, `backlog`, `unstarted` |
| `filter` | linear | none | raw Linear `IssueFilter` object, ANDed in |
| `work` | both | `implement` | `implement` or `findings` |
| `land` | both | `auto` | `auto`, `low-risk` or `draft` |
| `trust` | github | `[OWNER, MEMBER, COLLABORATOR]` | author associations whose issues and comments count |
| `trust_label` | both | none | an item carrying it is trusted whoever wrote it |
| `slots` | both | `5` | 1–5 items in flight |
| `max_items` | both | `0` | stop a run after settling this many; 0 = no cap |
| `roles` | both | `[inspector]` | subset of `[inspector]` |
| `filed_per_day` | both | `10` | items roles and workers may create in this sink per UTC day |

Unknown keys are errors. `roles` and `filed_per_day` apply to items the factory files on its own (the inspector, a worker's follow-ups); an item the owner files from a session counts toward the day but is never refused. A sink without a label, milestone or project cannot receive new items.

## An item a worker can finish

- Title: one outcome in a short phrase.
- Body, three lines in this order:
  - `*Change:*` what to change, and where.
  - `*Done when:*` what a user can observe from outside the diff. Not a restatement of the change.
  - `*Proof:*` one command and the line it prints.
- One PR. If it needs more than one, split it into children of an epic (`factory sink add … --epic`) with `--after` for order.
- `risk:high` label: the owner merges it. Use it for schema or data changes, pricing, public copy, and anything hard to undo.

## Steering from the tracker

- Answer a `factory: needs the owner` comment with a comment of your own. The next pass picks the item up.
- Remove `factory:blocked` to retry an item.
- Comment on a `factory:review` PR to get it revised. Three revise rounds at most, then the item stays in review.
- Assign yourself to an item to keep the factory off it.
- Use blocked-by links for order.
- `factory sink release <sink> <ref>` clears a `factory:claimed` label left by a stopped run.

## Labels the factory owns

`factory`, `factory:epic`, `factory:claimed`, `factory:blocked`, `factory:needs-owner`, `factory:review`, `factory:triaged`, `risk:high`. Do not apply them by hand except `factory`, `risk:high`, `factory:epic` and `factory:blocked` as described above.

## Don't

- Write acceptance that restates the change.
- Point a sink without a label, milestone or project at roles that should file into it.
- Set `trust_label` to a label an issue template applies by itself: anyone who can file that template becomes trusted.

## Linear access

A personal API key, in `~/.config/factory/linear-api-key` (mode 600) or in `LINEAR_API_KEY`.
