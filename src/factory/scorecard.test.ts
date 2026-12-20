import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import {
  itemLinked,
  median,
  parseSession,
  redHours,
  type RunRow,
  scorecardCommand,
  summarizeNotifyLog,
  summarizeSinkLedger,
} from "./scorecard.ts";

/** One transcript line in the shape omp writes under AGENT/sessions/<project>/. */
function message(role: "user" | "assistant" | "toolResult", text: string): string {
  return JSON.stringify({
    type: "message",
    id: "m1",
    parentId: null,
    timestamp: "2026-11-19T10:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  });
}

function run(workflowName: string, conclusion: string, createdAt: string, updatedAt: string): RunRow {
  return {
    workflowName,
    status: "completed",
    conclusion,
    createdAt,
    updatedAt,
    url: `https://example.test/${workflowName}/${createdAt}`,
  };
}

const NOW = Date.parse("2026-11-19T12:00:00.000Z");

describe("parseSession", () => {
  const planLoop = [
    '{"type":"session","version":3,"id":"abc","timestamp":"2026-11-19T10:00:00.000Z"}',
    message("user", "Run the plan loop for the committed plan `PLAN.md`. You are the orchestrator."),
    message("assistant", "Dispatching bullet 2."),
    message("toolResult", "plan-worker finished\nRESULT: merged https://github.com/o/r/pull/12 32ac06c\n"),
    message("toolResult", "worker stopped\nRESULT: blocked WORKTREE is not a worktree on BRANCH; PR none\n"),
    message("user", "continue"),
  ].join("\n");

  test("counts merges, blocks, reasons and human nudges of a plan-loop run", () => {
    expect(parseSession(planLoop)).toEqual({
      isPlanLoop: true,
      isSinkLoop: false,
      userMessages: 2,
      merged: 1,
      blocked: 1,
      blockedReasons: ["WORKTREE is not a worktree on BRANCH"],
    });
  });

  test("marks a sink-loop run as a sink loop and counts its results", () => {
    const sinkLoop = [
      message("user", "Run the sink loop for `factory --epic 12`. You are the orchestrator."),
      message("toolResult", "sink-worker finished\nRESULT: merged https://github.com/o/r/pull/21 9f8e7d6\n"),
    ].join("\n");
    expect(parseSession(sinkLoop)).toEqual({
      isPlanLoop: false,
      isSinkLoop: true,
      userMessages: 1,
      merged: 1,
      blocked: 0,
      blockedReasons: [],
    });
  });

  test("excludes a session whose first request is not the plan loop", () => {
    const other = [
      message("user", "Add docs/notes.md to this repo and open a PR."),
      message("user", "Run the plan loop for the committed plan `PLAN.md`."),
      message("toolResult", "RESULT: merged https://github.com/o/r/pull/13 abc"),
    ].join("\n");
    expect(parseSession(other)).toEqual({
      isPlanLoop: false,
      isSinkLoop: false,
      userMessages: 2,
      merged: 1,
      blocked: 0,
      blockedReasons: [],
    });
  });

  test("ignores worker-prompt templates quoted in tool output", () => {
    const quoted = [
      message("user", "Run the plan loop for the committed plan `PLAN.md`."),
      message("toolResult", "RESULT: merged <PR url> <merge commit sha from gh pr view <PR>>"),
      message("toolResult", "`RESULT: blocked <one-sentence reason>; PR <url or none>` — on blocked, leave them."),
    ].join("\n");
    const stats = parseSession(quoted);
    expect(stats.merged).toBe(0);
    expect(stats.blocked).toBe(0);
    expect(stats.blockedReasons).toEqual([]);
  });
});

describe("redHours", () => {
  const fail = run("CI", "failure", "2026-11-19T01:00:00.000Z", "2026-11-19T01:05:00.000Z");
  const cancelled = run("CI", "cancelled", "2026-11-19T01:30:00.000Z", "2026-11-19T01:31:00.000Z");
  const success = run("CI", "success", "2026-11-19T03:00:00.000Z", "2026-11-19T03:10:00.000Z");

  test("a cancellation does not end the red gap", () => {
    expect(redHours([fail, cancelled, success], NOW, false)).toBeCloseTo((7_200 - 300) / 3_600, 6);
  });

  test("a failure with no later success counts until now only while the branch is red", () => {
    const soak = run("Soak", "failure", "2026-11-19T10:00:00.000Z", "2026-11-19T10:02:00.000Z");
    expect(redHours([soak], NOW, true)).toBeCloseTo((7_200 - 120) / 3_600, 6);
    expect(redHours([soak], NOW, false)).toBe(0);
  });

  test("overlapping red workflows count once; workflows that only ever cancel count nothing", () => {
    const runs = [
      fail,
      cancelled,
      success,
      // E2E is red 01:30–02:30, inside CI's 01:05–03:00 gap.
      run("E2E", "failure", "2026-11-19T01:20:00.000Z", "2026-11-19T01:30:00.000Z"),
      run("E2E", "success", "2026-11-19T02:30:00.000Z", "2026-11-19T02:40:00.000Z"),
      run("Nightly", "cancelled", "2026-11-19T09:00:00.000Z", "2026-11-19T09:01:00.000Z"),
    ];
    expect(redHours(runs, NOW, false)).toBeCloseTo((7_200 - 300) / 3_600, 6);
  });
});

describe("itemLinked", () => {
  const closes = (numbers: number[]) => ({ closingIssuesReferences: numbers.map((number) => ({ number })) });
  const FACTORY = new Set([12, 34]);

  test("a PR that closes a factory item counts", () => {
    expect(itemLinked([closes([12])], FACTORY)).toHaveLength(1);
  });

  test("one factory item among several closed issues is enough", () => {
    expect(itemLinked([closes([7, 34])], FACTORY)).toHaveLength(1);
  });

  test("a PR that closes only non-factory issues does not count", () => {
    expect(itemLinked([closes([7, 8])], FACTORY)).toHaveLength(0);
  });

  test("a PR that closes nothing does not count", () => {
    expect(itemLinked([closes([]), {}], FACTORY)).toHaveLength(0);
  });

  test("a repository without factory items has no item work", () => {
    expect(itemLinked([closes([12])], new Set<number>())).toHaveLength(0);
  });
});

describe("median", () => {
  test.each([
    [[], 0],
    [[42], 42],
    [[30, 10, 20], 20],
    [[10, 20], 15],
  ])("median(%p) = %p", (values, expected) => {
    expect(median(values as number[])).toBe(expected);
  });
});

describe("summarizeSinkLedger", () => {
  test("counts settled outcomes inside the window and ignores other events", () => {
    const ledger = [
      { ts: "2026-11-19T11:00:00.000Z", repo: "o/r", sink: "factory", ref: "o/r#1", event: "settled", outcome: "merged" },
      { ts: "2026-11-19T11:10:00.000Z", repo: "o/r", sink: "factory", ref: "o/r#2", event: "settled", outcome: "merged" },
      { ts: "2026-11-19T11:20:00.000Z", repo: "o/r", sink: "factory", ref: "o/r#3", event: "settled", outcome: "review" },
      { ts: "2026-11-19T11:30:00.000Z", repo: "o/r", sink: "factory", ref: "o/r#4", event: "added" },
      { ts: "2026-10-01T09:00:00.000Z", repo: "o/r", sink: "factory", ref: "o/r#5", event: "settled", outcome: "done" },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    expect(summarizeSinkLedger(ledger, NOW - 7 * 86_400_000)).toEqual({ merged: 2, review: 1 });
  });
});

describe("summarizeNotifyLog", () => {
  test("counts fuel stops by title and alerts by level inside the window", () => {
    const log = [
      { ts: "2026-11-19T11:00:00.000Z", level: "alert", title: "fuel: plan-loop paused (ankusa)", body: "x" },
      { ts: "2026-11-19T11:30:00.000Z", level: "warn", title: "blocked: ankusa b4", body: "checks" },
      { ts: "2026-11-19T11:45:00.000Z", level: "info", title: "plan-loop finished (ankusa)", body: "3/3" },
      { ts: "2026-10-01T09:00:00.000Z", level: "alert", title: "fuel: plan-loop not started (drawdown)", body: "y" },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n");
    expect(summarizeNotifyLog(log, NOW - 7 * 86_400_000)).toEqual({ fuelStops: 1, alerts: 1 });
  });
});

describe("scorecardCommand scores table", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A home with no registered repositories, no sessions, and `gh search prs` returning no drafts. */
  function ctxWithScores(rows: object[]): Ctx {
    const home = mkdtempSync(join(tmpdir(), "scorecard-"));
    temps.push(home);
    if (rows.length > 0) {
      const state = join(home, ".local", "state", "factory");
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "scores.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    }
    return {
      exec: async (cmd, args) =>
        cmd === "gh" && args[0] === "search"
          ? { code: 0, stdout: "[]", stderr: "" }
          : { code: 1, stdout: "", stderr: `${cmd}: not scripted` },
      env: {},
      paths: pathsFor(home),
      now: () => NOW,
      sleep: async () => {},
      progress: () => {},
      fetch: async () => {
        throw new Error("no network");
      },
      cwd: home,
    };
  }

  const row = (over: object) => ({
    ts: "2026-11-18T10:00:00.000Z",
    run: "r/a",
    worker: "plan-worker",
    pr: null,
    scorer: "code-quality",
    name: "Code quality",
    label: "approve",
    score: 1,
    passed: true,
    reason: "",
    model: "m",
    ...over,
  });

  test("no rows, no table and no low lines", async () => {
    const outcome = await scorecardCommand([], ctxWithScores([]));
    expect(outcome.lines.some((l) => l.startsWith("| scorer"))).toBe(false);
    expect(outcome.lines.some((l) => l.startsWith("low:"))).toBe(false);
    expect(outcome.lines.at(-1)).toBe("SCORECARD: 7d, 0 repos");
  });

  test("rows add a per-scorer table and the lowest grades, before the SCORECARD line", async () => {
    const outcome = await scorecardCommand(
      [],
      ctxWithScores([
        row({}),
        row({ label: "block", score: 0.2, passed: false, pr: "https://github.com/o/r/pull/9", reason: "no test\nfor the retry path" }),
        row({ label: "error", score: null, passed: null, reason: "boom" }),
        row({ ts: "2026-10-01T00:00:00.000Z", label: "block", score: 0, passed: false, reason: "old" }),
      ]),
    );
    const at = outcome.lines.indexOf("| scorer | scored | pass | mean |");
    expect(at).toBeGreaterThan(0);
    expect(outcome.lines[at - 1]).toBe("");
    expect(outcome.lines.slice(at, at + 4)).toEqual([
      "| scorer | scored | pass | mean |",
      "| --- | --- | --- | --- |",
      "| code-quality | 2 | 50% | 0.60 |",
      "low: https://github.com/o/r/pull/9 code-quality block: no test for the retry path",
    ]);
    expect(outcome.lines.at(-1)).toBe("SCORECARD: 7d, 0 repos");
    expect((outcome.json as { scores: { scorers: unknown[] } }).scores.scorers).toHaveLength(1);
  });
});
