// factory-guard: mechanical fences and heartbeat for plan-worker, plan-worker-lite and sink-worker subagents.
// Source of truth: omp-skills/omp/extensions/factory-guard.ts (installed by `bun run sync`).
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// A merge only counts at a command position, so prose such as a PR body that mentions "gh pr merge" is not blocked.
const AT_COMMAND = String.raw`(?:^|[;&|(\n]\s*|\$\(\s*)`;
// `gh` at a command position may be path-qualified (`/opt/homebrew/bin/gh`) or wrapped (`env`, `command`, `exec`).
const GH = String.raw`(?:(?:env|command|exec|nohup|time)\s+(?:-\S+\s+|\w+=\S*\s+)*)?(?:\S*\/)?gh`;
// The mounted `gh` command also takes its subcommand quoted, after `--subcommand`, or in a `-j` JSON object.
const SUBCOMMAND = String.raw`(?:--subcommand[=\s]\s*|-j\s+'\{\s*"subcommand"\s*:\s*)?["']?`;
const MERGE = new RegExp(
  `${AT_COMMAND}${GH}\\s+${SUBCOMMAND}pr\\s+merge\\b|${AT_COMMAND}${GH}\\s+${SUBCOMMAND}api\\b[^\\n]*\\/pulls\\/\\d+\\/merge\\b`,
);
const FORCE_PUSH = /\bgit\b[^\n;|&]*\bpush\b[^\n;|&]*\s(--force(-with-lease)?|-f)\b/;
// The repository directory must follow a path slash and cannot contain `$` or `=`, so shell syntax such as
// `W=$R.plan-loop/b3` is not mistaken for a path.
const BULLET = /\/([^/\s"'$=]+)\.plan-loop\/(b\d+|i-[a-z0-9][a-z0-9-]*)/;
const DIR = join(homedir(), ".local", "state", "factory", "heartbeat");
const keys = new Map<string, string>();

export function commandOf(event: any): string {
  const input = event?.input ?? {};
  if (event?.toolName === "bash") return `${input.command ?? ""}${input.cwd ? ` # cwd=${input.cwd}` : ""}`;
  if (event?.toolName === "gh") return `gh ${input.subcommand ?? ""}`;
  if (event?.toolName === "write" && String(input.path) === "xd://gh") {
    try { return `gh ${JSON.parse(String(input.content)).subcommand ?? ""}`; } catch { return `gh ${input.content ?? ""}`; }
  }
  return "";
}

export function blockReason(command: string): string | undefined {
  if (MERGE.test(command)) return "workers merge only through `factory pr-land <PR> --repo WORKTREE` (it waits for checks, merges with --match-head-commit, then watches the default branch). Run that instead.";
  if (FORCE_PUSH.test(command)) return "workers never force-push.";
  return undefined;
}

/**
 * Heartbeat key for the worktree a command names: `app.plan-loop/b3` → `app-b3` for a plan bullet,
 * `app.plan-loop/i-12` → `app-i-12` and `app.plan-loop/i-san-123` → `app-i-san-123` for a sink item.
 * Undefined when the command names no worktree.
 */
export function heartbeatKey(command: string): string | undefined {
  const m = BULLET.exec(command);
  return m === null || m[1] === undefined || m[2] === undefined ? undefined : `${m[1]}-${m[2]}`;
}

/**
 * The heartbeat key of one worker: the first worktree its commands name, then fixed. `factory status` and
 * `factory sink recover` read the file of the worktree's own key, so a later command that names another path must
 * not move the worker's beats (and its final `ended`) to a different file. Before any worktree is named, the agent id.
 */
export function workerKey(known: Map<string, string>, agentId: string, command: string): string {
  const existing = known.get(agentId);
  if (existing !== undefined) return existing;
  const found = heartbeatKey(command);
  if (found === undefined) return agentId;
  known.set(agentId, found);
  return found;
}

function beat(agentId: string, state: string, command = "", error = ""): void {
  const key = workerKey(keys, agentId, command);
  mkdirSync(DIR, { recursive: true });
  writeFileSync(join(DIR, `${key}.json`), JSON.stringify({ key, agentId, state, since: new Date().toISOString(), command: command.slice(0, 200), error: error.slice(0, 200) }));
}

const WORKERS: Record<string, true> = { "plan-worker": true, "plan-worker-lite": true, "sink-worker": true };

/** Subagents that own a worktree: they are fenced and send heartbeats. */
export const isWorker = (ctx: any) => ctx?.agent?.kind === "sub" && WORKERS[ctx?.agent?.name] === true;

/** Subagents the merge and force-push fences cover: the workers, and the inspector, which has `bash` and files items. */
export const isFenced = (ctx: any) => isWorker(ctx) || (ctx?.agent?.kind === "sub" && ctx?.agent?.name === "factory-inspector");

export default function (pi: any) {
  pi.on("tool_call", async (event: any, ctx: any) => {
    try {
      if (!isFenced(ctx)) return;
      const command = commandOf(event);
      if (isWorker(ctx)) beat(ctx.agent.id, "tool", command);
      const reason = blockReason(command);
      if (reason) return { block: true, reason };
    } catch { return; }
  });
  pi.on("tool_result", async (_e: any, ctx: any) => { try { if (isWorker(ctx)) beat(ctx.agent.id, "thinking"); } catch {} });
  pi.on("auto_retry_start", async (e: any, ctx: any) => { try { if (isWorker(ctx)) beat(ctx.agent.id, "retrying", "", String(e?.errorMessage ?? "")); } catch {} });
  pi.on("agent_end", async (_e: any, ctx: any) => { try { if (isWorker(ctx)) beat(ctx.agent.id, "ended"); } catch {} });
}
