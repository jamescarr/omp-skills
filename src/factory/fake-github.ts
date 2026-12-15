import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import type { Exec, ExecResult } from "./exec.ts";

/** A GitHub, `gh` and `git` double for the sink tests: issues, comments, PRs and the calls made against them. */

export const NOW = "2026-11-19T12:00:00.000Z";
export const REPO = { root: "/repo", nameWithOwner: "o/r" };
export const REPO_JSON = JSON.stringify({ nameWithOwner: "o/r", defaultBranchRef: { name: "main" }, isPrivate: true });

const tempDirs: string[] = [];

/** Remove every temp directory a fake created; call from `afterAll`. */
export function cleanupFakes(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export interface FakeIssue {
  id: number;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  author: string;
  assoc: string;
  assignees: string[];
  pullRequest?: boolean;
  parent?: number;
  blockedBy?: number[];
  subIssues?: { total: number; completed: number };
  priority?: number;
}

export interface FakeComment {
  id: number;
  issue: number;
  body: string;
  login: string;
  assoc: string;
  at: string;
}

export interface FakePr {
  number: number;
  branch: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  mergeable: string;
  draft: boolean;
  /** `committedDate` of each commit. */
  commits: string[];
  reviews: Array<{ login: string; assoc: string; body: string; state: string; at: string }>;
  comments: Array<{ login: string; assoc: string; body: string; at: string }>;
  inline: Array<{ login: string; assoc: string; body: string; at: string; path: string; line: number }>;
  checks: Array<{ name: string; bucket: string; link: string }>;
  /** Bodies of `gh pr comment` calls. */
  posted: string[];
  body: string;
  title: string;
}

export interface FakeGitHub {
  home: string;
  issues: Map<number, FakeIssue>;
  comments: FakeComment[];
  prs: Map<number, FakePr>;
  /** Every label the API was asked to add, duplicates included, so a doubled claim shows. */
  labelAdds: Array<{ issue: number; label: string }>;
  /** Labels `gh label create` was asked for. */
  labelCreates: string[];
  created: number[];
  /** Issue numbers a PATCH closed. */
  closed: number[];
  milestones: Map<number, string>;
  calls: string[];
  nextId: number;
  nextNumber: number;
  nextPr: number;
  /** The authenticated user. */
  viewer: string;
  /** The branch `git rev-parse --abbrev-ref HEAD` answers. */
  branch: string;
  /** Text of `.factory/sinks.yml` on `origin/main`; undefined means the file does not exist. */
  sinksYml?: string;
  /** Answers `omp …` calls (the orchestrator); records them in `calls` either way. */
  omp?: (args: string[]) => ExecResult;
  /** `usedFraction` of the fullest Claude window. */
  fuel: number;
  /**
   * Answer every `gh api` call only after a real 5 ms. The claim fence is an fs lock plus async calls, and fake timers
   * cannot schedule that race; without a real gap two claims would interleave by luck.
   */
  slow: boolean;
  /** Refuse label deletes with 404 after the label is gone, as GitHub does when another actor removed it. */
  deleteReturns404: boolean;
  /** Status the next sub-issue or blocked-by link write answers with. */
  failSubIssue?: number;
  failBlockedBy?: number;
  /** Answer label adds with this status; `labelFailApplies` says whether GitHub applied it anyway. */
  failLabels?: number;
  labelFailApplies?: boolean;
}

type Fields = Record<string, string | string[]>;

export function fakeGitHub(): FakeGitHub {
  const home = mkdtempSync(join(tmpdir(), "factory-sink-"));
  tempDirs.push(home);
  return {
    home,
    issues: new Map(),
    comments: [],
    prs: new Map(),
    labelAdds: [],
    labelCreates: [],
    created: [],
    closed: [],
    milestones: new Map(),
    calls: [],
    nextId: 9000,
    nextNumber: 1,
    nextPr: 100,
    viewer: "me",
    branch: "item/1",
    fuel: 0.1,
    slow: false,
    deleteReturns404: false,
  };
}

export interface IssueSpec {
  number: number;
  title?: string;
  body?: string;
  state?: "open" | "closed";
  labels?: string[];
  /** Defaults to the owner, who the default sink trusts. */
  assoc?: string;
  author?: string;
  assignees?: string[];
  pullRequest?: boolean;
  parent?: number;
  blockedBy?: number[];
  subIssues?: { total: number; completed: number };
}

export function seed(fake: FakeGitHub, spec: IssueSpec): FakeIssue {
  const issue: FakeIssue = {
    id: 100 + spec.number,
    number: spec.number,
    title: spec.title ?? `issue ${spec.number}`,
    body: spec.body ?? "",
    state: spec.state ?? "open",
    labels: [...(spec.labels ?? [])],
    author: spec.author ?? "owner",
    assoc: spec.assoc ?? "OWNER",
    assignees: spec.assignees ?? [],
    pullRequest: spec.pullRequest,
    parent: spec.parent,
    blockedBy: spec.blockedBy,
    subIssues: spec.subIssues,
  };
  fake.issues.set(issue.number, issue);
  fake.nextId = Math.max(fake.nextId, issue.id + 1);
  fake.nextNumber = Math.max(fake.nextNumber, issue.number + 1);
  return issue;
}

export function seedComment(
  fake: FakeGitHub,
  spec: { issue: number; body: string; login?: string; assoc?: string; at?: string },
): FakeComment {
  const comment: FakeComment = {
    id: fake.comments.length + 1,
    issue: spec.issue,
    body: spec.body,
    login: spec.login ?? "owner",
    assoc: spec.assoc ?? "OWNER",
    at: spec.at ?? NOW,
  };
  fake.comments.push(comment);
  return comment;
}

export function seedPr(fake: FakeGitHub, spec: Partial<FakePr> & { number: number; branch: string }): FakePr {
  const pr: FakePr = {
    state: "OPEN",
    mergeable: "MERGEABLE",
    draft: false,
    commits: ["2026-11-19T10:00:00Z"],
    reviews: [],
    comments: [],
    inline: [],
    checks: [{ name: "ci", bucket: "pass", link: "https://ci/1" }],
    posted: [],
    body: "",
    title: "",
    ...spec,
  };
  fake.prs.set(pr.number, pr);
  fake.nextPr = Math.max(fake.nextPr, pr.number + 1);
  return pr;
}

/** The REST issue object GitHub would return for this fixture. */
function rawOf(fake: FakeGitHub, issue: FakeIssue): Record<string, unknown> {
  return {
    id: issue.id,
    number: issue.number,
    html_url: `https://github.com/o/r/issues/${issue.number}`,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    labels: issue.labels.map((name) => ({ name })),
    user: { login: issue.author },
    author_association: issue.assoc,
    assignees: issue.assignees.map((login) => ({ login })),
    ...(issue.pullRequest === true ? { pull_request: { url: "https://api.github.com/repos/o/r/pulls/1" } } : {}),
    ...(issue.blockedBy === undefined
      ? {}
      : {
          issue_dependencies_summary: {
            blocked_by: issue.blockedBy.filter((n) => fake.issues.get(n)?.state !== "closed").length,
            total_blocked_by: issue.blockedBy.length,
          },
        }),
    ...(issue.subIssues === undefined ? {} : { sub_issues_summary: issue.subIssues }),
    parent_issue_url: issue.parent === undefined ? null : `https://api.github.com/repos/o/r/issues/${issue.parent}`,
    created_at: NOW,
    updated_at: NOW,
  };
}

export function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: "" };
}

