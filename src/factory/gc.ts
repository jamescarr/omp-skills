import { existsSync, readdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type Command,
  type Ctx,
  Fail,
  type GhRepo,
  formatAge,
  ghRepo,
  parseCommandArgs,
  registeredRepos,
} from "./ctx.ts";
import { type WorktreeAssessment, assessWorktrees, scanCompose } from "./doctor.ts";

const HEARTBEAT_TTL_MS = 7 * 86_400_000;

export type GcStepKind =
  | "orca-worktree-rm"
  | "git-worktree-rm"
  | "git-branch-delete"
  | "git-push-delete"
  | "rmdir"
  | "compose-down"
  | "rm-file"
  | "omp-gc";

export interface GcStep {
  kind: GcStepKind;
  /** What the step does, without the `would`/`did` verb: `remove worktree /x (merged)`. */
  text: string;
  repo?: string;
  path?: string;
  branch?: string;
  project?: string;
}

export interface GcPlan {
  steps: GcStep[];
  /** Things garbage collection must not touch, printed for the owner. */
  needsYou: string[];
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function errorLine(err: unknown): string {
  return firstLine(err instanceof Error ? err.message : String(err));
}

async function must(ctx: Ctx, cmd: string, args: string[]): Promise<void> {
  const r = await ctx.exec(cmd, args);
  if (r.code !== 0) throw new Fail(1, `${[cmd, ...args].join(" ")}: ${firstLine(r.stderr) || `exit ${r.code}`}`);
}

/** `*.plan-loop` directories that are empty, or become empty once `removed` worktrees are gone. */
function emptyPlanLoopDirs(repoRoot: string, removed: string[]): string[] {
  const candidates = new Set<string>([join(dirname(repoRoot), `${basename(repoRoot)}.plan-loop`)]);
  for (const path of removed) {
    const parent = dirname(path);
    if (basename(parent).endsWith(".plan-loop")) candidates.add(parent);
  }
  return [...candidates].filter((dir) => {
    try {
      return readdirSync(dir).every((name) => removed.includes(join(dir, name)));
    } catch {
      return false;
    }
  });
}

/** Ignored files (not directories) that removing the worktree deletes: `.env`, `.mise.local.toml`, … */
async function ignoredFiles(ctx: Ctx, path: string): Promise<string[]> {
  const r = await ctx.exec("git", ["-C", path, "status", "--porcelain", "--ignored=matching"]);
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .filter((line) => line.startsWith("!! ") && !line.endsWith("/"))
    .map((line) => line.slice(3).replace(/^"(.*)"$/, "$1"));
}

async function worktreeSteps(
  ctx: Ctx,
  repo: GhRepo,
  worktrees: WorktreeAssessment[],
  orca: boolean,
): Promise<{ steps: GcStep[]; removed: string[] }> {
  const steps: GcStep[] = [];
  const removed: string[] = [];
  const orcaRoot = join(ctx.paths.home, "orca", "workspaces");
  for (const wt of worktrees) {
    if (wt.dirtyPaths.length > 0 || wt.cls !== "merged-clean") continue;
    removed.push(wt.path);
    const branch = wt.branch ?? undefined;
    const ignored = await ignoredFiles(ctx, wt.path);
    const why = wt.mergedPr === null ? `no commits beyond origin/${repo.base}` : `merged PR #${wt.mergedPr.number}`;
    const drops =
      ignored.length === 0
        ? ""
        : `; deletes ignored ${ignored.slice(0, 3).join(", ")}${ignored.length > 3 ? ` +${ignored.length - 3}` : ""}`;
    if (orca && wt.path.startsWith(`${orcaRoot}/`)) {
      steps.push({
        kind: "orca-worktree-rm",
        text: `remove worktree ${wt.path} (${why}${drops}) via orca`,
        repo: repo.root,
        path: wt.path,
        branch,
      });
    } else {
      steps.push({
        kind: "git-worktree-rm",
        text: `remove worktree ${wt.path} (${why}${drops})`,
        repo: repo.root,
        path: wt.path,
        branch,
      });
      if (branch !== undefined) {
        steps.push({ kind: "git-branch-delete", text: `delete local branch ${branch}`, repo: repo.root, branch });
      }
    }
    if (wt.mergedPr !== null && branch !== undefined) {
      steps.push({
        kind: "git-push-delete",
        text: `delete remote branch ${branch} (PR #${wt.mergedPr.number} merged)`,
        repo: repo.root,
        branch,
      });
    }
  }
  return { steps, removed };
}

/**
 * Plan garbage collection: reclaim clean merged worktrees, their remote branches, dead compose
 * projects, old heartbeats and omp's own blobs. Dirty worktrees are never steps, only `needsYou`.
 */
export async function planGc(ctx: Ctx, roots: string[]): Promise<GcPlan> {
  const steps: GcStep[] = [];
  const needsYou: string[] = [];
  const orca = (await ctx.exec("which", ["orca"])).code === 0;
  for (const dir of roots) {
    let repo: GhRepo;
    try {
      repo = await ghRepo(ctx, dir);
    } catch (err) {
      needsYou.push(`${dir}: ${errorLine(err)}`);
      continue;
    }
    let worktrees: WorktreeAssessment[];
    try {
      worktrees = await assessWorktrees(ctx, repo);
    } catch (err) {
      needsYou.push(`${repo.nameWithOwner}: ${errorLine(err)}`);
      continue;
    }
    for (const wt of worktrees) {
      if (wt.dirtyPaths.length > 0) {
        needsYou.push(`${wt.path} (${wt.dirtyPaths.length} uncommitted changes)`);
      }
    }
    const planned = await worktreeSteps(ctx, repo, worktrees, orca);
    steps.push(...planned.steps);
    for (const loopDir of emptyPlanLoopDirs(repo.root, planned.removed)) {
      steps.push({ kind: "rmdir", text: `remove empty ${loopDir}`, path: loopDir });
    }
  }
  const compose = await scanCompose(ctx);
  for (const orphan of compose.orphans) {
    steps.push({
      kind: "compose-down",
      text: `stop compose project ${orphan.name} (its config files are gone)`,
      project: orphan.name,
    });
  }
  const heartbeatDir = join(ctx.paths.state, "heartbeat");
  if (existsSync(heartbeatDir)) {
    for (const name of readdirSync(heartbeatDir).filter((entry) => entry.endsWith(".json")).sort()) {
      const file = join(heartbeatDir, name);
      let age: number;
      try {
        age = ctx.now() - statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (age > HEARTBEAT_TTL_MS) {
        steps.push({ kind: "rm-file", text: `delete heartbeat ${name} (${formatAge(age)} old)`, path: file });
      }
    }
  }
  steps.push({ kind: "omp-gc", text: "omp gc --blobs --stale --wal" });
  return { steps, needsYou };
}

/** Run one planned step and return what it did, without the `did` verb. */
export async function executeStep(ctx: Ctx, step: GcStep): Promise<string> {
  switch (step.kind) {
    case "orca-worktree-rm":
      await must(ctx, "orca", [
        "worktree",
        "rm",
        "--worktree",
        `path:${step.path ?? ""}`,
        "--delete-branch",
        "--json",
      ]);
      return step.text;
    case "git-worktree-rm":
      await must(ctx, "git", ["-C", step.repo ?? "", "worktree", "remove", step.path ?? ""]);
      return step.text;
    case "git-branch-delete":
      await must(ctx, "git", ["-C", step.repo ?? "", "branch", "-D", step.branch ?? ""]);
      return step.text;
    case "git-push-delete": {
      const r = await ctx.exec("git", ["-C", step.repo ?? "", "push", "origin", "--delete", step.branch ?? ""]);
      if (r.code !== 0 && !/remote ref does not exist|unable to delete/i.test(r.stderr)) {
        throw new Fail(1, `git push origin --delete ${step.branch ?? ""}: ${firstLine(r.stderr) || `exit ${r.code}`}`);
      }
      return step.text;
    }
    case "rmdir":
      rmdirSync(step.path ?? "");
      return step.text;
    case "compose-down":
      await must(ctx, "docker", ["compose", "-p", step.project ?? "", "down", "-v"]);
      return step.text;
    case "rm-file":
      unlinkSync(step.path ?? "");
      return step.text;
    case "omp-gc":
      await must(ctx, "omp", ["gc", "--blobs", "--stale", "--wal", "--apply"]);
      return "omp gc --blobs --stale --wal --apply";
  }
}

const USAGE = "usage: factory gc [--apply]";

export const gcCommand: Command = async (args, ctx) => {
  const { values } = parseCommandArgs(args, USAGE, { apply: { type: "boolean" } }, { min: 0, max: 0 });
  const apply = values.apply === true;
  const plan = await planGc(ctx, await registeredRepos(ctx));
  const lines: string[] = [];
  let failed = 0;
  for (const step of plan.steps) {
    if (!apply) {
      lines.push(`would ${step.text}`);
      continue;
    }
    try {
      lines.push(`did ${await executeStep(ctx, step)}`);
    } catch (err) {
      failed += 1;
      lines.push(`failed ${step.text}: ${errorLine(err)}`);
    }
  }
  for (const item of plan.needsYou) lines.push(`needs you: ${item}`);
  lines.push(`GC: ${plan.steps.length} actions (${apply ? "applied" : "dry run"}), ${plan.needsYou.length} need you`);
  return {
    code: 0,
    lines,
    json: { steps: plan.steps, needsYou: plan.needsYou, applied: apply, failed },
  };
};
