import { describe, expect, test } from "bun:test";
import { blockReason, commandOf, isWorker } from "../../omp/extensions/factory-guard.ts";

describe("blockReason", () => {
  test.each([
    "gh pr merge 3 --squash",
    "cd /x && gh pr merge 3",
    "gh api repos/o/r/pulls/3/merge -X PUT",
    "echo $(gh pr merge 3)",
  ])("blocks merge: %s", (command) => {
    expect(blockReason(command)).toContain("factory pr-land");
  });

  test.each([
    "factory pr-land 3 --repo /x",
    "gh pr view 3",
    'gh pr create --body "never run gh pr merge yourself"',
  ])("allows: %s", (command) => {
    expect(blockReason(command)).toBeUndefined();
  });

  test.each(["git push --force-with-lease", "git push --force origin HEAD", "git push -f"])(
    "blocks force-push: %s",
    (command) => {
      expect(blockReason(command)).toBe("plan-worker never force-pushes.");
    },
  );

  test.each(["git push -u origin HEAD", "git push origin --delete plan/x-b1"])("allows push: %s", (command) => {
    expect(blockReason(command)).toBeUndefined();
  });
});

describe("isWorker", () => {
  test.each(["plan-worker", "plan-worker-lite"])("fences the %s subagent", (name) => {
    expect(isWorker({ agent: { kind: "sub", name, id: "a1" } })).toBe(true);
  });

  test.each([
    { agent: { kind: "sub", name: "reviewer", id: "a2" } },
    { agent: { kind: "main", name: "plan-worker-lite", id: "a3" } },
    {},
  ])("leaves %j alone", (ctx) => {
    expect(isWorker(ctx)).toBe(false);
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
