import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, UsageError, pathsFor } from "./ctx.ts";
import type { Exec, ExecResult } from "./exec.ts";
import {
  BLOCKED,
  CLAIMED,
  EPIC,
  ITEM,
  NEEDS_OWNER,
  type RawIssue,
  itemCommand,
  itemStateOf,
  listItems,
  parseRef,
  readClaims,
  withLock,
} from "./items.ts";

const NOW = "2026-11-19T12:00:00.000Z";
const REPO = { root: "/repo", nameWithOwner: "o/r" };
const REPO_JSON = JSON.stringify({ nameWithOwner: "o/r", defaultBranchRef: { name: "main" }, isPrivate: true });

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface FakeIssue {
  id: number;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  pullRequest?: boolean;
  parent?: number;
  blockedBy?: number[];
  subIssues?: { total: number; completed: number };
}

interface FakeGitHub {
  home: string;
  issues: Map<number, FakeIssue>;
  /** Every comment body posted, in order. */
  comments: Array<{ issue: number; body: string }>;
  /** Every label the API was asked to add, duplicates included, so a doubled claim shows. */
  labelAdds: Array<{ issue: number; label: string }>;
  created: number[];
  calls: string[];
  nextId: number;
  nextNumber: number;
  /**
   * Answer every `gh api` call only after a real 5 ms. The claim fence is an fs lock plus async
   * GitHub calls, and fake timers cannot schedule that race; without a real gap two claims would
   * interleave by luck and the test would not prove the lock holds.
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

function fakeGitHub(): FakeGitHub {
  const home = mkdtempSync(join(tmpdir(), "factory-items-"));
  tempDirs.push(home);
  return {
    home,
    issues: new Map(),
    comments: [],
    labelAdds: [],
    created: [],
    calls: [],
    nextId: 9000,
    nextNumber: 1,
    slow: false,
    deleteReturns404: false,
  };
}

interface IssueSpec {
  number: number;
  title?: string;
  body?: string;
  state?: "open" | "closed";
  labels?: string[];
  pullRequest?: boolean;
  parent?: number;
  blockedBy?: number[];
  subIssues?: { total: number; completed: number };
}

function seed(fake: FakeGitHub, spec: IssueSpec): FakeIssue {
  const issue: FakeIssue = {
    id: 100 + spec.number,
    number: spec.number,
    title: spec.title ?? `issue ${spec.number}`,
    body: spec.body ?? "",
    state: spec.state ?? "open",
    labels: [...(spec.labels ?? [])],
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

/** The REST issue object GitHub would return for this fixture. */
function rawOf(issue: FakeIssue): Record<string, unknown> {
  return {
    id: issue.id,
    number: issue.number,
    html_url: `https://github.com/o/r/issues/${issue.number}`,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    labels: issue.labels.map((name) => ({ name })),
    ...(issue.pullRequest === true ? { pull_request: { url: "https://api.github.com/repos/o/r/pulls/1" } } : {}),
    ...(issue.blockedBy === undefined
      ? {}
      : {
          issue_dependencies_summary: { blocked_by: issue.blockedBy.length, total_blocked_by: issue.blockedBy.length },
        }),
    ...(issue.subIssues === undefined ? {} : { sub_issues_summary: issue.subIssues }),
    parent_issue_url: issue.parent === undefined ? null : `https://api.github.com/repos/o/r/issues/${issue.parent}`,
    created_at: NOW,
    updated_at: NOW,
  };
}

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: "" };
}

