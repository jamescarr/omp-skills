import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import type { ExecResult } from "./exec.ts";
import {
  type CheckRow,
  type RunRow,
  billingAnnotation,
  classifyChecks,
  decisiveMainRuns,
  mainHealth,
  mainHealthCommand,
  prLandCommand,
  summarizePushRuns,
  unstartedJobs,
} from "./land.ts";

const REPO = "/repo";
const REPO_JSON = JSON.stringify({
  nameWithOwner: "o/r",
  defaultBranchRef: { name: "main" },
  isPrivate: true,
});

interface Route {
  match: (cmd: string, args: string[]) => boolean;
  result: ExecResult | ((cmd: string, args: string[]) => ExecResult | Promise<ExecResult>);
}

interface FakeCtx extends Ctx {
  calls: string[];
}

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: "" };
}

function matches(cmd: string, ...prefix: string[]): Route["match"] {
  return (candidate, args) => candidate === cmd && prefix.every((value, index) => args[index] === value);
}

/** A ctx whose clock only moves through `sleep`, so waits are instant and deterministic. */
function fakeCtx(routes: Route[], env: Record<string, string | undefined> = {}): FakeCtx {
  const calls: string[] = [];
  let time = 1_760_000_000_000;
  return {
    calls,
    exec: async (cmd, args) => {
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      const route = routes.find((candidate) => candidate.match(cmd, args));
      if (route === undefined) throw new Error(`unexpected command: ${line}`);
      return typeof route.result === "function" ? await route.result(cmd, args) : route.result;
    },
    env: { TMPDIR: tmpdir(), ...env },
    paths: pathsFor("/home/test"),
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    progress: () => {},
    fetch: async () => {
      throw new Error("fetch is not used here");
    },
    cwd: REPO,
  };
}

/** Checkout and repository lookup routes; `pullRequestWorkflow` adds a PR-triggered workflow at origin/<head>. */
function repoRoutes(pullRequestWorkflow = false): Route[] {
  const routes: Route[] = [
    { match: matches("git", "-C", REPO, "rev-parse", "--verify"), result: ok("aaa111\n") },
    { match: matches("git", "-C", REPO, "rev-parse"), result: ok(`${REPO}\n`) },
    { match: matches("gh", "repo", "view"), result: ok(REPO_JSON) },
    { match: matches("git", "-C", REPO, "fetch"), result: ok("") },
    { match: matches("git", "-C", REPO, "merge-base"), result: ok("") },
    {
      match: matches("git", "-C", REPO, "ls-tree"),
      result: ok(pullRequestWorkflow ? ".github/workflows/ci.yml\n.github/workflows/rel.yaml\n" : ""),
    },
  ];
  if (pullRequestWorkflow) {
    routes.push({
      match: matches("git", "-C", REPO, "show"),
      result: ok("name: CI\non:\n  pull_request:\n    paths-ignore: ['docs/**']\n"),
    });
  }
  return routes;
}

/**
 * A head that does not contain `origin/main`: the fork point `fff000`, then what each side changed since it.
 * Put these before `repoRoutes()`, whose catch-all `merge-base` route answers first otherwise.
 * `ancestor` false leaves the `--is-ancestor` route to the caller.
 */
function behindRoutes(changed: { base: string[]; pr: string[] }, ancestor = true): Route[] {
  const lines = (paths: string[]) => ok(paths.map((path) => `${path}\n`).join(""));
  const routes: Route[] = [
    { match: matches("git", "-C", REPO, "merge-base", "origin/main"), result: ok("fff000\n") },
    { match: matches("git", "-C", REPO, "diff", "--name-only", "--no-renames", "fff000", "aaa111"), result: lines(changed.pr) },
    { match: matches("git", "-C", REPO, "diff", "--name-only", "--no-renames", "fff000", "origin/main"), result: lines(changed.base) },
  ];
  if (ancestor) {
    routes.unshift({
      match: matches("git", "-C", REPO, "merge-base", "--is-ancestor"),
      result: { code: 1, stdout: "", stderr: "" },
    });
  }
  return routes;
}

/** `gh pr view` answers with each entry in turn, then repeats the last one. */
function viewRoute(views: Array<Record<string, unknown>>): Route {
  let call = 0;
  return {
    match: matches("gh", "pr", "view"),
    result: () => {
      const view = views[Math.min(call, views.length - 1)] ?? {};
      call += 1;
      return ok(JSON.stringify(view));
    },
  };
}

