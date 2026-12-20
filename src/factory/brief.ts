import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Command, type Ctx, type GhRepo, formatAge, ghRepo, parseCommandArgs, registeredRepos } from "./ctx.ts";
import { type Check, ownOpenPrs, runDoctor } from "./doctor.ts";
import { openSink, listOpts } from "./sink-ops.ts";
import { type StatusReport, collectStatus } from "./status.ts";
import { committedSinks, type Item, listItems, readLedger } from "./sink.ts";

export interface BriefSection {
  title: string;
  lines: string[];
}

export interface Brief {
  generatedAt: string;
  sections: BriefSection[];
}

const DAY_MS = 86_400_000;
const ALERT_TITLES = 3;

interface NotifyEntry {
  ts?: string | number;
  level?: string;
  title?: string;
  delivered?: boolean;
}

async function mergedInDay(ctx: Ctx, roots: string[]): Promise<Array<{ repo: string; count: number }>> {
  const since = new Date(ctx.now() - DAY_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
  const rows: Array<{ repo: string; count: number }> = [];
  for (const dir of roots) {
    let repo: GhRepo;
    try {
      repo = await ghRepo(ctx, dir);
    } catch {
      rows.push({ repo: dir, count: Number.NaN });
      continue;
    }
    const r = await ctx.exec(
      "gh",
      [
        "pr",
        "list",
        "--state",
        "merged",
        "--search",
        `merged:>=${since}`,
        "--json",
        "number,mergedAt",
        "--limit",
        "100",
      ],
      { cwd: repo.root },
    );
    let count = Number.NaN;
    if (r.code === 0) {
      try {
        count = (JSON.parse(r.stdout) as unknown[]).length;
      } catch {
        count = Number.NaN;
      }
    }
    rows.push({ repo: repo.nameWithOwner, count });
  }
  return rows;
}

/** Alerts from `STATE/notify.log` inside the last day, newest first. */
export function recentAlerts(ctx: Ctx): NotifyEntry[] {
  const file = join(ctx.paths.state, "notify.log");
  if (!existsSync(file)) return [];
  const since = ctx.now() - DAY_MS;
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      if (line.trim() === "") return [];
      let entry: NotifyEntry;
      try {
        entry = JSON.parse(line) as NotifyEntry;
      } catch {
        return [];
      }
      const at = typeof entry.ts === "number" ? entry.ts : Date.parse(String(entry.ts ?? ""));
      if (Number.isNaN(at) || at < since || entry.level !== "alert") return [];
      return [{ ...entry, ts: at }];
    })
    .sort((a, b) => Number(b.ts) - Number(a.ts));
}

function stalledSection(status: StatusReport, checks: Check[]): string[] {
  const lines: string[] = [];
  for (const repo of status.repos) {
    for (const wt of repo.worktrees) {
      if (!wt.stalled || wt.heartbeat === null) continue;
      const name = repo.nameWithOwner ?? repo.root;
      lines.push(`${name} ${wt.key} ${wt.heartbeat.state} ${wt.heartbeat.age}: ${wt.heartbeat.command || "-"}`);
    }
  }
  for (const check of checks) {
    if (check.id === "worktrees" && check.severity === "fail") lines.push(check.summary);
  }
  return lines.length === 0 ? ["- none"] : lines.map((line) => `- ${line}`);
}

function redSection(status: StatusReport, checks: Check[]): string[] {
  const lines = status.repos
    .filter((repo) => repo.mainVerdict === "red" || repo.mainVerdict === "no-fuel")
    .map((repo) => `${repo.nameWithOwner ?? repo.root} ${repo.main}`);
  for (const check of checks) {
    if (check.id === "scheduled" && check.severity === "warn") lines.push(check.summary);
  }
  return lines.length === 0 ? ["- none"] : lines.map((line) => `- ${line}`);
}

function clutterSection(status: StatusReport, checks: Check[]): string[] {
  const warns = checks.filter((check) => check.severity === "warn").length;
  const oldest = status.repos
    .flatMap((repo) =>
      repo.worktrees.map((wt) => ({ repo: repo.nameWithOwner ?? repo.root, wt, age: wt.lastCommitMs })),
    )
    .sort((a, b) => b.age - a.age)
    .slice(0, 2)
    .map((entry) => `${entry.repo} ${entry.wt.path} last commit ${entry.wt.lastCommitAge} ago`);
  return [`- ${warns} doctor warnings`, ...oldest.map((line) => `- ${line}`)];
}

export interface SinkBrief {
  rows: string[];
  waiting: string[];
  filed: string[];
}

