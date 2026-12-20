import { type Ctx, Fail, type GhRepo, run, runJson } from "./ctx.ts";
import { ghList } from "./gh.ts";
import { isFactoryComment, type PrKind } from "./sink.ts";

type RepoRef = Pick<GhRepo, "root" | "nameWithOwner">;

/** Author associations whose comments on a PR are feedback the factory answers. */
const FEEDBACK_ASSOCIATIONS: Record<string, true> = { OWNER: true, MEMBER: true, COLLABORATOR: true };

export interface FeedbackPoint {
  at: string;
  author: string;
  where: string;
  body: string;
}

export interface PrVerdict {
  verdict: PrKind;
  url: string;
  /** Comments and reviews newer than the head commit, from people the sink trusts. */
  points: FeedbackPoint[];
  failing: Array<{ name: string; link: string }>;
  conflicting: boolean;
}

interface PrView {
  number: number;
  url: string;
  state: string;
  mergeable: string;
  commits: Array<{ committedDate: string }>;
  reviews: Array<{ author?: { login?: string } | null; authorAssociation?: string; body?: string; state?: string; submittedAt?: string }>;
  comments: Array<{ author?: { login?: string } | null; authorAssociation?: string; body?: string; createdAt?: string }>;
}

interface InlineComment {
  user?: { login?: string } | null;
  author_association?: string;
  body?: string;
  created_at?: string;
  path?: string;
  line?: number | null;
}

interface CheckRow {
  name: string;
  bucket: string;
  link: string;
}

/**
 * How a PR stands. Feedback is anything a trusted person wrote after the newest commit (a review, a PR comment or an
 * inline comment), a failed check, or a merge conflict: pushing a fix moves the newest commit past old comments, so
 * each round answers each comment once.
 */
export async function prVerdict(ctx: Ctx, repo: RepoRef, pr: number): Promise<PrVerdict> {
  const view = await runJson<PrView>(
    ctx,
    "gh",
    ["pr", "view", String(pr), "--json", "number,url,state,mergeable,commits,reviews,comments"],
    { cwd: repo.root },
  );
  if (view.state === "MERGED") return { verdict: "merged", url: view.url, points: [], failing: [], conflicting: false };
  if (view.state === "CLOSED") return { verdict: "closed", url: view.url, points: [], failing: [], conflicting: false };

  const newest = Math.max(...view.commits.map((commit) => Date.parse(commit.committedDate)).filter((ms) => !Number.isNaN(ms)));
  const after = (at: string | undefined): boolean => at !== undefined && Date.parse(at) > newest;
  const trusted = (assoc: string | undefined, body: string | undefined): boolean =>
    assoc !== undefined && FEEDBACK_ASSOCIATIONS[assoc] === true && (body ?? "").trim() !== "" && !isFactoryComment(body ?? "");

  const points: FeedbackPoint[] = [];
  for (const review of view.reviews) {
    const asks = review.state === "CHANGES_REQUESTED" || review.state === "COMMENTED";
    if (asks && after(review.submittedAt) && trusted(review.authorAssociation, review.body)) {
      points.push({ at: review.submittedAt ?? "", author: review.author?.login ?? "unknown", where: "review", body: review.body ?? "" });
    }
  }
  for (const comment of view.comments) {
    if (after(comment.createdAt) && trusted(comment.authorAssociation, comment.body)) {
      points.push({ at: comment.createdAt ?? "", author: comment.author?.login ?? "unknown", where: "comment", body: comment.body ?? "" });
    }
  }
  const inline = await ghList<InlineComment>(ctx, repo.root, `repos/${repo.nameWithOwner}/pulls/${pr}/comments`);
  for (const comment of inline) {
    if (after(comment.created_at) && trusted(comment.author_association, comment.body)) {
      const line = comment.line === null || comment.line === undefined ? "" : `:${comment.line}`;
      points.push({
        at: comment.created_at ?? "",
        author: comment.user?.login ?? "unknown",
        where: `${comment.path ?? "inline"}${line}`,
        body: comment.body ?? "",
      });
    }
  }
  points.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  // `gh pr checks` exits 1 when a check failed and 8 while pending: only its stdout matters.
  const checks = await ctx.exec("gh", ["pr", "checks", String(pr), "--json", "name,bucket,link"], { cwd: repo.root });
  let rows: CheckRow[] = [];
  try {
    rows = JSON.parse(checks.stdout) as CheckRow[];
  } catch {
    rows = [];
  }
  const failing = rows.filter((row) => row.bucket === "fail").map((row) => ({ name: row.name, link: row.link }));
  const conflicting = view.mergeable === "CONFLICTING";
  const feedback = points.length > 0 || failing.length > 0 || conflicting;
  return { verdict: feedback ? "feedback" : "open", url: view.url, points, failing, conflicting };
}

/** The open PR of a branch, or undefined. */
export async function findOpenPr(ctx: Ctx, repo: RepoRef, branch: string): Promise<{ number: number; url: string; isDraft: boolean } | undefined> {
  const rows = await runJson<Array<{ number: number; url: string; isDraft: boolean }>>(
    ctx,
    "gh",
    ["pr", "list", "--head", branch, "--state", "open", "--json", "number,url,isDraft", "--limit", "1"],
    { cwd: repo.root },
  );
  return rows[0];
}

/** The newest PR of a branch in any state, or undefined: how a `factory:review` item finds its PR without a ledger row. */
export async function findAnyPr(ctx: Ctx, repo: RepoRef, branch: string): Promise<number | undefined> {
  const rows = await runJson<Array<{ number: number }>>(
    ctx,
    "gh",
    ["pr", "list", "--head", branch, "--state", "all", "--json", "number", "--limit", "1"],
    { cwd: repo.root },
  );
  return rows[0]?.number;
}

/** The PR of a branch: the open one, else a new one (a draft when asked). */
export async function ensurePr(
  ctx: Ctx,
  repo: RepoRef,
  opts: { branch: string; base: string; title: string; body: string; draft: boolean },
): Promise<{ number: number; url: string; created: boolean }> {
  const existing = await findOpenPr(ctx, repo, opts.branch);
  if (existing !== undefined) return { number: existing.number, url: existing.url, created: false };
  const args = ["pr", "create", "--base", opts.base, "--head", opts.branch, "--title", opts.title, "--body", opts.body];
  if (opts.draft) args.push("--draft");
  const out = await run(ctx, "gh", args, { cwd: repo.root });
  const url = /https?:\/\/\S+\/pull\/(\d+)/.exec(out);
  if (url === null || url[1] === undefined) throw new Fail(1, "gh pr create: no PR URL in its output");
  return { number: Number(url[1]), url: url[0], created: true };
}
