import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import {
  THINKING_STALL_MS,
  TOOL_LONG_STALL_MS,
  TOOL_STALL_MS,
  type StatusReport,
  collectStatus,
  heartbeatStalled,
  renderStatus,
  statusCommand,
} from "./status.ts";

const NOW = Date.parse("2026-11-19T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const ROOT = "/repo/ankusa";
const RED_URL = "https://github.com/jamescarr/ankusa/actions/runs/1";

const ago = (ms: number) => new Date(NOW - ms).toISOString();

const WORKTREES = [
  `worktree ${ROOT}`,
  "HEAD aaa",
  "branch refs/heads/main",
  "",
  `worktree ${ROOT}.plan-loop/b1`,
  "HEAD bbb",
  "branch refs/heads/plan/x-b1",
  "",
  `worktree ${ROOT}.plan-loop/b2`,
  "HEAD ccc",
  "branch refs/heads/plan/x-b2",
  "",
  `worktree ${ROOT}.plan-loop/i-12`,
  "HEAD ddd",
  "branch refs/heads/plan/items-i-12",
  "",
].join("\n");

const STATUS: Record<string, string> = {
  [`${ROOT}.plan-loop/b1`]: "",
  [`${ROOT}.plan-loop/b2`]: " M a.txt\n?? b.txt\n",
  [`${ROOT}.plan-loop/i-12`]: "",
};

const LAST_COMMIT: Record<string, number> = {
  [`${ROOT}.plan-loop/b1`]: 2 * HOUR,
  [`${ROOT}.plan-loop/b2`]: 3 * DAY,
  [`${ROOT}.plan-loop/i-12`]: HOUR,
};

interface Reply {
  code?: number;
  stdout?: string;
  stderr?: string;
}

function responder(cmd: string, args: string[]): Reply | undefined {
  const path = args[1] ?? "";
  if (cmd === "git" && args[2] === "rev-parse") return { stdout: `${ROOT}\n` };
  if (cmd === "git" && args[2] === "worktree") return { stdout: WORKTREES };
  if (cmd === "git" && args[2] === "status") return { stdout: STATUS[path] ?? "" };
  if (cmd === "git" && args[2] === "log") return { stdout: `${Math.floor((NOW - (LAST_COMMIT[path] ?? 0)) / 1000)}\n` };
  if (cmd === "gh" && args[0] === "repo") {
    return {
      stdout: JSON.stringify({
        nameWithOwner: "jamescarr/ankusa",
        defaultBranchRef: { name: "main" },
        isPrivate: true,
      }),
    };
  }
  if (cmd === "gh" && args[0] === "run") {
    return {
      stdout: JSON.stringify([
        {
          databaseId: 1,
          workflowName: "CI",
          status: "completed",
          conclusion: "failure",
          createdAt: ago(HOUR),
          headSha: "aaa",
          url: RED_URL,
        },
      ]),
    };
  }
  if (cmd === "gh" && args[0] === "pr" && args[1] === "list") {
    return {
      stdout: JSON.stringify([{ number: 292, isDraft: true, createdAt: ago(2 * DAY), headRefName: "plan/x-b1" }]),
    };
  }
  // `gh pr checks` exits non-zero when a check fails; the rows on stdout are still the answer.
  if (cmd === "gh" && args[0] === "pr" && args[1] === "checks") {
    return { code: 8, stdout: JSON.stringify([{ bucket: "pass" }, { bucket: "pass" }, { bucket: "fail" }]) };
  }
  if (cmd === "omp") {
    return {
      stdout: JSON.stringify({
        reports: [
          {
            limits: [
              { label: "Claude 7 Day", window: { resetsAt: NOW + DAY }, amount: { usedFraction: 0.4 } },
            ],
          },
        ],
      }),
    };
  }
  return undefined;
}

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "factory-status-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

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
    cwd: ROOT,
  };
}

