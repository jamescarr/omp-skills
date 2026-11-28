import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  type Command,
  type Ctx,
  Fail,
  type GhRepo,
  UsageError,
  formatAge,
  ghRepo,
  parseCommandArgs,
  registeredRepos,
} from "./ctx.ts";
import { readFuel } from "./fuel.ts";
import { ghList, ghRequest, jsonOf } from "./gh.ts";
import { CLAIMED, type Claim, type RawIssue, readClaims } from "./items.ts";
import { mainHealth } from "./land.ts";
import { webhookUrl } from "./notify.ts";

export interface Check {
  id: string;
  severity: "ok" | "warn" | "fail";
  summary: string;
  fix: string;
}

/** A check row before `runDoctor` stamps it with its check id. */
type Row = Omit<Check, "id">;

const DIRTY_STALE_MS = 7 * 86_400_000;
const IDLE_MS = 14 * 86_400_000;
const FREE_SPACE_FLOOR_BYTES = 20 * 1024 ** 3;
const FENCE_BUDGET = 12;
const LOG_WINDOW = 20;
const LOG_FAILING_MIN = 10;
const STALE_DRAFT_MS = 7 * 86_400_000;
const STALE_CRON_MS = 86_400_000;
const CLAIM_STALE_MS = 2 * 3_600_000;
const SESSION_WARN = /error|unreachable|failed|not known/i;

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function errorLine(err: unknown): string {
  return firstLine(err instanceof Error ? err.message : String(err));
}

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function ok(summary: string, fix = ""): Row {
  return { severity: "ok", summary, fix };
}

function warn(summary: string, fix: string): Row {
  return { severity: "warn", summary, fix };
}

function fail(summary: string, fix: string): Row {
  return { severity: "fail", summary, fix };
}

export interface RawWorktree {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
}

/** Parse `git worktree list --porcelain`; the first entry is the repository's main worktree. */
export function parseWorktrees(stdout: string): RawWorktree[] {
  const entries: RawWorktree[] = [];
  let current: RawWorktree | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length).trim(), head: "", branch: null, bare: false };
      entries.push(current);
      continue;
    }
    if (current === undefined) continue;
    if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length).trim();
    else if (line.startsWith("branch refs/heads/")) current.branch = line.slice("branch refs/heads/".length).trim();
    else if (line === "bare") current.bare = true;
  }
  return entries.filter((entry) => entry.path !== "");
}

/** Every worktree of the checkout rooted at `root`, main worktree first. */
export async function listWorktrees(ctx: Ctx, root: string): Promise<RawWorktree[]> {
  const r = await ctx.exec("git", ["-C", root, "worktree", "list", "--porcelain"]);
  if (r.code !== 0) throw new Fail(1, `${root}: git worktree list: ${firstLine(r.stderr) || `exit ${r.code}`}`);
  return parseWorktrees(r.stdout);
}

/** Paths reported by `git status --porcelain`; a rename resolves to its new path. */
export function dirtyPaths(porcelain: string): string[] {
  return porcelain.split("\n").flatMap((line) => {
    if (line.trim() === "" || line.length < 4) return [];
    const rest = line.slice(3).trim();
    const arrow = rest.indexOf(" -> ");
    const path = (arrow === -1 ? rest : rest.slice(arrow + 4)).replace(/^"(.*)"$/, "$1");
    return path === "" ? [] : [path];
  });
}

export type WorktreeClass = "active" | "dirty-stale" | "merged-clean" | "idle";

export interface WorktreeFacts {
  repo: string;
  path: string;
  branch: string | null;
  tip: string;
  /** Number of `git status --porcelain` entries. */
  dirty: number;
  /** Age of the newest change among the dirty paths; null when nothing is dirty. */
  newestDirtyAgeMs: number | null;
  /** Age of the worktree's last commit. */
  lastCommitAgeMs: number;
  /** headRefOid of every merged PR whose head branch is this branch. */
  mergedHeadOids: string[];
  /** Commits on this branch that `origin/<base>` does not have. */
  commitsBeyondBase: number;
}

export interface WorktreeVerdict {
  repo: string;
  path: string;
  branch: string | null;
  cls: WorktreeClass;
  severity: "ok" | "warn" | "fail";
  summary: string;
  fix: string;
}

/**
 * Classify one worktree. Dirty work is only stale when its newest change is over a week old; a
 * clean worktree is reclaimable only when its merged PR is exactly the tip, or it holds nothing
 * origin's default branch lacks.
 */
