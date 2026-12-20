import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  type Command,
  type Ctx,
  Fail,
  formatAge,
  ghRepo,
  intFlag,
  parseCommandArgs,
  registeredRepos,
  run,
  runJson,
} from "./ctx.ts";
import { runDoctor } from "./doctor.ts";
import { ITEM } from "./sink.ts";
import { listGhItems } from "./sink-github.ts";
import { mainHealth } from "./land.ts";
import { sessionFiles, textOf } from "./runs.ts";
import { type ScoreSummary, scoresFile, summarizeScores } from "./score.ts";

const DAY_MS = 86_400_000;
const PLAN_LOOP_PREFIX = "Run the plan loop for the committed plan";
const SINK_LOOP_PREFIX = "Run the sink loop for";
/**
 * A worker's closing line names a concrete URL, or the reason plus `; PR <url|none>`. The worker prompt's
 * templates (`RESULT: merged <PR url> …`, `RESULT: blocked <one-sentence reason>; PR …`) are quoted in
 * transcripts too, so placeholders must not count.
 */
const MERGED_RESULT = /RESULT: merged https?:\/\/\S+/g;
const BLOCKED_RESULT = /RESULT: blocked ([^\n]+?); PR \S+/g;
const RED_CONCLUSIONS: Record<string, true> = { failure: true, timed_out: true, startup_failure: true };

const PR_FIELDS = "number,createdAt,mergedAt,headRefName,closingIssuesReferences";
const RUN_FIELDS = "workflowName,status,conclusion,createdAt,updatedAt,url";
const USAGE = "usage: factory scorecard [--days <n>]";

/** What one transcript says about a plan-loop or sink-loop run. */
export interface SessionStats {
  isPlanLoop: boolean;
  isSinkLoop: boolean;
  userMessages: number;
  merged: number;
  blocked: number;
  blockedReasons: string[];
}

