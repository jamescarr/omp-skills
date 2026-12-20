import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptanceSection } from "./plan.ts";
import { parseRuns, renderDigest, runTranscripts, transcriptStats, type TranscriptStats } from "./runs.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "runs-"));
  temps.push(dir);
  return dir;
}

const line = (entry: object): string => JSON.stringify(entry);

/** An assistant entry the way omp writes it: `message.model`, `message.usage`, tool calls in `content`. */
function assistant(ts: string, model: string, total: number, cost: number, calls: object[] = []): string {
  return line({
    type: "message",
    timestamp: ts,
    message: {
      role: "assistant",
      model,
      content: calls.map((call) => ({ type: "toolCall", ...call })),
      usage: { totalTokens: total, cost: { total: cost } },
    },
  });
}

const SESSION = "/s/2026-12-12T03-34-31-979Z_01a26851-0d2b-7267-8f10-ccf927d67eae.jsonl";

const dispatch = line({
  type: "message",
  timestamp: "2026-12-12T03:50:00.000Z",
  message: {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        name: "task",
        arguments: {
          tasks: [
            {
              agent: "plan-worker",
              name: "Bullet1Sort",
              task: "BULLET_NUM=1; BULLET_TEXT=**1 — Sort again** [owner-review]; PLAN_PATH=docs/plans/p.md; BASE=main",
            },
            {
              agent: "plan-worker-lite",
              name: "Bullet7Eval",
              task: "BULLET_NUM=7; BULLET_TEXT=**7 — Eval**; PLAN_PATH=docs/plans/p.md; BASE=main",
            },
          ],
        },
      },
    ],
  },
});

const delivered = [
  '<task-result id="Bullet1Sort" agent="plan-worker" status="completed" model="anthropic/claude-opus-5-5:high" duration="36m26s">',
  "<output>",
  "Quoted template: `RESULT: blocked <one-sentence reason>; PR <url or none>`",
  "RESULT: merged https://github.com/jamescarr/truebook/pull/110 0250cd3",
  "",
  "Summary again.",
  "RESULT: merged https://github.com/jamescarr/truebook/pull/110 0250cd3",
  "</output>",
  "</task-result>",
  '<task-result id="Bullet7Eval" agent="plan-worker-lite" status="completed" model="anthropic/claude-opus-5-5:high" duration="1h9m">',
  "<output>",
  "RESULT: blocked CI would not start; PR https://github.com/jamescarr/truebook/pull/108",
  "</output>",
  "</task-result>",
].join("\n");

describe("parseRuns", () => {
  const asyncResult = line({
    type: "custom_message",
    timestamp: "2026-12-12T04:26:27.743Z",
    content: delivered,
  });
  const waitResult = line({
    type: "message",
    timestamp: "2026-12-12T04:30:00.000Z",
    message: { role: "toolResult", content: [{ type: "text", text: delivered }] },
  });

  test("one run per task-result block, with the dispatch's bullet and the closing RESULT line", () => {
    const runs = parseRuns(SESSION, [dispatch, asyncResult].join("\n"));
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual({
      id: "01a26851-0d2b-7267-8f10-ccf927d67eae/Bullet1Sort",
      session: SESSION,
      name: "Bullet1Sort",
      worker: "plan-worker",
      status: "completed",
      model: "anthropic/claude-opus-5-5:high",
      durationMs: (36 * 60 + 26) * 1000,
      bullet: 1,
      bulletText: "**1 — Sort again** [owner-review]",
      planPath: "docs/plans/p.md",
      result: "RESULT: merged https://github.com/jamescarr/truebook/pull/110 0250cd3",
      prUrl: "https://github.com/jamescarr/truebook/pull/110",
      endedAt: Date.parse("2026-12-12T04:26:27.743Z"),
    });
    expect(runs[1]).toMatchObject({
      worker: "plan-worker-lite",
      bullet: 7,
      durationMs: 69 * 60 * 1000,
      result: "RESULT: blocked CI would not start; PR https://github.com/jamescarr/truebook/pull/108",
      prUrl: "https://github.com/jamescarr/truebook/pull/108",
    });
  });

  test("a result delivered twice is one run, kept from its first delivery", () => {
    const runs = parseRuns(SESSION, [dispatch, asyncResult, waitResult].join("\n"));
    expect(runs.map((r) => r.id)).toEqual([
      "01a26851-0d2b-7267-8f10-ccf927d67eae/Bullet1Sort",
      "01a26851-0d2b-7267-8f10-ccf927d67eae/Bullet7Eval",
    ]);
    expect(runs[0]?.endedAt).toBe(Date.parse("2026-12-12T04:26:27.743Z"));
  });

  test("a result whose dispatch is in another file has no bullet; template-only output has no result", () => {
    const only = line({
      type: "custom_message",
      content:
        '<task-result id="Lost" agent="plan-worker" status="failed" model="" duration="">\nRESULT: merged <PR url> <sha>\n</task-result>',
    });
    const [run] = parseRuns(SESSION, ["not json", only].join("\n"));
    expect(run).toMatchObject({ bullet: null, bulletText: "", planPath: "", result: "", prUrl: null, durationMs: null, endedAt: 0 });
  });
});

