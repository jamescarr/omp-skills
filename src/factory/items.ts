import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Command,
  type Ctx,
  Fail,
  type GhRepo,
  type Outcome,
  UsageError,
  ghRepo,
  parseCommandArgs,
  registeredRepos,
  resolveDir,
} from "./ctx.ts";
import { GhWriter, type GhResponse, ghList, ghRequest, isOk, jsonOf } from "./gh.ts";
import { notify } from "./notify.ts";

/** Every label the queue uses; `factory adopt --apply` creates them. */
export const LABELS: ReadonlyArray<{ name: string; color: string; description: string }> = [
  { name: "factory", color: "5319e7", description: "Work the factory may dispatch" },
  { name: "factory:epic", color: "3e1f99", description: "A plan; its sub-issues are the work" },
  { name: "factory:claimed", color: "fbca04", description: "A worker owns this item" },
  { name: "factory:blocked", color: "b60205", description: "A worker stopped; the reason is in the comments" },
  { name: "factory:needs-owner", color: "d93f0b", description: "Waiting on the owner's decision" },
  { name: "size:s", color: "c2e0c6", description: "Under an hour of agent work" },
  { name: "size:m", color: "bfd4f2", description: "One to three hours of agent work" },
  { name: "size:l", color: "f9d0c4", description: "Split it before dispatch" },
  { name: "risk:high", color: "b60205", description: "The owner merges this one" },
];

export const ITEM = "factory";
export const EPIC = "factory:epic";
export const CLAIMED = "factory:claimed";
export const BLOCKED = "factory:blocked";
export const NEEDS_OWNER = "factory:needs-owner";
export const RISK_HIGH = "risk:high";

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
  /** `blocked_by` counts only blockers that are still open. Absent on issues that never had dependencies. */
  issue_dependencies_summary?: { blocked_by?: number; total_blocked_by?: number } | null;
  sub_issues_summary?: { total?: number; completed?: number } | null;
  parent_issue_url?: string | null;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
}

export type ItemState = "done" | "epic" | "needs-owner" | "blocked" | "claimed" | "waiting" | "ready";

export interface Item {
  /** `owner/name#n` */
  ref: string;
  repo: string;
  number: number;
  id: number;
  url: string;
  title: string;
  body: string;
  labels: string[];
  state: ItemState;
  /** Open blockers. */
  blockedBy: number;
  parent: number | null;
  size: "s" | "m" | "l" | null;
  riskHigh: boolean;
  subIssues: { total: number; completed: number } | null;
  createdAt: string;
  updatedAt: string;
}

function labelNames(raw: RawIssue): string[] {
  return raw.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter((l) => l !== "");
}

/** Closed is done; otherwise the first of epic, needs-owner, blocked, claimed, waiting (open blockers), ready. */
export function itemStateOf(raw: RawIssue): ItemState {
  if (raw.state === "closed") return "done";
  const labels = labelNames(raw);
  if (labels.includes(EPIC)) return "epic";
  if (labels.includes(NEEDS_OWNER)) return "needs-owner";
  if (labels.includes(BLOCKED)) return "blocked";
  if (labels.includes(CLAIMED)) return "claimed";
  if ((raw.issue_dependencies_summary?.blocked_by ?? 0) > 0) return "waiting";
  return "ready";
}

