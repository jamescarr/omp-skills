import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type Command,
  type Ctx,
  Fail,
  type GhRepo,
  type Outcome,
  UsageError,
  ghRepo,
  intFlag,
  parseCommandArgs,
  poll,
  runJson,
} from "./ctx.ts";

const CHECKS_APPEAR_INTERVAL_MS = 10_000;
const HEAD_SYNC_INTERVAL_MS = 10_000;
const CHECKS_PENDING_INTERVAL_MS = 30_000;
const MAIN_APPEAR_INTERVAL_MS = 10_000;
const MAIN_PENDING_INTERVAL_MS = 30_000;
const MAIN_HEALTH_INTERVAL_MS = 30_000;
const MAIN_HEALTH_WAIT_MS = 3_600_000;

const PR_FIELDS = "number,url,state,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName,mergedAt,mergeCommit";
const CHECK_FIELDS = "name,bucket,state,link,workflow";
const RUN_FIELDS = "databaseId,workflowName,status,conclusion,createdAt,headSha,url";

const PR_LAND_USAGE =
  "usage: factory pr-land <pr> [--repo <dir>] [--allow-no-checks] [--no-main-watch] [--appear-timeout 600] " +
  "[--checks-timeout 3600] [--main-timeout 3600]";
const MAIN_HEALTH_USAGE = "usage: factory main-health [--repo <dir>] [--wait]";

/** `no-fuel`: the newest failure is GitHub Actions refusing to start jobs (billing), not the code. */
export type MainVerdict = "green" | "red" | "pending" | "none" | "no-fuel";

export interface MainHealth {
  verdict: MainVerdict;
  url?: string;
  /** The `MAIN: …` text, ready for a status table. */
  line: string;
}

/** One row of `gh pr checks --json name,bucket,state,link,workflow`. */
export interface CheckRow {
  name: string;
  /** `pass`, `fail`, `pending`, `skipping` or `cancel`. */
  bucket: string;
  state: string;
  link: string;
  workflow: string;
}

export interface CheckCounts {
  pending: number;
  /** `fail` plus `cancel`. */
  failed: number;
  passed: number;
  /** Every row, `skipping` included. */
  total: number;
}

/** Count check rows by bucket; `skipping` rows only count toward `total`. */
export function classifyChecks(checks: CheckRow[]): CheckCounts {
  const counts: CheckCounts = { pending: 0, failed: 0, passed: 0, total: checks.length };
  for (const check of checks) {
    if (check.bucket === "pass") counts.passed += 1;
    else if (check.bucket === "pending") counts.pending += 1;
    else if (check.bucket === "fail" || check.bucket === "cancel") counts.failed += 1;
  }
  return counts;
}

/** One row of `gh run list --json databaseId,workflowName,status,conclusion,createdAt,headSha,url`. */
export interface RunRow {
  databaseId: number;
  workflowName: string;
  /** `queued`, `in_progress`, `completed`, … */
  status: string;
  /** Null while the run has not finished. */
  conclusion: string | null;
  createdAt: string;
  headSha: string;
  url: string;
}

const RED_CONCLUSIONS: Record<string, true> = { failure: true, timed_out: true, startup_failure: true };
/** A cancelled or skipped run says nothing about the default branch. */
const IGNORED_CONCLUSIONS: Record<string, true> = { cancelled: true, skipped: true };

function createdAtMs(run: RunRow): number {
  return Date.parse(run.createdAt);
}

function isRedRun(run: RunRow): boolean {
  return run.conclusion !== null && RED_CONCLUSIONS[run.conclusion] === true;
}

interface WorkflowRuns {
  workflow: string;
  runs: RunRow[];
}

/** Runs grouped by workflow, workflows in name order so every verdict is deterministic. */
function byWorkflow(runs: RunRow[]): WorkflowRuns[] {
  const groups = new Map<string, RunRow[]>();
  for (const run of runs) {
    const list = groups.get(run.workflowName);
    if (list === undefined) groups.set(run.workflowName, [run]);
    else list.push(run);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([workflow, list]) => ({ workflow, runs: list }));
}

