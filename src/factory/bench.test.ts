import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { type TrialResult, benchCommand } from "./bench.ts";
import { type Ctx, pathsFor } from "./ctx.ts";
import type { Exec, ExecResult } from "./exec.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-15T10:00:00.000Z");
const SHA = "a".repeat(40);
const MERGE = "b".repeat(40);
const PR = "https://github.com/jamescarr/truebook/pull/109";
const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });

const PLAN = [
  "# Plan",
  "- [ ] **1 — Do it** Done when: it is done.",
  "  *Proof:* run it → ok.",
  "- [ ] **2 — Other**",
  "",
  "### 1. Do it in full",
  "Proof: run the long command.",
  "",
  "### 2. Other",
  "text",
].join("\n");

const SUITE = `name: Routing
worker: plan-worker
correctnessScorer:
  model: anthropic/claude-sonnet-5-5
configurations:
  - name: fable-opus
    workers:
      - worker: plan-worker
        harness:
          type: omp
          model: anthropic/claude-fable-5-2
        x-omp:
          thinking: high
          prewalkInto: anthropic/claude-opus-5-5
  - name: opus-sonnet
    workers:
      - worker: plan-worker
        harness:
          type: omp
          model: anthropic/claude-opus-5-5
        x-omp:
          prewalkInto: anthropic/claude-sonnet-5-5
tasks:
  - first
`;

const TASK = `title: First
prompt: |-
  - [ ] **1 — Do it** Done when: it is done.
successCriteria: "Done when: it is done."
startingRepoRefs:
  - github.com:jamescarr/truebook@${SHA}
x-omp:
  planPath: docs/plans/p.md
  bullet: 1
  base: main
`;

const SCORER = `---
name: Quality
workers:
  - plan-worker
model: anthropic/claude-sonnet-5-5
labels:
  - value: good
    score: 1
  - value: bad
    score: 0
passingScore: 0.5
---
# Rubric

Judge it.
`;

interface Options {
  /** Used fraction per `omp usage` call; the last one repeats. */
  fuel?: number[];
  loopRunning?: boolean;
  /** Models the trial's top-level transcript reports. */
  mainModels?: string[];
  /** Replies for judge calls, then the default `good`. */
  judge?: ExecResult[];
  failClone?: boolean;
  prState?: string;
  prBody?: string;
  planText?: string;
  extraFiles?: Record<string, string>;
  noUsage?: boolean;
  /** `gh repo view` fails, as it does when the login has lapsed. */
  ghFails?: boolean;
}

interface World {
  home: string;
  state: string;
  spec: string;
  root: string;
  ctx: Ctx;
  calls: Array<{ cmd: string; args: string[]; cwd?: string }>;
  /** The digest each judge call was given, read while its `@file` existed. */
  judged: string[];
}