function writeHeartbeat(key: string, state: string, sinceMs: number, command = ""): void {
  const dir = join(home, ".local", "state", "factory", "heartbeat");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${key}.json`), JSON.stringify({ key, agentId: "a", state, since: ago(sinceMs), command }));
}

test("collectStatus reports the default branch, open PRs, worktrees and heartbeats", async () => {
  writeHeartbeat("ankusa-b1", "thinking", 11 * MINUTE, "bun test");
  writeHeartbeat("ankusa-b2", "tool", 20 * MINUTE, "bun run check");

  const report = await collectStatus(ctxFor(), [ROOT]);
  const repo = report.repos[0];

  expect(repo?.nameWithOwner).toBe("jamescarr/ankusa");
  expect(repo?.mainVerdict).toBe("red");
  expect(repo?.main).toBe(`MAIN: red ${RED_URL}`);
  expect(repo?.drafts).toBe(1);
  expect(repo?.ready).toBe(0);
  expect(repo?.oldest).toBe("2d");
  expect(report.fuel.line.startsWith("FUEL: ok 40% Claude 7 Day")).toBe(true);

  const b1 = repo?.worktrees.find((wt) => wt.key === "ankusa-b1");
  expect(b1?.key).toBe("ankusa-b1");
  expect(b1?.branch).toBe("plan/x-b1");
  expect(b1?.pr).toBe(292);
  expect(b1?.checks).toBe("pass 2 fail 1");
  expect(b1?.heartbeat?.state).toBe("thinking");
  expect(b1?.heartbeat?.age).toBe("11m");
  expect(b1?.stalled).toBe(true);

  const b2 = repo?.worktrees.find((wt) => wt.key === "ankusa-b2");
  expect(b2?.dirty).toBe(2);
  expect(b2?.pr).toBeNull();
  expect(b2?.checks).toBe("none");
  expect(b2?.lastCommitAge).toBe("3d");
  expect(b2?.stalled).toBe(false);
  expect(report.stalled).toBe(1);
});

test("statusCommand ends with the FUEL line and flags the stalled worktree", async () => {
  writeHeartbeat("ankusa-b1", "tool", 2 * HOUR, "lockf -k -t 14400 LOCK mise run check");

  const outcome = await statusCommand(["--repo", ROOT], ctxFor());
  const report = outcome.json as StatusReport;
  const lines = outcome.lines;

  expect(outcome.code).toBe(0);
  expect(lines.at(-1)).toBe(report.fuel.line);
  expect(lines.at(-1)?.startsWith("FUEL: ")).toBe(true);
  expect(lines.some((line) => line.includes("ankusa-b1") && line.includes("STALLED"))).toBe(false);
  expect(lines.some((line) => line.includes("ankusa-b1") && line.includes("hb=tool 2h"))).toBe(true);
  expect(lines.some((line) => line.includes("MAIN: red"))).toBe(true);
  expect(renderStatus(report).length).toBe(lines.length);
});

test("a sink item worktree is a row keyed by repository and item key", async () => {
  writeHeartbeat("ankusa-i-12", "tool", 20 * MINUTE, "factory sink claim factory ankusa#12 --by ankusa-i-12");

  const report = await collectStatus(ctxFor(), [ROOT]);
  const row = report.repos[0]?.worktrees.find((wt) => wt.key === "ankusa-i-12");

  expect(row?.n).toBe(0);
  expect(row?.branch).toBe("plan/items-i-12");
  expect(row?.pr).toBeNull();
  expect(row?.lastCommitAge).toBe("1h");
  expect(row?.heartbeat?.state).toBe("tool");
  expect(row?.heartbeat?.age).toBe("20m");
  expect(row?.stalled).toBe(false);
  expect(report.stalled).toBe(0);
});

test("heartbeat thresholds separate slow thinking, slow tools and retries", () => {
  const since = (ms: number) => new Date(NOW - ms).toISOString();

  expect(heartbeatStalled("thinking", since(THINKING_STALL_MS - MINUTE), "", NOW)).toBe(false);
  expect(heartbeatStalled("thinking", since(THINKING_STALL_MS + MINUTE), "", NOW)).toBe(true);
  expect(heartbeatStalled("tool", since(TOOL_STALL_MS + MINUTE), "bun test", NOW)).toBe(true);
  expect(heartbeatStalled("tool", since(TOOL_STALL_MS + MINUTE), "lockf -k -t 14400 LOCK mise run check", NOW)).toBe(
    false,
  );
  expect(heartbeatStalled("tool", since(TOOL_STALL_MS + MINUTE), "factory pr-land 3 --repo /x", NOW)).toBe(false);
  expect(heartbeatStalled("tool", since(TOOL_LONG_STALL_MS + MINUTE), "lockf -k LOCK mise run check", NOW)).toBe(
    true,
  );
  expect(heartbeatStalled("retrying", since(1_000), "", NOW)).toBe(true);
  expect(heartbeatStalled("ended", since(DAY), "", NOW)).toBe(false);
});