/** The workflow's decisive run: completed, not cancelled/skipped, the newest or oldest of those. */
function pickDecisive(runs: RunRow[], order: "newest" | "oldest"): RunRow | undefined {
  const eligible = runs
    .filter((run) => run.status === "completed" && IGNORED_CONCLUSIONS[run.conclusion ?? ""] !== true)
    .sort((a, b) => createdAtMs(a) - createdAtMs(b) || a.databaseId - b.databaseId);
  return order === "newest" ? eligible.at(-1) : eligible[0];
}

/**
 * Default-branch verdict from its newest push runs: one decisive run per workflow.
 * Red wins; `pending` means a workflow has only unfinished runs; `none` means no push runs at all.
 * `settle` (used by `--wait`) also treats a workflow as pending while its newest run is unfinished, so a
 * rerun of a failed run (same run, back in progress) is waited for instead of judged by an older run.
 */
export function summarizePushRuns(runs: RunRow[], settle = false): { verdict: MainVerdict; url?: string } {
  if (runs.length === 0) return { verdict: "none" };
  let red: RunRow | undefined;
  let unfinished = false;
  for (const group of byWorkflow(runs)) {
    const newest = group.runs.reduce((a, b) => (createdAtMs(b) > createdAtMs(a) ? b : a));
    if (settle && newest.status !== "completed") {
      unfinished = true;
      continue;
    }
    const decisive = pickDecisive(group.runs, "newest");
    if (decisive === undefined) {
      if (group.runs.some((run) => run.status !== "completed")) unfinished = true;
    } else if (isRedRun(decisive) && (red === undefined || createdAtMs(decisive) > createdAtMs(red))) {
      red = decisive;
    }
  }
  if (red !== undefined) return { verdict: "red", url: red.url };
  return { verdict: unfinished ? "pending" : "green" };
}

function mainHealthLine(health: { verdict: MainVerdict; url?: string }): string {
  if (health.verdict !== "red" && health.verdict !== "no-fuel") return `MAIN: ${health.verdict}`;
  return health.url === undefined ? `MAIN: ${health.verdict}` : `MAIN: ${health.verdict} ${health.url}`;
}

/** One read of the default branch's push runs; never waits. `settle`: see summarizePushRuns. */
export async function mainHealth(ctx: Ctx, repo: GhRepo, settle = false): Promise<MainHealth> {
  const runs = await runJson<RunRow[]>(
    ctx,
    "gh",
    ["run", "list", "--branch", repo.base, "--event", "push", "--limit", "30", "--json", RUN_FIELDS],
    { cwd: repo.root },
  );
  let summary = summarizePushRuns(runs, settle);
  if (summary.verdict === "red" && summary.url !== undefined && (await billingBlocked(ctx, repo.root, summary.url)) !== undefined) {
    summary = { verdict: "no-fuel", url: summary.url };
  }
  return { verdict: summary.verdict, url: summary.url, line: mainHealthLine(summary) };
}

export interface MainWatchRuns {
  /** Per workflow that ran for the merge commit, the run that answers for it. */
  decisive: RunRow[];
  /** Workflows with no answer yet. */
  waiting: string[];
}

/**
 * Judge a merge by the push runs of its own merge commit (`headSha === mergeSha`), never by an earlier
 * merge's runs: per workflow, the oldest decisive run for the merge commit; while one is unfinished, wait.
 * When every run for the merge commit was cancelled or skipped (superseded by a newer push), the oldest
 * decisive run created after them answers instead, since that newer commit contains the merge. Workflows
 * that did not run for the merge commit (path filters) take no part.
 */
export function decisiveMainRuns(runs: RunRow[], mergeSha: string): MainWatchRuns {
  const decisive: RunRow[] = [];
  const waiting: string[] = [];
  for (const group of byWorkflow(runs)) {
    const mine = group.runs.filter((run) => run.headSha === mergeSha);
    if (mine.length === 0) continue;
    const pick = pickDecisive(mine, "oldest");
    if (pick !== undefined) {
      decisive.push(pick);
      continue;
    }
    if (mine.some((run) => run.status !== "completed")) {
      waiting.push(group.workflow);
      continue;
    }
    const lastMine = Math.max(...mine.map(createdAtMs));
    const later = group.runs.filter((run) => createdAtMs(run) > lastMine);
    const next = pickDecisive(later, "oldest");
    if (next !== undefined) decisive.push(next);
    else if (later.some((run) => run.status !== "completed")) waiting.push(group.workflow);
  }
  return { decisive, waiting };
}