export function toItem(repo: string, raw: RawIssue): Item {
  const labels = labelNames(raw);
  const size = labels.find((l) => /^size:[sml]$/.test(l))?.slice(5) as Item["size"] | undefined;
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
    labels,
    state: itemStateOf(raw),
    blockedBy: raw.issue_dependencies_summary?.blocked_by ?? 0,
    parent: parent === undefined ? null : Number(parent),
    size: size ?? null,
    riskHigh: labels.includes(RISK_HIGH),
    subIssues: subs && (subs.total ?? 0) > 0 ? { total: subs.total ?? 0, completed: subs.completed ?? 0 } : null,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

/** Every `factory` issue of a repository (pull requests excluded), paginated without a cap. */
export async function listItems(
  ctx: Ctx,
  repo: Pick<GhRepo, "root" | "nameWithOwner">,
  opts: { state?: "open" | "all"; parent?: number } = {},
): Promise<Item[]> {
  const state = opts.state ?? (opts.parent === undefined ? "open" : "all");
  const raws = await ghList<RawIssue>(ctx, repo.root, `repos/${repo.nameWithOwner}/issues?state=${state}&labels=${ITEM}`);
  const items = raws.filter((raw) => raw.pull_request === undefined).map((raw) => toItem(repo.nameWithOwner, raw));
  const filtered = opts.parent === undefined ? items : items.filter((item) => item.parent === opts.parent);
  return filtered.sort((a, b) => a.number - b.number);
}

/** `owner/name#12`, an issue URL, `#12` or `12`. */
export function parseRef(ref: string): { nameWithOwner?: string; number: number } {
  const url = /github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(ref);
  if (url) return { nameWithOwner: url[1], number: Number(url[2]) };
  const full = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
  if (full) return { nameWithOwner: full[1], number: Number(full[2]) };
  const bare = /^#?(\d+)$/.exec(ref);
  if (bare) return { number: Number(bare[1]) };
  throw new UsageError(`not an issue reference: ${ref} (use owner/name#12, #12 or an issue URL)`);
}

async function repoFor(ctx: Ctx, ref: string, repoFlag: string | boolean | undefined): Promise<{ repo: Pick<GhRepo, "root" | "nameWithOwner">; number: number }> {
  const parsed = parseRef(ref);
  if (parsed.nameWithOwner !== undefined && typeof repoFlag !== "string") {
    return { repo: { root: ctx.cwd, nameWithOwner: parsed.nameWithOwner }, number: parsed.number };
  }
  const repo = await ghRepo(ctx, typeof repoFlag === "string" ? repoFlag : undefined);
  if (parsed.nameWithOwner !== undefined && parsed.nameWithOwner !== repo.nameWithOwner) {
    throw new UsageError(`${ref} is not in ${repo.nameWithOwner}`);
  }
  return { repo, number: parsed.number };
}

const LOCK_WAIT_MS = 60_000;

/**
 * Run `fn` holding an exclusive lock file in STATE (`<name>.lock`). Claims read, check and write a
 * label under it, so two dispatchers on this machine can never both claim one item.
 */
export async function withLock<T>(ctx: Ctx, name: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(ctx.paths.state, { recursive: true });
  const file = join(ctx.paths.state, `${name}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      closeSync(fd);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      breakIfHolderDead(file);
      if (Date.now() > deadline) throw new Fail(1, `${file}: held for over ${LOCK_WAIT_MS / 1000}s`);
      await Bun.sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(file, { force: true });
  }
}

function lockHolder(file: string): number | undefined {
  try {
    const pid = Number(readFileSync(file, "utf8").split(/\s/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A lock is stale only when its holder process is gone, however long it has been held: a claim may
 * spend minutes in GitHub calls. The holder is read again right before removal, so a waiter never
 * deletes a lock another waiter has just taken.
 */
function breakIfHolderDead(file: string): void {
  const pid = lockHolder(file);
  if (pid === undefined) return;
  try {
    process.kill(pid, 0);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") return;
  }
  if (lockHolder(file) === pid) rmSync(file, { force: true });
}

export interface Claim {
  by: string;
  at: string;
}

function claimsFile(ctx: Ctx): string {
  return join(ctx.paths.state, "claims.json");
}

/** Local record of claims made from this machine: `ref → {by, at}`. `factory doctor` reads it. */
export function readClaims(ctx: Ctx): Record<string, Claim> {
  const file = claimsFile(ctx);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, Claim>;
  } catch {
    return {};
  }
}

function writeClaims(ctx: Ctx, claims: Record<string, Claim>): void {
  mkdirSync(ctx.paths.state, { recursive: true });
  writeFileSync(claimsFile(ctx), `${JSON.stringify(claims, null, 2)}\n`);
}

async function getItem(ctx: Ctx, repo: Pick<GhRepo, "root" | "nameWithOwner">, n: number): Promise<Item> {
  const res = await ghRequest(ctx, repo.root, "GET", `repos/${repo.nameWithOwner}/issues/${n}`);
  return toItem(repo.nameWithOwner, jsonOf<RawIssue>(res, `${repo.nameWithOwner}#${n}`));
}

function must(res: GhResponse, what: string): void {
  if (!isOk(res)) throw new Fail(1, `${what}: HTTP ${res.status || "no answer"} ${res.body.trim().slice(0, 200)}`);
}

/** Remove labels; a label that is not on the issue (404) is already gone. */
async function removeLabels(writer: GhWriter, repo: string, n: number, labels: string[], present: string[]): Promise<void> {
  for (const label of labels.filter((l) => present.includes(l))) {
    const res = await writer.write("DELETE", `repos/${repo}/issues/${n}/labels/${encodeURIComponent(label)}`);
    if (res.status !== 404) must(res, `remove ${label} from ${repo}#${n}`);
  }
}

function readBody(values: Record<string, string | boolean | undefined>, flag: string, usage: string): string | undefined {
  const text = values[flag];
  const file = values[`${flag}-file`];
  if (typeof text === "string" && typeof file === "string") throw new UsageError(usage);
  if (typeof file === "string") return readFileSync(file, "utf8");
  return typeof text === "string" ? text : undefined;
}

const ADD_USAGE =
  "usage: factory item add --title <t> (--body <text> | --body-file <path>) [--repo <dir>] [--parent <n>] " +
  "[--after <n,m>] [--size s|m|l] [--risk-high]";

/** Make `child` a sub-issue of `parent`; a 422 counts only if a re-read shows that very parent. */
export async function linkSubIssue(
  ctx: Ctx,
  writer: GhWriter,
  repo: Pick<GhRepo, "root" | "nameWithOwner">,
  parent: number,
  child: { id: number; number: number },
): Promise<boolean> {
  const res = await writer.write("POST", `repos/${repo.nameWithOwner}/issues/${parent}/sub_issues`, {
    sub_issue_id: child.id,
  });
  if (isOk(res)) return true;
  if (res.status !== 422) return false;
  return (await getItem(ctx, repo, child.number)).parent === parent;
}

/** Mark `n` blocked by `blocker`; a 422 counts only if a re-read lists that blocker. */
export async function linkBlockedBy(
  ctx: Ctx,
  writer: GhWriter,
  repo: Pick<GhRepo, "root" | "nameWithOwner">,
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

/**
 * Create an issue, then its links, and add the queue labels LAST: until every link is confirmed the
 * issue carries no `factory` label, so no dispatcher can take it without its blockers.
 */
async function itemAdd(args: string[], ctx: Ctx): Promise<Outcome> {
  const { values } = parseCommandArgs(
    args,
    ADD_USAGE,
    {
      repo: { type: "string" },
      title: { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      parent: { type: "string" },
      after: { type: "string" },
      size: { type: "string" },
      "risk-high": { type: "boolean" },
    },
    { min: 0, max: 0 },
  );
  const title = typeof values.title === "string" ? values.title.trim() : "";
  const body = readBody(values, "body", ADD_USAGE);
  if (title === "" || body === undefined) throw new UsageError(ADD_USAGE);
  const size = values.size;
  if (size !== undefined && (typeof size !== "string" || !/^[sml]$/.test(size))) throw new UsageError(ADD_USAGE);
  const parentNumber = values.parent === undefined ? undefined : parseRef(String(values.parent)).number;
  const afterNumbers =
    typeof values.after === "string"
      ? values.after.split(",").filter((s) => s.trim() !== "").map((s) => parseRef(s.trim()).number)
      : [];
  if (!/done when/i.test(body)) {
    return {
      code: 4,
      lines: ['ITEM: error the body needs a "Done when" line (see the plan-authoring skill)'],
      json: { error: "no done-when" },
    };
  }

  const repo = await ghRepo(ctx, typeof values.repo === "string" ? values.repo : undefined);
  const resolve = async (n: number): Promise<Item> => {
    try {
      return await getItem(ctx, repo, n);
    } catch {
      throw new UsageError(`#${n} is not an issue in ${repo.nameWithOwner}`);
    }
  };
  const parent = parentNumber === undefined ? undefined : await resolve(parentNumber);
  const blockers: Item[] = [];
  for (const n of afterNumbers) blockers.push(await resolve(n));

  const writer = new GhWriter(ctx, repo.root);
  const created = jsonOf<RawIssue>(
    await writer.write("POST", `repos/${repo.nameWithOwner}/issues`, { title, body }),
    `create issue in ${repo.nameWithOwner}`,
  );
  const ref = `${repo.nameWithOwner}#${created.number}`;
  const failed: string[] = [];
  if (parent !== undefined && !(await linkSubIssue(ctx, writer, repo, parent.number, created))) {
    failed.push(`sub-issue of #${parent.number}`);
  }
  for (const blocker of blockers) {
    if (!(await linkBlockedBy(ctx, writer, repo, created.number, blocker))) failed.push(`blocked by #${blocker.number}`);
  }
  if (failed.length > 0) {
    return {
      code: 1,
      lines: [
        ...failed.map((link) => `WARN could not confirm link: ${link}`),
        `ITEM: unqueued ${created.html_url} (no ${ITEM} label until its links exist; fix them, then add the label)`,
      ],
      json: { ref, url: created.html_url, number: created.number, queued: false, failed },
    };
  }
  const labels = [ITEM, ...(typeof size === "string" ? [`size:${size}`] : []), ...(values["risk-high"] === true ? [RISK_HIGH] : [])];
  must(await writer.write("POST", `repos/${repo.nameWithOwner}/issues/${created.number}/labels`, { labels }), `label ${ref}`);
  return {
    code: 0,
    lines: [`ITEM: created ${created.html_url}`],
    json: { ref, url: created.html_url, number: created.number, queued: true, failed },
  };
}

const LIST_USAGE = "usage: factory item list [--repo <dir>] [--parent <n>] [--ready] [--all]";

async function itemList(args: string[], ctx: Ctx): Promise<Outcome> {
  const { values } = parseCommandArgs(
    args,
    LIST_USAGE,
    { repo: { type: "string" }, parent: { type: "string" }, ready: { type: "boolean" }, all: { type: "boolean" } },
    { min: 0, max: 0 },
  );
  const parent = values.parent === undefined ? undefined : parseRef(String(values.parent)).number;
  const roots =
    typeof values.repo === "string" || parent !== undefined
      ? [resolveDir(ctx, typeof values.repo === "string" ? values.repo : ctx.cwd)]
      : await registeredRepos(ctx);
  const items: Item[] = [];
  const notes: string[] = [];
  for (const root of roots) {
    try {
      const repo = await ghRepo(ctx, root);
      items.push(...(await listItems(ctx, repo, { state: values.all === true ? "all" : undefined, parent })));
    } catch (err) {
      notes.push(`unreadable ${root}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    }
  }
  const shown = values.ready === true ? items.filter((item) => item.state === "ready") : items;
  const ready = items.filter((item) => item.state === "ready").length;
  const width = Math.max(4, ...shown.map((item) => item.ref.length));
  const lines = shown.map((item) => {
    const extra = item.state === "waiting" ? ` (${item.blockedBy} open blockers)` : "";
    const progress = item.subIssues ? ` [${item.subIssues.completed}/${item.subIssues.total}]` : "";
    return `${item.ref.padEnd(width)}  ${item.state.padEnd(11)}  ${item.size ?? "-"}  ${item.title}${progress}${extra}`;
  });
  // Who claimed it from this machine (`/plan-loop` releases its own stale claims on restart).
  const claims = readClaims(ctx);
  const withClaimant = shown.map((item) => ({ ...item, claimedBy: claims[item.ref]?.by ?? null }));
  return {
    code: 0,
    lines: [...lines, ...notes, `ITEMS: ${shown.length} shown, ${ready} ready`],
    json: { items: withClaimant, ready, notes },
  };
}

const CLAIM_USAGE = "usage: factory item claim <ref> --by <who> [--repo <dir>]";

/**
 * Claim a ready item: under the claims lock, re-read it from GitHub, refuse anything not ready, record
 * the claim locally, then label it `factory:claimed` and comment who took it. The ledger entry comes
 * first so an ambiguous label write (no answer, 5xx) still leaves a record that `/plan-loop` resume and
 * `factory doctor` can reconcile; only a definite refusal (4xx) removes it. Exit 50 when not claimable.
 */
async function itemClaim(args: string[], ctx: Ctx): Promise<Outcome> {
  const { positionals, values } = parseCommandArgs(args, CLAIM_USAGE, { repo: { type: "string" }, by: { type: "string" } }, { min: 1, max: 1 });
  const by = typeof values.by === "string" ? values.by.trim() : "";
  if (by === "") throw new UsageError(CLAIM_USAGE);
  const { repo, number } = await repoFor(ctx, positionals[0] ?? "", values.repo);
  return withLock(ctx, "claims", async () => {
    const item = await getItem(ctx, repo, number);
    if (item.state !== "ready") {
      return {
        code: 50,
        lines: [`CLAIM: not-ready ${item.ref} state=${item.state}`],
        json: { ref: item.ref, claimed: false, state: item.state },
      };
    }
    const at = new Date(ctx.now()).toISOString();
    const claims = readClaims(ctx);
    claims[item.ref] = { by, at };
    writeClaims(ctx, claims);
    const writer = new GhWriter(ctx, repo.root);
    const label = await writer.write("POST", `repos/${repo.nameWithOwner}/issues/${number}/labels`, { labels: [CLAIMED] });
    if (!isOk(label)) {
      if (label.status >= 400 && label.status < 500) {
        const after = readClaims(ctx);
        delete after[item.ref];
        writeClaims(ctx, after);
      }
      must(label, `label ${item.ref}`);
    }
    const comment = await writer.write("POST", `repos/${repo.nameWithOwner}/issues/${number}/comments`, {
      body: `factory: claimed by ${by} at ${at}`,
    });
    return {
      code: 0,
      lines: [...(isOk(comment) ? [] : [`WARN claim comment failed: HTTP ${comment.status}`]), `CLAIM: ok ${item.ref}`],
      json: { ref: item.ref, claimed: true, by, at, title: item.title, url: item.url, riskHigh: item.riskHigh },
    };
  });
}

type Transition = "release" | "block" | "ask";

const TRANSITION_USAGE: Record<Transition, string> = {
  release: "usage: factory item release <ref> [--repo <dir>]",
  block: "usage: factory item block <ref> (--reason <text> | --reason-file <path>) [--repo <dir>]",
  ask: "usage: factory item ask <ref> (--question <text> | --question-file <path>) [--options <a,b>] [--repo <dir>]",
};

/**
 * Move an item out of `claimed`: `release` puts it back in the queue (also clearing blocked and
 * needs-owner), `block` records why a worker stopped, `ask` parks it on a question for the owner.
 */
async function itemTransition(kind: Transition, args: string[], ctx: Ctx): Promise<Outcome> {
  const usage = TRANSITION_USAGE[kind];
  const { positionals, values } = parseCommandArgs(
    args,
    usage,
    {
      repo: { type: "string" },
      reason: { type: "string" },
      "reason-file": { type: "string" },
      question: { type: "string" },
      "question-file": { type: "string" },
      options: { type: "string" },
    },
    { min: 1, max: 1 },
  );
  const text = kind === "block" ? readBody(values, "reason", usage) : kind === "ask" ? readBody(values, "question", usage) : "";
  if (text === undefined || (kind !== "release" && text.trim() === "")) throw new UsageError(usage);
  const { repo, number } = await repoFor(ctx, positionals[0] ?? "", values.repo);
  return withLock(ctx, "claims", async () => {
    const item = await getItem(ctx, repo, number);
    const writer = new GhWriter(ctx, repo.root);
    const path = `repos/${repo.nameWithOwner}/issues/${number}`;
    if (kind === "release") {
      await removeLabels(writer, repo.nameWithOwner, number, [CLAIMED, BLOCKED, NEEDS_OWNER], item.labels);
    } else {
      const label = kind === "block" ? BLOCKED : NEEDS_OWNER;
      must(await writer.write("POST", `${path}/labels`, { labels: [label] }), `label ${item.ref}`);
      await removeLabels(writer, repo.nameWithOwner, number, [CLAIMED], item.labels);
      const options = typeof values.options === "string" ? values.options.split(",").map((o) => o.trim()).filter(Boolean) : [];
      const body =
        kind === "block"
          ? `factory: blocked\n\n${text.trim()}\n\nTo put it back in the queue: \`factory item release ${item.ref}\` or remove the \`${BLOCKED}\` label.`
          : `factory: needs the owner\n\n${text.trim()}${options.length > 0 ? `\n\nOptions: ${options.join(" / ")}` : ""}\n\nAnswer in a comment, then remove the \`${NEEDS_OWNER}\` label (or run \`factory item release ${item.ref}\`).`;
      must(await writer.write("POST", `${path}/comments`, { body }), `comment on ${item.ref}`);
      if (kind === "ask") await notify(ctx, "warn", `needs you: ${item.ref} ${item.title}`, `${text.trim()}\n${item.url}`);
    }
    const claims = readClaims(ctx);
    if (claims[item.ref] !== undefined) {
      delete claims[item.ref];
      writeClaims(ctx, claims);
    }
    const verb = kind === "release" ? "released" : kind === "block" ? "blocked" : "asked";
    return { code: 0, lines: [`ITEM: ${verb} ${item.ref}`], json: { ref: item.ref, action: kind } };
  });
}

const USAGE = "usage: factory item <add|list|claim|release|block|ask> [args]";

export const itemCommand: Command = async (args, ctx) => {
  const [sub, ...rest] = args;
  switch (sub) {
    case "add":
      return itemAdd(rest, ctx);
    case "list":
      return itemList(rest, ctx);
    case "claim":
      return itemClaim(rest, ctx);
    case "release":
    case "block":
    case "ask":
      return itemTransition(sub, rest, ctx);
    default:
      throw new UsageError(USAGE);
  }
};