/** The fields of `gh run list --json …` that red-hours needs. */
export interface RunRow {
  workflowName: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface ScheduledRate {
  total: number;
  passed: number;
}

export interface RepoScore {
  repo: string;
  worktrees: number;
  merged: number;
  /** Merged PRs in the window that close a `factory` issue. */
  items: number;
  /** Share of merged PRs that close a `factory` issue; null when nothing merged. */
  itemShare: number | null;
  /** Median `createdAt` → `mergedAt` in minutes; null when nothing merged. */
  medianMinutes: number | null;
  /** Share of merged PRs whose head branch starts with `plan/`; null when nothing merged. */
  planShare: number | null;
  pushRuns: number;
  failed: number;
  /** Summed gap from a decisive failed default-branch run to that workflow's next success. */
  redHours: number;
  scheduled: ScheduledRate | null;
  error?: string;
}

export interface GlobalScore {
  planLoopSessions: number;
  sinkLoopSessions: number;
  nudges: number;
  resultsMerged: number;
  resultsBlocked: number;
  /** Settled sink outcomes in the window, counted by outcome. */
  sinkOutcomes: Record<string, number>;
  /** Merged PRs in the window that close a `factory` issue, across registered repositories. */
  itemsMerged: number;
  blockedReasons: Array<{ reason: string; count: number }>;
  fuelStops: number;
  alerts: number;
  openDrafts: number;
  oldestDraftAge: string | null;
  worktrees: number;
  doctorFail: number;
  doctorWarn: number;
}

export interface Scorecard {
  days: number;
  /** Start of the window, ISO 8601. */
  since: string;
  repos: RepoScore[];
  global: GlobalScore;
  /** Judge grades from `factory score` inside the window. */
  scores: ScoreSummary;
}

/** The issues a PR's body or commits close, as `gh pr list --json closingIssuesReferences` reports them. */
export interface ClosingIssue {
  number: number;
}

interface PrRow {
  number: number;
  createdAt: string;
  mergedAt: string | null;
  headRefName: string;
  closingIssuesReferences?: ClosingIssue[] | null;
}

/**
 * The PRs that close at least one factory item. `factoryNumbers` holds the item numbers of the same
 * repository (from `listItems`), so a PR closing a non-factory issue, or nothing at all, does not count.
 */
export function itemLinked<T extends { closingIssuesReferences?: ClosingIssue[] | null }>(
  prs: readonly T[],
  factoryNumbers: ReadonlySet<number>,
): T[] {
  return prs.filter((pr) => (pr.closingIssuesReferences ?? []).some((ref) => factoryNumbers.has(ref.number)));
}

interface DraftRow {
  repository: { nameWithOwner: string };
  createdAt: string;
  url: string;
}

interface NotifyRow {
  ts?: string;
  level?: string;
  title?: string;
}

interface SinkLedgerRow {
  ts?: string;
  event?: string;
  outcome?: string;
}
/** Parse one session transcript (JSONL) into the numbers the scorecard reports. */
export function parseSession(text: string): SessionStats {
  const stats: SessionStats = {
    isPlanLoop: false,
    isSinkLoop: false,
    userMessages: 0,
    merged: 0,
    blocked: 0,
    blockedReasons: [],
  };
  let firstUser: string | undefined;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let entry: { type?: string; message?: { role?: string; content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== "message") continue;
    const role = entry.message?.role;
    const body = textOf(entry.message?.content);
    if (role === "user") {
      stats.userMessages += 1;
      if (firstUser === undefined) firstUser = body;
    } else if (role === "toolResult") {
      stats.merged += body.match(MERGED_RESULT)?.length ?? 0;
      for (const match of body.matchAll(BLOCKED_RESULT)) {
        const reason = (match[1] ?? "").split(";")[0]?.trim();
        if (reason && !reason.startsWith("<")) {
          stats.blocked += 1;
          stats.blockedReasons.push(reason);
        }
      }
    }
  }
  stats.isPlanLoop = (firstUser ?? "").trimStart().startsWith(PLAN_LOOP_PREFIX);
  stats.isSinkLoop = (firstUser ?? "").trimStart().startsWith(SINK_LOOP_PREFIX);
  return stats;
}

/**
 * Hours a default branch spent red: the union over workflows of the gaps from a completed decisive
 * failure to that workflow's next success, so overlapping red workflows count once. Consecutive
 * failures are one gap; cancellations do not end it. A workflow with no later success counts until
 * `nowMs` only when the branch is red now (`stillRed`, from main-health); otherwise a rarely triggered
 * workflow's old failure would count forever while main-health says green.
 */
export function redHours(runs: RunRow[], nowMs: number, stillRed: boolean): number {
  const byWorkflow = new Map<string, RunRow[]>();
  for (const run of runs) {
    const list = byWorkflow.get(run.workflowName);
    if (list) list.push(run);
    else byWorkflow.set(run.workflowName, [run]);
  }
  const intervals: Array<[number, number]> = [];
  for (const list of byWorkflow.values()) {
    list.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    let since: number | undefined;
    for (const run of list) {
      if (run.status !== "completed") continue;
      if (run.conclusion === "success") {
        if (since !== undefined) {
          intervals.push([since, Date.parse(run.createdAt)]);
          since = undefined;
        }
      } else if (run.conclusion !== null && RED_CONCLUSIONS[run.conclusion] === true && since === undefined) {
        since = Date.parse(run.updatedAt);
      }
    }
    if (since !== undefined && stillRed) intervals.push([since, nowMs]);
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let redMs = 0;
  let open: [number, number] | undefined;
  for (const [start, end] of intervals) {
    if (end <= start) continue;
    if (open !== undefined && start <= open[1]) {
      open[1] = Math.max(open[1], end);
      continue;
    }
    if (open !== undefined) redMs += open[1] - open[0];
    open = [start, end];
  }
  if (open !== undefined) redMs += open[1] - open[0];
  return redMs / 3_600_000;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const high = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) return high;
  return ((sorted[mid - 1] ?? 0) + high) / 2;
}

/** Fuel stops are the `fuel:` notifications; alerts counts level `alert` rows (fuel stops included). */
export function summarizeNotifyLog(text: string, cutoff: number): { fuelStops: number; alerts: number } {
  let fuelStops = 0;
  let alerts = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let row: NotifyRow;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = row.ts === undefined ? Number.NaN : Date.parse(row.ts);
    if (!Number.isNaN(ts) && ts < cutoff) continue;
    if (row.title?.startsWith("fuel:")) fuelStops += 1;
    if (row.level === "alert") alerts += 1;
  }
  return { fuelStops, alerts };
}

