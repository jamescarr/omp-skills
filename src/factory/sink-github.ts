import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Ctx, Fail, type GhRepo, UsageError, run } from "./ctx.ts";
import { GhWriter, type GhResponse, ghList, ghRequest, isOk, jsonOf } from "./gh.ts";
import {
  EPIC,
  isRecord,
  LABELS,
  type NewItem,
  RISK_HIGH,
  type RawItem,
  type SinkAdapter,
  type SinkComment,
  type SinkDef,
  SinkWriteError,
} from "./sink.ts";

type RepoRef = Pick<GhRepo, "root" | "nameWithOwner">;

/** Hidden markers that make `plan-import` idempotent: one per plan (epic) and one per bullet. */
export function planMarker(planPath: string): string {
  return `<!-- factory:plan=${planPath} -->`;
}
export function bulletMarker(planPath: string, n: number): string {
  return `<!-- factory:src=${planPath}#${n} -->`;
}

/** The subset of GitHub's REST issue object the queue reads. */
export interface RawIssue {
  id: number;
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: "open" | "closed";
  labels: Array<{ name?: string } | string>;
  pull_request?: unknown;
  user?: { login: string } | null;
  author_association?: string;
  assignees?: Array<{ login: string }> | null;
  /** `blocked_by` counts only blockers that are still open. Absent on issues that never had dependencies. */
  issue_dependencies_summary?: { blocked_by?: number; total_blocked_by?: number } | null;
  sub_issues_summary?: { total?: number; completed?: number } | null;
  parent_issue_url?: string | null;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
}

interface RawComment {
  id: number;
  user?: { login: string } | null;
  author_association?: string;
  body: string | null;
  created_at: string;
}

/** An issue as `plan-import` and the scorecard read it: no tracker policy, just the fields they match on. */
export interface GhItem {
  /** `owner/name#n` */
  ref: string;
  repo: string;
  number: number;
  id: number;
  url: string;
  title: string;
  body: string;
  labels: string[];
  /** Open blockers. */
  blockedBy: number;
  parent: number | null;
  subIssues: { total: number; completed: number } | null;
  createdAt: string;
  updatedAt: string;
}

function labelNames(raw: RawIssue): string[] {
  return raw.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter((l) => l !== "");
}

