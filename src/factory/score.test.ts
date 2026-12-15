import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import type { Exec, ExecResult } from "./exec.ts";
import { judge, type JudgeSpec, sampled, type ScoreRow, scoreCommand, summarizeScores } from "./score.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-12T12:00:00.000Z");
const UUID = "01a26851-0d2b-7267-8f10-ccf927d67eae";
const PR = "https://github.com/jamescarr/truebook/pull/110";
const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });

const SPEC: JudgeSpec = {
  name: "Code quality",
  description: "Is it good.",
  labels: [
    { value: "approve", score: 1, description: "Fine." },
    { value: "block", score: 0.2, description: "Not fine." },
  ],
  rubric: "# Rubric\nJudge the diff.",
  model: "anthropic/claude-sonnet-5-5",
};

function scorerMd(name: string, rate: number): string {
  return `---
name: ${name}
workers:
  - plan-worker
model: anthropic/claude-sonnet-5-5
labels:
  - value: good
    score: 1
  - value: bad
    score: 0
passingScore: 0.5
samplingRate: ${rate}
---
# Rubric

Judge ${name}.
`;
}

interface Fixture {
  home: string;
  ctx: Ctx;
  calls: Array<{ cmd: string; args: string[] }>;
  /** Text of the `@file` argument of each judge call, read while the file existed. */
  judged: string[];
  scores: string;
}

const PLAN = [
  "# Plan",
  "- [ ] **1 — Sort again** Done when: one statement.",
  "- [ ] **2 — Retry**",
  "",
  "### 2. Retry in full",
  "Proof: run the thing.",
].join("\n");

/** A temp home with one loop transcript, one real worker run, and scorers `good` (100%) and `never` (0%). */
function fixture(opts: { judgeReplies?: ExecResult[]; usedFraction?: number; scorers?: Record<string, string> } = {}): Fixture {
  const home = mkdtempSync(join(tmpdir(), "score-"));
  temps.push(home);
  const spec = join(home, "repo", "factory");
  const files: Record<string, string> = {
    "../.rulesync/subagents/plan-worker.md": "---\nname: plan-worker\n---\nbody\n",
    ...(opts.scorers ?? { "scorers/good/scorer.md": scorerMd("Good", 100), "scorers/never/scorer.md": scorerMd("Never", 0) }),
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(spec, rel)), { recursive: true });
    writeFileSync(join(spec, rel), content);
  }
  const agent = join(home, ".omp", "agent", "sessions", "proj");
  mkdirSync(agent, { recursive: true });
  const session = join(agent, `2026-12-12T03-34-31-979Z_${UUID}.jsonl`);
  const dispatch = {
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
              { agent: "plan-worker", name: "Bullet1Sort", task: "BULLET_NUM=1; BULLET_TEXT=**1 — Sort again**; PLAN_PATH=docs/plans/p.md; BASE=main" },
              { agent: "reviewer", name: "Reviewer", task: "review" },
            ],
          },
        },
      ],
    },
  };
  const delivered = {
    type: "custom_message",
    timestamp: "2026-12-12T04:26:00.000Z",
    content: [
      `<task-result id="Bullet1Sort" agent="plan-worker" status="completed" model="m" duration="36m26s">\nRESULT: merged ${PR} abc\n</task-result>`,
      `<task-result id="Reviewer" agent="reviewer" status="completed" model="m" duration="1m">\nfine\n</task-result>`,
      `<task-result id="Ghost" agent="plan-worker" status="completed" model="m" duration="1m">\nRESULT: merged https://github.com/o/r/pull/9 abc\n</task-result>`,
    ].join("\n"),
  };
  writeFileSync(session, [dispatch, delivered].map((e) => JSON.stringify(e)).join("\n"));
  utimesSync(session, NOW / 1000, NOW / 1000);
  const worker = join(session.replace(/\.jsonl$/, ""), "Bullet1Sort.jsonl");
  mkdirSync(dirname(worker), { recursive: true });
  writeFileSync(
    worker,
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-12T03:51:00.000Z",
      message: { role: "assistant", model: "claude-opus-5-5", usage: { totalTokens: 10, cost: { total: 0.5 } }, content: [{ type: "toolCall", name: "bash", arguments: { command: "mise run check" } }] },
    }),
  );

  const calls: Fixture["calls"] = [];
  const judged: string[] = [];
  const replies = [...(opts.judgeReplies ?? [])];
  const exec: Exec = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "omp" && args[0] === "usage") {
      const fraction = opts.usedFraction ?? 0.4;
      return ok(JSON.stringify({ reports: [{ limits: [{ id: "a", label: "Claude 7 Day", amount: { usedFraction: fraction } }] }] }));
    }
    if (cmd === "omp") {
      const file = args.find((a) => a.startsWith("@"))?.slice(1);
      if (file !== undefined) judged.push(readFileSync(file, "utf8"));
      return replies.shift() ?? ok(JSON.stringify({ label: "good", reason: "looks fine" }));
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view") return ok(JSON.stringify({ title: "Sort again", body: "Plan: docs/plans/p.md, bullet 2\n\nBody text." }));
    if (cmd === "gh" && args[0] === "pr" && args[1] === "diff") return ok("diff --git a/lib/x.ex b/lib/x.ex\n+changed");
    if (cmd === "gh" && args[0] === "api") return ok(PLAN);
    return { code: 1, stdout: "", stderr: `unexpected ${cmd} ${args.join(" ")}` };
  };
  const ctx: Ctx = {
    exec,
    env: {},
    paths: pathsFor(home, spec),
    now: () => NOW,
    sleep: async () => {},
    progress: () => {},
    fetch: async () => {
      throw new Error("no network");
    },
    cwd: home,
  };
  return { home, ctx, calls, judged, scores: join(home, ".local", "state", "factory", "scores.jsonl") };
}

