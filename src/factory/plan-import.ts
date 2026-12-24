import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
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
  resolveDir,
  run,
} from "./ctx.ts";
import { GhWriter, type GhResponse, ghList, isOk, jsonOf } from "./gh.ts";
import { EPIC, ITEM } from "./sink.ts";
import { type GhItem, type RawIssue, bulletMarker, ghItem, linkBlockedBy, linkSubIssue, planMarker } from "./sink-github.ts";
import {
  type Bullet,
  type PlanProblem,
  architectureBeside,
  architectureOnBase,
  formatProblem,
  lintPlan,
  parsePlan,
  repoRelative,
} from "./plan.ts";

const USAGE = "usage: factory plan-import <plan> [--repo <dir>] [--committed] [--pace-ms 1000]";
/** Creates tried before giving up on an ambiguous answer; a rerun resumes where this one stopped. */
const CREATE_ATTEMPTS = 3;
const TITLE_MAX = 250;
const DETAILS_HEADING = /^###\s+(\d+)\.\s/;

type RepoRef = Pick<GhRepo, "root" | "nameWithOwner">;

/** One issue the import tracks: enough to link it and to queue it. */
interface Tracked {
  id: number;
  number: number;
  url: string;
  parent: number | null;
  labels: string[];
}

export interface BulletImport {
  n: number;
  number: number | null;
  created: boolean;
  skipped: boolean;
}

export interface ImportReport {
  epic: { number: number; url: string; created: boolean };
  bullets: BulletImport[];
  linksAdded: number;
  linksFailed: number;
  writes: number;
}

