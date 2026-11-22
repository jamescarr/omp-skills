import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import { gcCommand, planGc } from "./gc.ts";

const NOW = Date.parse("2026-11-19T12:00:00Z");
const DAY = 86_400_000;

interface Reply {
  code?: number;
  stdout?: string;
  stderr?: string;
}

let home = "";
let repoRoot = "";
let loopDir = "";
let mergedViaOrca = "";
let mergedElsewhere = "";
let dirty = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "factory-gc-"));
  repoRoot = join(home, "projects", "ankusa");
  loopDir = join(home, "projects", "ankusa.plan-loop");
  mergedViaOrca = join(home, "orca", "workspaces", "ankusa", "m1");
  mergedElsewhere = join(loopDir, "b2");
  dirty = join(home, "orca", "workspaces", "ankusa", "d1");
  mkdirSync(mergedElsewhere, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const BRANCHES: Record<string, number> = {};
const DIRTY: Record<string, string> = {};

function responder(cmd: string, args: string[]): Reply | undefined {
  const path = args[1] ?? "";
  if (cmd === "which") return { stdout: "/usr/local/bin/orca\n" };
  if (cmd === "git" && args[2] === "rev-parse") return { stdout: `${repoRoot}\n` };
  if (cmd === "git" && args[2] === "worktree") {
    return {
      stdout: [
        `worktree ${repoRoot}`,
        "HEAD m0",
        "branch refs/heads/main",
        "",
        `worktree ${mergedViaOrca}`,
        "HEAD t1",
        "branch refs/heads/plan/m1",
        "",
        `worktree ${mergedElsewhere}`,
        "HEAD t2",
        "branch refs/heads/plan/m2",
        "",
        `worktree ${dirty}`,
        "HEAD t3",
        "branch refs/heads/plan/d1",
        "",
      ].join("\n"),
    };
  }
  if (cmd === "git" && args[2] === "status") return { stdout: DIRTY[path] ?? "" };
  if (cmd === "git" && args[2] === "log") return { stdout: `${Math.floor((NOW - 2 * DAY) / 1000)}\n` };
  if (cmd === "git" && args[2] === "rev-list") return { stdout: "0\n" };
  if (cmd === "gh" && args[0] === "repo") {
    return {
      stdout: JSON.stringify({
        nameWithOwner: "jamescarr/ankusa",
        defaultBranchRef: { name: "main" },
        isPrivate: true,
      }),
    };
  }
  if (cmd === "gh" && args[0] === "pr" && args[1] === "list") {
    const branch = args[args.indexOf("--head") + 1] ?? "";
    const number = BRANCHES[branch];
    if (number === undefined) return { stdout: "[]" };
    const oid = branch === "plan/m1" ? "t1" : "t2";
    return { stdout: JSON.stringify([{ number, headRefOid: oid, url: "https://example.test/pr" }]) };
  }
  if (cmd === "docker") {
    return {
      stdout: JSON.stringify([
        { Name: "gone", ConfigFiles: join(home, "projects", "gone", "docker-compose.yml") },
        { Name: "alive", ConfigFiles: join(repoRoot, "docker-compose.yml") },
      ]),
    };
  }
  return undefined;
}

function ctxFor(): Ctx {
  return {
    exec: async (cmd, args) => {
      const reply = responder(cmd, args);
      if (reply === undefined) throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
      return { code: reply.code ?? 0, stdout: reply.stdout ?? "", stderr: reply.stderr ?? "" };
    },
    env: {},
    paths: pathsFor(home),
    now: () => NOW,
    sleep: async () => {},
    progress: () => {},
    fetch: async () => new Response(""),
    cwd: repoRoot,
  };
}

function seed(): void {
  DIRTY[dirty] = " M leftover.txt\n";
  BRANCHES["plan/m1"] = 7;
  BRANCHES["plan/m2"] = 8;
  mkdirSync(repoRoot, { recursive: true });
  writeFileSync(join(repoRoot, "docker-compose.yml"), "services: {}\n");
  mkdirSync(join(home, ".config", "factory"), { recursive: true });
  writeFileSync(join(home, ".config", "factory", "repos.yml"), `repos:\n  - path: ${repoRoot}\n`);
  const heartbeat = join(home, ".local", "state", "factory", "heartbeat");
  mkdirSync(heartbeat, { recursive: true });
  writeFileSync(join(heartbeat, "ankusa-b1.json"), "{}");
  const old = new Date(NOW - 10 * DAY);
  utimesSync(join(heartbeat, "ankusa-b1.json"), old, old);
  writeFileSync(join(heartbeat, "ankusa-b2.json"), "{}");
}

test("gc reclaims merged worktrees and never touches a dirty one", async () => {
  seed();

  const plan = await planGc(ctxFor(), [repoRoot]);
  const kinds = plan.steps.map((step) => step.kind);

  expect(kinds).toEqual([
    "orca-worktree-rm",
    "git-push-delete",
    "git-worktree-rm",
    "git-branch-delete",
    "git-push-delete",
    "rmdir",
    "compose-down",
    "rm-file",
    "omp-gc",
  ]);
  expect(plan.steps[0]?.path).toBe(mergedViaOrca);
  expect(plan.steps[0]?.text).toContain("via orca");
  expect(plan.steps[5]?.path).toBe(loopDir);
  expect(plan.steps[6]?.project).toBe("gone");
  expect(plan.steps[7]?.text).toContain("ankusa-b1.json");
  expect(plan.steps.some((step) => step.path === dirty)).toBe(false);
  expect(plan.needsYou).toEqual([`${dirty} (1 uncommitted changes)`]);
});

test("gcCommand prints the plan and counts what needs the owner", async () => {
  seed();

  const outcome = await gcCommand([], ctxFor());
  const lines = outcome.lines;
  const json = outcome.json as { steps: unknown[] };

  expect(outcome.code).toBe(0);
  expect(lines.filter((line) => line.startsWith("would ")).length).toBe(9);
  expect(lines.some((line) => line.includes("needs you:") && line.includes(dirty))).toBe(true);
  expect(lines.some((line) => line.startsWith("would remove worktree") && line.includes(dirty))).toBe(false);
  expect(lines.at(-1)).toBe("GC: 9 actions (dry run), 1 need you");
  expect(json.steps.length).toBe(9);
});