const judgeCalls = (f: Fixture): number => f.calls.filter((c) => c.cmd === "omp" && c.args[0] !== "usage").length;
const rowsOf = (path: string): ScoreRow[] =>
  readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as ScoreRow);

describe("sampled", () => {
  test("is deterministic and lands near the rate over 2,000 runs", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `run-${i}/Bullet`);
    const picked = ids.filter((id) => sampled(id, "Efficiency", 25));
    expect(ids.filter((id) => sampled(id, "Efficiency", 25))).toEqual(picked);
    expect(picked.length).toBeGreaterThan(400);
    expect(picked.length).toBeLessThan(600);
    expect(ids.every((id) => sampled(id, "Efficiency", 100))).toBe(true);
    expect(ids.some((id) => sampled(id, "Efficiency", 0))).toBe(false);
  });
});

describe("judge", () => {
  test("runs omp headless with the rubric and the digest in one file, and returns the yielded JSON", async () => {
    const f = fixture({ judgeReplies: [ok(`noise\n${JSON.stringify({ label: "block", reason: "x.ex has a bug" })}\n`)] });
    const result = await judge(f.ctx, SPEC, "DIGEST BODY");
    expect(result).toEqual({ label: "block", reason: "x.ex has a bug" });
    const call = f.calls.find((c) => c.cmd === "omp");
    expect(call?.args).toContain("--no-tools");
    expect(call?.args).toContain("--no-session");
    expect(call?.args[call.args.indexOf("--model") + 1]).toBe("anthropic/claude-sonnet-5-5");
    const schema = JSON.parse(call?.args[call.args.indexOf("--output-schema") + 1] ?? "{}");
    expect(schema.properties.label.enum).toEqual(["approve", "block"]);
    const config = call?.args[call.args.indexOf("--config") + 1] ?? "";
    expect(readFileSync(config, "utf8")).toBe("advisor:\n  enabled: false\n");
    const input = f.judged[0] ?? "";
    expect(input).toContain("# Scorer: Code quality");
    expect(input).toContain("- `block`: Not fine.");
    expect(input).toContain("Judge the diff.");
    expect(input.endsWith("---\nDIGEST BODY")).toBe(true);
    const file = call?.args.find((a) => a.startsWith("@"))?.slice(1) ?? "";
    expect(existsSync(file)).toBe(false);
  });

  test("an unknown label is asked for once more; a second bad answer is an error", async () => {
    const bad = ok(JSON.stringify({ label: "maybe", reason: "" }));
    const retried = fixture({ judgeReplies: [bad, ok(JSON.stringify({ label: "approve", reason: "fine" }))] });
    expect(await judge(retried.ctx, SPEC, "d")).toEqual({ label: "approve", reason: "fine" });
    expect(judgeCalls(retried)).toBe(2);
    const stuck = fixture({ judgeReplies: [bad, ok("not json")] });
    expect(await judge(stuck.ctx, SPEC, "d")).toEqual({ error: "judge returned no usable label", fuel: false });
    expect(judgeCalls(stuck)).toBe(2);
  });

  test("a 429 is a fuel failure and is not retried; other failures are not", async () => {
    const limited = fixture({ judgeReplies: [{ code: 1, stdout: "", stderr: "\nError: 429 rate_limit_error: usage limit reached\nstack" }] });
    expect(await judge(limited.ctx, SPEC, "d")).toEqual({ error: "Error: 429 rate_limit_error: usage limit reached", fuel: true });
    expect(judgeCalls(limited)).toBe(1);
    const broken = fixture({ judgeReplies: [{ code: 2, stdout: "", stderr: "unknown model" }] });
    expect(await judge(broken.ctx, SPEC, "d")).toEqual({ error: "unknown model", fuel: false });
  });
});