function http(status: number, body: unknown): ExecResult {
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

function labelsOf(value: string | string[] | undefined): string[] {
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
      return issue === undefined ? [] : [rawOf(issue)];
    });
    return ok(JSON.stringify([raws]));
  }
  if (!/^repos\/[^/]+\/[^/]+\/issues$/.test(path)) return { code: 1, stdout: "", stderr: `unstubbed list ${path}` };
  const state = params.get("state") ?? "open";
  const label = params.get("labels");
  const raws = [...fake.issues.values()]
    .filter((issue) => state === "all" || issue.state === state)
    .filter((issue) => label === null || issue.labels.includes(label))
    .sort((a, b) => a.number - b.number)
    .map((issue) => rawOf(issue));
  const pages: unknown[][] = [];
  for (let i = 0; i < raws.length; i += perPage) pages.push(raws.slice(i, i + perPage));
  return ok(JSON.stringify(pages.length === 0 ? [[]] : pages));
}

async function api(fake: FakeGitHub, method: string, path: string, fields: Fields): Promise<ExecResult> {
  if (fake.slow) await Bun.sleep(5);
  const one = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(path);
  const labelOne = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/labels\/([^/]+)$/.exec(path);
  const labels = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/labels$/.exec(path);
  const comments = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(path);
  const subIssue = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/sub_issues$/.exec(path);
  const blockedBy = /^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/dependencies\/blocked_by$/.exec(path);
  const create = /^repos\/[^/]+\/[^/]+\/issues$/.test(path);

  if (method === "GET" && one !== null) {
    const issue = fake.issues.get(num(one));
    return issue === undefined ? notFound() : http(200, rawOf(issue));
  }
  if (method === "POST" && create) {
    const issue: FakeIssue = {
      id: fake.nextId,
      number: fake.nextNumber,
      title: String(fields.title ?? ""),
      body: String(fields.body ?? ""),
      state: "open",
      labels: labelsOf(fields.labels),
    };
    fake.nextId += 1;
    fake.nextNumber += 1;
    fake.issues.set(issue.number, issue);
    fake.created.push(issue.number);
    return http(201, rawOf(issue));
  }
  if (method === "POST" && labels !== null) {
    const issue = fake.issues.get(num(labels));
    if (issue === undefined) return notFound();
    if (fake.failLabels !== undefined && !fake.labelFailApplies) return http(fake.failLabels, { message: "refused" });
    for (const label of labelsOf(fields.labels)) {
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
    fake.comments.push({ issue: issue.number, body: String(fields.body ?? "") });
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
    return http(201, rawOf(child));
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
    return http(201, rawOf(issue));
  }
  return http(404, { message: `unstubbed ${method} ${path}` });
}

function execOf(fake: FakeGitHub): Exec {
  return async (cmd, args) => {
    fake.calls.push([cmd, ...args].join(" "));
    if (cmd === "git" && args.includes("--show-toplevel")) return ok(`${REPO.root}\n`);
    if (cmd === "gh" && args[0] === "repo" && args[1] === "view") return ok(REPO_JSON);
    if (cmd === "gh" && args[0] === "api" && args[1] === "--paginate") return paginated(fake, args[3] ?? "");
    if (cmd === "gh" && args[0] === "api" && args[1] === "--include") {
      return api(fake, args[3] ?? "", args[4] ?? "", parseFields(args.slice(5)));
    }
    return { code: 127, stdout: "", stderr: `unstubbed: ${[cmd, ...args].join(" ")}` };
  };
}

function fakeCtx(fake: FakeGitHub): Ctx {
  return {
    exec: execOf(fake),
    env: {},
    paths: pathsFor(fake.home),
    now: () => Date.parse(NOW),
    sleep: async () => {},
    progress: () => {},
    fetch: async () => {
      throw new Error("items never fetches");
    },
    cwd: REPO.root,
  };
}

function rawIssue(overrides: Partial<RawIssue> = {}): RawIssue {
  return {
    id: 1,
    number: 1,
    html_url: "https://github.com/o/r/issues/1",
    title: "title",
    body: null,
    state: "open",
    labels: [],
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to throw");
}

async function asyncError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error("expected the command to fail");
}

describe("itemStateOf", () => {
  test("closed is done whatever labels it still carries", () => {
    expect(itemStateOf(rawIssue({ state: "closed", labels: [CLAIMED, BLOCKED] }))).toBe("done");
  });

  test("an epic outranks every other open signal", () => {
    expect(itemStateOf(rawIssue({ labels: [EPIC, NEEDS_OWNER, BLOCKED, CLAIMED] }))).toBe("epic");
  });

  test("needs-owner outranks blocked, which outranks claimed", () => {
    expect(itemStateOf(rawIssue({ labels: [NEEDS_OWNER, BLOCKED, CLAIMED] }))).toBe("needs-owner");
    expect(itemStateOf(rawIssue({ labels: [BLOCKED, CLAIMED] }))).toBe("blocked");
    expect(itemStateOf(rawIssue({ labels: [{ name: CLAIMED }] }))).toBe("claimed");
  });

  test("claimed outranks open blockers, and open blockers mean waiting", () => {
    expect(itemStateOf(rawIssue({ labels: [CLAIMED], issue_dependencies_summary: { blocked_by: 2 } }))).toBe("claimed");
    expect(itemStateOf(rawIssue({ issue_dependencies_summary: { blocked_by: 1 } }))).toBe("waiting");
  });

  test("no dependency summary means no blockers", () => {
    expect(itemStateOf(rawIssue())).toBe("ready");
    expect(itemStateOf(rawIssue({ issue_dependencies_summary: null }))).toBe("ready");
  });

  test("blockers that are all closed leave the item ready", () => {
    // `blocked_by` counts only open blockers, so a closed prerequisite must not park the item.
    expect(itemStateOf(rawIssue({ issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 1 } }))).toBe("ready");
  });
});