function run(overrides: Partial<RunRow> & { databaseId: number }): RunRow {
  return {
    workflowName: "CI",
    status: "completed",
    conclusion: "success",
    createdAt: "2026-11-19T12:00:00Z",
    headSha: "sha",
    url: `https://github.com/o/r/actions/runs/${overrides.databaseId}`,
    ...overrides,
  };
}

const OPEN_PR: Record<string, unknown> = {
  number: 1,
  url: "https://github.com/o/r/pull/1",
  state: "OPEN",
  isDraft: false,
  isCrossRepository: false,
  headRefName: "plan/x-b1",
  headRefOid: "aaa111",
  baseRefName: "main",
  mergedAt: null,
  mergeCommit: null,
};

const MERGED_PR: Record<string, unknown> = {
  ...OPEN_PR,
  state: "MERGED",
  mergedAt: "2026-11-19T12:00:00Z",
  mergeCommit: { oid: "bbb222" },
};

const NO_CHECKS: ExecResult = { code: 1, stdout: "", stderr: "no checks reported on the 'plan/x-b1' branch" };

const CI_REPO = { root: REPO, nameWithOwner: "o/r", base: "main", isPrivate: true };

const BILLING_MESSAGE =
  "The job was not started because recent account payments have failed or your spending limit needs to be increased. " +
  "Please check the 'Billing & plans' section in your settings";

/** `gh api` routes for a run whose only job never started over billing. */
function billingRoutes(runId: number): Route[] {
  return [
    {
      match: matches("gh", "api", `repos/{owner}/{repo}/actions/runs/${runId}/jobs`),
      result: ok(JSON.stringify({ jobs: [{ id: 900, status: "completed", conclusion: "failure", steps: [] }] })),
    },
    {
      match: matches("gh", "api", "repos/{owner}/{repo}/check-runs/900/annotations"),
      result: ok(JSON.stringify([{ annotation_level: "failure", message: BILLING_MESSAGE }])),
    },
  ];
}

describe("classifyChecks", () => {
  test("counts cancel as failed and skipping only toward the total", () => {
    const checks: CheckRow[] = [
      { name: "a", bucket: "pass", state: "SUCCESS", link: "", workflow: "CI" },
      { name: "b", bucket: "fail", state: "FAILURE", link: "", workflow: "CI" },
      { name: "c", bucket: "cancel", state: "CANCELLED", link: "", workflow: "CI" },
      { name: "d", bucket: "pending", state: "IN_PROGRESS", link: "", workflow: "CI" },
      { name: "e", bucket: "skipping", state: "SKIPPED", link: "", workflow: "CI" },
    ];
    expect(classifyChecks(checks)).toEqual({ pending: 1, failed: 2, passed: 1, total: 5 });
    expect(classifyChecks([])).toEqual({ pending: 0, failed: 0, passed: 0, total: 0 });
  });
});

describe("summarizePushRuns", () => {
  test("reports none when the branch has no push runs", () => {
    expect(summarizePushRuns([])).toEqual({ verdict: "none" });
  });

  test("falls back past a cancelled newest run to the previous completed one", () => {
    const runs = [
      run({ databaseId: 3, createdAt: "2026-11-19T13:00:00Z", conclusion: "cancelled" }),
      run({ databaseId: 2, createdAt: "2026-11-19T12:00:00Z", conclusion: "failure" }),
    ];
    expect(summarizePushRuns(runs)).toEqual({ verdict: "red", url: "https://github.com/o/r/actions/runs/2" });
  });

  test("trusts a newer success over an older failure for the same workflow", () => {
    const runs = [
      run({ databaseId: 1, createdAt: "2026-11-19T10:00:00Z", conclusion: "failure" }),
      run({ databaseId: 2, createdAt: "2026-11-19T11:00:00Z", conclusion: "success" }),
    ];
    expect(summarizePushRuns(runs)).toEqual({ verdict: "green" });
  });

  test("reports pending when a workflow only has unfinished runs", () => {
    const runs = [run({ databaseId: 1, status: "in_progress", conclusion: null })];
    expect(summarizePushRuns(runs)).toEqual({ verdict: "pending" });
  });

  test("lets red win over another workflow still running", () => {
    const runs = [
      run({ databaseId: 1, conclusion: "startup_failure" }),
      run({ databaseId: 2, workflowName: "Nightly", status: "queued", conclusion: null }),
    ];
    expect(summarizePushRuns(runs)).toEqual({ verdict: "red", url: "https://github.com/o/r/actions/runs/1" });
  });

  test("does not stay pending on a workflow whose runs all skipped", () => {
    const runs = [
      run({ databaseId: 1, conclusion: "success" }),
      run({ databaseId: 2, workflowName: "Release", conclusion: "skipped" }),
    ];
    expect(summarizePushRuns(runs)).toEqual({ verdict: "green" });
  });

  test("settle waits for a rerun of the newest failed run instead of trusting an older success", () => {
    const runs = [
      run({ databaseId: 1, createdAt: "2026-11-19T10:00:00Z", conclusion: "success" }),
      run({ databaseId: 2, createdAt: "2026-11-19T11:00:00Z", status: "in_progress", conclusion: null }),
    ];
    expect(summarizePushRuns(runs)).toEqual({ verdict: "green" });
    expect(summarizePushRuns(runs, true)).toEqual({ verdict: "pending" });
  });
});