export function http(status: number, body: unknown): ExecResult {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    code: status >= 200 && status < 300 ? 0 : 1,
    stdout: `HTTP/2.0 ${status} ${status >= 200 && status < 300 ? "OK" : "Error"}\ncontent-type: application/json\n\n${text}`,
    stderr: status >= 200 && status < 300 ? "" : `gh: HTTP ${status}`,
  };
}

function notFound(): ExecResult {
  return http(404, { message: "Not Found" });
}

function num(match: RegExpExecArray): number {
  return Number(match[1] ?? "0");
}

function listOf(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** `-f key=value` / `-F key=value` / `-F key[]=value` pairs as gh builds them. */
function parseFields(args: string[]): Fields {
  const fields: Fields = {};
  for (let i = 0; i + 1 < args.length; i += 2) {
    const flag = args[i];
    if (flag !== "-f" && flag !== "-F") continue;
    const pair = args[i + 1] ?? "";
    const eq = pair.indexOf("=");
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const value = eq === -1 ? "" : pair.slice(eq + 1);
    const key = rawKey.endsWith("[]") ? rawKey.slice(0, -2) : rawKey;
    const previous = fields[key];
    fields[key] = rawKey.endsWith("[]")
      ? [...(Array.isArray(previous) ? previous : previous === undefined ? [] : [previous]), value]
      : value;
  }
  return fields;
}

function commentRaw(comment: FakeComment): Record<string, unknown> {
  return {
    id: comment.id,
    user: { login: comment.login },
    author_association: comment.assoc,
    body: comment.body,
    created_at: comment.at,
  };
}

function pages(raws: unknown[], perPage: number): ExecResult {
  const out: unknown[][] = [];
  for (let i = 0; i < raws.length; i += perPage) out.push(raws.slice(i, i + perPage));
  return ok(JSON.stringify(out.length === 0 ? [[]] : out));
}

async function paginated(fake: FakeGitHub, rawPath: string): Promise<ExecResult> {
  if (fake.slow) await Bun.sleep(5);
  const [path = "", query = ""] = rawPath.split("?", 2);
  const params = new URLSearchParams(query);
  const perPage = Number(params.get("per_page") ?? "30");
  const blockers = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/dependencies\/blocked_by$/.exec(path);
  if (blockers !== null) {
    const numbers = fake.issues.get(num(blockers))?.blockedBy ?? [];
    const raws = numbers.flatMap((n) => {
      const issue = fake.issues.get(n);
      return issue === undefined ? [] : [rawOf(fake, issue)];
    });
    return ok(JSON.stringify([raws]));
  }
  const issueComments = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(path);
  if (issueComments !== null) {
    const raws = fake.comments.filter((comment) => comment.issue === num(issueComments)).map(commentRaw);
    return pages(raws, perPage);
  }
  const prComments = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/comments$/.exec(path);
  if (prComments !== null) {
    const pr = fake.prs.get(num(prComments));
    const raws = (pr?.inline ?? []).map((c) => ({
      user: { login: c.login },
      author_association: c.assoc,
      body: c.body,
      created_at: c.at,
      path: c.path,
      line: c.line,
    }));
    return pages(raws, perPage);
  }
  if (!/^repos\/[^/]+\/[^/]+\/issues$/.test(path)) return { code: 1, stdout: "", stderr: `unstubbed list ${path}` };
  const state = params.get("state") ?? "open";
  const wanted = (params.get("labels") ?? "").split(",").filter((label) => label !== "");
  const milestone = params.get("milestone");
  const raws = [...fake.issues.values()]
    .filter((issue) => state === "all" || issue.state === state)
    .filter((issue) => wanted.every((label) => issue.labels.includes(label)))
    .filter((issue) => milestone === null || fake.milestones.has(Number(milestone)))
    .sort((a, b) => a.number - b.number)
    .map((issue) => rawOf(fake, issue));
  return pages(raws, perPage);
}

function search(fake: FakeGitHub, q: string): ExecResult {
  const tokens = q.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  const must: string[] = [];
  const mustNot: string[] = [];
  for (const token of tokens) {
    const label = /^(-?)label:"?([^"]*)"?$/.exec(token);
    if (label !== null) (label[1] === "-" ? mustNot : must).push(label[2] ?? "");
  }
  const hits = [...fake.issues.values()]
    .filter((issue) => issue.state === "open" && issue.pullRequest !== true)
    .filter((issue) => must.every((label) => issue.labels.includes(label)))
    .filter((issue) => mustNot.every((label) => !issue.labels.includes(label)))
    .sort((a, b) => a.number - b.number)
    .map((issue) => {
      const { parent_issue_url: _parent, ...rest } = rawOf(fake, issue);
      return rest;
    });
  return ok(JSON.stringify({ total_count: hits.length, items: hits }));
}