describe("listItems", () => {
  test("reads every page of queue issues, drops pull requests and is not capped at 30", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    for (let n = 130; n >= 1; n--) seed(fake, { number: n, labels: [ITEM] });
    seed(fake, { number: 500, labels: [ITEM], pullRequest: true });
    seed(fake, { number: 501, labels: [] });

    const items = await listItems(ctx, REPO);
    expect(items).toHaveLength(130);
    expect(items.map((item) => item.number)).toEqual(Array.from({ length: 130 }, (_, i) => i + 1));
    expect(items.every((item) => item.repo === "o/r" && item.state === "ready")).toBe(true);
    expect(fake.calls.at(-1)).toBe("gh api --paginate --slurp repos/o/r/issues?state=open&labels=factory&per_page=100");
  });

  test("a parent filter keeps only that epic's children, closed ones included", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 1, labels: [ITEM], parent: 7 });
    seed(fake, { number: 2, labels: [ITEM] });
    seed(fake, { number: 3, labels: [ITEM], parent: 7, state: "closed" });
    seed(fake, { number: 4, labels: [ITEM], parent: 9 });

    const items = await listItems(ctx, REPO, { parent: 7 });
    expect(items.map((item) => item.number)).toEqual([1, 3]);
    expect(items.map((item) => item.state)).toEqual(["ready", "done"]);
    // A child can be closed, so a parent filter must ask for every state.
    expect(fake.calls.at(-1)).toBe("gh api --paginate --slurp repos/o/r/issues?state=all&labels=factory&per_page=100");
  });
});

describe("parseRef", () => {
  test("accepts owner/name#n, an issue URL, #n and n", () => {
    expect(parseRef("o/r#12")).toEqual({ nameWithOwner: "o/r", number: 12 });
    expect(parseRef("https://github.com/o/r/issues/12")).toEqual({ nameWithOwner: "o/r", number: 12 });
    expect(parseRef("#12")).toEqual({ number: 12 });
    expect(parseRef("12")).toEqual({ number: 12 });
  });

  test("anything else is a usage error", () => {
    for (const ref of ["", "o/r", "o/r#", "12a", "o/r#x", "#"]) {
      const err = thrown(() => parseRef(ref));
      expect(err).toBeInstanceOf(UsageError);
      if (err instanceof UsageError) expect(err.code).toBe(2);
    }
  });
});