function world(opts: Options = {}): World {
  const home = mkdtempSync(join(tmpdir(), "bench-"));
  temps.push(home);
  const spec = join(home, "checkout", "factory");
  const root = join(home, "src", "truebook");
  mkdirSync(root, { recursive: true });
  const files: Record<string, string> = {
    "../.rulesync/subagents/plan-worker.md": "---\nname: plan-worker\nomp:\n  model: x\n---\nYou own one bullet.\n",
    "scorers/quality/scorer.md": SCORER,
    "benchmarks/routing/suite.yaml": SUITE,
    "benchmarks/routing/tasks/first.yaml": TASK,
    ...opts.extraFiles,
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(spec, rel)), { recursive: true });
    writeFileSync(join(spec, rel), content);
  }
  mkdirSync(join(home, ".config", "factory"), { recursive: true });
  writeFileSync(join(home, ".config", "factory", "repos.yml"), `repos:\n  - path: ${root}\n`);

  const calls: World["calls"] = [];
  const judged: string[] = [];
  const fuel = [...(opts.fuel ?? [0.2])];
  const judgeReplies = [...(opts.judge ?? [])];
  const exec: Exec = async (cmd, args, o) => {
    calls.push({ cmd, args, cwd: o?.cwd });
    if (cmd === "pgrep") return { code: opts.loopRunning ? 0 : 1, stdout: "", stderr: "" };
    if (cmd === "omp" && args[0] === "usage") {
      if (opts.noUsage) return { code: 1, stdout: "", stderr: "no credentials" };
      const fraction = fuel.length > 1 ? (fuel.shift() as number) : (fuel[0] as number);
      return ok(JSON.stringify({ reports: [{ limits: [{ id: "a", label: "Claude 7 Day", amount: { usedFraction: fraction } }] }] }));
    }
    if (cmd === "omp" && args.includes("--no-session")) {
      const file = args.find((a) => a.startsWith("@"))?.slice(1);
      if (file !== undefined) judged.push(readFileSync(file, "utf8"));
      return judgeReplies.shift() ?? ok(JSON.stringify({ label: args.some((a) => a.includes('"pass"')) ? "pass" : "good", reason: "judged" }));
    }
    if (cmd === "omp") {
      const dir = args[args.indexOf("--session-dir") + 1] as string;
      const main = join(dir, "2026-12-15T10-00-00-000Z_abc.jsonl");
      mkdirSync(join(dir, "2026-12-15T10-00-00-000Z_abc"), { recursive: true });
      const entry = (model: string, ts: string) =>
        JSON.stringify({ type: "message", timestamp: ts, message: { role: "assistant", model, usage: { totalTokens: 100, cost: { total: 0.5 } }, content: [{ type: "toolCall", name: "bash", arguments: { command: "mise run check" } }] } });
      writeFileSync(main, (opts.mainModels ?? ["claude-fable-5-2", "claude-opus-5-5"]).map((m, i) => entry(m, `2026-12-15T10:0${i}:00.000Z`)).join("\n"));
      writeFileSync(join(dir, "2026-12-15T10-00-00-000Z_abc", "Review.jsonl"), entry("claude-sonnet-5-5", "2026-12-15T10:09:00.000Z"));
      return ok("All done.\nRESULT: bench-done 0123abc\n");
    }
    if (cmd === "gh" && args[0] === "repo") {
      if (opts.ghFails) return { code: 1, stdout: "", stderr: "HTTP 401: Requires authentication\nTry gh auth login" };
      return ok(JSON.stringify({ nameWithOwner: "jamescarr/truebook", defaultBranchRef: { name: "main" }, isPrivate: true }));
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
      return ok(
        JSON.stringify({
          title: "**1 — Do it**   now",
          body: opts.prBody ?? "Plan: docs/plans/p.md, bullet 1\n\nBody",
          state: opts.prState ?? "MERGED",
          mergeCommit: { oid: MERGE },
          baseRefName: "main",
        }),
      );
    }
    if (cmd === "git") {
      const rest = args[0] === "-C" ? args.slice(2) : args;
      const sub = rest[0];
      if (sub === "rev-parse" && rest[1] === "--show-toplevel") return ok(`${args[1]}\n`);
      if (sub === "rev-parse") return ok(`${SHA}\n`);
      if (sub === "clone") {
        if (opts.failClone) return { code: 128, stdout: "", stderr: "fatal: clone failed\nmore" };
        mkdirSync(rest.at(-1) as string, { recursive: true });
        return ok();
      }
      if (sub === "show") return ok(opts.planText ?? PLAN);
      if (sub === "diff" && rest.includes("--numstat")) return ok("3\t1\tlib/x.ex\n-\t-\timg.png\n");
      if (sub === "diff") return ok("diff --git a/lib/x.ex b/lib/x.ex\n+changed\n");
      return ok();
    }
    return { code: 1, stdout: "", stderr: `unexpected ${cmd} ${args.join(" ")}` };
  };
  const ctx: Ctx = {
    exec,
    env: { TMPDIR: "/tmp" },
    paths: pathsFor(home, spec),
    now: () => NOW,
    sleep: async () => {},
    progress: () => {},
    fetch: async () => {
      throw new Error("no network");
    },
    cwd: home,
  };
  return { home, state: ctx.paths.state, spec, root, ctx, calls, judged };
}