async function api(fake: FakeGitHub, method: string, path: string, fields: Fields): Promise<ExecResult> {
  if (fake.slow) await Bun.sleep(5);
  const one = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(path);
  const labelOne = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/labels\/([^/]+)$/.exec(path);
  const labels = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/labels$/.exec(path);
  const comments = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(path);
  const subIssue = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/sub_issues$/.exec(path);
  const blockedBy = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/dependencies\/blocked_by$/.exec(path);
  const milestone = /^repos\/[^/]+\/[^/]+\/milestones\/(\d+)$/.exec(path);
  const create = /^repos\/[^/]+\/[^/]+\/issues$/.test(path);

  if (method === "GET" && milestone !== null) {
    const title = fake.milestones.get(num(milestone));
    return title === undefined ? notFound() : http(200, { number: num(milestone), title });
  }
  if (method === "GET" && one !== null) {
    const issue = fake.issues.get(num(one));
    return issue === undefined ? notFound() : http(200, rawOf(fake, issue));
  }
  if (method === "PATCH" && one !== null) {
    const issue = fake.issues.get(num(one));
    if (issue === undefined) return notFound();
    if (fields.state === "closed") {
      issue.state = "closed";
      fake.closed.push(issue.number);
    }
    return http(200, rawOf(fake, issue));
  }
  if (method === "POST" && create) {
    const issue: FakeIssue = {
      id: fake.nextId,
      number: fake.nextNumber,
      title: String(fields.title ?? ""),
      body: String(fields.body ?? ""),
      state: "open",
      labels: listOf(fields.labels),
      author: fake.viewer,
      assoc: "OWNER",
      assignees: [],
    };
    fake.nextId += 1;
    fake.nextNumber += 1;
    fake.issues.set(issue.number, issue);
    fake.created.push(issue.number);
    return http(201, rawOf(fake, issue));
  }
  if (method === "POST" && labels !== null) {
    const issue = fake.issues.get(num(labels));
    if (issue === undefined) return notFound();
    if (fake.failLabels !== undefined && !fake.labelFailApplies) return http(fake.failLabels, { message: "refused" });
    for (const label of listOf(fields.labels)) {
      fake.labelAdds.push({ issue: issue.number, label });
      if (!issue.labels.includes(label)) issue.labels.push(label);
    }
    if (fake.failLabels !== undefined) return http(fake.failLabels, { message: "bad gateway" });
    return http(201, issue.labels.map((name) => ({ name })));
  }
  if (method === "DELETE" && labelOne !== null) {
    const issue = fake.issues.get(num(labelOne));
    const label = decodeURIComponent(labelOne[2] ?? "");
    if (issue === undefined || !issue.labels.includes(label)) return notFound();
    issue.labels = issue.labels.filter((candidate) => candidate !== label);
    return fake.deleteReturns404 ? notFound() : http(200, issue.labels.map((name) => ({ name })));
  }
  if (method === "POST" && comments !== null) {
    const issue = fake.issues.get(num(comments));
    if (issue === undefined) return notFound();
    fake.comments.push({
      id: fake.comments.length + 1,
      issue: issue.number,
      body: String(fields.body ?? ""),
      login: fake.viewer,
      assoc: "OWNER",
      at: NOW,
    });
    return http(201, { id: fake.comments.length });
  }
  if (method === "POST" && subIssue !== null) {
    const parent = fake.issues.get(num(subIssue));
    const child = [...fake.issues.values()].find((candidate) => candidate.id === Number(fields.sub_issue_id ?? 0));
    if (parent === undefined || child === undefined) return notFound();
    child.parent = parent.number;
    if (fake.failSubIssue !== undefined) {
      const status = fake.failSubIssue;
      fake.failSubIssue = undefined;
      return http(status, { message: "link not created" });
    }
    return http(201, rawOf(fake, child));
  }
  if (method === "POST" && blockedBy !== null) {
    const issue = fake.issues.get(num(blockedBy));
    const blocker = [...fake.issues.values()].find((candidate) => candidate.id === Number(fields.issue_id ?? 0));
    if (issue === undefined || blocker === undefined) return notFound();
    if (fake.failBlockedBy === 500) {
      fake.failBlockedBy = undefined;
      return http(500, { message: "Server Error" });
    }
    issue.blockedBy = [...(issue.blockedBy ?? []).filter((n) => n !== blocker.number), blocker.number];
    if (fake.failBlockedBy !== undefined) {
      const status = fake.failBlockedBy;
      fake.failBlockedBy = undefined;
      return http(status, { message: "already linked" });
    }
    return http(201, rawOf(fake, issue));
  }
  return http(404, { message: `unstubbed ${method} ${path}` });
}