describe("item claim", () => {
  test("labels the issue, comments who took it and records the claim locally", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 1, labels: [ITEM], title: "ship it", parent: 7 });

    const outcome = await itemCommand(["claim", "o/r#1", "--by", "me"], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["CLAIM: ok o/r#1"]);
    expect(fake.issues.get(1)?.labels).toEqual([ITEM, CLAIMED]);
    expect(fake.comments).toEqual([{ issue: 1, body: `factory: claimed by me at ${NOW}` }]);
    expect(readClaims(ctx)).toEqual({ "o/r#1": { by: "me", at: NOW } });
  });

  test("a second claim refuses with exit 50 and touches nothing", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 1, labels: [ITEM] });
    await itemCommand(["claim", "o/r#1", "--by", "me"], ctx);

    const outcome = await itemCommand(["claim", "o/r#1", "--by", "you"], ctx);
    expect(outcome.code).toBe(50);
    expect(outcome.lines).toEqual(["CLAIM: not-ready o/r#1 state=claimed"]);
    expect(fake.comments).toHaveLength(1);
    expect(fake.labelAdds.filter((add) => add.label === CLAIMED)).toHaveLength(1);
  });

  test("a label write that answers 502 but took effect keeps the claim record for recovery", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 1, labels: [ITEM] });
    fake.failLabels = 502;
    fake.labelFailApplies = true;

    await expect(itemCommand(["claim", "o/r#1", "--by", "app-i1"], ctx)).rejects.toThrow("label o/r#1");
    expect(fake.issues.get(1)?.labels).toEqual([ITEM, CLAIMED]);
    // /plan-loop resume and doctor find the item through this record.
    expect(readClaims(ctx)).toEqual({ "o/r#1": { by: "app-i1", at: NOW } });
  });

  test("a label write GitHub refuses (4xx) leaves no claim record", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 1, labels: [ITEM] });
    fake.failLabels = 403;
    fake.labelFailApplies = false;

    await expect(itemCommand(["claim", "o/r#1", "--by", "app-i1"], ctx)).rejects.toThrow("label o/r#1");
    expect(fake.issues.get(1)?.labels).toEqual([ITEM]);
    expect(readClaims(ctx)).toEqual({});
  });

  test("two claims racing on one item hand it to exactly one of them", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 1, labels: [ITEM] });
    fake.slow = true;

    const outcomes = await Promise.all([
      itemCommand(["claim", "o/r#1", "--by", "a"], ctx),
      itemCommand(["claim", "o/r#1", "--by", "b"], ctx),
    ]);
    expect(outcomes.map((outcome) => outcome.code).sort((a, b) => a - b)).toEqual([0, 50]);
    expect(fake.labelAdds.filter((add) => add.label === CLAIMED)).toHaveLength(1);
    expect(fake.comments).toHaveLength(1);
    expect(Object.keys(readClaims(ctx))).toEqual(["o/r#1"]);
  });
});