/** `Plan: <first "# " heading, or the file stem>`. */
export function epicTitle(content: string, plan: string): string {
  const heading = content.split("\n").find((line) => /^#\s+\S/.test(line));
  const text = heading?.replace(/^#\s+/, "").trim();
  return `Plan: ${text !== undefined && text !== "" ? text : basename(plan).replace(/\.[^.]*$/, "")}`;
}

/** The marker, the plan file and the plan's first paragraph: what a reader needs to find the plan. */
export function epicIssueBody(plan: string, content: string): string {
  const parts = [planMarker(plan), `Plan file: ${plan}`];
  const paragraph = firstParagraph(content);
  if (paragraph !== undefined) parts.push(paragraph);
  return parts.join("\n\n");
}

/** Bullet text with the emphasis markers the plan author wrote for the checklist stripped off. */
export function bulletTitle(bullet: Bullet): string {
  return bullet.text
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, TITLE_MAX)
    .trim();
}

/** The marker, what the bullet points at, the bullet's own lines (dedented) and where its details live. */
export function bulletIssueBody(plan: string, bullet: Bullet, details: Map<number, string>): string {
  const lines = dedent(bullet.block.split("\n").slice(1));
  while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();
  const parts = [bulletMarker(plan, bullet.n), `Plan: ${plan}, bullet ${bullet.n}`];
  if (lines.length > 0) parts.push(lines.join("\n"));
  const heading = details.get(bullet.n);
  if (heading !== undefined) parts.push(`Details: ${plan} section "${heading}"`);
  return parts.join("\n\n");
}

/** `### <n>. <title>` sections, keyed by the bullet they detail. */
function detailsHeadings(content: string): Map<number, string> {
  const headings = new Map<number, string>();
  for (const line of content.split("\n")) {
    const match = DETAILS_HEADING.exec(line);
    const n = match?.[1];
    if (n === undefined || headings.has(Number(n))) continue;
    headings.set(Number(n), line.replace(/^###\s+/, "").trim());
  }
  return headings;
}

/** The first paragraph after the title heading, joined onto one line. */
function firstParagraph(content: string): string | undefined {
  const lines = content.split("\n");
  const start = lines.findIndex((line) => /^#\s+\S/.test(line));
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") {
      if (body.length > 0) break;
      continue;
    }
    if (line.startsWith("#")) break;
    body.push(line.trim());
  }
  return body.length === 0 ? undefined : body.join(" ");
}

/** Strip the checklist indentation so the block reads as markdown in the issue. */
function dedent(lines: string[]): string[] {
  const widths = lines.filter((line) => line.trim() !== "").map((line) => /^\s*/.exec(line)?.[0].length ?? 0);
  const cut = widths.length === 0 ? 0 : Math.min(...widths);
  return lines.map((line) => (line.trim() === "" ? "" : line.slice(cut)));
}

/** The bullet ordinal a body carries for `plan`, if any. */
function markedBullet(plan: string, body: string): number | undefined {
  const prefix = `<!-- factory:src=${plan}#`;
  const at = body.indexOf(prefix);
  if (at < 0) return undefined;
  const digits = /^(\d+)\s*-->/.exec(body.slice(at + prefix.length))?.[1];
  return digits === undefined ? undefined : Number(digits);
}

function tracked(item: GhItem): Tracked {
  return { id: item.id, number: item.number, url: item.url, parent: item.parent, labels: item.labels };
}

/**
 * True when the answer does not prove the issue was not created: no HTTP answer, a 5xx, or a 422
 * (which can be raised after the row exists). A 4xx other than 422 is a final refusal.
 */
export function isAmbiguousCreate(res: GhResponse): boolean {
  return !(res.status >= 400 && res.status < 500 && res.status !== 422);
}

function httpDetail(res: GhResponse): string {
  return `HTTP ${res.status || "no answer"} ${res.body.trim().slice(0, 200)}`;
}

function lintFailure(plan: string, problems: PlanProblem[]): Outcome {
  const json = { plan, epic: null, bullets: [], linksAdded: 0, linksFailed: 0, writes: 0, errors: problems };
  return { code: 4, lines: problems.map(formatProblem), json };
}

/**
 * Every issue of the repository, whatever its labels. The queue labels issues only once their links
 * exist, so a marker search that narrowed on `factory` would miss a half-imported issue.
 */
async function readIssues(ctx: Ctx, repo: RepoRef): Promise<GhItem[]> {
  const raws = await ghList<RawIssue>(ctx, repo.root, `repos/${repo.nameWithOwner}/issues?state=all`);
  return raws.filter((raw) => raw.pull_request === undefined).map((raw) => ghItem(repo.nameWithOwner, raw));
}

async function findByMarker(ctx: Ctx, repo: RepoRef, marker: string): Promise<Tracked | undefined> {
  const hit = (await readIssues(ctx, repo)).find((issue) => issue.body.includes(marker));
  return hit === undefined ? undefined : tracked(hit);
}

/**
 * Create an unlabelled issue. An ambiguous answer may still have created it, so re-list and adopt the
 * issue carrying `marker` instead of writing a second copy.
 */
async function createIssue(
  ctx: Ctx,
  repo: RepoRef,
  writer: GhWriter,
  marker: string,
  what: string,
  title: string,
  body: string,
): Promise<Tracked> {
  let last = "";
  for (let attempt = 1; attempt <= CREATE_ATTEMPTS; attempt++) {
    const res = await writer.write("POST", `repos/${repo.nameWithOwner}/issues`, { title, body });
    if (isOk(res)) {
      const raw = jsonOf<RawIssue>(res, what);
      return { id: raw.id, number: raw.number, url: raw.html_url, parent: null, labels: [] };
    }
    last = httpDetail(res);
    if (!isAmbiguousCreate(res)) throw new Fail(1, `${what}: ${last}`);
    const adopted = await findByMarker(ctx, repo, marker);
    if (adopted !== undefined) return adopted;
  }
  throw new Fail(1, `${what}: ${last} after ${CREATE_ATTEMPTS} attempts; rerun to resume`);
}

/** Queue an issue: the last write, so nothing can be dispatched without the links it needs. */
async function addLabels(writer: GhWriter, repo: RepoRef, n: number, labels: string[]): Promise<void> {
  const res = await writer.write("POST", `repos/${repo.nameWithOwner}/issues/${n}/labels`, { labels });
  if (!isOk(res)) throw new Fail(1, `label ${repo.nameWithOwner}#${n}: ${httpDetail(res)}`);
}

async function blockedByOf(ctx: Ctx, repo: RepoRef, n: number): Promise<Set<number>> {
  const blockers = await ghList<RawIssue>(
    ctx,
    repo.root,
    `repos/${repo.nameWithOwner}/issues/${n}/dependencies/blocked_by`,
  );
  return new Set(blockers.map((blocker) => blocker.number));
}

/**
 * Turn a checklist plan into a `factory:epic` issue plus one issue per unchecked bullet, wired as
 * sub-issues and blocked-by edges. Markers make it idempotent: a rerun resumes a partial import.
 */
export const planImportCommand: Command = async (args, ctx) => {
  const { positionals, values } = parseCommandArgs(
    args,
    USAGE,
    { repo: { type: "string" }, committed: { type: "boolean" }, "pace-ms": { type: "string" } },
    { min: 1, max: 1 },
  );
  const planArg = positionals[0];
  if (planArg === undefined) throw new UsageError(USAGE);
  const paceMs = intFlag(values["pace-ms"], 1000, USAGE);
  const repo = await ghRepo(ctx, typeof values.repo === "string" ? values.repo : undefined);
  const plan = repoRelative(repo.root, planArg, ctx);

  let content: string;
  let architecture: boolean;
  if (values.committed === true) {
    await run(ctx, "git", ["-C", repo.root, "fetch", "origin"]);
    const show = await ctx.exec("git", ["-C", repo.root, "show", `origin/${repo.base}:${plan}`]);
    if (show.code !== 0) {
      const message = `git show origin/${repo.base}:${plan} failed: ${show.stderr.trim().split("\n")[0] ?? ""}`;
      return lintFailure(plan, [{ code: "E4", bullet: 0, message }]);
    }
    content = show.stdout;
    architecture = await architectureOnBase(ctx, repo.root, repo.base);
  } else {
    const path = resolveDir(ctx, planArg);
    if (!existsSync(path)) throw new UsageError(`plan not found: ${path}\n${USAGE}`);
    content = readFileSync(path, "utf8");
    architecture = architectureBeside(path);
  }

  const problems = lintPlan(content, { architecture });
  if (problems.length > 0) return lintFailure(plan, problems);
  const bullets = parsePlan(content);

  const writer = new GhWriter(ctx, repo.root, { paceMs, maxRetries: 5 });
  const issues = await readIssues(ctx, repo);
  const epicTag = planMarker(plan);
  let epicFound: Tracked | undefined;
  const issueByBullet = new Map<number, Tracked>();
  for (const issue of issues) {
    if (issue.body.includes(epicTag)) {
      epicFound ??= tracked(issue);
      continue;
    }
    const n = markedBullet(plan, issue.body);
    if (n !== undefined && !issueByBullet.has(n)) issueByBullet.set(n, tracked(issue));
  }

  const epicCreated = epicFound === undefined;
  const epic =
    epicFound ??
    (await createIssue(
      ctx,
      repo,
      writer,
      epicTag,
      `epic for ${plan}`,
      epicTitle(content, plan),
      epicIssueBody(plan, content),
    ));

  const details = detailsHeadings(content);
  const reports: BulletImport[] = [];
  const pending: Array<{ bullet: Bullet; issue: Tracked }> = [];
  const createdNow = new Set<number>();
  for (const bullet of bullets) {
    const existing = issueByBullet.get(bullet.n);
    if (bullet.checked) {
      reports.push({ n: bullet.n, number: existing?.number ?? null, created: false, skipped: true });
      continue;
    }
    let issue = existing;
    let created = false;
    if (issue === undefined) {
      issue = await createIssue(
        ctx,
        repo,
        writer,
        bulletMarker(plan, bullet.n),
        `issue for ${plan} bullet ${bullet.n}`,
        bulletTitle(bullet),
        bulletIssueBody(plan, bullet, details),
      );
      created = true;
      createdNow.add(bullet.n);
      issueByBullet.set(bullet.n, issue);
    }
    pending.push({ bullet, issue });
    reports.push({ n: bullet.n, number: issue.number, created, skipped: false });
  }

  const failures: string[] = [];
  let linksAdded = 0;
  let epicLinksOk = true;
  for (const { bullet, issue } of pending) {
    const failed: string[] = [];
    if (issue.parent !== epic.number) {
      if (await linkSubIssue(ctx, writer, repo, epic.number, issue)) linksAdded += 1;
      else {
        epicLinksOk = false;
        failed.push(`sub-issue of #${epic.number}`);
      }
    }
    const known = createdNow.has(bullet.n) ? new Set<number>() : await blockedByOf(ctx, repo, issue.number);
    for (const after of bullet.after) {
      const blocker = issueByBullet.get(after);
      if (blocker === undefined || known.has(blocker.number)) continue;
      if (await linkBlockedBy(ctx, writer, repo, issue.number, blocker)) {
        linksAdded += 1;
        known.add(blocker.number);
      } else failed.push(`blocked by #${blocker.number}`);
    }
    for (const link of failed) failures.push(`LINK: unconfirmed b${bullet.n} (#${issue.number}) ${link}`);
    if (failed.length > 0) continue;
    if (!issue.labels.includes(ITEM)) await addLabels(writer, repo, issue.number, [ITEM]);
  }

  const epicLabels = [ITEM, EPIC];
  const epicLabelled = epicLabels.every((label) => epic.labels.includes(label));
  if (epicLinksOk && !epicLabelled) await addLabels(writer, repo, epic.number, epicLabels);

  const created = reports.filter((report) => report.created).length;
  const existing = reports.filter((report) => !report.created && !report.skipped).length;
  const missed = failures.length === 1 ? "1 link unconfirmed" : `${failures.length} links unconfirmed`;
  const linkSummary = failures.length === 0 ? `${linksAdded} links added` : `${linksAdded} links added, ${missed}`;
  const json: ImportReport = {
    epic: { number: epic.number, url: epic.url, created: epicCreated },
    bullets: reports,
    linksAdded,
    linksFailed: failures.length,
    writes: writer.writes,
  };
  return {
    code: failures.length === 0 ? 0 : 1,
    lines: [
      ...reports.map(
        (report) =>
          `b${report.n} -> ${report.number === null ? "-" : `#${report.number}`} ` +
          `(${report.skipped ? "done-skipped" : report.created ? "created" : "existing"})`,
      ),
      ...failures,
      `IMPORT: epic #${epic.number} ${epic.url}, ${created} created, ${existing} existing, ${linkSummary}`,
    ],
    json,
  };
};