describe("transcriptStats", () => {
  test("adds assistant usage and model_usage, counts tool calls, orders models, times the span", () => {
    const dir = tempDir();
    const main = join(dir, "Worker.jsonl");
    const review = join(dir, "Worker", "Worker.Review.jsonl");
    mkdirSync(join(dir, "Worker"));
    writeFileSync(
      main,
      [
        assistant("2026-12-12T03:50:00.000Z", "claude-fable-5-2", 100, 0.5, [
          { name: "bash", arguments: { command: "git status\nsecond line", i: "x" } },
          { name: "read", arguments: { path: "/repo/AGENTS.md" } },
        ]),
        line({ type: "model_usage", timestamp: "2026-12-12T03:51:00.000Z", usage: { totalTokens: 10, cost: { total: 0.25 } } }),
        assistant("2026-12-12T03:52:00.000Z", "claude-opus-5-5", 200, 1, [{ name: "wait", arguments: { i: "Waiting for CI" } }]),
        assistant("2026-12-12T03:53:00.000Z", "claude-fable-5-2", 1, 0),
        "garbage",
      ].join("\n"),
    );
    writeFileSync(review, assistant("2026-12-12T04:00:00.000Z", "claude-sonnet-5-5", 50, 0.1, [{ name: "read", arguments: {} }]));
    const stats = transcriptStats([main, review]);
    expect(stats.tokens).toBe(361);
    expect(stats.costUsd).toBeCloseTo(1.85, 10);
    expect(stats.toolCalls).toBe(4);
    expect(stats.models).toEqual(["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(stats.startedAt).toBe(Date.parse("2026-12-12T03:50:00.000Z"));
    expect(stats.endedAt).toBe(Date.parse("2026-12-12T04:00:00.000Z"));
    expect(stats.timeline).toEqual([
      "03:50:00 bash git status",
      "03:50:00 read /repo/AGENTS.md",
      "03:52:00 wait Waiting for CI",
    ]);
  });

  test("no files gives zeros and nulls", () => {
    expect(transcriptStats([])).toEqual({ costUsd: 0, tokens: 0, toolCalls: 0, startedAt: null, endedAt: null, models: [], timeline: [] });
  });

  test("runTranscripts lists the worker's transcript first, then its subagents', skipping what is missing", () => {
    const dir = tempDir();
    const session = join(dir, "2026-12-12T03-34-31-979Z_abc.jsonl");
    const base = session.replace(/\.jsonl$/, "");
    mkdirSync(join(base, "W1", "deeper"), { recursive: true });
    writeFileSync(join(base, "W1.jsonl"), "");
    writeFileSync(join(base, "W1", "W1.Review.jsonl"), "");
    writeFileSync(join(base, "W1", "deeper", "W1.Deep.jsonl"), "");
    writeFileSync(join(base, "W1", "W1.Review.md"), "");
    expect(runTranscripts({ session, name: "W1" })).toEqual([
      join(base, "W1.jsonl"),
      join(base, "W1", "W1.Review.jsonl"),
      join(base, "W1", "deeper", "W1.Deep.jsonl"),
    ]);
    expect(runTranscripts({ session, name: "Nope" })).toEqual([]);
  });
});

describe("renderDigest", () => {
  const stats = (timeline: string[]): TranscriptStats => ({
    costUsd: 1.234,
    tokens: 5000,
    toolCalls: timeline.length,
    startedAt: null,
    endedAt: null,
    models: ["claude-opus-5-5", "claude-sonnet-5-5"],
    timeline,
  });

  test("orders the sections and truncates a 70,000-character diff", () => {
    const diff = "+".repeat(70_000);
    const digest = renderDigest({
      title: "Bullet1Sort",
      header: [
        ["worker", "plan-worker"],
        ["status", "completed"],
      ],
      task: "Make it fast.",
      criteria: "Done when: fast.",
      prTitle: "Sort again",
      prBody: "b".repeat(7000),
      diff,
      stats: stats(["03:50:00 bash ls"]),
    });
    expect(digest.startsWith("# Bullet1Sort\nworker: plan-worker\nstatus: completed\ncost: $1.23 | tokens: 5000 | tool calls: 1 | models: claude-opus-5-5, claude-sonnet-5-5\n\n## Task\nMake it fast.")).toBe(true);
    const order = ["## Task", "## Success criteria", "## Pull request", "## Diff", "## Timeline"].map((h) => digest.indexOf(h));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(digest).toContain(`${"+".repeat(60_000)}\n\`\`\`\n[diff truncated: showing 60000 of 70000 characters]`);
    expect(digest).not.toContain("+".repeat(60_001));
    expect(digest).toContain("b".repeat(6000));
    expect(digest).not.toContain("b".repeat(6001));
  });

  test("a worker report is its own section after the pull request and before the diff, cut to 6,000 characters", () => {
    const digest = renderDigest({
      title: "T",
      header: [],
      task: "x",
      prTitle: "PR",
      report: `  Proof printed {1, 1}.\n${"r".repeat(7000)}  `,
      diff: "+a",
      stats: stats([]),
    });
    const order = ["## Pull request", "## Worker report", "## Diff"].map((h) => digest.indexOf(h));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(digest).toContain("## Worker report\nProof printed {1, 1}.");
    expect(digest).not.toContain("r".repeat(6000));
    expect(renderDigest({ title: "T", header: [], task: "x", report: "  \n", stats: stats([]) })).not.toContain("## Worker report");
  });

  test("omits optional sections and says when there is no diff", () => {
    const digest = renderDigest({ title: "T", header: [], task: "x", stats: stats([]) });
    expect(digest).not.toContain("## Success criteria");
    expect(digest).not.toContain("## Pull request");
    expect(digest).toContain("## Diff\nNo diff available.");
  });

  test("a 400-line timeline keeps the first 100 and the last 200", () => {
    const timeline = Array.from({ length: 400 }, (_, i) => `00:00:00 bash step ${i}`);
    const digest = renderDigest({ title: "T", header: [], task: "x", stats: stats(timeline) });
    const lines = digest.split("\n");
    const at = lines.indexOf("## Timeline");
    const body = lines.slice(at + 1);
    expect(body).toHaveLength(301);
    expect(body[0]).toBe("00:00:00 bash step 0");
    expect(body[99]).toBe("00:00:00 bash step 99");
    expect(body[100]).toBe("… 100 tool calls omitted …");
    expect(body[101]).toBe("00:00:00 bash step 200");
    expect(body.at(-1)).toBe("00:00:00 bash step 399");
  });
});

describe("acceptanceSection", () => {
  const plan = [
    "# Plan",
    "- [ ] **1 — A** Done when: x",
    "- [ ] **2 — B**",
    "",
    "### 2. B in full",
    "Done when the thing.",
    "```sh",
    "## not a heading",
    "```",
    "#### detail",
    "more",
    "### 3. C",
    "other",
  ].join("\n");

  test("runs from the numbered heading to the next heading of the same or a higher level", () => {
    expect(acceptanceSection(plan, 2)).toBe(
      "### 2. B in full\nDone when the thing.\n```sh\n## not a heading\n```\n#### detail\nmore",
    );
  });

  test("is empty when there is no such heading; 1 does not match 11", () => {
    expect(acceptanceSection(plan, 1)).toBe("");
    expect(acceptanceSection("## 11. Eleven\nbody", 1)).toBe("");
  });
});
