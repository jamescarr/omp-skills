import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import {
  type WorktreeFacts,
  briefVerdict,
  classifyWorktree,
  dirtyPaths,
  failingLineCount,
  logIsFailing,
  notifyVerdict,
  parseWorktrees,
  reviewDepthVerdict,
  runDoctor,
  syncVerdict,
} from "./doctor.ts";

const DAY = 86_400_000;

function facts(overrides: Partial<WorktreeFacts> = {}): WorktreeFacts {
  return {
    repo: "/repo",
    path: "/repo.plan-loop/b1",
    branch: "plan/x-b1",
    tip: "abc",
    dirty: 0,
    newestDirtyAgeMs: null,
    lastCommitAgeMs: DAY,
    mergedHeadOids: [],
    commitsBeyondBase: 3,
    ...overrides,
  };
}

test("the launchd log heuristic counts only the last 20 lines", () => {
  const oldFailures = Array.from({ length: 15 }, () => "error: cluster unreachable");
  const nineRecent = Array.from({ length: 9 }, () => "failed: boom");
  const quiet = Array.from({ length: 11 }, () => "ok");
  const lines = [...oldFailures, ...nineRecent, ...quiet];

  expect(failingLineCount(lines)).toBe(9);
  expect(logIsFailing(lines)).toBe(false);
  expect(logIsFailing([...oldFailures, "failed: ten", ...nineRecent, ...quiet.slice(1)])).toBe(true);
  expect(logIsFailing(["not known", ...Array.from({ length: 25 }, () => "ok")])).toBe(false);
});

test("a dirty worktree is only stale once its newest change is over a week old", () => {
  const stale = classifyWorktree(facts({ dirty: 2, newestDirtyAgeMs: 8 * DAY, lastCommitAgeMs: 20 * DAY }));
  expect(stale.cls).toBe("dirty-stale");
  expect(stale.severity).toBe("fail");
  expect(stale.summary).toContain("2 uncommitted changes");
  expect(stale.fix).toContain("git -C /repo.plan-loop/b1 add -A");

  const fresh = classifyWorktree(facts({ dirty: 1, newestDirtyAgeMs: DAY }));
  expect(fresh.cls).toBe("active");
  expect(fresh.severity).toBe("ok");
});

test("a clean worktree is merged-clean only when the merged PR is its tip or it holds nothing extra", () => {
  const sameTip = classifyWorktree(facts({ mergedHeadOids: ["abc"], lastCommitAgeMs: 30 * DAY }));
  expect(sameTip.cls).toBe("merged-clean");
  expect(sameTip.severity).toBe("warn");
  expect(sameTip.fix).toBe("factory gc --apply");

  const nothingExtra = classifyWorktree(facts({ mergedHeadOids: ["other"], commitsBeyondBase: 0 }));
  expect(nothingExtra.cls).toBe("merged-clean");

  const differentTip = classifyWorktree(facts({ mergedHeadOids: ["other"], commitsBeyondBase: 2 }));
  expect(differentTip.cls).toBe("active");

  const mergedButDirty = classifyWorktree(facts({ dirty: 1, newestDirtyAgeMs: DAY, mergedHeadOids: ["abc"] }));
  expect(mergedButDirty.cls).toBe("active");
});

test("an idle worktree is reported with the command that removes it", () => {
  const idle = classifyWorktree(facts({ lastCommitAgeMs: 20 * DAY }));
  expect(idle.cls).toBe("idle");
  expect(idle.severity).toBe("warn");
  expect(idle.summary).toContain("last commit 20d ago");
  expect(idle.fix).toBe("git -C /repo worktree remove /repo.plan-loop/b1");

  expect(classifyWorktree(facts({ lastCommitAgeMs: 2 * DAY })).cls).toBe("active");
});

test("worktree porcelain and status parsing keep the data gc acts on", () => {
  const entries = parseWorktrees(
    [
      "worktree /repo",
      "HEAD aaa",
      "branch refs/heads/main",
      "",
      "worktree /repo.plan-loop/b3",
      "HEAD bbb",
      "branch refs/heads/plan/x-b3",
      "",
      "worktree /repo.detached",
      "HEAD ccc",
      "detached",
      "",
    ].join("\n"),
  );

  expect(entries.map((entry) => entry.branch)).toEqual(["main", "plan/x-b3", null]);
  expect(dirtyPaths(" M a.txt\n?? dir/\nR  old.txt -> new.txt\n")).toEqual(["a.txt", "dir/", "new.txt"]);
});