const trialCalls = (w: World) => w.calls.filter((c) => c.cmd === "omp" && c.args[0] === "-p" && !c.args.includes("--no-session"));
const judgeCalls = (w: World) => w.calls.filter((c) => c.cmd === "omp" && c.args.includes("--no-session"));
const runDirs = (w: World): string[] => {
  try {
    return readdirSync(join(w.state, "bench", "routing"));
  } catch {
    return [];
  }
};
const resultOf = (w: World, trial: string): TrialResult => {
  const [run] = runDirs(w);
  return JSON.parse(readFileSync(join(w.state, "bench", "routing", run as string, trial, "result.json"), "utf8")) as TrialResult;
};

describe("bench capture", () => {
  test("writes a spec task file from a merged plan PR, started from the merge commit's parent", async () => {
    const w = world();
    rmSync(join(w.spec, "benchmarks/routing/tasks/first.yaml"));
    const outcome = await benchCommand(["capture", "routing", PR, "--slug", "refused-waits"], w.ctx);
    const path = join(w.spec, "benchmarks/routing/tasks/refused-waits.yaml");
    expect(outcome.lines).toEqual([`BENCH: captured ${path}; add "refused-waits" to tasks in benchmarks/routing/suite.yaml`]);
    const doc = parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(doc).toEqual({
      title: "1 — Do it now",
      prompt: "- [ ] **1 — Do it** Done when: it is done.\n  *Proof:* run it → ok.",
      successCriteria:
        "- [ ] **1 — Do it** Done when: it is done.\n  *Proof:* run it → ok.\n\n### 1. Do it in full\nProof: run the long command.",
      tags: ["truebook", "p"],
      startingRepoRefs: [`github.com:jamescarr/truebook@${SHA}`],
      "x-omp": { planPath: "docs/plans/p.md", bullet: 1, base: "main", pr: PR },
    });
    expect(w.calls.some((c) => c.cmd === "git" && c.args.join(" ") === `-C ${w.root} rev-parse ${MERGE}^`)).toBe(true);
    expect(w.calls.some((c) => c.cmd === "git" && c.args.join(" ") === `-C ${w.root} show ${SHA}:docs/plans/p.md`)).toBe(true);
  });

  test("refuses a PR that is not merged, has no Plan line, or whose bullet is already ticked", async () => {
    const open = world({ prState: "OPEN" });
    await expect(benchCommand(["capture", "routing", PR, "--slug", "x"], open.ctx)).rejects.toMatchObject({ code: 1, message: `${PR}: not a merged plan PR` });
    const bare = world({ prBody: "No plan reference here" });
    await expect(benchCommand(["capture", "routing", PR, "--slug", "x"], bare.ctx)).rejects.toThrow("not a merged plan PR");
    const ticked = world({ planText: PLAN.replace("- [ ] **1", "- [x] **1") });
    await expect(benchCommand(["capture", "routing", PR, "--slug", "x"], ticked.ctx)).rejects.toThrow(`bullet 1 is already ticked at ${SHA}`);
    expect(existsSync(join(ticked.spec, "benchmarks/routing/tasks/x.yaml"))).toBe(false);
  });

  test("refuses an existing task file and a repository that is not registered", async () => {
    const w = world();
    await expect(benchCommand(["capture", "routing", PR, "--slug", "first"], w.ctx)).rejects.toThrow("first.yaml already exists");
    const other = world();
    rmSync(join(other.home, ".config", "factory", "repos.yml"));
    await expect(benchCommand(["capture", "routing", PR, "--slug", "y"], other.ctx)).rejects.toThrow(
      "jamescarr/truebook is not registered; run factory adopt <dir>",
    );
  });

  test("says why a registered checkout was skipped instead of only that the repository is not registered", async () => {
    const w = world({ ghFails: true });
    const err = await benchCommand(["capture", "routing", PR, "--slug", "z"], w.ctx).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(`jamescarr/truebook is not registered (could not read ${w.root}: `);
    expect((err as Error).message).toContain("HTTP 401: Requires authentication");
    expect((err as Error).message).toEndWith("; run factory adopt <dir>");
  });
});