describe("item transitions", () => {
  test("block records the reason, swaps claimed for blocked and drops the ledger entry", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 1, labels: [ITEM] });
    await itemCommand(["claim", "o/r#1", "--by", "me"], ctx);

    const outcome = await itemCommand(["block", "o/r#1", "--reason", "waiting on the schema"], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["ITEM: blocked o/r#1"]);
    expect(fake.issues.get(1)?.labels).toEqual([ITEM, BLOCKED]);
    expect(fake.comments.at(-1)?.body).toContain("waiting on the schema");
    expect(readClaims(ctx)).toEqual({});
  });

  test("release clears every parked label, tolerates a label that is already gone and requeues the item", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 1, labels: [ITEM, CLAIMED, BLOCKED, NEEDS_OWNER] });
    mkdirSync(ctx.paths.state, { recursive: true });
    writeFileSync(join(ctx.paths.state, "claims.json"), JSON.stringify({ "o/r#1": { by: "me", at: NOW } }));
    // The read said the labels were there; another actor removed them before our DELETE arrived.
    fake.deleteReturns404 = true;

    const outcome = await itemCommand(["release", "o/r#1"], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["ITEM: released o/r#1"]);
    expect(fake.issues.get(1)?.labels).toEqual([ITEM]);
    expect(readClaims(ctx)).toEqual({});
    const items = await listItems(ctx, REPO);
    expect(items.map((item) => item.state)).toEqual(["ready"]);
  });

  test("ask parks the item on the owner and appends a warn line to the notification log", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 2, labels: [ITEM], title: "Ship it?" });

    const outcome = await itemCommand(["ask", "o/r#2", "--question", "Ship A or B?", "--options", "A,B"], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["ITEM: asked o/r#2"]);
    expect(fake.issues.get(2)?.labels).toEqual([ITEM, NEEDS_OWNER]);
    expect(fake.comments.at(-1)?.body).toContain("Options: A / B");
    const items = await listItems(ctx, REPO);
    expect(items.map((item) => item.state)).toEqual(["needs-owner"]);

    const lines = readFileSync(join(ctx.paths.state, "notify.log"), "utf8").trim().split("\n");
    const entry = JSON.parse(lines.at(-1) ?? "{}") as { level?: string; title?: string; delivered?: boolean };
    expect(entry.level).toBe("warn");
    expect(entry.title).toContain("o/r#2");
    expect(entry.delivered).toBe(false);
  });
});