test("the notify check fails when the last notification reached nobody and warns when it only reached the inbox", () => {
  const inboxOnly = notifyVerdict(false, '{"title":"brief","delivered":true,"via":"github"}');
  expect(inboxOnly.severity).toBe("warn");
  expect(inboxOnly.summary).toContain("inbox issue only");
  expect(notifyVerdict(false, undefined).severity).toBe("warn");
  expect(notifyVerdict(true, undefined).severity).toBe("ok");
  const lost = notifyVerdict(true, '{"ts":"2026-11-22T13:33:03.015Z","level":"info","title":"Factory brief 2026-11-22","delivered":false}');
  expect(lost.severity).toBe("fail");
  expect(lost.summary).toContain("Factory brief 2026-11-22");
  expect(notifyVerdict(false, '{"title":"x","delivered":false}').fix).toContain("gh auth status");
  expect(notifyVerdict(true, '{"title":"x","delivered":true}').severity).toBe("ok");
  expect(notifyVerdict(true, "garbage").severity).toBe("warn");
});

test("the brief check fails when the newest Factory brief row is older than a missed daily run, whatever came after it", () => {
  const now = Date.parse("2026-12-06T23:00:00Z");
  // 2026-11-29..12-06: eight scheduled runs on an empty DeepSeek balance; alerts kept arriving, briefs did not.
  const rows = [
    '{"ts":"2026-11-28T13:32:36.639Z","level":"info","title":"Factory brief 2026-11-28","delivered":false}',
    '{"ts":"2026-12-06T21:11:54.443Z","level":"warn","title":"blocked: dark-factory-phase-1 b27","delivered":true,"via":"github"}',
  ];
  const silent = briefVerdict(rows, now);
  expect(silent.severity).toBe("fail");
  expect(silent.summary).toContain("Factory brief 2026-11-28, 8d ago");
  expect(silent.fix).toContain("orca automations");
  const fresh = briefVerdict([...rows, '{"ts":"2026-12-06T13:31:00.000Z","title":"Factory brief 2026-12-06","delivered":true,"via":"github"}'], now);
  expect(fresh.severity).toBe("ok");
  expect(briefVerdict(["garbage", ""], now).severity).toBe("fail");
  expect(briefVerdict([], now).summary).toContain("never written");
  expect(briefVerdict(['{"title":"Factory brief 2026-12-06"}'], now).severity).toBe("warn");
});

test("the sync check catches a checkout left behind origin/main even when last-sync matches it", () => {
  const base = { root: "/omps", head: "aaaa1111", synced: "aaaa1111", published: "aaaa1111", publishedContained: true };
  expect(syncVerdict(base).severity).toBe("ok");
  // 2026-11-27: the checkout sat on the merged feature branch, 8 commits behind main, with last-sync == HEAD.
  const behind = syncVerdict({ ...base, published: "bbbb2222", publishedContained: false });
  expect(behind.severity).toBe("warn");
  expect(behind.summary).toContain("behind origin/main bbbb2222");
  expect(behind.fix).toContain("git switch main && git pull --ff-only origin main");
  expect(syncVerdict({ ...base, synced: "cccc3333" }).summary).toContain("agent files are from cccc3333");
  expect(syncVerdict({ ...base, synced: undefined }).severity).toBe("warn");
  expect(syncVerdict({ ...base, published: undefined }).severity).toBe("ok");
});

test("doctor --only sync reads origin/main from the remote; an unknown remote commit means behind", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-doctor-sync-"));
  try {
    mkdirSync(join(home, ".local", "state", "factory"), { recursive: true });
    writeFileSync(join(home, ".local", "state", "factory", "last-sync"), "aaaa1111\n");
    const ctx: Ctx = {
      exec: async (cmd, args) => {
        if (cmd === "git" && args.includes("rev-parse")) return { code: 0, stdout: "aaaa1111\n", stderr: "" };
        if (cmd === "git" && args.includes("ls-remote")) {
          return { code: 0, stdout: "bbbb2222\trefs/heads/main\n", stderr: "" };
        }
        // The remote commit was never fetched, so git cannot even resolve it.
        if (cmd === "git" && args.includes("merge-base")) {
          return { code: 128, stdout: "", stderr: "fatal: Not a valid commit name bbbb2222" };
        }
        throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
      },
      env: {},
      paths: pathsFor(home),
      now: () => 0,
      sleep: async () => {},
      progress: () => {},
      fetch: async () => new Response(""),
      cwd: home,
    };
    const [row] = await runDoctor(ctx, "sync");
    expect(row?.severity).toBe("warn");
    expect(row?.summary).toContain("behind origin/main bbbb2222");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the review-depth check fails below depth 2, where plan-workers have no task tool", () => {
  // 2026-12-05: at depth 1 the company-sim workers had no `task` tool, so 42 PRs merged on self-review only.
  const low = reviewDepthVerdict("1\n");
  expect(low.severity).toBe("fail");
  expect(low.fix).toBe("omp config set task.maxRecursionDepth 2");
  expect(reviewDepthVerdict("2").severity).toBe("ok");
  expect(reviewDepthVerdict("-1").severity).toBe("ok");
  expect(reviewDepthVerdict(undefined).severity).toBe("warn");
  expect(reviewDepthVerdict("x").severity).toBe("warn");
});