function prView(pr: FakePr): Record<string, unknown> {
  return {
    number: pr.number,
    url: `https://github.com/o/r/pull/${pr.number}`,
    state: pr.state,
    mergeable: pr.mergeable,
    isDraft: pr.draft,
    commits: pr.commits.map((committedDate) => ({ committedDate })),
    reviews: pr.reviews.map((r) => ({
      author: { login: r.login },
      authorAssociation: r.assoc,
      body: r.body,
      state: r.state,
      submittedAt: r.at,
    })),
    comments: pr.comments.map((c) => ({
      author: { login: c.login },
      authorAssociation: c.assoc,
      body: c.body,
      createdAt: c.at,
    })),
  };
}

function ghPr(fake: FakeGitHub, args: string[]): ExecResult {
  const sub = args[1];
  const flag = (name: string): string | undefined => {
    const at = args.indexOf(name);
    return at === -1 ? undefined : args[at + 1];
  };
  if (sub === "view") {
    const pr = fake.prs.get(Number(args[2]));
    return pr === undefined ? { code: 1, stdout: "", stderr: "no pull requests found" } : ok(JSON.stringify(prView(pr)));
  }
  if (sub === "list") {
    const branch = flag("--head");
    const state = flag("--state") ?? "open";
    const rows = [...fake.prs.values()]
      .filter((pr) => pr.branch === branch)
      .filter((pr) => state === "all" || pr.state === state.toUpperCase())
      .sort((a, b) => b.number - a.number)
      .map((pr) => ({ number: pr.number, url: `https://github.com/o/r/pull/${pr.number}`, isDraft: pr.draft, state: pr.state }));
    return ok(JSON.stringify(rows.slice(0, Number(flag("--limit") ?? "30"))));
  }
  if (sub === "create") {
    const pr = seedPr(fake, {
      number: fake.nextPr,
      branch: flag("--head") ?? "",
      draft: args.includes("--draft"),
      title: flag("--title") ?? "",
      body: flag("--body") ?? "",
    });
    return ok(`https://github.com/o/r/pull/${pr.number}\n`);
  }
  if (sub === "checks") {
    const pr = fake.prs.get(Number(args[2]));
    if (pr === undefined) return { code: 1, stdout: "", stderr: "no pull requests found" };
    const failing = pr.checks.some((check) => check.bucket === "fail");
    return { code: failing ? 1 : 0, stdout: JSON.stringify(pr.checks), stderr: "" };
  }
  if (sub === "ready") {
    const pr = fake.prs.get(Number(args[2]));
    if (pr === undefined) return { code: 1, stdout: "", stderr: "no pull requests found" };
    pr.draft = false;
    return ok("");
  }
  if (sub === "comment") {
    const pr = fake.prs.get(Number(args[2]));
    if (pr === undefined) return { code: 1, stdout: "", stderr: "no pull requests found" };
    pr.posted.push(flag("--body") ?? "");
    return ok("");
  }
  return { code: 127, stdout: "", stderr: `unstubbed: gh ${args.join(" ")}` };
}

