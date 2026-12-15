import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  type Command,
  type Ctx,
  type GhRepo,
  formatAge,
  ghRepo,
  parseCommandArgs,
  targetRepos,
} from "./ctx.ts";
import { type RawWorktree, listWorktrees } from "./doctor.ts";
import { type Fuel, readFuel } from "./fuel.ts";
import { type MainHealth, type MainVerdict, mainHealth } from "./land.ts";

/** One `STATE/heartbeat/<key>.json` as written by the guard extension. */
export interface Heartbeat {
  key?: string;
  agentId?: string;
  state?: string;
  since?: string;
  command?: string;
  error?: string;
}

export interface StatusWorktree {
  /** Heartbeat key: `<repo dir>-b<n>` for a plan bullet, `<repo dir>-i-<key>` for a sink item. */
  key: string;
  /** Bullet number from the worktree path; 0 for a sink item. */
  n: number;
  path: string;
  branch: string;
  dirty: number;
  /** Age of the worktree's last commit. */
  lastCommitAge: string;
  lastCommitMs: number;
  pr: number | null;
  /** Aggregated check buckets, e.g. `pass 4 fail 1`, or `none`. */
  checks: string;
  heartbeat: { state: string; age: string; command: string } | null;
  stalled: boolean;
}

export interface RepoStatus {
  root: string;
  nameWithOwner: string | null;
  base: string | null;
  mainVerdict: MainVerdict;
  /** The `MAIN:` line, verbatim. */
  main: string;
  drafts: number;
  ready: number;
  /** Age of the oldest open PR, or null when none is open. */
  oldest: string | null;
  oldestMs: number | null;
  worktrees: StatusWorktree[];
  error?: string;
}

export interface StatusReport {
  repos: RepoStatus[];
  fuel: Fuel;
  /** Number of plan-loop worktrees flagged STALLED. */
  stalled: number;
}

/** A `thinking` heartbeat older than this is stalled. */
export const THINKING_STALL_MS = 10 * 60_000;
/** A plain `tool` heartbeat older than this is stalled. */
export const TOOL_STALL_MS = 90 * 60_000;
/** A `tool` heartbeat running one of the long commands gets this long instead. */
export const TOOL_LONG_STALL_MS = 240 * 60_000;
const LONG_COMMANDS = ["lockf", "pr-land", "main-health --wait"];
const PLAN_WORKTREE = /(?:^|\/)([^/]+)\.plan-loop\/(b\d+|i-[a-z0-9][a-z0-9-]*)$/;

/** Whether a heartbeat means the worker behind it is stuck. Pure, so the thresholds are testable. */
export function heartbeatStalled(state: string, since: string, command: string, nowMs: number): boolean {
  if (state === "retrying") return true;
  const started = Date.parse(since);
  if (Number.isNaN(started)) return false;
  const age = nowMs - started;
  if (state === "thinking") return age > THINKING_STALL_MS;
  if (state === "tool") {
    const long = LONG_COMMANDS.some((needle) => command.includes(needle));
    return age > (long ? TOOL_LONG_STALL_MS : TOOL_STALL_MS);
  }
  return false;
}

interface OpenPr {
  number: number;
  isDraft: boolean;
  createdAt: string;
  headRefName: string;
}

interface CheckRow {
  bucket?: string;
}

const BUCKET_ORDER = ["pass", "fail", "pending", "cancel", "skipping"];

