import { describe, expect, test } from "bun:test";
import { blockReason, commandOf, heartbeatKey, isFenced, isWorker, workerKey } from "../../omp/extensions/factory-guard.ts";

describe("blockReason", () => {
  test.each([
    "gh pr merge 3 --squash",
    "cd /x && gh pr merge 3",
    "gh api repos/o/r/pulls/3/merge -X PUT",
    "echo $(gh pr merge 3)",
    "/opt/homebrew/bin/gh pr merge 3",
    "env /opt/homebrew/bin/gh pr merge 3 --squash",
    "env GH_TOKEN=x gh pr merge 3",
    "command gh pr merge 3",
    "cd /x && /opt/homebrew/bin/gh api repos/o/r/pulls/3/merge -X PUT",
    'gh "pr merge 3"',
    'gh --subcommand "pr merge 3"',
    "gh -j '{\"subcommand\":\"pr merge 3\"}'",
  ])("blocks merge: %s", (command) => {
    expect(blockReason(command)).toContain("factory pr-land");
  });

  test.each([
    "factory pr-land 3 --repo /x",
    "gh pr view 3",
    'gh pr create --body "never run gh pr merge yourself"',
    "/opt/homebrew/bin/gh pr view 3",
    'gh --subcommand "pr view 3"',
    "echo foo/gh pr merge",
    "git commit -m 'docs: why env gh pr merge is blocked'",
  ])("allows: %s", (command) => {
    expect(blockReason(command)).toBeUndefined();
  });

  test.each(["git push --force-with-lease", "git push --force origin HEAD", "git push -f"])(
    "blocks force-push: %s",
    (command) => {
      expect(blockReason(command)).toBe("workers never force-push.");
    },
  );

  test.each(["git push -u origin HEAD", "git push origin --delete plan/x-b1"])("allows push: %s", (command) => {
    expect(blockReason(command)).toBeUndefined();
  });
});

describe("heartbeatKey", () => {
  test("a plan bullet keys by repository and bullet number", () => {
    expect(heartbeatKey("git status # cwd=/r/app.plan-loop/b3")).toBe("app-b3");
  });

  test.each([
    ["git status # cwd=/x/app.plan-loop/i-12", "app-i-12"],
    ["factory pr-land 3 --repo /x/app.plan-loop/i-12", "app-i-12"],
    ["git status # cwd=/x/app.plan-loop/i-san-123", "app-i-san-123"],
  ])("a sink item worktree keys by repository and item ref: %s", (command, key) => {
    expect(heartbeatKey(command)).toBe(key);
  });

  test("a command that names no worktree yields no key", () => {
    expect(heartbeatKey("bun test")).toBeUndefined();
    expect(heartbeatKey("")).toBeUndefined();
  });

  test.each(["W=$R.plan-loop/i-31", 'cd "$R.plan-loop/b3"', "W=$ROOT/../app.plan-loop"])(
    "shell syntax is not a repository directory: %s",
    (command) => {
      expect(heartbeatKey(command)).toBeUndefined();
    },
  );

  test("a path built from a shell variable still keys by the real directory after the last slash", () => {
    expect(heartbeatKey("W=$ROOT/../app.plan-loop/i-31")).toBe("app-i-31");
  });
});

describe("workerKey", () => {
  test("a worker is keyed by its first named worktree and later mentions do not move it", () => {
    const known = new Map<string, string>();
    expect(workerKey(known, "Item31", "bun test")).toBe("Item31");
    expect(workerKey(known, "Item31", "git status # cwd=/x/app.plan-loop/i-31")).toBe("app-i-31");
    expect(workerKey(known, "Item31", "git status # cwd=/x/other.plan-loop/b3")).toBe("app-i-31");
    expect(workerKey(known, "Item31", "")).toBe("app-i-31");
    expect(workerKey(known, "Item32", "git status # cwd=/x/other.plan-loop/b3")).toBe("other-b3");
  });
});

describe("isWorker", () => {
  test.each(["plan-worker", "plan-worker-lite", "sink-worker"])("fences the %s subagent", (name) => {
    expect(isWorker({ agent: { kind: "sub", name, id: "a1" } })).toBe(true);
    expect(isFenced({ agent: { kind: "sub", name, id: "a1" } })).toBe(true);
  });

  test("the inspector is fenced but is not a worker: it owns no worktree and sends no heartbeat", () => {
    const ctx = { agent: { kind: "sub", name: "factory-inspector", id: "a4" } };
    expect(isFenced(ctx)).toBe(true);
    expect(isWorker(ctx)).toBe(false);
  });

  test.each([
    { agent: { kind: "sub", name: "reviewer", id: "a2" } },
    { agent: { kind: "main", name: "plan-worker-lite", id: "a3" } },
    {},
  ])("leaves %j alone", (ctx) => {
    expect(isWorker(ctx)).toBe(false);
    expect(isFenced(ctx)).toBe(false);
  });
});

describe("commandOf", () => {
  test("bash carries the cwd so heartbeats can find the bullet worktree", () => {
    expect(commandOf({ toolName: "bash", input: { command: "git status", cwd: "/r/app.plan-loop/b3" } })).toBe(
      "git status # cwd=/r/app.plan-loop/b3",
    );
  });

  test("gh tool", () => {
    expect(commandOf({ toolName: "gh", input: { subcommand: "pr merge 3" } })).toBe("gh pr merge 3");
  });

  test("write to xd://gh, valid and malformed JSON", () => {
    const content = JSON.stringify({ subcommand: "pr merge 3", args: { squash: true } });
    expect(commandOf({ toolName: "write", input: { path: "xd://gh", content } })).toBe("gh pr merge 3");
    expect(commandOf({ toolName: "write", input: { path: "xd://gh", content: "pr merge 3" } })).toBe("gh pr merge 3");
  });

  test("other tools yield no command", () => {
    expect(commandOf({ toolName: "write", input: { path: "/tmp/x", content: "gh pr merge 3" } })).toBe("");
  });

  test("merge through the gh tool or xd://gh is blocked", () => {
    expect(blockReason(commandOf({ toolName: "gh", input: { subcommand: "pr merge 3" } }))).toBeDefined();
  });
});