describe("bench run gates", () => {
  test("refuses with 31 while a plan loop runs, before reading fuel", async () => {
    const w = world({ loopRunning: true });
    const outcome = await benchCommand(["run", "routing"], w.ctx);
    expect(outcome).toMatchObject({ code: 31, lines: ["BENCH: not started (a plan loop is running)"] });
    expect(w.calls.some((c) => c.args[0] === "usage")).toBe(false);
  });

  test("refuses with 30 at 50% fuel, on unknown fuel, and below an overridden threshold", async () => {
    const at50 = await benchCommand(["run", "routing"], world({ fuel: [0.5] }).ctx);
    expect(at50.code).toBe(30);
    expect(at50.lines[0]).toStartWith("FUEL: stop 50%");
    expect(at50.lines.at(-1)).toBe("BENCH: not started (fuel must read ok below 50%)");
    const unknown = await benchCommand(["run", "routing"], world({ noUsage: true }).ctx);
    expect(unknown.code).toBe(30);
    expect(unknown.lines[0]).toStartWith("FUEL: unknown");
    const strict = world({ fuel: [0.3] });
    strict.ctx.env.FACTORY_BENCH_START_PCT = "20";
    const outcome = await benchCommand(["run", "routing"], strict.ctx);
    expect(outcome.lines.at(-1)).toBe("BENCH: not started (fuel must read ok below 20%)");
    expect(runDirs(strict)).toEqual([]);
  });

  test("49% starts; unknown suite, configuration and task are usage errors", async () => {
    const w = world({ fuel: [0.49] });
    const outcome = await benchCommand(["run", "routing", "--task", "first", "--configuration", "fable-opus"], w.ctx);
    expect(outcome.code).toBe(0);
    await expect(benchCommand(["run", "nope"], w.ctx)).rejects.toMatchObject({ code: 2 });
    await expect(benchCommand(["run", "routing", "--configuration", "nope"], w.ctx)).rejects.toMatchObject({ code: 2 });
    await expect(benchCommand(["run", "routing", "--task", "nope"], w.ctx)).rejects.toMatchObject({ code: 2 });
    await expect(benchCommand(["frobnicate"], w.ctx)).rejects.toMatchObject({ code: 2 });
  });

  test("a spec problem is exit 4, even for a dry run", async () => {
    const w = world({ extraFiles: { "scorers/quality/scorer.md": "nothing" } });
    await expect(benchCommand(["run", "routing", "--dry-run"], w.ctx)).rejects.toMatchObject({ code: 4 });
  });

  test("--dry-run lists each trial's omp call without gates, directories or the prompt", async () => {
    const w = world({ noUsage: true, loopRunning: true });
    const outcome = await benchCommand(["run", "routing", "--dry-run"], w.ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toHaveLength(3);
    expect(outcome.lines[0]).toContain(`first × fable-opus: jamescarr/truebook@${SHA.slice(0, 7)} omp -p --cwd `);
    expect(outcome.lines[0]).toContain("--model anthropic/claude-fable-5-2 --thinking high --prewalk --prewalk-into anthropic/claude-opus-5-5");
    expect(outcome.lines[0]).not.toContain("BENCHMARK TRIAL");
    expect(outcome.lines[1]).toContain("--model anthropic/claude-opus-5-5 --prewalk --prewalk-into anthropic/claude-sonnet-5-5");
    expect(outcome.lines[1]).not.toContain("--thinking");
    expect(outcome.lines[2]).toBe("BENCH: dry-run routing 2 trials");
    expect(w.calls).toEqual([]);
    expect(runDirs(w)).toEqual([]);
  });
});

describe("bench run trials", () => {
  test("a trial runs in a fenced clone with the configuration's models, records the run and judges it", async () => {
    const w = world();
    const outcome = await benchCommand(["run", "routing", "--configuration", "fable-opus"], w.ctx);
    expect(outcome.code).toBe(0);
    const [runId] = runDirs(w);
    expect(runId).toBe("20261215T100000Z");
    expect(outcome.lines.at(-1)).toBe("BENCH: routing 20261215T100000Z 1/2 trials");

    const trial = join(w.state, "bench", "routing", runId as string, "first__fable-opus");
    const argv = (w.calls.filter((c) => c.cmd === "git").map((c) => c.args.join(" ")));
    expect(argv).toContain(`clone --quiet --no-checkout ${w.root} ${join(trial, "repo")}`);
    expect(argv).toContain(`-C ${join(trial, "repo")} checkout --quiet -b bench/first ${SHA}`);
    expect(argv).toContain(`-C ${join(trial, "repo")} update-ref refs/remotes/origin/main ${SHA}`);
    expect(argv).toContain(`-C ${join(trial, "repo")} remote set-url origin ${join(trial, "no-remote")}`);

    const [call] = trialCalls(w);
    expect(call?.cwd).toBe(join(trial, "repo"));
    const args = call?.args ?? [];
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 6)).toEqual([
      "--model",
      "anthropic/claude-fable-5-2",
      "--thinking",
      "high",
      "--prewalk",
      "--prewalk-into",
    ]);
    expect(args[args.indexOf("--prewalk-into") + 1]).toBe("anthropic/claude-opus-5-5");
    expect(args[args.indexOf("--config") + 1]).toBe(join(w.state, "no-advisor.yml"));
    expect(args[args.indexOf("--session-dir") + 1]).toBe(join(trial, "sessions"));
    expect(args[args.indexOf("--max-time") + 1]).toBe("120m");
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(join(trial, "worker.md"));
    expect(readFileSync(join(trial, "worker.md"), "utf8")).toBe("You own one bullet.\n");
    const prompt = args.at(-1) ?? "";
    expect(prompt).toContain(`BULLET_NUM=1; BULLET_TEXT=**1 — Do it** Done when: it is done.; PLAN_PATH=docs/plans/p.md; BASE=main; REPO_ROOT=${join(trial, "repo")}; WORKTREE=${join(trial, "repo")}; BRANCH=bench/first; LOCK=/tmp/plan-loop-truebook.lock.`);

    const result = resultOf(w, "first__fable-opus");
    expect(result).toMatchObject({
      suite: "routing",
      task: "first",
      configuration: "fable-opus",
      model: "anthropic/claude-fable-5-2",
      thinking: "high",
      prewalkInto: "anthropic/claude-opus-5-5",
      repo: "jamescarr/truebook",
      sha: SHA,
      exit: 0,
      status: "done",
      result: "RESULT: bench-done 0123abc",
      diffStat: { files: 2, additions: 3, deletions: 1 },
      tokens: 300,
      toolCalls: 3,
      models: ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"],
      correctness: { label: "pass", score: 1, reason: "judged" },
      scores: [{ scorer: "quality", name: "Quality", label: "good", score: 1, passed: true, reason: "judged" }],
    });
    expect(result.costUsd).toBeCloseTo(1.5, 10);
    expect(readFileSync(join(trial, "diff.patch"), "utf8")).toContain("+changed");
    expect(existsSync(join(trial, "repo"))).toBe(false);
    expect(judgeCalls(w)).toHaveLength(2);
    // A trial has no pull request: the worker's own final answer is where its proof is reported, and every judge reads it.
    expect(w.judged).toHaveLength(2);
    for (const input of w.judged) {
      expect(input).toContain("## Worker report\nAll done.\nRESULT: bench-done 0123abc");
      expect(input).toContain("## Diff");
    }
    // The judge read the diff, the criteria and the task text saved from the plan.
    expect(readFileSync(join(trial, "task.md"), "utf8")).toContain("### 1. Do it in full");
  });

  test("--keep leaves the clone; the second configuration carries its own models and no thinking", async () => {
    const w = world();
    await benchCommand(["run", "routing", "--configuration", "opus-sonnet", "--keep"], w.ctx);
    const [call] = trialCalls(w);
    const args = call?.args ?? [];
    expect(args).not.toContain("--thinking");
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 5)).toEqual([
      "--model",
      "anthropic/claude-opus-5-5",
      "--prewalk",
      "--prewalk-into",
      "anthropic/claude-sonnet-5-5",
    ]);
    const [runId] = runDirs(w);
    expect(existsSync(join(w.state, "bench", "routing", runId as string, "first__opus-sonnet", "repo"))).toBe(true);
  });

  test("a prewalk that never switched is an error even when a subagent ran on the target model", async () => {
    const w = world({ mainModels: ["claude-fable-5-2"] });
    await benchCommand(["run", "routing", "--configuration", "fable-opus"], w.ctx);
    const result = resultOf(w, "first__fable-opus");
    expect(result.status).toBe("error");
    expect(result.result).toBe("prewalk did not switch to anthropic/claude-opus-5-5");
    // The diff is not empty, so the correctness judge still reads what the worker left.
    expect(result.correctness?.label).toBe("pass");
  });

  test("a failed clone is an error trial judged fail without a judge call for correctness", async () => {
    const w = world({ failClone: true });
    const outcome = await benchCommand(["run", "routing", "--configuration", "fable-opus"], w.ctx);
    expect(outcome.code).toBe(0);
    const result = resultOf(w, "first__fable-opus");
    expect(result).toMatchObject({ status: "error", exit: 1, costUsd: 0, correctness: { label: "fail", score: 0 } });
    expect(result.result).toContain("clone");
    expect(trialCalls(w)).toHaveLength(0);
    expect(judgeCalls(w)).toHaveLength(1);
  });

  test("a judge that runs out of fuel pauses the run, leaves correctness null, and --resume judges only that trial", async () => {
    const w = world({ judge: [{ code: 1, stdout: "", stderr: "429 usage limit" }] });
    const paused = await benchCommand(["run", "routing", "--configuration", "fable-opus"], w.ctx);
    expect(paused.code).toBe(30);
    expect(paused.lines.at(-1)).toBe("BENCH: paused routing 20261215T100000Z 0/1 trials; resume: factory bench run routing --resume 20261215T100000Z");
    expect(resultOf(w, "first__fable-opus").correctness).toBeNull();
    expect(trialCalls(w)).toHaveLength(1);

    const resumed = await benchCommand(["run", "routing", "--configuration", "fable-opus", "--resume", "20261215T100000Z"], w.ctx);
    expect(resumed.code).toBe(0);
    expect(trialCalls(w)).toHaveLength(1);
    expect(resultOf(w, "first__fable-opus").correctness?.label).toBe("pass");

    const again = await benchCommand(["run", "routing", "--configuration", "fable-opus", "--resume", "20261215T100000Z"], w.ctx);
    expect(again.code).toBe(0);
    expect(judgeCalls(w)).toHaveLength(3);
    expect(trialCalls(w)).toHaveLength(1);
  });

  test("fuel running out between trials pauses the run with the resume command", async () => {
    // Gate read, then the check before the second trial reads 99%.
    const w = world({ fuel: [0.2, 0.99] });
    const outcome = await benchCommand(["run", "routing"], w.ctx);
    expect(outcome.code).toBe(30);
    expect(outcome.lines.at(-1)).toBe("BENCH: paused routing 20261215T100000Z 1/2 trials; resume: factory bench run routing --resume 20261215T100000Z");
    expect(trialCalls(w)).toHaveLength(1);
  });

  test("--resume needs an existing run directory", async () => {
    await expect(benchCommand(["run", "routing", "--resume", "nope"], world().ctx)).rejects.toMatchObject({ code: 1 });
  });
});