describe("item add", () => {
  test("a body without a Done when line is refused before anything is read or written", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);

    const outcome = await itemCommand(["add", "--repo", "/repo", "--title", "X", "--body", "no acceptance"], ctx);
    expect(outcome.code).toBe(4);
    expect(outcome.lines[0]?.startsWith('ITEM: error the body needs a "Done when" line')).toBe(true);
    expect(fake.calls).toEqual([]);
    expect(fake.issues.size).toBe(0);
  });

  test("creates the issue unlabelled, links parent and blocker, then adds the queue labels", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 5, labels: [EPIC], title: "the plan" });
    seed(fake, { number: 3, title: "prerequisite" });

    const outcome = await itemCommand(
      [
        "add",
        "--repo",
        "/repo",
        "--title",
        "Add a",
        "--body",
        "Add it.\nDone when: a exists.",
        "--parent",
        "5",
        "--after",
        "3",
        "--size",
        "m",
      ],
      ctx,
    );
    expect(outcome.code).toBe(0);
    expect(fake.created).toHaveLength(1);
    const number = fake.created[0] ?? 0;
    const created = fake.issues.get(number);
    if (created === undefined) throw new Error("the issue was not created");
    expect(outcome.lines).toEqual([`ITEM: created https://github.com/o/r/issues/${number}`]);
    expect(created.title).toBe("Add a");
    expect(created.labels).toEqual([ITEM, "size:m"]);

    // The create carries no queue label, so a failed link can never be picked up by a dispatcher.
    const createCall = fake.calls.find((call) => call.startsWith("gh api --include -X POST repos/o/r/issues "));
    expect(createCall).toBeDefined();
    expect(createCall).not.toContain("labels[]=");

    expect(fake.calls).toContain(`gh api --include -X POST repos/o/r/issues/5/sub_issues -F sub_issue_id=${created.id}`);
    expect(fake.calls).toContain(
      `gh api --include -X POST repos/o/r/issues/${number}/dependencies/blocked_by -F issue_id=103`,
    );
    expect(created.parent).toBe(5);
    expect(created.blockedBy).toEqual([3]);
    expect(fake.labelAdds).toEqual([
      { issue: number, label: ITEM },
      { issue: number, label: "size:m" },
    ]);
    const lastWrite = fake.calls.filter((call) => call.includes("-X ")).at(-1);
    expect(lastWrite?.startsWith(`gh api --include -X POST repos/o/r/issues/${number}/labels`)).toBe(true);
  });

  test("an unknown --after is a usage error with no writes at all", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 5, labels: [EPIC] });

    const err = await asyncError(() =>
      itemCommand(["add", "--repo", "/repo", "--title", "X", "--body", "Done when: yes.", "--parent", "5", "--after", "99"], ctx),
    );
    expect(err).toBeInstanceOf(UsageError);
    if (err instanceof UsageError) {
      expect(err.code).toBe(2);
      expect(err.message).toBe("#99 is not an issue in o/r");
    }
    expect(fake.calls.filter((call) => call.includes("-X POST"))).toEqual([]);
    expect(fake.created).toEqual([]);
  });

  test("a blocked-by write that keeps failing leaves the issue created but unqueued", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 3, title: "prerequisite" });
    fake.failBlockedBy = 500;

    const outcome = await itemCommand(
      ["add", "--repo", "/repo", "--title", "X", "--body", "Done when: yes.", "--after", "3"],
      ctx,
    );
    const number = fake.created[0] ?? 0;
    expect(outcome.code).toBe(1);
    expect(outcome.lines).toEqual([
      "WARN could not confirm link: blocked by #3",
      `ITEM: unqueued https://github.com/o/r/issues/${number} (no factory label until its links exist; fix them, then add the label)`,
    ]);
    expect(fake.issues.get(number)?.labels).toEqual([]);
    expect(fake.calls.filter((call) => call.startsWith(`gh api --include -X POST repos/o/r/issues/${number}/labels`))).toEqual(
      [],
    );
  });

  test("a 422 link counts when a re-read confirms it", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    seed(fake, { number: 3, title: "prerequisite" });
    seed(fake, { number: 5, labels: [EPIC] });
    fake.failBlockedBy = 422;
    fake.failSubIssue = 422;

    const outcome = await itemCommand(
      ["add", "--repo", "/repo", "--title", "X", "--body", "Done when: yes.", "--parent", "5", "--after", "3"],
      ctx,
    );
    expect(outcome.code).toBe(0);
    const number = fake.created[0] ?? 0;
    // Both links were re-read rather than trusted, and the labels landed afterwards.
    expect(fake.calls).toContain(`gh api --include -X GET repos/o/r/issues/${number}`);
    expect(fake.calls).toContain(
      `gh api --paginate --slurp repos/o/r/issues/${number}/dependencies/blocked_by?per_page=100`,
    );
    expect(fake.issues.get(number)?.labels).toEqual([ITEM]);
  });
});

describe("withLock", () => {
  test("takes over a lock whose holder process is gone", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    const file = join(ctx.paths.state, "claims.lock");
    mkdirSync(ctx.paths.state, { recursive: true });
    writeFileSync(file, "999999 2026-11-19T12:00:00.000Z\n");

    expect(await withLock(ctx, "claims", async () => "ran")).toBe("ran");
    expect(existsSync(file)).toBe(false);
  });

  test("waits for a live holder instead of stealing the lock", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    const file = join(ctx.paths.state, "claims.lock");
    mkdirSync(ctx.paths.state, { recursive: true });
    writeFileSync(file, `${process.pid} 2026-11-19T12:00:00.000Z\n`);

    let ran = false;
    const held = withLock(ctx, "claims", async () => {
      ran = true;
      return "ran";
    });
    // Real 150 ms: the waiter retries every 25 ms, so a lock that ignored a live holder would have
    // taken over by now. Deterministic time control cannot observe "still waiting" otherwise.
    const early = await Promise.race([held, Bun.sleep(150).then(() => "blocked")]);
    expect(early).toBe("blocked");
    expect(ran).toBe(false);
    rmSync(file, { force: true });
    expect(await held).toBe("ran");
  });
});