function execOf(fake: FakeGitHub): Exec {
  return async (cmd, args) => {
    fake.calls.push([cmd, ...args].join(" "));
    if (cmd === "git") {
      if (args.includes("--show-toplevel")) return ok(`${REPO.root}\n`);
      if (args.includes("--abbrev-ref")) return ok(`${fake.branch}\n`);
      if (args[2] === "fetch") return ok("");
      if (args[2] === "show" && String(args[3]).endsWith(":.factory/sinks.yml")) {
        return fake.sinksYml === undefined
          ? { code: 128, stdout: "", stderr: "fatal: path '.factory/sinks.yml' does not exist" }
          : ok(fake.sinksYml);
      }
      return { code: 127, stdout: "", stderr: `unstubbed: git ${args.join(" ")}` };
    }
    if (cmd === "omp") {
      if (args[0] === "usage") {
        return ok(JSON.stringify({ reports: [{ limits: [{ label: "5h", amount: { usedFraction: fake.fuel } }] }] }));
      }
      return fake.omp === undefined ? { code: 127, stdout: "", stderr: "unstubbed: omp" } : fake.omp(args);
    }
    if (cmd !== "gh") return { code: 127, stdout: "", stderr: `unstubbed: ${[cmd, ...args].join(" ")}` };
    if (args[0] === "repo" && args[1] === "view") return ok(REPO_JSON);
    if (args[0] === "api" && args[1] === "user") return ok(`${fake.viewer}\n`);
    if (args[0] === "api" && args[1] === "--paginate") return paginated(fake, args[3] ?? "");
    if (args[0] === "api" && args[1] === "--include") {
      return api(fake, args[3] ?? "", args[4] ?? "", parseFields(args.slice(5)));
    }
    if (args[0] === "api" && args[1] === "-X" && args[2] === "GET" && args[3] === "search/issues") {
      return search(fake, parseFields(args.slice(4)).q?.toString() ?? "");
    }
    if (args[0] === "label" && args[1] === "create") {
      fake.labelCreates.push(args[2] ?? "");
      return ok("");
    }
    if (args[0] === "pr") return ghPr(fake, args);
    if (args[0] === "run" && args[1] === "list") return ok("[]");
    return { code: 127, stdout: "", stderr: `unstubbed: ${[cmd, ...args].join(" ")}` };
  };
}

export function fakeCtx(fake: FakeGitHub, overrides: Partial<Ctx> = {}): Ctx {
  return {
    exec: execOf(fake),
    env: {},
    paths: pathsFor(fake.home),
    now: () => Date.parse(NOW),
    sleep: async () => {},
    progress: () => {},
    fetch: async () => {
      throw new Error("the sink commands never fetch");
    },
    cwd: REPO.root,
    ...overrides,
  };
}