describe("decisiveMainRuns", () => {
  test("judges the merge by its own merge commit, not an earlier merge's run a few seconds before", () => {
    // V2(e): the previous merge's green run started 34 s before this merge; this merge's run failed.
    const runs = [
      run({ databaseId: 1, createdAt: "2026-11-20T04:29:58Z", headSha: "prev", conclusion: "success" }),
      run({ databaseId: 2, createdAt: "2026-11-20T04:30:32Z", headSha: "mine", conclusion: "failure" }),
    ];
    expect(decisiveMainRuns(runs, "mine").decisive.map((row) => row.databaseId)).toEqual([2]);
  });

  test("waits while the merge commit's run is unfinished; ignores workflows it did not trigger", () => {
    const runs = [
      run({ databaseId: 1, headSha: "mine", status: "in_progress", conclusion: null }),
      run({ databaseId: 2, workflowName: "Docs", headSha: "prev", conclusion: "failure" }),
    ];
    expect(decisiveMainRuns(runs, "mine")).toEqual({ decisive: [], waiting: ["CI"] });
  });

  test("a merge commit run cancelled by a newer push is answered by the next decisive run", () => {
    const runs = [
      run({ databaseId: 10, createdAt: "2026-11-19T12:00:00Z", headSha: "mine", conclusion: "cancelled" }),
      run({ databaseId: 11, createdAt: "2026-11-19T12:00:20Z", headSha: "next", conclusion: "failure" }),
      run({ databaseId: 12, createdAt: "2026-11-19T12:09:00Z", headSha: "later", conclusion: "success" }),
    ];
    expect(decisiveMainRuns(runs, "mine").decisive.map((row) => row.databaseId)).toEqual([11]);
  });
});