/** Settled outcomes recorded in the sink ledger inside the window, counted by outcome. */
export function summarizeSinkLedger(text: string, cutoff: number): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let row: SinkLedgerRow;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.event !== "settled" || row.outcome === undefined) continue;
    const ts = row.ts === undefined ? Number.NaN : Date.parse(row.ts);
    if (!Number.isNaN(ts) && ts < cutoff) continue;
    counts[row.outcome] = (counts[row.outcome] ?? 0) + 1;
  }
  return counts;
}

/** Top-level transcripts touched inside the window that are plan-loop or sink-loop sessions. */
function loopStats(ctx: Ctx, cutoff: number): SessionStats[] {
  const stats: SessionStats[] = [];
  for (const path of sessionFiles(ctx, cutoff)) {
    try {
      const parsed = parseSession(readFileSync(path, "utf8"));
      if (parsed.isPlanLoop || parsed.isSinkLoop) stats.push(parsed);
    } catch {
      continue;
    }
  }
  return stats;
}

async function countWorktrees(ctx: Ctx, root: string): Promise<number> {
  const out = await run(ctx, "git", ["-C", root, "worktree", "list", "--porcelain"]);
  return out
    .split("\n")
    .filter((line) => line.startsWith("worktree ") && line !== `worktree ${root}`).length;
}