export function ghItem(repo: string, raw: RawIssue): GhItem {
  const parent = /\/issues\/(\d+)$/.exec(raw.parent_issue_url ?? "")?.[1];
  const subs = raw.sub_issues_summary;
  return {
    ref: `${repo}#${raw.number}`,
    repo,
    number: raw.number,
    id: raw.id,
    url: raw.html_url,
    title: raw.title,
    body: raw.body ?? "",
    labels: labelNames(raw),
    blockedBy: raw.issue_dependencies_summary?.blocked_by ?? 0,
    parent: parent === undefined ? null : Number(parent),
    subIssues: subs && (subs.total ?? 0) > 0 ? { total: subs.total ?? 0, completed: subs.completed ?? 0 } : null,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

/** Every issue of a repository carrying all of `labels` (pull requests excluded), paginated without a cap. */
export async function listGhItems(
  ctx: Ctx,
  repo: RepoRef,
  opts: { labels: string[]; state?: "open" | "all" },
): Promise<GhItem[]> {
  const state = opts.state ?? "open";
  const labels = opts.labels.map(encodeURIComponent).join(",");
  const raws = await ghList<RawIssue>(ctx, repo.root, `repos/${repo.nameWithOwner}/issues?state=${state}&labels=${labels}`);
  return raws
    .filter((raw) => raw.pull_request === undefined)
    .map((raw) => ghItem(repo.nameWithOwner, raw))
    .sort((a, b) => a.number - b.number);
}

function must(res: GhResponse, what: string): void {
  if (!isOk(res)) {
    throw new SinkWriteError(`${what}: HTTP ${res.status || "no answer"} ${res.body.trim().slice(0, 200)}`, res.status);
  }
}

/** Make `child` a sub-issue of `parent`; a 422 counts only if a re-read shows that very parent. */
export async function linkSubIssue(
  ctx: Ctx,
  writer: GhWriter,
  repo: RepoRef,
  parent: number,
  child: { id: number; number: number },
): Promise<boolean> {
  const res = await writer.write("POST", `repos/${repo.nameWithOwner}/issues/${parent}/sub_issues`, {
    sub_issue_id: child.id,
  });
  if (isOk(res)) return true;
  if (res.status !== 422) return false;
  const reread = await ghRequest(ctx, repo.root, "GET", `repos/${repo.nameWithOwner}/issues/${child.number}`);
  return ghItem(repo.nameWithOwner, jsonOf<RawIssue>(reread, `${repo.nameWithOwner}#${child.number}`)).parent === parent;
}

/** Mark `n` blocked by `blocker`; a 422 counts only if a re-read lists that blocker. */
export async function linkBlockedBy(
  ctx: Ctx,
  writer: GhWriter,
  repo: RepoRef,
  n: number,
  blocker: { id: number; number: number },
): Promise<boolean> {
  const path = `repos/${repo.nameWithOwner}/issues/${n}/dependencies/blocked_by`;
  const res = await writer.write("POST", path, { issue_id: blocker.id });
  if (isOk(res)) return true;
  if (res.status !== 422) return false;
  const blockers = await ghList<RawIssue>(ctx, repo.root, path);
  return blockers.some((b) => b.number === blocker.number);
}

function labelCachePath(ctx: Ctx): string {
  return join(ctx.paths.state, "sink-labels.json");
}

function readLabelCache(ctx: Ctx): Record<string, string[]> {
  const file = labelCachePath(ctx);
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(parsed) ? (parsed as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

/** The number an `owner/name#n` ref ends in. */
function numberOf(ref: string): number {
  return Number(/#(\d+)$/.exec(ref)?.[1] ?? Number.NaN);
}

function repoOf(ref: string): string {
  return ref.slice(0, ref.lastIndexOf("#"));
}

/** The GitHub adapter: a sink reading the issues of `def.repo` (default: the factory's own repository). */
export function githubAdapter(ctx: Ctx, factory: RepoRef, def: SinkDef): SinkAdapter {
  const repo = def.repo ?? factory.nameWithOwner;
  const root = factory.root;
  const here: RepoRef = { root, nameWithOwner: repo };
  const writer = new GhWriter(ctx, root);
  let viewer: Promise<string> | undefined;
  const viewerLogin = (): Promise<string> => {
    viewer ??= run(ctx, "gh", ["api", "user", "--jq", ".login"], { cwd: root }).then((out) => out.trim());
    return viewer;
  };

  async function fetchIssue(n: number): Promise<RawIssue> {
    const res = await ghRequest(ctx, root, "GET", `repos/${repo}/issues/${n}`);
    return jsonOf<RawIssue>(res, `${repo}#${n}`);
  }

  async function toRaw(raw: RawIssue): Promise<RawItem> {
    const labels = labelNames(raw);
    const trusted =
      def.trust.includes(raw.author_association ?? "NONE") || (def.trustLabel !== undefined && labels.includes(def.trustLabel));
    const assignees = (raw.assignees ?? []).map((a) => a.login);
    const assignedToOther = assignees.length > 0 && !assignees.includes(await viewerLogin());
    const ref = `${repo}#${raw.number}`;
    const parent = /repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(raw.parent_issue_url ?? "");
    const subs = raw.sub_issues_summary;
    return {
      ref,
      key: keyOf(ref),
      url: raw.html_url,
      title: raw.title,
      body: raw.body ?? "",
      author: raw.user?.login ?? "unknown",
      trusted,
      labels,
      priority: 0,
      closed: raw.state === "closed",
      assignedToOther,
      openBlockers: raw.issue_dependencies_summary?.blocked_by ?? 0,
      parent: parent === null ? null : `${parent[1]}#${parent[2]}`,
      children: subs && (subs.total ?? 0) > 0 ? { total: subs.total ?? 0, done: subs.completed ?? 0 } : null,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  function keyOf(ref: string): string {
    const n = numberOf(ref);
    if (repoOf(ref) === factory.nameWithOwner) return String(n);
    const name = (repoOf(ref).split("/")[1] ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "-");
    return `${name}-${n}`;
  }

  /** Create the factory label in the repository once; a label outside `LABELS` is left to GitHub to create on first use. */
  async function ensureLabel(name: string): Promise<void> {
    const spec = LABELS.find((label) => label.name === name);
    if (spec === undefined) return;
    const cache = readLabelCache(ctx);
    if (cache[repo]?.includes(name)) return;
    const made = await ctx.exec(
      "gh",
      ["label", "create", name, "--color", spec.color, "--description", spec.description, "--force", "-R", repo],
      { cwd: root, timeoutMs: 60_000 },
    );
    if (made.code !== 0) return; // the label write that follows reports a real refusal
    mkdirSync(ctx.paths.state, { recursive: true });
    writeFileSync(labelCachePath(ctx), `${JSON.stringify({ ...cache, [repo]: [...(cache[repo] ?? []), name] }, null, 2)}\n`);
  }

  async function searchList(): Promise<{ items: RawItem[]; notes: string[] }> {
    const terms = [`repo:${repo}`, "is:issue", "is:open", ...def.labels.map((label) => `label:"${label}"`)];
    if (def.milestone !== undefined) {
      const found = await ghRequest(ctx, root, "GET", `repos/${repo}/milestones/${def.milestone}`);
      const title = jsonOf<{ title: string }>(found, `${repo} milestone ${def.milestone}`).title;
      terms.push(`milestone:"${title}"`);
    }
    if (def.query !== undefined) terms.push(def.query);
    const r = await ctx.exec(
      "gh",
      ["api", "-X", "GET", "search/issues", "-f", `q=${terms.join(" ")}`, "-f", "sort=created", "-f", "order=asc", "-f", "per_page=100"],
      { cwd: root, timeoutMs: 60_000 },
    );
    if (r.code !== 0) throw new Fail(1, `gh api search/issues: ${r.stderr.trim().split("\n")[0] || `exit ${r.code}`}`);
    const found = JSON.parse(r.stdout) as { total_count?: number; items?: RawIssue[] };
    const hits = (found.items ?? []).filter((raw) => raw.pull_request === undefined);
    const read = hits.slice(0, SEARCH_READ_LIMIT);
    // A search hit carries no parent link, so each one is read again.
    const items = await Promise.all(read.map(async (hit) => toRaw(await fetchIssue(hit.number))));
    const total = Math.max(found.total_count ?? 0, hits.length);
    return { items, notes: total > read.length ? [`${total - read.length} more matches not read`] : [] };
  }

  const adapter: SinkAdapter = {
    async list() {
      if (def.query !== undefined) return searchList();
      const params = ["state=open"];
      if (def.labels.length > 0) params.push(`labels=${def.labels.map(encodeURIComponent).join(",")}`);
      if (def.milestone !== undefined) params.push(`milestone=${def.milestone}`);
      params.push("sort=created", "direction=asc");
      const raws = await ghList<RawIssue>(ctx, root, `repos/${repo}/issues?${params.join("&")}`);
      const items: RawItem[] = [];
      for (const raw of raws) if (raw.pull_request === undefined) items.push(await toRaw(raw));
      return { items, notes: [] };
    },

    async get(ref) {
      return toRaw(await fetchIssue(numberOf(ref)));
    },

    async comments(ref): Promise<SinkComment[]> {
      const rows = await ghList<RawComment>(ctx, root, `repos/${repo}/issues/${numberOf(ref)}/comments`);
      return rows.map((row) => ({
        id: String(row.id),
        author: row.user?.login ?? "unknown",
        trusted: def.trust.includes(row.author_association ?? "NONE"),
        body: row.body ?? "",
        createdAt: row.created_at,
      }));
    },

    async comment(ref, body) {
      must(await writer.write("POST", `repos/${repo}/issues/${numberOf(ref)}/comments`, { body }), `comment on ${ref}`);
    },

    async setLabels(ref, add, remove) {
      const n = numberOf(ref);
      const current = labelNames(await fetchIssue(n));
      const toAdd = add.filter((label) => !current.includes(label));
      const toRemove = remove.filter((label) => current.includes(label));
      if (toAdd.length > 0) {
        for (const label of toAdd) await ensureLabel(label);
        must(await writer.write("POST", `repos/${repo}/issues/${n}/labels`, { labels: toAdd }), `label ${ref}`);
      }
      for (const label of toRemove) {
        const res = await writer.write("DELETE", `repos/${repo}/issues/${n}/labels/${encodeURIComponent(label)}`);
        if (res.status !== 404) must(res, `unlabel ${ref}`);
      }
    },

    async start() {
      return undefined;
    },

    async restore() {},

    async close(ref) {
      const path = `repos/${repo}/issues/${numberOf(ref)}`;
      must(await writer.write("PATCH", path, { state: "closed", state_reason: "completed" }), `close ${ref}`);
    },

    async linkPr() {},

    async create(input: NewItem) {
      const parent = input.parent === undefined ? undefined : await fetchIssue(numberOf(input.parent));
      const blockers = await Promise.all(input.after.map((ref) => fetchIssue(numberOf(ref))));
      const created = jsonOf<RawIssue>(
        await writer.write("POST", `repos/${repo}/issues`, { title: input.title.trim().slice(0, 250), body: input.body }),
        `create issue in ${repo}`,
      );
      const ref = `${repo}#${created.number}`;
      const failed: string[] = [];
      if (parent !== undefined && !(await linkSubIssue(ctx, writer, here, parent.number, created))) {
        failed.push(`sub-issue of #${parent.number}`);
      }
      for (const blocker of blockers) {
        if (!(await linkBlockedBy(ctx, writer, here, created.number, blocker))) failed.push(`blocked by #${blocker.number}`);
      }
      if (failed.length > 0) {
        throw new Fail(1, `ADD: unqueued ${created.html_url} (could not confirm ${failed.join(", ")}; no label until its links exist)`);
      }
      const labels = [...def.labels, ...(input.epic ? [EPIC] : []), ...(input.riskHigh ? [RISK_HIGH] : [])];
      for (const label of labels) await ensureLabel(label);
      if (labels.length > 0) {
        must(await writer.write("POST", `repos/${repo}/issues/${created.number}/labels`, { labels }), `label ${ref}`);
      }
      if (def.milestone !== undefined) {
        must(await writer.write("PATCH", `repos/${repo}/issues/${created.number}`, { milestone: def.milestone }), `milestone ${ref}`);
      }
      return { ref, url: created.html_url };
    },

    parseRef(text) {
      const url = /github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(text);
      const full = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(text);
      const bare = /^#?(\d+)$/.exec(text);
      const found = url ?? full;
      const nameWithOwner = found?.[1] ?? repo;
      const n = found?.[2] ?? bare?.[1];
      if (n === undefined) throw new UsageError(`not an issue reference: ${text} (use owner/name#12, #12 or an issue URL)`);
      if (nameWithOwner.toLowerCase() !== repo.toLowerCase()) throw new UsageError(`${text} is not in ${repo}`);
      return `${repo}#${Number(n)}`;
    },

    keyOf,

    closes(ref) {
      return repoOf(ref) === factory.nameWithOwner ? `Fixes #${numberOf(ref)}` : `Fixes ${ref}`;
    },
  };
  return adapter;
}

/** Search hits read in full per `list`; the rest are counted in a note. */
const SEARCH_READ_LIMIT = 30;