describe("scoreCommand", () => {
  test("scores a sampled run, quoting the bullet, the plan's section, the PR and the diff to the judge", async () => {
    const f = fixture();
    const outcome = await scoreCommand(["--days", "7"], f.ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines.at(-1)).toBe("SCORE: 1 scored, 1 passed, 0 failed, 0 errors, 0 skipped");
    expect(outcome.lines[2]).toBe(`| ${UUID}/Bullet1Sort | plan-worker | good | good | 1.00 | looks fine |`);
    const rows = rowsOf(f.scores);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ run: `${UUID}/Bullet1Sort`, worker: "plan-worker", pr: PR, scorer: "good", name: "Good", label: "good", score: 1, passed: true });
    // The PR body's "Plan:" line wins over the dispatch: bullet 2 and its section, not bullet 1.
    const input = f.judged[0] ?? "";
    expect(input).toContain("- [ ] **2 — Retry**");
    expect(input).toContain("### 2. Retry in full");
    expect(input).toContain("+changed");
    expect(input).toContain("Sort again");
    expect(input).toContain("mise run check");
    expect(input).toContain("tool calls: 1");
  });

  test("skips pairs already scored, and scores an error row again", async () => {
    const f = fixture();
    await scoreCommand([], f.ctx);
    const again = await scoreCommand([], f.ctx);
    expect(again.lines.at(-1)).toBe("SCORE: 0 scored, 0 passed, 0 failed, 0 errors, 1 skipped");
    expect(judgeCalls(f)).toBe(1);

    const failing = fixture({ judgeReplies: [{ code: 2, stdout: "", stderr: "boom" }] });
    const first = await scoreCommand([], failing.ctx);
    expect(first.lines.at(-1)).toBe("SCORE: 0 scored, 0 passed, 0 failed, 1 errors, 0 skipped");
    expect(rowsOf(failing.scores)[0]).toMatchObject({ label: "error", score: null, passed: null, reason: "boom" });
    const second = await scoreCommand([], failing.ctx);
    expect(second.lines.at(-1)).toBe("SCORE: 1 scored, 1 passed, 0 failed, 0 errors, 0 skipped");
    expect(rowsOf(failing.scores).map((r) => r.label)).toEqual(["error", "good"]);
  });

  test("a failing label counts as failed; --run ignores sampling", async () => {
    const f = fixture({ judgeReplies: [ok(JSON.stringify({ label: "bad", reason: "wrong" }))] });
    const outcome = await scoreCommand(["--run", `${UUID}/Bullet1Sort`, "--scorer", "never"], f.ctx);
    expect(outcome.lines.at(-1)).toBe("SCORE: 1 scored, 0 passed, 1 failed, 0 errors, 0 skipped");
    expect(rowsOf(f.scores)[0]).toMatchObject({ scorer: "never", label: "bad", score: 0, passed: false });
  });

  test("only real worker runs of a scored worker count: no reviewers, no results without a transcript", async () => {
    const f = fixture();
    const outcome = await scoreCommand(["--dry-run"], f.ctx);
    expect(outcome.lines).toEqual([
      "| run | worker | scorer | label | score | reason |",
      "| --- | --- | --- | --- | --- | --- |",
      `| ${UUID}/Bullet1Sort | plan-worker | good | would score | – |  |`,
      "SCORE: dry-run, 1 would score, 0 skipped",
    ]);
    expect(f.calls).toEqual([]);
    expect(existsSync(f.scores)).toBe(false);
  });

  test("--days is the age of the run, not of the transcript file that holds it", async () => {
    // The loop transcript was written just now (a resumed session), but its run ended hours before `now`.
    const f = fixture();
    const outcome = await scoreCommand(["--days", "0", "--dry-run"], f.ctx);
    expect(outcome.lines.at(-1)).toBe("SCORE: dry-run, 0 would score, 0 skipped");
    await expect(scoreCommand(["--days", "0", "--run", `${UUID}/Bullet1Sort`], f.ctx)).rejects.toThrow(
      "no such run in the last 0 days",
    );
  });

  test("a fuel stop before starting exits 30 and judges nothing", async () => {
    const f = fixture({ usedFraction: 0.99 });
    const outcome = await scoreCommand([], f.ctx);
    expect(outcome.code).toBe(30);
    expect(outcome.lines[1]).toBe("SCORE: not started (fuel)");
    expect(judgeCalls(f)).toBe(0);
  });

  test("running out of fuel mid-batch exits 30 and keeps the rows written so far", async () => {
    const f = fixture({
      scorers: { "scorers/a/scorer.md": scorerMd("A", 100), "scorers/b/scorer.md": scorerMd("B", 100) },
      judgeReplies: [ok(JSON.stringify({ label: "good", reason: "r" })), { code: 1, stdout: "", stderr: "429 rate limit" }],
    });
    const outcome = await scoreCommand([], f.ctx);
    expect(outcome.code).toBe(30);
    expect(outcome.lines.at(-1)).toBe("SCORE: 1 scored, 1 passed, 0 failed, 0 errors, 0 skipped; stopped (fuel)");
    expect(rowsOf(f.scores).map((r) => r.scorer)).toEqual(["a"]);
  });

  test("a spec problem is exit 4; an unknown scorer is a usage error; an unknown run is exit 1", async () => {
    const f = fixture({ scorers: { "scorers/x/scorer.md": "no frontmatter" } });
    await expect(scoreCommand([], f.ctx)).rejects.toMatchObject({ code: 4 });
    const g = fixture();
    await expect(scoreCommand(["--scorer", "nope"], g.ctx)).rejects.toMatchObject({ code: 2 });
    await expect(scoreCommand(["--run", "nope/Nope"], g.ctx)).rejects.toMatchObject({ code: 1 });
  });
});