async function scoreRepo(
  ctx: Ctx,
  dir: string,
  window: { since: string; cutoff: number; now: number },
): Promise<RepoScore> {
  const repo = await ghRepo(ctx, dir);
  const worktrees = await countWorktrees(ctx, repo.root);
  const prs = await runJson<PrRow[]>(
    ctx,
    "gh",
    ["pr", "list", "--state", "merged", "--search", `merged:>=${window.since}`, "--json", PR_FIELDS, "--limit", "500"],
    { cwd: repo.root },
  );
  const merged = prs.filter(
    (pr): pr is PrRow & { mergedAt: string } => pr.mergedAt !== null && Date.parse(pr.mergedAt) >= window.cutoff,
  );
  const factoryNumbers = new Set((await listGhItems(ctx, repo, { labels: [ITEM], state: "all" })).map((item) => item.number));
  const items = itemLinked(merged, factoryNumbers).length;
  const minutes = merged.map((pr) => (Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 60_000);
  const pushRuns = (
    await runJson<RunRow[]>(
      ctx,
      "gh",
      ["run", "list", "--branch", repo.base, "--event", "push", "--limit", "200", "--json", RUN_FIELDS],
      { cwd: repo.root },
    )
  ).filter((run) => Date.parse(run.createdAt) >= window.cutoff);
  const stillRed = (await mainHealth(ctx, repo)).verdict === "red";
  const scheduledRuns = (
    await runJson<RunRow[]>(
      ctx,
      "gh",
      ["run", "list", "--event", "schedule", "--limit", "200", "--json", RUN_FIELDS],
      { cwd: repo.root },
    )
  ).filter((run) => run.status === "completed" && Date.parse(run.createdAt) >= window.cutoff);
  const planBranches = merged.filter((pr) => pr.headRefName.startsWith("plan/")).length;
  return {
    repo: repo.nameWithOwner,
    worktrees,
    merged: merged.length,
    items,
    itemShare: merged.length === 0 ? null : items / merged.length,
    medianMinutes: merged.length === 0 ? null : median(minutes),
    planShare: merged.length === 0 ? null : planBranches / merged.length,
    pushRuns: pushRuns.length,
    failed: pushRuns.filter(
      (run) => run.status === "completed" && run.conclusion !== null && RED_CONCLUSIONS[run.conclusion] === true,
    ).length,
    redHours: redHours(pushRuns, window.now, stillRed),
    scheduled:
      scheduledRuns.length === 0
        ? null
        : { total: scheduledRuns.length, passed: scheduledRuns.filter((r) => r.conclusion === "success").length },
  };
}

function emptyRepo(dir: string, error: string): RepoScore {
  return {
    repo: basename(dir),
    worktrees: 0,
    merged: 0,
    items: 0,
    itemShare: null,
    medianMinutes: null,
    planShare: null,
    pushRuns: 0,
    failed: 0,
    redHours: 0,
    scheduled: null,
    error,
  };
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function topReasons(reasons: string[], limit = 3): Array<{ reason: string; count: number }> {
  const counts = new Map<string, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
    .slice(0, limit);
}

export const scorecardCommand: Command = async (args, ctx) => {
  const { values } = parseCommandArgs(args, USAGE, { days: { type: "string" } }, { min: 0, max: 0 });
  const days = intFlag(values.days, 7, USAGE);
  const now = ctx.now();
  const cutoff = now - days * DAY_MS;
  const since = new Date(cutoff).toISOString().slice(0, 10);

  const failures: string[] = [];
  const repos = await Promise.all(
    (await registeredRepos(ctx)).map(async (dir) => {
      try {
        return await scoreRepo(ctx, dir, { since, cutoff, now });
      } catch (err) {
        if (!(err instanceof Fail)) throw err;
        failures.push(`${dir}: ${err.message}`);
        return emptyRepo(dir, err.message);
      }
    }),
  );

  const sessions = loopStats(ctx, cutoff);
  const notifyLog = join(ctx.paths.state, "notify.log");
  const notify = summarizeNotifyLog(existsSync(notifyLog) ? readFileSync(notifyLog, "utf8") : "", cutoff);
  const scoreLog = scoresFile(ctx);
  const scores = summarizeScores(existsSync(scoreLog) ? readFileSync(scoreLog, "utf8") : "", cutoff);
  const sinkLedger = join(ctx.paths.state, "sink-ledger.jsonl");
  const sinkOutcomes = summarizeSinkLedger(existsSync(sinkLedger) ? readFileSync(sinkLedger, "utf8") : "", cutoff);
  const drafts = await runJson<DraftRow[]>(ctx, "gh", [
    "search",
    "prs",
    "--author",
    "@me",
    "--state",
    "open",
    "--draft",
    "--json",
    "repository,createdAt,url",
    "--limit",
    "100",
  ]);
  const oldestDraft = drafts.map((draft) => Date.parse(draft.createdAt)).filter((ts) => !Number.isNaN(ts));
  const checks = await runDoctor(ctx);

  const global: GlobalScore = {
    planLoopSessions: sessions.filter((session) => session.isPlanLoop).length,
    sinkLoopSessions: sessions.filter((session) => session.isSinkLoop).length,
    nudges: sessions.reduce((sum, session) => sum + Math.max(0, session.userMessages - 1), 0),
    resultsMerged: sessions.reduce((sum, session) => sum + session.merged, 0),
    resultsBlocked: sessions.reduce((sum, session) => sum + session.blocked, 0),
    sinkOutcomes,
    itemsMerged: repos.reduce((sum, repo) => sum + repo.items, 0),
    blockedReasons: topReasons(sessions.flatMap((session) => session.blockedReasons)),
    fuelStops: notify.fuelStops,
    alerts: notify.alerts,
    openDrafts: drafts.length,
    oldestDraftAge: oldestDraft.length === 0 ? null : formatAge(now - Math.min(...oldestDraft)),
    worktrees: repos.reduce((sum, repo) => sum + repo.worktrees, 0),
    doctorFail: checks.filter((check) => check.severity === "fail").length,
    doctorWarn: checks.filter((check) => check.severity === "warn").length,
  };

  const lines = [
    "| repo | merged | item share | median min | plan/* share | push runs | failed | red h | scheduled pass |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...repos.map((repo) => {
      const name = repo.error === undefined ? repo.repo : `${repo.repo} (unreadable)`;
      const items = repo.itemShare === null ? "–" : `${Math.round(repo.itemShare * 100)}%`;
      const minutes = repo.medianMinutes === null ? "–" : `${Math.round(repo.medianMinutes)}`;
      const plan = repo.planShare === null ? "–" : `${Math.round(repo.planShare * 100)}%`;
      const scheduled =
        repo.scheduled === null
          ? "–"
          : `${Math.round((repo.scheduled.passed / repo.scheduled.total) * 100)}% ` +
            `(${repo.scheduled.passed}/${repo.scheduled.total})`;
      return (
        `| ${cell(name)} | ${repo.merged} | ${items} | ${minutes} | ${plan} | ${repo.pushRuns} | ${repo.failed} | ` +
        `${repo.redHours.toFixed(1)} | ${scheduled} |`
      );
    }),
    "",
    "| metric | value |",
    "| --- | --- |",
    `| plan-loop sessions | ${global.planLoopSessions} |`,
    `| sink-loop sessions | ${global.sinkLoopSessions} |`,
    `| human nudges | ${global.nudges} |`,
    `| RESULT: merged | ${global.resultsMerged} |`,
    `| RESULT: blocked | ${global.resultsBlocked} |`,
    `| sink outcomes | ${
      Object.keys(global.sinkOutcomes).length === 0
        ? "–"
        : cell(
            Object.entries(global.sinkOutcomes)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([outcome, count]) => `${outcome} ${count}`)
              .join("; "),
          )
    } |`,
    `| merged PRs closing an item | ${global.itemsMerged} |`,
    `| blocked reasons | ${
      global.blockedReasons.length === 0
        ? "–"
        : cell(global.blockedReasons.map((r) => `${r.reason} (${r.count})`).join("; "))
    } |`,
    `| fuel stops | ${global.fuelStops} |`,
    `| alerts | ${global.alerts} |`,
    `| open drafts | ${global.openDrafts} |`,
    `| oldest draft | ${global.oldestDraftAge ?? "–"} |`,
    `| worktrees | ${global.worktrees} |`,
    `| doctor fail / warn | ${global.doctorFail} / ${global.doctorWarn} |`,
  ];
  if (scores.scorers.length > 0) {
    lines.push(
      "",
      "| scorer | scored | pass | mean |",
      "| --- | --- | --- | --- |",
      ...scores.scorers.map(
        (s) => `| ${cell(s.scorer)} | ${s.scored} | ${Math.round((s.passed / s.scored) * 100)}% | ${s.mean.toFixed(2)} |`,
      ),
    );
    for (const low of scores.failing) {
      const reason = low.reason.replace(/\s+/g, " ").trim();
      lines.push(`low: ${low.pr ?? low.run} ${low.scorer} ${low.label}: ${reason.length > 160 ? `${reason.slice(0, 159)}…` : reason}`);
    }
  }
  for (const failure of failures) lines.push(cell(`unreadable ${failure}`));
  lines.push(`SCORECARD: ${days}d, ${repos.length} repos`);

  const report: Scorecard = { days, since, repos, global, scores };
  return { code: 0, lines, json: report };
};