describe("mainHealth", () => {
  test("reads push runs on the default branch and names the red run", async () => {
    const ctx = fakeCtx([
      {
        match: matches("gh", "run", "list"),
        result: ok(JSON.stringify([run({ databaseId: 7, conclusion: "timed_out" })])),
      },
    ]);
    const health = await mainHealth(ctx, CI_REPO);
    expect(health.line).toBe("MAIN: red https://github.com/o/r/actions/runs/7");
    expect(health.verdict).toBe("red");
    expect(ctx.calls[0]).toBe(
      "gh run list --branch main --event push --limit 30 --json " +
        "databaseId,workflowName,status,conclusion,createdAt,headSha,url",
    );
  });

  test("exits 13 when red, 0 when green, and 15 after waiting out a pending branch", async () => {
    const red = await mainHealthCommand(["--repo", REPO], fakeCtx([
      ...repoRoutes(),
      {
        match: matches("gh", "run", "list"),
        result: ok(JSON.stringify([run({ databaseId: 7, conclusion: "failure" })])),
      },
    ]));
    expect(red.code).toBe(13);
    expect(red.lines).toEqual(["MAIN: red https://github.com/o/r/actions/runs/7"]);

    const green = await mainHealthCommand(["--repo", REPO], fakeCtx([
      ...repoRoutes(),
      { match: matches("gh", "run", "list"), result: ok(JSON.stringify([run({ databaseId: 8 })])) },
    ]));
    expect(green.code).toBe(0);
    expect(green.lines).toEqual(["MAIN: green"]);

    const pending = fakeCtx([
      ...repoRoutes(),
      {
        match: matches("gh", "run", "list"),
        result: ok(JSON.stringify([run({ databaseId: 9, status: "in_progress", conclusion: null })])),
      },
    ]);
    const waited = await mainHealthCommand(["--repo", REPO, "--wait"], pending);
    expect(waited.code).toBe(15);
    expect(waited.lines).toEqual(["MAIN: pending"]);
    expect(pending.calls.filter((call) => call.startsWith("gh run list")).length).toBeGreaterThan(60);
  });

  test("a run whose jobs never started over billing is no-fuel, exit 16, not red", async () => {
    const ctx = fakeCtx([
      ...repoRoutes(),
      { match: matches("gh", "run", "list"), result: ok(JSON.stringify([run({ databaseId: 46305861170, conclusion: "failure" })])) },
      ...billingRoutes(46305861170),
    ]);
    const outcome = await mainHealthCommand(["--repo", REPO], ctx);
    expect(outcome.code).toBe(16);
    expect(outcome.lines).toEqual(["MAIN: no-fuel https://github.com/o/r/actions/runs/46305861170"]);
  });

  test("a failed job that ran steps, or a non-billing annotation, stays red", () => {
    expect(unstartedJobs([{ id: 1, status: "completed", conclusion: "failure", steps: [{ name: "test" }] }])).toEqual([]);
    expect(unstartedJobs([{ id: 2, status: "completed", conclusion: "cancelled", steps: [] }])).toEqual([]);
    expect(billingAnnotation([{ message: "Process completed with exit code 1." }])).toBeUndefined();
    expect(billingAnnotation([{ message: BILLING_MESSAGE }])).toBe(BILLING_MESSAGE);
  });
});