describe("bench report", () => {
  function seed(w: World): string {
    const runId = "20261215T100000Z";
    const trial = (task: string, configuration: string, over: Partial<TrialResult>): void => {
      const dir = join(w.state, "bench", "routing", runId, `${task}__${configuration}`);
      mkdirSync(dir, { recursive: true });
      const result: TrialResult = {
        suite: "routing", runId, task, configuration, worker: "plan-worker", model: "m", thinking: null, prewalkInto: null,
        repo: "o/r", sha: SHA, startedAt: "", endedAt: "", durationMs: 30 * 60_000, exit: 0, status: "done", result: "RESULT: bench-done x",
        diffStat: { files: 1, additions: 1, deletions: 0 }, costUsd: 2, tokens: 1000, toolCalls: 5, models: [],
        correctness: { label: "pass", score: 1, reason: "" },
        scores: [{ scorer: "quality", name: "Quality", label: "good", score: 1, passed: true, reason: "" }],
        ...over,
      };
      writeFileSync(join(dir, "result.json"), JSON.stringify(result));
    };
    trial("first", "fable-opus", {});
    trial("second", "fable-opus", { durationMs: 50 * 60_000, costUsd: 4, tokens: 3000, correctness: { label: "fail", score: 0, reason: "" }, scores: [{ scorer: "quality", name: "Quality", label: "bad", score: 0, passed: false, reason: "" }] });
    trial("first", "opus-sonnet", { status: "error", durationMs: 10 * 60_000, costUsd: 1, tokens: 500, correctness: null, scores: [] });
    return runId;
  }

  test("aggregates each configuration and lays tasks against configurations", async () => {
    const w = world({ extraFiles: { "benchmarks/routing/suite.yaml": SUITE.replace("  - first", "  - first\n  - second"), "benchmarks/routing/tasks/second.yaml": TASK } });
    const runId = seed(w);
    const outcome = await benchCommand(["report", "routing"], w.ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual([
      "| configuration | trials | correct | Quality | median min | cost $ | tokens |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| fable-opus | 2 | 1/2 | 0.50 | 40 | 3.00 | 2000 |",
      "| opus-sonnet | 1 | 0/0 | – | 10 | 1.00 | 500 |",
      "",
      "| task | fable-opus | opus-sonnet |",
      "| --- | --- | --- |",
      "| first | pass 30m $2.00 | error 10m $1.00 |",
      "| second | fail 50m $4.00 | – |",
      `BENCH: routing ${runId} 2/4 trials`,
    ]);
    const json = outcome.json as { suite: string; runId: string; configurations: string[]; trials: unknown[] };
    expect(json).toMatchObject({ suite: "routing", runId, configurations: ["fable-opus", "opus-sonnet"] });
    expect(json.trials).toHaveLength(3);
  });

  test("defaults to the newest run directory, --run picks another, none is exit 1", async () => {
    const w = world();
    await expect(benchCommand(["report", "routing"], w.ctx)).rejects.toMatchObject({ code: 1, message: "no bench runs for routing" });
    seed(w);
    mkdirSync(join(w.state, "bench", "routing", "20270101T000000Z"));
    const newest = await benchCommand(["report", "routing"], w.ctx);
    expect(newest.lines.at(-1)).toBe("BENCH: routing 20270101T000000Z 0/2 trials");
    const older = await benchCommand(["report", "routing", "--run", "20261215T100000Z"], w.ctx);
    expect(older.lines.at(-1)).toBe("BENCH: routing 20261215T100000Z 1/2 trials");
  });
});