/** Per-sink lines for one registered repository: the committed sinks plus the built-in `factory` sink when it has items. */
async function repoSinks(ctx: Ctx, root: string): Promise<{ rows: string[]; waiting: string[] }> {
  let nameWithOwner: string;
  let names: string[];
  try {
    const repo = await ghRepo(ctx, root);
    nameWithOwner = repo.nameWithOwner;
    names = [...(await committedSinks(ctx, repo)).sinks.keys()];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { rows: [`- ${root} sinks: unavailable (${message})`], waiting: [] };
  }
  if (!names.includes("factory")) names.push("factory");
  const rows: string[] = [];
  const waiting: string[] = [];
  for (const name of names) {
    try {
      const open = await openSink(ctx, name, root);
      const { items } = await listItems(ctx, open.repo, open.def, open.adapter, listOpts(ctx, open.repo));
      if (open.def.source === "builtin" && items.every((item) => item.closed)) continue;
      const count = (pick: (item: Item) => boolean) => items.filter(pick).length;
      rows.push(
        `- ${nameWithOwner} ${name}: ${count((item) => item.dispatch !== null)} dispatchable, ${count((item) => item.state === "claimed")} claimed, ${count((item) => item.state === "needs-owner")} need you, ${count((item) => item.state === "blocked")} blocked, ${count((item) => item.state === "review")} in review`,
      );
      for (const item of items) {
        if (item.state === "needs-owner") waiting.push(`- ${item.ref} needs you: ${item.title} ${item.url}`);
        if (item.state === "review" && item.pr !== null) {
          waiting.push(`- ${item.ref} PR #${item.pr} in review: ${item.title}`);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rows.push(`- ${nameWithOwner} ${name}: unavailable (${message})`);
    }
  }
  return { rows, waiting };
}

/** Sink state for every registered repository, plus what the factory filed in the last day. Failures become rows. */
export async function collectSinks(ctx: Ctx, roots: string[]): Promise<SinkBrief> {
  const parts = await Promise.all(roots.map((root) => repoSinks(ctx, root)));
  const since = ctx.now() - DAY_MS;
  const refs = readLedger(ctx)
    .filter((row) => row.event === "added" && Date.parse(row.ts) >= since)
    .map((row) => row.ref);
  return {
    rows: parts.flatMap((part) => part.rows),
    waiting: parts.flatMap((part) => part.waiting),
    filed: refs.length === 0 ? [] : [`- filed by the factory in the last day: ${refs.join(", ")}`],
  };
}

export function sinksSection(sinks: SinkBrief): string[] {
  const lines = [...sinks.rows, ...sinks.filed];
  return lines.length === 0 ? ["- none"] : lines;
}

/** The seven deterministic sections of the daily brief; `Decide` belongs to the chief of staff. */
export async function buildBrief(ctx: Ctx): Promise<Brief> {
  const roots = await registeredRepos(ctx);
  const [status, checks, merged, drafts] = await Promise.all([
    collectStatus(ctx, roots),
    runDoctor(ctx),
    mergedInDay(ctx, roots),
    ownOpenPrs(ctx),
  ]);
  const nowMs = ctx.now();
  const alerts = recentAlerts(ctx);
  const sinks = await collectSinks(ctx, roots);
  const waiting = [
    ...drafts.prs
      .filter((pr) => pr.isDraft)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map((pr) => `${pr.repository}#${pr.number} ${formatAge(nowMs - Date.parse(pr.createdAt))} old: ${pr.title}`),
    ...sinks.waiting,
  ];
  const since = merged.map((row) =>
    Number.isNaN(row.count) ? `- ${row.repo}: merged count unavailable` : `- ${row.repo}: ${row.count} PRs merged`,
  );
  const alertLine =
    alerts.length === 0
      ? "- 0 alerts"
      : `- ${alerts.length} alerts: ${alerts
          .slice(0, ALERT_TITLES)
          .map((entry) => entry.title ?? "(untitled)")
          .join("; ")}`;
  const sections: BriefSection[] = [
    { title: "Stalled", lines: stalledSection(status, checks) },
    { title: "Waiting on you", lines: waiting.length === 0 ? ["- none"] : waiting.map((line) => `- ${line}`) },
    { title: "Red", lines: redSection(status, checks) },
    { title: "Fuel", lines: [`- ${status.fuel.line}`] },
    { title: "Clutter", lines: clutterSection(status, checks) },
    { title: "Sinks", lines: sinksSection(sinks) },
    { title: "Since yesterday", lines: [...since, alertLine] },
  ];
  return { generatedAt: new Date(nowMs).toISOString(), sections };
}

/** Markdown for the chief of staff to send; one `##` heading per section. */
export function renderBrief(brief: Brief): string[] {
  const lines = [`# Factory brief ${brief.generatedAt.slice(0, 10)}`];
  for (const section of brief.sections) {
    lines.push("", `## ${section.title}`, "", ...section.lines);
  }
  return lines;
}

const USAGE = "usage: factory brief";

export const briefCommand: Command = async (args, ctx) => {
  parseCommandArgs(args, USAGE, {}, { min: 0, max: 0 });
  const brief = await buildBrief(ctx);
  return { code: 0, lines: renderBrief(brief), json: brief };
};