export function classifyWorktree(facts: WorktreeFacts): WorktreeVerdict {
  const base = { repo: facts.repo, path: facts.path, branch: facts.branch };
  const age = facts.newestDirtyAgeMs === null ? "" : formatAge(facts.newestDirtyAgeMs);
  if (facts.dirty > 0 && facts.newestDirtyAgeMs !== null && facts.newestDirtyAgeMs > DIRTY_STALE_MS) {
    return {
      ...base,
      cls: "dirty-stale",
      severity: "fail",
      summary: `${facts.path}: ${facts.dirty} uncommitted changes, newest ${age} old`,
      fix:
        `git -C ${facts.path} add -A && git -C ${facts.path} commit -m "wip: rescued by factory tending" ` +
        `&& git -C ${facts.path} push -u origin HEAD`,
    };
  }
  const mergedHere = facts.tip !== "" && facts.mergedHeadOids.includes(facts.tip);
  if (facts.dirty === 0 && (mergedHere || facts.commitsBeyondBase === 0)) {
    return {
      ...base,
      cls: "merged-clean",
      severity: "warn",
      summary: `${facts.path}: clean and merged (${facts.branch ?? "detached"})`,
      fix: "factory gc --apply",
    };
  }
  if (facts.lastCommitAgeMs > IDLE_MS) {
    return {
      ...base,
      cls: "idle",
      severity: "warn",
      summary: `${facts.path}: last commit ${formatAge(facts.lastCommitAgeMs)} ago`,
      fix: `git -C ${facts.repo} worktree remove ${facts.path}`,
    };
  }
  return { ...base, cls: "active", severity: "ok", summary: `${facts.path}: active`, fix: "" };
}

export interface WorktreeAssessment extends WorktreeVerdict {
  dirtyPaths: string[];
  mergedPr: { number: number; url: string } | null;
}

interface MergedPr {
  number: number;
  headRefOid: string;
  url: string;
}

function newestDirtyAgeMs(root: string, paths: string[], nowMs: number): number | null {
  let newest = Number.NEGATIVE_INFINITY;
  for (const path of paths) {
    try {
      const stat = statSync(join(root, path));
      if (stat.mtimeMs > newest) newest = stat.mtimeMs;
    } catch {
      // The path vanished between status and stat; ignore it.
    }
  }
  return newest === Number.NEGATIVE_INFINITY ? null : nowMs - newest;
}

async function mergedPrs(ctx: Ctx, repo: GhRepo, branch: string): Promise<MergedPr[]> {
  const r = await ctx.exec(
    "gh",
    ["pr", "list", "--state", "merged", "--head", branch, "--json", "number,headRefOid,url", "--limit", "10"],
    { cwd: repo.root },
  );
  if (r.code !== 0) return [];
  return parseJson<MergedPr[]>(r.stdout) ?? [];
}

async function commitsBeyondBase(ctx: Ctx, repo: GhRepo, branch: string): Promise<number> {
  const r = await ctx.exec("git", ["-C", repo.root, "rev-list", "--count", `origin/${repo.base}..${branch}`]);
  if (r.code !== 0) return 1;
  const count = Number(r.stdout.trim());
  return Number.isNaN(count) ? 1 : count;
}

async function assessOne(ctx: Ctx, repo: GhRepo, wt: RawWorktree, nowMs: number): Promise<WorktreeAssessment> {
  const [status, log] = await Promise.all([
    ctx.exec("git", ["-C", wt.path, "status", "--porcelain"]),
    ctx.exec("git", ["-C", wt.path, "log", "-1", "--format=%ct", "HEAD"]),
  ]);
  const paths = status.code === 0 ? dirtyPaths(status.stdout) : [];
  const committedAt = log.code === 0 ? Number(log.stdout.trim()) * 1000 : Number.NaN;
  const lastCommitAgeMs = Number.isNaN(committedAt) ? 0 : nowMs - committedAt;
  const prs = paths.length === 0 && wt.branch !== null ? await mergedPrs(ctx, repo, wt.branch) : [];
  const beyond = paths.length === 0 && wt.branch !== null ? await commitsBeyondBase(ctx, repo, wt.branch) : 1;
  const mergedPr = prs.find((pr) => pr.headRefOid === wt.head) ?? null;
  const verdict = classifyWorktree({
    repo: repo.root,
    path: wt.path,
    branch: wt.branch,
    tip: wt.head,
    dirty: paths.length,
    newestDirtyAgeMs: paths.length === 0 ? null : newestDirtyAgeMs(wt.path, paths, nowMs),
    lastCommitAgeMs,
    mergedHeadOids: prs.map((pr) => pr.headRefOid),
    commitsBeyondBase: beyond,
  });
  return {
    ...verdict,
    dirtyPaths: paths,
    mergedPr: mergedPr === null ? null : { number: mergedPr.number, url: mergedPr.url },
  };
}