describe("prLandCommand", () => {
  test("stops at failing checks, saves the failed run log and never merges", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "factory-pr-land-"));
    const failing: CheckRow[] = [
      {
        name: "check",
        bucket: "fail",
        state: "FAILURE",
        link: "https://github.com/o/r/actions/runs/42/job/7",
        workflow: "CI",
      },
    ];
    const ctx = fakeCtx(
      [
        ...repoRoutes(),
        viewRoute([OPEN_PR]),
        { match: matches("gh", "pr", "checks"), result: { code: 1, stdout: JSON.stringify(failing), stderr: "" } },
        { match: matches("gh", "run", "view"), result: ok("mix test failed\n") },
      ],
      { TMPDIR: logDir },
    );
    const outcome = await prLandCommand(["1", "--repo", REPO], ctx);
    const logPath = join(logDir, "factory-pr-land-1-42.log");
    expect(outcome.code).toBe(10);
    expect(outcome.lines).toEqual([
      `ERROR check check https://github.com/o/r/actions/runs/42/job/7 log=${logPath}`,
      "LAND: not-merged reason=checks-failed",
    ]);
    expect(readFileSync(logPath, "utf8")).toBe("mix test failed\n");
    expect(ctx.calls.some((call) => call.startsWith("gh pr merge"))).toBe(false);
  });

  test("a check whose job never started over billing exits 16 without saving a log or merging", async () => {
    const failing: CheckRow[] = [
      { name: "check", bucket: "fail", state: "FAILURE", link: "https://github.com/o/r/actions/runs/42/job/900", workflow: "CI" },
    ];
    const ctx = fakeCtx([
      ...repoRoutes(),
      viewRoute([OPEN_PR]),
      { match: matches("gh", "pr", "checks"), result: { code: 1, stdout: JSON.stringify(failing), stderr: "" } },
      ...billingRoutes(42),
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO], ctx);
    expect(outcome.code).toBe(16);
    expect(outcome.lines).toEqual([`ERROR actions-billing ${BILLING_MESSAGE}`, "LAND: not-merged reason=no-fuel"]);
    expect(ctx.calls.some((call) => call.startsWith("gh run view"))).toBe(false);
    expect(ctx.calls.some((call) => call.startsWith("gh pr merge"))).toBe(false);
  });

  test("refuses a draft PR before fetching anything", async () => {
    const ctx = fakeCtx([...repoRoutes(), viewRoute([{ ...OPEN_PR, isDraft: true }])]);
    const outcome = await prLandCommand(["1", "--repo", REPO], ctx);
    expect(outcome.code).toBe(21);
    expect(outcome.lines).toEqual(["LAND: not-merged reason=draft"]);
    expect(ctx.calls.some((call) => call.startsWith("git -C /repo fetch"))).toBe(false);
  });

  test("refuses a fork PR by name", async () => {
    const ctx = fakeCtx([
      ...repoRoutes(),
      viewRoute([{ ...OPEN_PR, isCrossRepository: true, headRefName: "someone:plan/x-b1" }]),
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO], ctx);
    expect(outcome.code).toBe(2);
    expect(outcome.lines).toEqual(["LAND: not-merged reason=fork head=someone:plan/x-b1"]);
  });

  test("refuses a PR whose base changed a file it also changes, and fetches both branches by refspec", async () => {
    const ctx = fakeCtx([
      ...behindRoutes({ base: ["src/a.ts", "src/b.ts", "docs/x.md"], pr: ["src/b.ts", "docs/x.md", "test/b.test.ts"] }),
      ...repoRoutes(),
      viewRoute([OPEN_PR]),
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO], ctx);
    expect(outcome.code).toBe(11);
    expect(outcome.lines).toEqual([
      "ERROR behind origin/main changed 2 file(s) this PR also changes: src/b.ts, docs/x.md",
      "LAND: not-merged reason=behind",
    ]);
    expect(ctx.calls).toContain(
      "git -C /repo fetch origin +refs/heads/plan/x-b1:refs/remotes/origin/plan/x-b1 " +
        "+refs/heads/main:refs/remotes/origin/main",
    );
    expect(ctx.calls.some((call) => call.startsWith("gh pr checks"))).toBe(false);
  });

  test("lands a green PR whose base moved only in files it does not change", async () => {
    const ctx = fakeCtx([
      ...behindRoutes({ base: ["src/other.ts"], pr: ["src/mine.ts"] }),
      ...repoRoutes(),
      viewRoute([OPEN_PR, MERGED_PR]),
      { match: matches("gh", "pr", "checks"), result: NO_CHECKS },
      { match: matches("gh", "pr", "merge"), result: ok("") },
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO, "--no-main-watch"], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["LAND: merged https://github.com/o/r/pull/1 bbb222 main=none"]);
    expect(ctx.calls).toContain("gh pr merge 1 --squash --match-head-commit aaa111");
    // The base is refetched and judged again after the checks, so a neighbour's fetch cannot move it unseen.
    expect(ctx.calls.filter((call) => call.startsWith("git -C /repo fetch origin")).length).toBe(2);
  });

  test("refuses after the checks when the base moved into the PR's files meanwhile", async () => {
    let fetches = 0;
    const ctx = fakeCtx([
      {
        match: matches("git", "-C", REPO, "fetch"),
        result: () => {
          fetches += 1;
          return ok("");
        },
      },
      {
        match: matches("git", "-C", REPO, "merge-base", "--is-ancestor"),
        result: () => (fetches < 2 ? ok("") : { code: 1, stdout: "", stderr: "" }),
      },
      ...behindRoutes({ base: ["src/mine.ts"], pr: ["src/mine.ts"] }, false),
      ...repoRoutes(),
      viewRoute([OPEN_PR]),
      { match: matches("gh", "pr", "checks"), result: NO_CHECKS },
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO], ctx);
    expect(outcome.code).toBe(11);
    expect(outcome.lines).toEqual([
      "ERROR behind origin/main changed 1 file(s) this PR also changes: src/mine.ts",
      "LAND: not-merged reason=behind",
    ]);
    expect(ctx.calls.some((call) => call.startsWith("gh pr merge"))).toBe(false);
  });

  test("refuses to merge when a pull_request workflow produced no checks", async () => {
    const ctx = fakeCtx([
      ...repoRoutes(true),
      viewRoute([OPEN_PR]),
      { match: matches("gh", "pr", "checks"), result: NO_CHECKS },
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO, "--appear-timeout", "30"], ctx);
    expect(outcome.code).toBe(12);
    expect(outcome.lines).toEqual(["LAND: not-merged reason=no-checks"]);
    expect(ctx.calls.filter((call) => call.startsWith("gh pr checks")).length).toBeGreaterThan(1);
    expect(ctx.calls.some((call) => call.startsWith("gh pr merge"))).toBe(false);
  });

  test("merges with --allow-no-checks and --no-main-watch after the appear window", async () => {
    const ctx = fakeCtx([
      ...repoRoutes(true),
      viewRoute([OPEN_PR, MERGED_PR]),
      { match: matches("gh", "pr", "checks"), result: NO_CHECKS },
      { match: matches("gh", "pr", "merge"), result: ok("") },
    ]);
    const outcome = await prLandCommand(
      ["1", "--repo", REPO, "--appear-timeout", "0", "--allow-no-checks", "--no-main-watch"],
      ctx,
    );
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["LAND: merged https://github.com/o/r/pull/1 bbb222 main=none"]);
    expect(ctx.calls).toContain("gh pr merge 1 --squash --match-head-commit aaa111");
    expect(ctx.calls.some((call) => call.startsWith("gh run list"))).toBe(false);
  });

  test("waits for GitHub to report the pushed head before judging checks", async () => {
    const ctx = fakeCtx([
      ...repoRoutes(),
      viewRoute([{ ...OPEN_PR, headRefOid: "old000" }, OPEN_PR, OPEN_PR, MERGED_PR]),
      { match: matches("gh", "pr", "checks"), result: NO_CHECKS },
      { match: matches("gh", "pr", "merge"), result: ok("") },
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO, "--no-main-watch"], ctx);
    expect(outcome.code).toBe(0);
    expect(ctx.calls).toContain("gh pr merge 1 --squash --match-head-commit aaa111");
    expect(ctx.calls.some((call) => call.includes("old000"))).toBe(false);
  });

  test("gives up when the PR head never matches the pushed branch", async () => {
    const ctx = fakeCtx([...repoRoutes(), viewRoute([{ ...OPEN_PR, headRefOid: "old000" }])]);
    const outcome = await prLandCommand(["1", "--repo", REPO, "--appear-timeout", "30"], ctx);
    expect(outcome.code).toBe(11);
    expect(outcome.lines).toEqual([
      "ERROR head PR reports old000, origin has aaa111",
      "LAND: not-merged reason=behind",
    ]);
    expect(ctx.calls.some((call) => call.startsWith("gh pr checks"))).toBe(false);
  });

  test("gives up on pending checks at the checks timeout", async () => {
    const pending: CheckRow[] = [
      { name: "check", bucket: "pending", state: "IN_PROGRESS", link: "", workflow: "CI" },
    ];
    const ctx = fakeCtx([
      ...repoRoutes(),
      viewRoute([OPEN_PR]),
      { match: matches("gh", "pr", "checks"), result: { code: 8, stdout: JSON.stringify(pending), stderr: "" } },
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO, "--checks-timeout", "0"], ctx);
    expect(outcome.code).toBe(14);
    expect(outcome.lines).toEqual(["LAND: not-merged reason=checks-timeout"]);
  });

  test("reports a default branch that turned red after the merge", async () => {
    const ctx = fakeCtx([
      ...repoRoutes(),
      viewRoute([MERGED_PR]),
      {
        match: matches("gh", "run", "list"),
        result: ok(
          JSON.stringify([
            run({ databaseId: 8, headSha: "aaa000", conclusion: "success", createdAt: "2026-11-19T11:59:40Z" }),
            run({ databaseId: 9, headSha: "bbb222", conclusion: "failure", createdAt: "2026-11-19T12:00:20Z" }),
          ]),
        ),
      },
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO], ctx);
    expect(outcome.code).toBe(13);
    expect(outcome.lines).toEqual([
      "ERROR main CI https://github.com/o/r/actions/runs/9",
      "LAND: merged https://github.com/o/r/pull/1 bbb222 main=red",
    ]);
    expect(ctx.calls.some((call) => call.startsWith("gh pr merge"))).toBe(false);
  });

  test("reports main=none when no push run appears for the merge", async () => {
    const ctx = fakeCtx([
      ...repoRoutes(),
      viewRoute([MERGED_PR]),
      { match: matches("gh", "run", "list"), result: ok("[]") },
    ]);
    const outcome = await prLandCommand(["1", "--repo", REPO, "--appear-timeout", "0"], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["LAND: merged https://github.com/o/r/pull/1 bbb222 main=none"]);
  });
});