interface MainWatch {
  /** `none` means no push runs appeared; `pending` means some workflow never finished. */
  main: MainVerdict;
  errors: string[];
}

interface PrView {
  number: number;
  url: string;
  state: string;
  isDraft: boolean;
  isCrossRepository: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergedAt: string | null;
  mergeCommit: { oid: string } | null;
}

interface LandFlags {
  allowNoChecks: boolean;
  noMainWatch: boolean;
  appearTimeoutMs: number;
  checksTimeoutMs: number;
  mainTimeoutMs: number;
}

interface LandJson {
  pr: string;
  url: string | null;
  merged: boolean;
  mergeSha: string | null;
  main: MainVerdict | null;
  reason: string | null;
  errors: string[];
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

async function prView(ctx: Ctx, root: string, pr: string): Promise<PrView> {
  return runJson<PrView>(ctx, "gh", ["pr", "view", pr, "--json", PR_FIELDS], { cwd: root });
}

/** Update `origin/<head>` and `origin/<base>`: an explicit refspec is the only form git refetches into. */
async function fetchRefs(ctx: Ctx, root: string, head: string, base: string): Promise<void> {
  const refspec = (branch: string) => `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
  const result = await ctx.exec("git", ["-C", root, "fetch", "origin", refspec(head), refspec(base)]);
  if (result.code !== 0) throw new Fail(1, `git fetch origin: ${firstLine(result.stderr) || `exit ${result.code}`}`);
}

async function isAncestor(ctx: Ctx, root: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await ctx.exec("git", ["-C", root, "merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new Fail(1, `git merge-base --is-ancestor: ${firstLine(result.stderr) || `exit ${result.code}`}`);
}

async function changedPaths(ctx: Ctx, root: string, from: string, to: string): Promise<string[]> {
  // `--no-renames`: a rename on one side lists both names, so the other side's edit of the old name still overlaps.
  const result = await ctx.exec("git", ["-C", root, "diff", "--name-only", "--no-renames", from, to]);
  if (result.code !== 0) throw new Fail(1, `git diff --name-only ${from} ${to}: ${firstLine(result.stderr) || `exit ${result.code}`}`);
  return result.stdout.split("\n").filter((line) => line !== "");
}

/**
 * The files `origin/<base>` changed since it parted from the head that the PR changes too, or `null` when the head
 * already contains the base. An empty list means the base moved only where this PR did not: the squash merge joins
 * the two sides and the main watch judges the result. Waiting for a fresh head instead costs a whole CI run per
 * landing round, and with several workers landing at once the head is behind again by the time it is green.
 */
async function behindIn(ctx: Ctx, root: string, base: string, head: string): Promise<string[] | null> {
  if (await isAncestor(ctx, root, `origin/${base}`, head)) return null;
  const fork = await ctx.exec("git", ["-C", root, "merge-base", `origin/${base}`, head]);
  if (fork.code !== 0) throw new Fail(1, `git merge-base origin/${base} ${head}: ${firstLine(fork.stderr) || `exit ${fork.code}`}`);
  const since = fork.stdout.trim();
  const prPaths = new Set(await changedPaths(ctx, root, since, head));
  return (await changedPaths(ctx, root, since, `origin/${base}`)).filter((path) => prPaths.has(path));
}

function behindLine(base: string, overlap: string[]): string {
  const shown = overlap.slice(0, 5).join(", ") + (overlap.length > 5 ? `, … ${overlap.length - 5} more` : "");
  return `ERROR behind origin/${base} changed ${overlap.length} file(s) this PR also changes: ${shown}`;
}

/** The sha `origin/<head>` points at after `fetchRefs`. */
async function pushedHead(ctx: Ctx, root: string, head: string): Promise<string> {
  const result = await ctx.exec("git", ["-C", root, "rev-parse", "--verify", `refs/remotes/origin/${head}`]);
  if (result.code !== 0) throw new Fail(1, `git rev-parse origin/${head}: ${firstLine(result.stderr) || "missing"}`);
  return result.stdout.trim();
}

/** True when any workflow at `origin/<head>` mentions the `pull_request` trigger. */
async function expectsPullRequestChecks(ctx: Ctx, root: string, head: string): Promise<boolean> {
  const ref = `origin/${head}`;
  const list = await ctx.exec("git", ["-C", root, "ls-tree", "--name-only", ref, ".github/workflows/"]);
  if (list.code !== 0) return false;
  const files = list.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((file) => file.endsWith(".yml") || file.endsWith(".yaml"));
  for (const file of files) {
    const show = await ctx.exec("git", ["-C", root, "show", `${ref}:${file}`]);
    if (show.code === 0 && /\bpull_request\b/.test(show.stdout)) return true;
  }
  return false;
}

/** Check rows; a non-zero exit is normal (1 = failing, 8 = pending) so only stdout is read. */
async function listChecks(ctx: Ctx, root: string, pr: string): Promise<CheckRow[]> {
  const result = await ctx.exec("gh", ["pr", "checks", pr, "--json", CHECK_FIELDS], { cwd: root });
  const stdout = result.stdout.trim();
  if (stdout === "") {
    if (result.code === 0 || result.stderr.includes("no checks reported")) return [];
    throw new Fail(1, `gh pr checks ${pr}: ${firstLine(result.stderr) || `exit ${result.code}`}`);
  }
  try {
    const rows = JSON.parse(stdout) as unknown;
    return Array.isArray(rows) ? (rows as CheckRow[]) : [];
  } catch {
    throw new Fail(1, `gh pr checks ${pr}: output is not JSON`);
  }
}

async function listPushRuns(ctx: Ctx, root: string, base: string): Promise<RunRow[]> {
  return runJson<RunRow[]>(
    ctx,
    "gh",
    ["run", "list", "--branch", base, "--event", "push", "--limit", "30", "--json", RUN_FIELDS],
    { cwd: root },
  );
}

const BILLING_ANNOTATION = /not started because recent account payments have failed|spending limit needs to be increased/i;

/** One row of `gh api repos/{owner}/{repo}/actions/runs/<id>/jobs`, reduced to what the billing check reads. */
export interface JobRow {
  id: number;
  status: string;
  conclusion: string | null;
  steps: unknown[];
}

/** Jobs GitHub completed as failed without running a single step: nothing of the workflow ran. */
export function unstartedJobs(jobs: JobRow[]): JobRow[] {
  return jobs.filter((job) => job.status === "completed" && job.conclusion === "failure" && job.steps.length === 0);
}

/** The billing annotation among a check run's annotations, if that is why its job never started. */
export function billingAnnotation(annotations: Array<{ message?: unknown }>): string | undefined {
  const hit = annotations.find((row) => typeof row.message === "string" && BILLING_ANNOTATION.test(row.message));
  return typeof hit?.message === "string" ? hit.message : undefined;
}

/**
 * Why the run at `url` never ran, when GitHub Actions refused to start its jobs over billing: the
 * annotation text. Undefined for every other failure and on any API error, so this lookup can only
 * ever turn a red verdict into `no-fuel`, never into green.
 */
async function billingBlocked(ctx: Ctx, root: string, url: string): Promise<string | undefined> {
  const runId = /\/actions\/runs\/(\d+)/.exec(url)?.[1];
  if (runId === undefined) return undefined;
  try {
    const jobs = await runJson<{ jobs?: JobRow[] }>(
      ctx,
      "gh",
      ["api", `repos/{owner}/{repo}/actions/runs/${runId}/jobs`],
      { cwd: root },
    );
    for (const job of unstartedJobs(jobs.jobs ?? []).slice(0, 3)) {
      const annotations = await runJson<Array<{ message?: unknown }>>(
        ctx,
        "gh",
        ["api", `repos/{owner}/{repo}/check-runs/${job.id}/annotations`],
        { cwd: root },
      );
      const message = billingAnnotation(Array.isArray(annotations) ? annotations : []);
      if (message !== undefined) return message;
    }
  } catch {
    // A failed lookup is not evidence of anything; the run stays red.
  }
  return undefined;
}

/** Save each failing run's log and return one `ERROR check … log=…` line per failing check. */
async function failedCheckLogs(ctx: Ctx, root: string, pr: string, failed: CheckRow[]): Promise<string[]> {
  const safePr = pr.replace(/[^A-Za-z0-9_.-]+/g, "-");
  const logs = new Map<string, string>();
  const lines: string[] = [];
  for (const check of failed) {
    const runId = /\/actions\/runs\/(\d+)/.exec(check.link)?.[1];
    let path = "none";
    if (runId !== undefined) {
      const cached = logs.get(runId);
      if (cached !== undefined) {
        path = cached;
      } else {
        const result = await ctx.exec("gh", ["run", "view", runId, "--log-failed"], { cwd: root });
        path = join(ctx.env.TMPDIR ?? "/tmp", `factory-pr-land-${safePr}-${runId}.log`);
        mkdirSync(dirname(path), { recursive: true });
        await Bun.write(path, `${result.stdout}${result.stderr}`);
        logs.set(runId, path);
      }
    }
    lines.push(`ERROR check ${check.name} ${check.link} log=${path}`);
  }
  return lines;
}

/** Step 6: wait for the push runs of the merge commit, then judge the oldest decisive run per workflow. */
async function watchMain(
  ctx: Ctx,
  root: string,
  base: string,
  mergeSha: string,
  flags: LandFlags,
): Promise<MainWatch> {
  const appeared = (rows: RunRow[]) => rows.some((run) => run.headSha === mergeSha);
  let runs = await listPushRuns(ctx, root, base);
  if (!appeared(runs)) {
    const deadline = ctx.now() + flags.appearTimeoutMs;
    while (!appeared(runs) && ctx.now() + MAIN_APPEAR_INTERVAL_MS <= deadline) {
      ctx.progress(`pr-land: waiting for ${base} push runs of ${mergeSha.slice(0, 7)} to appear`);
      await ctx.sleep(MAIN_APPEAR_INTERVAL_MS);
      runs = await listPushRuns(ctx, root, base);
    }
    if (!appeared(runs)) return { main: "none", errors: [] };
  }
  const deadline = ctx.now() + flags.mainTimeoutMs;
  for (;;) {
    const watch = decisiveMainRuns(runs, mergeSha);
    if (watch.waiting.length === 0) {
      const red = watch.decisive.filter(isRedRun);
      if (red.length === 0) return { main: "green", errors: [] };
      const errors = red.map((run) => `ERROR main ${run.workflowName} ${run.url}`);
      const billing = red[0] === undefined ? undefined : await billingBlocked(ctx, root, red[0].url);
      if (billing !== undefined) return { main: "no-fuel", errors: [...errors, `ERROR actions-billing ${billing}`] };
      return { main: "red", errors };
    }
    if (ctx.now() + MAIN_PENDING_INTERVAL_MS > deadline) return { main: "pending", errors: [] };
    ctx.progress(`pr-land: waiting for ${base} runs of ${watch.waiting.join(", ")}`);
    await ctx.sleep(MAIN_PENDING_INTERVAL_MS);
    runs = await listPushRuns(ctx, root, base);
  }
}

function landJson(fields: Partial<LandJson> & Pick<LandJson, "pr">): LandJson {
  return { url: null, merged: false, mergeSha: null, main: null, reason: null, errors: [], ...fields };
}

function notMerged(
  pr: string,
  code: number,
  reason: string,
  url: string | null,
  errors: string[] = [],
  detail = "",
): Outcome {
  const suffix = detail === "" ? "" : ` ${detail}`;
  return {
    code,
    lines: [...errors, `LAND: not-merged reason=${reason}${suffix}`],
    json: landJson({ pr, url, reason, errors }),
  };
}

/** `main=none` also covers `--no-main-watch`, where the default branch was not watched at all. */
function mergedOutcome(pr: string, url: string, mergeSha: string, main: MainVerdict, errors: string[] = []): Outcome {
  const code = main === "red" ? 13 : main === "pending" ? 15 : main === "no-fuel" ? 16 : 0;
  return {
    code,
    lines: [...errors, `LAND: merged ${url} ${mergeSha} main=${main}`],
    json: landJson({ pr, url, merged: true, mergeSha, main, errors }),
  };
}

async function land(ctx: Ctx, repo: GhRepo, pr: string, flags: LandFlags): Promise<Outcome> {
  let view = await prView(ctx, repo.root, pr);
  if (view.isCrossRepository) {
    return notMerged(pr, 2, "fork", view.url, [], `head=${view.headRefName}`);
  }
  if (view.state === "CLOSED") return notMerged(pr, 20, "closed", view.url);
  if (view.isDraft) return notMerged(pr, 21, "draft", view.url);
  const base = view.baseRefName || repo.base;

  if (view.state !== "MERGED") {
    await fetchRefs(ctx, repo.root, view.headRefName, base);
    // Right after `git push` GitHub can still report the previous head (and its checks); wait until it catches up.
    let pushed = await pushedHead(ctx, repo.root, view.headRefName);
    const syncDeadline = ctx.now() + flags.appearTimeoutMs;
    while (pushed !== view.headRefOid && ctx.now() + HEAD_SYNC_INTERVAL_MS <= syncDeadline) {
      ctx.progress(`pr-land: PR head ${view.headRefOid.slice(0, 7)} lags pushed ${pushed.slice(0, 7)}; waiting`);
      await ctx.sleep(HEAD_SYNC_INTERVAL_MS);
      view = await prView(ctx, repo.root, pr);
      await fetchRefs(ctx, repo.root, view.headRefName, base);
      pushed = await pushedHead(ctx, repo.root, view.headRefName);
    }
    if (pushed !== view.headRefOid) {
      return notMerged(pr, 11, "behind", view.url, [`ERROR head PR reports ${view.headRefOid}, origin has ${pushed}`]);
    }
    let overlap = await behindIn(ctx, repo.root, base, view.headRefOid);
    if (overlap !== null && overlap.length > 0) {
      return notMerged(pr, 11, "behind", view.url, [behindLine(base, overlap)]);
    }

    const expectChecks = await expectsPullRequestChecks(ctx, repo.root, view.headRefName);
    let checks = await listChecks(ctx, repo.root, pr);
    if (checks.length === 0 && expectChecks) {
      const deadline = ctx.now() + flags.appearTimeoutMs;
      while (checks.length === 0 && ctx.now() + CHECKS_APPEAR_INTERVAL_MS <= deadline) {
        ctx.progress("pr-land: waiting for checks to appear");
        await ctx.sleep(CHECKS_APPEAR_INTERVAL_MS);
        checks = await listChecks(ctx, repo.root, pr);
      }
      if (checks.length === 0 && !flags.allowNoChecks) return notMerged(pr, 12, "no-checks", view.url);
    }

    let counts = classifyChecks(checks);
    const checksDeadline = ctx.now() + flags.checksTimeoutMs;
    while (counts.pending > 0) {
      if (ctx.now() + CHECKS_PENDING_INTERVAL_MS > checksDeadline) {
        return notMerged(pr, 14, "checks-timeout", view.url);
      }
      ctx.progress(`pr-land: ${counts.pending} checks pending (${counts.passed} passed, ${counts.failed} failed)`);
      await ctx.sleep(CHECKS_PENDING_INTERVAL_MS);
      checks = await listChecks(ctx, repo.root, pr);
      counts = classifyChecks(checks);
    }
    const failed = checks.filter((check) => check.bucket === "fail" || check.bucket === "cancel");
    if (failed.length > 0) {
      const first = failed.find((check) => /\/actions\/runs\/\d+/.test(check.link));
      const billing = first === undefined ? undefined : await billingBlocked(ctx, repo.root, first.link);
      if (billing !== undefined) return notMerged(pr, 16, "no-fuel", view.url, [`ERROR actions-billing ${billing}`]);
      return notMerged(pr, 10, "checks-failed", view.url, await failedCheckLogs(ctx, repo.root, pr, failed));
    }

    // The base may have moved while the checks ran; refetch it and look again before the merge.
    await fetchRefs(ctx, repo.root, view.headRefName, base);
    overlap = await behindIn(ctx, repo.root, base, view.headRefOid);
    if (overlap !== null && overlap.length > 0) {
      return notMerged(pr, 11, "behind", view.url, [behindLine(base, overlap)]);
    }
    if (overlap !== null) ctx.progress(`pr-land: origin/${base} moved only in files this PR does not change; landing`);
    const merge = await ctx.exec("gh", ["pr", "merge", pr, "--squash", "--match-head-commit", view.headRefOid], {
      cwd: repo.root,
    });
    if (merge.code !== 0) {
      const reread = await prView(ctx, repo.root, pr);
      if (reread.state !== "MERGED") {
        const detail = `ERROR merge ${firstLine(merge.stderr) || `exit ${merge.code}`}`;
        return notMerged(pr, 11, "behind", reread.url, [detail]);
      }
      view = reread;
    } else {
      const merged = await poll(ctx, 5_000, 60_000, async () => {
        const reread = await prView(ctx, repo.root, pr);
        return reread.state === "MERGED" ? reread : undefined;
      });
      if (merged === undefined) throw new Fail(1, `gh pr merge ${pr} exited 0 but the PR is not merged`);
      view = merged;
    }
  }

  const mergeSha = view.mergeCommit?.oid;
  if (mergeSha === undefined) throw new Fail(1, `PR ${pr} is merged but gh reported no merge commit`);
  if (flags.noMainWatch) return mergedOutcome(pr, view.url, mergeSha, "none");
  const watch = await watchMain(ctx, repo.root, base, mergeSha, flags);
  return mergedOutcome(pr, view.url, mergeSha, watch.main, watch.errors);
}

export const prLandCommand: Command = async (args, ctx) => {
  const { positionals, values } = parseCommandArgs(
    args,
    PR_LAND_USAGE,
    {
      repo: { type: "string" },
      "allow-no-checks": { type: "boolean" },
      "no-main-watch": { type: "boolean" },
      "appear-timeout": { type: "string" },
      "checks-timeout": { type: "string" },
      "main-timeout": { type: "string" },
    },
    { min: 1, max: 1 },
  );
  const pr = positionals[0];
  if (pr === undefined) throw new UsageError(PR_LAND_USAGE);
  const flags: LandFlags = {
    allowNoChecks: values["allow-no-checks"] === true,
    noMainWatch: values["no-main-watch"] === true,
    appearTimeoutMs: intFlag(values["appear-timeout"], 600, PR_LAND_USAGE) * 1000,
    checksTimeoutMs: intFlag(values["checks-timeout"], 3600, PR_LAND_USAGE) * 1000,
    mainTimeoutMs: intFlag(values["main-timeout"], 3600, PR_LAND_USAGE) * 1000,
  };
  const repo = await ghRepo(ctx, typeof values.repo === "string" ? values.repo : undefined);
  return land(ctx, repo, pr, flags);
};

function mainHealthOutcome(repo: GhRepo, health: MainHealth): Outcome {
  return {
    code: health.verdict === "red" ? 13 : health.verdict === "no-fuel" ? 16 : 0,
    lines: [health.line],
    json: { base: repo.base, verdict: health.verdict, url: health.url, line: health.line },
  };
}

export const mainHealthCommand: Command = async (args, ctx) => {
  const { values } = parseCommandArgs(
    args,
    MAIN_HEALTH_USAGE,
    { repo: { type: "string" }, wait: { type: "boolean" } },
    { min: 0, max: 0 },
  );
  const repo = await ghRepo(ctx, typeof values.repo === "string" ? values.repo : undefined);
  let health = await mainHealth(ctx, repo, values.wait === true);
  if (values.wait === true && health.verdict === "pending") {
    const settled = await poll(ctx, MAIN_HEALTH_INTERVAL_MS, MAIN_HEALTH_WAIT_MS, async () => {
      const next = await mainHealth(ctx, repo, true);
      if (next.verdict !== "pending") return next;
      ctx.progress(`main-health: ${next.line} — waiting`);
      return undefined;
    });
    if (settled === undefined) {
      const outcome = mainHealthOutcome(repo, { verdict: "pending", line: "MAIN: pending" });
      return { ...outcome, code: 15 };
    }
    health = settled;
  }
  return mainHealthOutcome(repo, health);
};