/** Aggregate `gh pr checks --json bucket` rows into `pass 4 fail 1`. */
export function summarizeBuckets(rows: CheckRow[]): string {
  if (rows.length === 0) return "none";
  const counts = new Map<string, number>();
  for (const row of rows) {
    const bucket = row.bucket ?? "unknown";
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  const known = BUCKET_ORDER.filter((b) => counts.has(b)).map((b) => `${b} ${counts.get(b)}`);
  const other = [...counts.keys()].filter((b) => !BUCKET_ORDER.includes(b));
  return [...known, ...other.map((b) => `${b} ${counts.get(b)}`)].join(" ") || "none";
}

function errorLine(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.trim().split("\n")[0] ?? "";
}

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

async function readMainHealth(ctx: Ctx, repo: GhRepo): Promise<MainHealth> {
  try {
    return await mainHealth(ctx, repo);
  } catch (err) {
    return { verdict: "none", line: `MAIN: unknown (${errorLine(err)})` };
  }
}

async function openPrs(ctx: Ctx, repo: GhRepo): Promise<OpenPr[]> {
  const r = await ctx.exec(
    "gh",
    ["pr", "list", "--state", "open", "--json", "number,isDraft,createdAt,headRefName", "--limit", "200"],
    { cwd: repo.root },
  );
  if (r.code !== 0) return [];
  return parseJson<OpenPr[]>(r.stdout) ?? [];
}

async function checkBuckets(ctx: Ctx, repo: GhRepo, pr: number): Promise<string> {
  const r = await ctx.exec("gh", ["pr", "checks", String(pr), "--json", "bucket"], { cwd: repo.root });
  return summarizeBuckets(parseJson<CheckRow[]>(r.stdout) ?? []);
}

interface ReadHeartbeat {
  state: string;
  age: string;
  command: string;
  stalled: boolean;
}

function readHeartbeat(ctx: Ctx, key: string, nowMs: number): ReadHeartbeat {
  const file = join(ctx.paths.state, "heartbeat", `${key}.json`);
  let hb: Heartbeat;
  try {
    hb = JSON.parse(readFileSync(file, "utf8")) as Heartbeat;
  } catch {
    return { state: "", age: "", command: "", stalled: false };
  }
  const state = hb.state ?? "unknown";
  const since = hb.since ?? "";
  const command = hb.command ?? "";
  const started = Date.parse(since);
  const age = Number.isNaN(started) ? "?" : formatAge(nowMs - started);
  return { state, age, command, stalled: heartbeatStalled(state, since, command, nowMs) };
}

async function planWorktrees(
  ctx: Ctx,
  repo: GhRepo,
): Promise<Array<{ path: string; branch: string; key: string; n: number }>> {
  let entries: RawWorktree[];
  try {
    entries = await listWorktrees(ctx, repo.root);
  } catch {
    return [];
  }
  return entries
    .slice(1)
    .flatMap((entry) => {
      const match = PLAN_WORKTREE.exec(entry.path);
      if (!match || match[1] === undefined || match[2] === undefined) return [];
      const key = `${match[1]}-${match[2]}`;
      const n = match[2].startsWith("b") ? Number(match[2].slice(1)) : 0;
      return [{ path: entry.path, branch: entry.branch ?? "<detached>", key, n }];
    })
    .sort((a, b) => a.n - b.n || a.key.localeCompare(b.key));
}

async function worktreeRow(
  ctx: Ctx,
  repo: GhRepo,
  wt: { path: string; branch: string; key: string; n: number },
  prsByBranch: Map<string, OpenPr>,
  nowMs: number,
): Promise<StatusWorktree> {
  const [status, log] = await Promise.all([
    ctx.exec("git", ["-C", wt.path, "status", "--porcelain"]),
    ctx.exec("git", ["-C", wt.path, "log", "-1", "--format=%ct"]),
  ]);
  const dirty = status.code === 0 ? status.stdout.split("\n").filter((line) => line.trim() !== "").length : 0;
  const committedAt = log.code === 0 ? Number(log.stdout.trim()) * 1000 : Number.NaN;
  const lastCommitMs = Number.isNaN(committedAt) ? 0 : nowMs - committedAt;
  const pr = prsByBranch.get(wt.branch);
  const checks = pr === undefined ? "none" : await checkBuckets(ctx, repo, pr.number);
  const beat = readHeartbeat(ctx, wt.key, nowMs);
  return {
    key: wt.key,
    n: wt.n,
    path: wt.path,
    branch: wt.branch,
    dirty,
    lastCommitAge: Number.isNaN(committedAt) ? "?" : formatAge(lastCommitMs),
    lastCommitMs,
    pr: pr?.number ?? null,
    checks,
    heartbeat: beat.state === "" ? null : { state: beat.state, age: beat.age, command: beat.command },
    stalled: beat.stalled,
  };
}

async function statusOfRepo(ctx: Ctx, dir: string): Promise<RepoStatus> {
  let repo: GhRepo;
  try {
    repo = await ghRepo(ctx, dir);
  } catch (err) {
    return {
      root: dir,
      nameWithOwner: null,
      base: null,
      mainVerdict: "none",
      main: "MAIN: unknown",
      drafts: 0,
      ready: 0,
      oldest: null,
      oldestMs: null,
      worktrees: [],
      error: errorLine(err),
    };
  }
  const nowMs = ctx.now();
  const [health, prs, worktrees] = await Promise.all([
    readMainHealth(ctx, repo),
    openPrs(ctx, repo),
    planWorktrees(ctx, repo),
  ]);
  const prsByBranch = new Map(prs.map((pr) => [pr.headRefName, pr]));
  const rows = await Promise.all(worktrees.map((wt) => worktreeRow(ctx, repo, wt, prsByBranch, nowMs)));
  const ages = prs.map((pr) => nowMs - Date.parse(pr.createdAt)).filter((ms) => !Number.isNaN(ms));
  const oldestMs = ages.length === 0 ? null : Math.max(...ages);
  return {
    root: repo.root,
    nameWithOwner: repo.nameWithOwner,
    base: repo.base,
    mainVerdict: health.verdict,
    main: health.line,
    drafts: prs.filter((pr) => pr.isDraft).length,
    ready: prs.filter((pr) => !pr.isDraft).length,
    oldest: oldestMs === null ? null : formatAge(oldestMs),
    oldestMs,
    worktrees: rows,
  };
}

/** Read every repository listed, plus fuel; never throws for one broken repository. */
export async function collectStatus(ctx: Ctx, roots: string[]): Promise<StatusReport> {
  const [repos, fuel] = await Promise.all([Promise.all(roots.map((root) => statusOfRepo(ctx, root))), readFuel(ctx)]);
  return {
    repos,
    fuel,
    stalled: repos.reduce((n, repo) => n + repo.worktrees.filter((w) => w.stalled).length, 0),
  };
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

function worktreeLine(wt: StatusWorktree): string {
  const beat =
    wt.heartbeat === null
      ? "hb=-"
      : `hb=${wt.heartbeat.state} ${wt.heartbeat.age} ${truncate(wt.heartbeat.command || "-", 60)}`;
  const pr = wt.pr === null ? "pr=none" : `pr=#${wt.pr}`;
  const line = `  ${wt.key} ${wt.branch} dirty=${wt.dirty} last=${wt.lastCommitAge} ${pr} checks=${wt.checks} ${beat}`;
  return wt.stalled ? `${line} STALLED` : line;
}

/** Text report: one block per repository, `SAID` lines verbatim, FUEL line last. */
export function renderStatus(report: StatusReport): string[] {
  const lines: string[] = [];
  if (report.repos.length === 0) lines.push("no repositories registered (add one with factory adopt <dir>)");
  for (const repo of report.repos) {
    const name = repo.nameWithOwner === null ? basename(repo.root) : `${basename(repo.root)} (${repo.nameWithOwner})`;
    lines.push(repo.base === null ? name : `${name} base=${repo.base}`);
    lines.push(`  ${repo.main}`);
    if (repo.error !== undefined) lines.push(`  error ${repo.error}`);
    lines.push(
      `  PRs: ${repo.drafts} draft, ${repo.ready} ready${repo.oldest === null ? "" : `, oldest ${repo.oldest}`}`,
    );
    if (repo.worktrees.length === 0) lines.push("  no plan-loop worktrees");
    else for (const wt of repo.worktrees) lines.push(worktreeLine(wt));
  }
  lines.push(report.fuel.line);
  return lines;
}

const USAGE = "usage: factory status [--repo <dir>]";

export const statusCommand: Command = async (args, ctx) => {
  const { values } = parseCommandArgs(args, USAGE, { repo: { type: "string" } }, { min: 0, max: 0 });
  const roots = await targetRepos(ctx, values.repo);
  const report = await collectStatus(ctx, roots);
  return { code: 0, lines: renderStatus(report), json: report };
};