describe("summarizeScores", () => {
  const row = (over: Partial<ScoreRow>): string =>
    JSON.stringify({ ts: "2026-12-10T00:00:00.000Z", run: "r/a", worker: "plan-worker", pr: null, scorer: "code-quality", name: "Code quality", label: "approve", score: 1, passed: true, reason: "", model: "m", ...over });
  const cutoff = Date.parse("2026-12-05T00:00:00.000Z");

  test("ignores error rows, rows before the window and unparsable lines; totals per scorer", () => {
    const text = [
      row({}),
      row({ label: "block", score: 0.2, passed: false, reason: "bug" }),
      row({ label: "error", score: null, passed: null, reason: "boom" }),
      row({ ts: "2026-11-01T00:00:00.000Z" }),
      row({ scorer: "efficiency", name: "Efficiency", label: "direct" }),
      "not json",
    ].join("\n");
    const summary = summarizeScores(text, cutoff);
    expect(summary.scorers).toEqual([
      { scorer: "code-quality", name: "Code quality", scored: 2, passed: 1, mean: 0.6 },
      { scorer: "efficiency", name: "Efficiency", scored: 1, passed: 1, mean: 1 },
    ]);
    expect(summary.failing).toEqual([{ run: "r/a", pr: null, scorer: "code-quality", label: "block", reason: "bug" }]);
  });

  test("failing keeps the five newest", () => {
    const text = Array.from({ length: 7 }, (_, i) =>
      row({ ts: `2026-12-0${i + 1}T12:00:00.000Z`, run: `r/${i}`, label: "block", score: 0, passed: false }),
    ).join("\n");
    expect(summarizeScores(text, 0).failing.map((r) => r.run)).toEqual(["r/6", "r/5", "r/4", "r/3", "r/2"]);
  });

  test("empty text is an empty summary", () => {
    expect(summarizeScores("", 0)).toEqual({ scorers: [], failing: [] });
  });
});