/** Classify every worktree except its repository's main one. */
export async function assessWorktrees(ctx: Ctx, repo: GhRepo): Promise<WorktreeAssessment[]> {
  const nowMs = ctx.now();
  const worktrees = await listWorktrees(ctx, repo.root);
  return Promise.all(
    worktrees
      .slice(1)
      .filter((wt) => !wt.bare)
      .map((wt) => assessOne(ctx, repo, wt, nowMs)),
  );
}

/** How many of the last `LOG_WINDOW` lines of a launchd log look like failures. */
export function failingLineCount(lines: string[]): number {
  return lines.slice(-LOG_WINDOW).filter((line) => SESSION_WARN.test(line)).length;
}

/** The launchd log heuristic: 10 or more of the last 20 lines read like failures. */
export function logIsFailing(lines: string[]): boolean {
  return failingLineCount(lines) >= LOG_FAILING_MIN;
}

function tailLines(path: string, count: number): string[] {
  let fd: number | undefined;
  try {
    const { size } = statSync(path);
    if (size === 0) return [];
    const length = Math.min(size, 32_768);
    const buffer = Buffer.alloc(length);
    fd = openSync(path, "r");
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    if (size > length) lines.shift();
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-count);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

interface RunRow {
  workflowName: string;
  conclusion: string;
  status: string;
  createdAt: string;
  url: string;
}

const BAD_CONCLUSIONS = ["failure", "timed_out", "startup_failure"];

async function checkMainHealth(ctx: Ctx, roots: string[]): Promise<Row[]> {
  if (roots.length === 0) return [ok("no repositories registered", "add one with factory adopt <dir>")];
  const rows: Row[] = [];
  for (const dir of roots) {
    try {
      const repo = await ghRepo(ctx, dir);
      const health = await mainHealth(ctx, repo);
      if (health.verdict === "red") {
        const fix = health.url === undefined ? `gh run list --branch ${repo.base} --limit 5` : `open ${health.url}`;
        rows.push(fail(`${repo.nameWithOwner}: ${health.line}`, fix));
      } else {
        rows.push(ok(`${repo.nameWithOwner}: ${health.line}`));
      }
    } catch (err) {
      rows.push(warn(`${dir}: ${errorLine(err)}`, `git -C ${dir} remote -v && gh auth status`));
    }
  }
  return rows;
}

async function checkScheduled(ctx: Ctx, roots: string[]): Promise<Row[]> {
  if (roots.length === 0) return [ok("no repositories registered", "add one with factory adopt <dir>")];
  const rows: Row[] = [];
  for (const dir of roots) {
    let repo: GhRepo;
    try {
      repo = await ghRepo(ctx, dir);
    } catch (err) {
      rows.push(warn(`${dir}: ${errorLine(err)}`, `git -C ${dir} remote -v && gh auth status`));
      continue;
    }
    const r = await ctx.exec(
      "gh",
      ["run", "list", "--event", "schedule", "--limit", "50", "--json", "workflowName,conclusion,status,createdAt,url"],
      { cwd: repo.root },
    );
    const runs = r.code === 0 ? (parseJson<RunRow[]>(r.stdout) ?? []) : [];
    if (r.code !== 0) {
      const problem = firstLine(r.stderr) || `exit ${r.code}`;
      rows.push(warn(`${repo.nameWithOwner}: gh run list failed: ${problem}`, `gh run list --event schedule`));
      continue;
    }
    if (runs.length === 0) {
      rows.push(ok(`${repo.nameWithOwner}: no scheduled workflows`));
      continue;
    }
    const byWorkflow = new Map<string, RunRow[]>();
    for (const run of runs) {
      const list = byWorkflow.get(run.workflowName) ?? [];
      list.push(run);
      byWorkflow.set(run.workflowName, list);
    }
    for (const [workflow, list] of [...byWorkflow.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const completed = list
        .filter((run) => run.status === "completed")
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, 5);
      const failures = completed.filter((run) => BAD_CONCLUSIONS.includes(run.conclusion));
      if (failures.length >= 3) {
        const runId = failures[0]?.url.split("/runs/")[1] ?? "";
        rows.push(
          warn(
            `${repo.nameWithOwner}: ${workflow} failed ${failures.length} of its last ` +
              `${completed.length} runs (${failures[0]?.url ?? ""})`,
            runId === ""
              ? `gh run list --workflow "${workflow}" --event schedule`
              : `gh run view ${runId} --log-failed`,
          ),
        );
      } else {
        rows.push(ok(`${repo.nameWithOwner}: ${workflow} ${failures.length}/${completed.length} recent runs failed`));
      }
    }
  }
  return rows;
}

interface SearchPr {
  repository?: { nameWithOwner?: string };
  number: number;
  isDraft: boolean;
  createdAt: string;
  title: string;
  url: string;
}

/** An open PR authored by the authenticated user in a repository that user owns. */
export interface OwnPr {
  repository: string;
  number: number;
  isDraft: boolean;
  createdAt: string;
  title: string;
  url: string;
}

/** Open PRs authored by the authenticated user, filtered to repositories it owns. */
export async function ownOpenPrs(ctx: Ctx): Promise<{ prs: OwnPr[]; problem: string | null }> {
  const me = await ctx.exec("gh", ["api", "user", "--jq", ".login"]);
  const login = me.stdout.trim();
  if (me.code !== 0 || login === "") {
    return { prs: [], problem: `could not read the authenticated user: ${firstLine(me.stderr) || `exit ${me.code}`}` };
  }
  const r = await ctx.exec(
    "gh",
    [
      "search",
      "prs",
      "--author",
      "@me",
      "--state",
      "open",
      "--json",
      "repository,number,isDraft,createdAt,title,url",
      "--limit",
      "100",
    ],
  );
  if (r.code !== 0) {
    return { prs: [], problem: `gh search prs failed: ${firstLine(r.stderr) || `exit ${r.code}`}` };
  }
  const prs = (parseJson<SearchPr[]>(r.stdout) ?? []).flatMap((pr) => {
    const repository = pr.repository?.nameWithOwner ?? "";
    if (!repository.startsWith(`${login}/`)) return [];
    const own: OwnPr = {
      repository,
      number: pr.number,
      isDraft: pr.isDraft,
      createdAt: pr.createdAt,
      title: pr.title,
      url: pr.url,
    };
    return [own];
  });
  return { prs, problem: null };
}

async function checkHumanQueue(ctx: Ctx): Promise<Row[]> {
  const { prs, problem } = await ownOpenPrs(ctx);
  if (problem !== null) return [warn(problem, "gh auth login && gh search prs --author @me --state open")];
  const nowMs = ctx.now();
  const drafts = prs.filter((pr) => pr.isDraft);
  const stale = drafts.filter((pr) => nowMs - Date.parse(pr.createdAt) > STALE_DRAFT_MS);
  if (stale.length === 0) {
    return [ok(`${prs.length} open PRs of your own, ${drafts.length} drafts, none older than 7 days`)];
  }
  return stale
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((pr) =>
      warn(
        `${pr.repository}#${pr.number} draft ${formatAge(nowMs - Date.parse(pr.createdAt))} old: ${pr.title}`,
        `gh pr ready ${pr.number} --repo ${pr.repository} (or gh pr close ${pr.number} --repo ${pr.repository})`,
      ),
    );
}

async function checkWorktrees(ctx: Ctx, roots: string[]): Promise<Row[]> {
  if (roots.length === 0) return [ok("no repositories registered", "add one with factory adopt <dir>")];
  const rows: Row[] = [];
  for (const dir of roots) {
    let repo: GhRepo;
    try {
      repo = await ghRepo(ctx, dir);
    } catch (err) {
      rows.push(warn(`${dir}: ${errorLine(err)}`, `git -C ${dir} remote -v && gh auth status`));
      continue;
    }
    let assessments: WorktreeAssessment[];
    try {
      assessments = await assessWorktrees(ctx, repo);
    } catch (err) {
      rows.push(warn(`${repo.nameWithOwner}: ${errorLine(err)}`, `git -C ${repo.root} worktree list`));
      continue;
    }
    if (assessments.length === 0) {
      rows.push(ok(`${repo.nameWithOwner}: no extra worktrees`));
      continue;
    }
    for (const a of assessments) {
      if (a.severity === "ok") continue;
      rows.push({ severity: a.severity, summary: `${repo.nameWithOwner} ${a.summary}`, fix: a.fix });
    }
    const clean = assessments.filter((a) => a.severity === "ok").length;
    if (clean > 0) rows.push(ok(`${repo.nameWithOwner}: ${clean} worktrees active`));
  }
  return rows;
}

async function checkLaunchd(ctx: Ctx): Promise<Row[]> {
  const dir = join(ctx.paths.home, "Library", "LaunchAgents");
  if (!existsSync(dir)) return [ok("no ~/Library/LaunchAgents directory", "")];
  const uid = (await ctx.exec("id", ["-u"])).stdout.trim();
  const rows: Row[] = [];
  for (const name of readdirSync(dir)
    .filter((entry) => entry.endsWith(".plist"))
    .sort()) {
    const file = join(dir, name);
    const label = await ctx.exec("plutil", ["-extract", "Label", "raw", file]);
    const labelText = label.stdout.trim();
    if (label.code !== 0 || labelText === "") continue;
    if (labelText.startsWith("com.apple.") || labelText.startsWith("com.google.")) continue;
    const print = await ctx.exec("launchctl", ["print", `gui/${uid}/${labelText}`]);
    // A plist left on disk after `launchctl bootout` is a deliberate stop, not clutter.
    if (print.code !== 0) {
      rows.push(ok(`${labelText}: not loaded`));
      continue;
    }
    const exitCode = /last exit code = (\d+)/.exec(print.stdout)?.[1];
    const logPaths = [
      ...new Set(
        [...print.stdout.matchAll(/(?:stdout|stderr) path = (.+)/g)]
          .map((match) => (match[1] ?? "").trim())
          .filter((path) => path !== ""),
      ),
    ];
    const noisy = logPaths.find((path) => failingLineCount(tailLines(path, LOG_WINDOW)) >= LOG_FAILING_MIN);
    if (exitCode !== undefined && exitCode !== "0") {
      rows.push(
        warn(`${labelText}: last exit code ${exitCode}`, `launchctl print gui/${uid}/${labelText} | tail -30`),
      );
    } else if (noisy !== undefined) {
      const count = failingLineCount(tailLines(noisy, LOG_WINDOW));
      rows.push(
        warn(
          `${labelText}: ${count} of its last ${LOG_WINDOW} log lines are failures (${noisy})`,
          `tail -n 50 ${noisy}; launchctl bootout gui/${uid}/${labelText} if it cannot work`,
        ),
      );
    } else {
      rows.push(ok(`${labelText}: ok`));
    }
  }
  return rows.length === 0 ? [ok("no third-party LaunchAgents", "")] : rows;
}

interface HermesJob {
  id?: string;
  name?: string;
  enabled?: boolean;
  next_run_at?: string | null;
}

async function checkHermesCron(ctx: Ctx): Promise<Row[]> {
  const file = join(ctx.paths.home, ".hermes", "cron", "jobs.json");
  if (!existsSync(file)) return [ok("hermes is not installed", "")];
  let jobs: HermesJob[];
  try {
    const doc = JSON.parse(readFileSync(file, "utf8")) as { jobs?: HermesJob[] };
    jobs = doc.jobs ?? [];
  } catch (err) {
    return [warn(`${file}: ${errorLine(err)}`, `hermes cron list`)];
  }
  const enabled = jobs.filter((job) => job.enabled === true);
  if (enabled.length === 0) return [ok("hermes has no enabled jobs", `hermes cron list`)];
  const nowMs = ctx.now();
  const overdue = enabled.filter((job) => {
    const next = job.next_run_at === null || job.next_run_at === undefined ? Number.NaN : Date.parse(job.next_run_at);
    return !Number.isNaN(next) && nowMs - next > STALE_CRON_MS;
  });
  if (overdue.length === 0) return [ok(`${enabled.length} enabled hermes jobs, none overdue`)];
  return overdue.map((job) => {
    const label = job.name ?? job.id ?? "job";
    const overdueFor = formatAge(nowMs - Date.parse(job.next_run_at ?? ""));
    return warn(`${label} was due ${overdueFor} ago (${job.next_run_at})`, `hermes cron pause ${job.id ?? label}`);
  });
}

export interface ComposeOrphan {
  name: string;
  configFiles: string[];
}

export interface ComposeScan {
  orphans: ComposeOrphan[];
  total: number;
  problem: string | null;
}

/** Projects `docker compose ls -a` reports whose compose files are all gone. */
export async function scanCompose(ctx: Ctx): Promise<ComposeScan> {
  const r = await ctx.exec("docker", ["compose", "ls", "-a", "--format", "json"], { timeoutMs: 10_000 });
  if (r.code === 127) return { orphans: [], total: 0, problem: "docker is not installed" };
  if (r.code !== 0) {
    const problem = `docker unavailable: ${firstLine(r.stderr) || `exit ${r.code}`}`;
    return { orphans: [], total: 0, problem };
  }
  const projects = parseJson<Array<{ Name?: string; ConfigFiles?: string }>>(r.stdout) ?? [];
  const orphans = projects.flatMap((project) => {
    const name = project.Name ?? "";
    const configFiles = (project.ConfigFiles ?? "")
      .split(",")
      .map((file) => file.trim())
      .filter((file) => file !== "");
    if (name === "" || configFiles.length === 0) return [];
    return configFiles.some((file) => existsSync(file)) ? [] : [{ name, configFiles }];
  });
  return { orphans, total: projects.length, problem: null };
}

async function checkComposeOrphans(ctx: Ctx): Promise<Row[]> {
  const scan = await scanCompose(ctx);
  if (scan.problem !== null) return [ok(scan.problem, "")];
  if (scan.orphans.length === 0) return [ok(`${scan.total} compose projects, every config file present`)];
  return scan.orphans.map((orphan) =>
    warn(
      `${orphan.name}: none of its config files exist (${orphan.configFiles.join(", ")})`,
      `docker compose -p ${orphan.name} down -v`,
    ),
  );
}

function gigabytes(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

async function checkDisk(ctx: Ctx): Promise<Row[]> {
  const df = await ctx.exec("df", ["-k", ctx.paths.home]);
  const fields = (df.stdout.trim().split("\n").at(-1) ?? "").split(/\s+/);
  const availableKb = Number(fields[3]);
  const du = await ctx.exec("du", ["-sk", join(ctx.paths.agent, "sessions")]);
  const sessionsKb = Number((du.stdout.split(/\s+/)[0] ?? "").trim());
  const sessions = Number.isNaN(sessionsKb) ? "unknown" : `${gigabytes(sessionsKb * 1024)} GB`;
  if (df.code !== 0 || Number.isNaN(availableKb)) {
    return [warn(`could not read free space (${firstLine(df.stderr) || "unparsed df"})`, "df -k ~")];
  }
  const free = availableKb * 1024;
  const summary = `${gigabytes(free)} GB free in ~, agent sessions ${sessions}`;
  if (free >= FREE_SPACE_FLOOR_BYTES) return [ok(summary)];
  return [
    warn(
      `${summary} (under ${gigabytes(FREE_SPACE_FLOOR_BYTES)} GB)`,
      "omp gc --blobs --stale --wal && factory gc --apply",
    ),
  ];
}

async function checkFuel(ctx: Ctx): Promise<Row[]> {
  const fuel = await readFuel(ctx);
  if (fuel.verdict === "ok") return [ok(fuel.line)];
  const fix =
    fuel.verdict === "stop" ? "wait for the window reset in the FUEL line" : "omp usage --json --provider anthropic";
  return [warn(fuel.line, fix)];
}

async function checkFences(ctx: Ctx): Promise<Row[]> {
  const file = join(ctx.paths.agent, "RULES.md");
  if (!existsSync(file)) return [ok("no ~/.omp/agent/RULES.md", "")];
  const count = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("- ")).length;
  return count > FENCE_BUDGET
    ? [
        warn(
          `${count} top-level rules (budget ${FENCE_BUDGET})`,
          `delete one rule from ${file} (see docs/factory/FENCES.md)`,
        ),
      ]
    : [ok(`${count}/${FENCE_BUDGET} top-level rules`)];
}

/** The fields of `STATE/heartbeat/<key>.json` that claim staleness reads. */
export interface ClaimHeartbeat {
  state?: string;
  since?: string;
}

export interface StaleClaim {
  ref: string;
  by: string;
  /** Age of the claim; NaN when its `at` is not a timestamp. */
  ageMs: number;
}

/**
 * Claims whose worker is gone. A claim only rots when it is over two hours old and the worker that
 * took it is not beating: the guard writes `STATE/heartbeat/<by>.json` for a claim's `by` exactly as
 * it does for a plan bullet, so a missing file, a beat older than two hours, or an `ended` worker all
 * mean the item is held by nobody and `factory item release` should put it back in the queue.
 */
export function staleClaims(
  claims: Record<string, Claim>,
  heartbeats: Record<string, ClaimHeartbeat | undefined>,
  nowMs: number,
): StaleClaim[] {
  const stale: StaleClaim[] = [];
  for (const [ref, claim] of Object.entries(claims)) {
    const started = Date.parse(claim.at);
    const ageMs = Number.isNaN(started) ? Number.NaN : nowMs - started;
    if (!Number.isNaN(ageMs) && ageMs <= CLAIM_STALE_MS) continue;
    const beat = heartbeats[claim.by];
    if (beat !== undefined && beat.state !== "ended") {
      const beatAt = beat.since === undefined ? Number.NaN : Date.parse(beat.since);
      if (!Number.isNaN(beatAt) && nowMs - beatAt <= CLAIM_STALE_MS) continue;
    }
    stale.push({ ref, by: claim.by, ageMs });
  }
  return stale.sort((a, b) => a.ref.localeCompare(b.ref));
}

function beatsFor(ctx: Ctx, keys: string[]): Record<string, ClaimHeartbeat | undefined> {
  const beats: Record<string, ClaimHeartbeat | undefined> = {};
  for (const key of keys) {
    try {
      const file = join(ctx.paths.state, "heartbeat", `${key}.json`);
      beats[key] = JSON.parse(readFileSync(file, "utf8")) as ClaimHeartbeat;
    } catch {
      beats[key] = undefined;
    }
  }
  return beats;
}

/**
 * Claims that hold an item nobody is working on: ledger entries whose worker stopped beating while
 * the issue is still open, and the reverse, issues labelled `factory:claimed` in a registered repo
 * with no ledger entry on this machine (a claim whose record was lost).
 */
async function checkClaims(ctx: Ctx, roots: string[]): Promise<Row[]> {
  const claims = readClaims(ctx);
  const refs = Object.keys(claims);
  const by = [...new Set(refs.map((ref) => claims[ref]?.by ?? ""))].filter((key) => key !== "");
  const stale = staleClaims(claims, beatsFor(ctx, by), ctx.now());
  // A merged item's PR closed the issue; its leftover ledger entry is not a stuck claim.
  const rows: Row[] = [];
  for (const claim of stale) {
    const [repo, number] = claim.ref.split("#");
    const res = await ghRequest(ctx, ctx.cwd, "GET", `repos/${repo}/issues/${number}`);
    if (res.status === 200 && jsonOf<RawIssue>(res, claim.ref).state === "closed") continue;
    const age = Number.isNaN(claim.ageMs) ? "?" : formatAge(claim.ageMs);
    rows.push(warn(`stale claim ${claim.ref} by ${claim.by} (${age})`, `factory item release ${claim.ref}`));
  }
  for (const root of roots) {
    let repo: GhRepo;
    try {
      repo = await ghRepo(ctx, root);
    } catch {
      continue;
    }
    const labelled = await ghList<RawIssue>(ctx, repo.root, `repos/${repo.nameWithOwner}/issues?state=open&labels=${CLAIMED}`);
    for (const issue of labelled.filter((raw) => raw.pull_request === undefined)) {
      const ref = `${repo.nameWithOwner}#${issue.number}`;
      if (claims[ref] !== undefined) continue;
      rows.push(warn(`${ref} is labelled ${CLAIMED} with no claim record on this machine`, `factory item release ${ref}`));
    }
  }
  return rows.length > 0 ? rows : [ok(`${refs.length} claims, none stuck`)];
}

/**
 * Delivery is the factory's only channel to the owner: a brief, alert or plan-loop table that
 * is logged but not delivered looks exactly like one nobody acted on. The newest `notify.log`
 * row decides; an empty log with a webhook is fine.
 */
export function notifyVerdict(hasWebhook: boolean, lastRow: string | undefined): Row {
  if (!hasWebhook) {
    return fail(
      "no Slack webhook: every notification is logged and nobody receives it",
      "write the webhook URL to ~/.config/factory/slack-webhook-url (or set FACTORY_SLACK_WEBHOOK_URL)",
    );
  }
  if (lastRow === undefined) return ok("webhook configured; nothing sent yet");
  const row = parseJson<{ ts?: string; title?: string; delivered?: boolean }>(lastRow);
  if (row === undefined) return warn("notify.log: newest row is not JSON", "inspect ~/.local/state/factory/notify.log");
  if (row.delivered === true) return ok(`last notification delivered (${row.title ?? "untitled"})`);
  return fail(
    `last notification not delivered: ${row.title ?? "untitled"} at ${row.ts ?? "?"}`,
    'factory notify info "doctor test" and check the webhook',
  );
}

async function checkNotify(ctx: Ctx): Promise<Row[]> {
  const hasWebhook = (await webhookUrl(ctx)) !== undefined;
  const log = join(ctx.paths.state, "notify.log");
  const last = existsSync(log) ? tailLines(log, 1)[0] : undefined;
  return [notifyVerdict(hasWebhook, last)];
}

async function checkSync(ctx: Ctx): Promise<Row[]> {
  const root = join(import.meta.dir, "..", "..");
  const head = await ctx.exec("git", ["-C", root, "rev-parse", "HEAD"]);
  if (head.code !== 0) return [warn(`cannot read the checkout at ${root}`, `git -C ${root} rev-parse HEAD`)];
  const sha = head.stdout.trim();
  const file = join(ctx.paths.state, "last-sync");
  if (!existsSync(file)) return [warn(`no ${file}; installed agent files may be stale`, `cd ${root} && bun run sync`)];
  const synced = readFileSync(file, "utf8").trim();
  if (synced !== sha) {
    const from = synced.slice(0, 8) || "nothing";
    return [warn(`agent files are from ${from}, repository is at ${sha.slice(0, 8)}`, `cd ${root} && bun run sync`)];
  }
  return [ok(`agent files match ${sha.slice(0, 8)}`)];
}

const CHECKS: Array<{ id: string; run: (ctx: Ctx, roots: string[]) => Promise<Row[]> }> = [
  { id: "main-health", run: checkMainHealth },
  { id: "scheduled", run: checkScheduled },
  { id: "human-queue", run: (ctx) => checkHumanQueue(ctx) },
  { id: "worktrees", run: checkWorktrees },
  { id: "launchd", run: (ctx) => checkLaunchd(ctx) },
  { id: "hermes-cron", run: (ctx) => checkHermesCron(ctx) },
  { id: "compose-orphans", run: (ctx) => checkComposeOrphans(ctx) },
  { id: "disk", run: (ctx) => checkDisk(ctx) },
  { id: "fuel", run: (ctx) => checkFuel(ctx) },
  { id: "fences", run: (ctx) => checkFences(ctx) },
  { id: "claims", run: checkClaims },
  { id: "notify", run: (ctx) => checkNotify(ctx) },
  { id: "sync", run: (ctx) => checkSync(ctx) },
];

/** Every check id `--only` accepts, in report order. */
export const CHECK_IDS = CHECKS.map((check) => check.id);

/** Run every check (or one) and stamp each row with its id; a check that throws becomes a warn. */
export async function runDoctor(ctx: Ctx, only?: string): Promise<Check[]> {
  const roots = await registeredRepos(ctx);
  const selected = only === undefined ? CHECKS : CHECKS.filter((check) => check.id === only);
  const results = await Promise.all(
    selected.map(async (check) => {
      try {
        const rows = await check.run(ctx, roots);
        return rows.map((row) => ({ ...row, id: check.id }));
      } catch (err) {
        return [
          {
            id: check.id,
            severity: "warn" as const,
            summary: `check failed: ${errorLine(err)}`,
            fix: `run it by hand: ${check.id}`,
          },
        ];
      }
    }),
  );
  return results.flat();
}

const USAGE = "usage: factory doctor [--only <id>] [--strict]";

export const doctorCommand: Command = async (args, ctx) => {
  const { values } = parseCommandArgs(
    args,
    USAGE,
    { only: { type: "string" }, strict: { type: "boolean" } },
    { min: 0, max: 0 },
  );
  const only = typeof values.only === "string" ? values.only : undefined;
  if (only !== undefined && !CHECK_IDS.includes(only)) {
    throw new UsageError(`unknown check ${only}\n${USAGE}`);
  }
  const checks = await runDoctor(ctx, only);
  const failing = checks.filter((check) => check.severity === "fail").length;
  const warning = checks.filter((check) => check.severity === "warn").length;
  const passing = checks.length - failing - warning;
  const lines = checks
    .filter((check) => check.severity !== "ok")
    .map((check) => `${check.severity === "fail" ? "FAIL" : "WARN"} ${check.id}: ${check.summary} — fix: ${check.fix}`);
  lines.push(`DOCTOR: ${failing} fail, ${warning} warn, ${passing} ok`);
  return {
    code: failing > 0 && values.strict === true ? 1 : 0,
    lines,
    json: { checks, fail: failing, warn: warning, ok: passing },
  };
};
