import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, type Outcome, pathsFor } from "./ctx.ts";
import type { ExecResult } from "./exec.ts";
import { bulletMarker, planMarker } from "./sink-github.ts";
import { planImportCommand } from "./plan-import.ts";

const REPO_JSON = JSON.stringify({
  nameWithOwner: "o/r",
  defaultBranchRef: { name: "main" },
  isPrivate: true,
});

const PLAN = `# Plain plan

Adds a, b and c.

## Rules for every bullet

The gate is \`sh check.sh\`.

## Checklist

- [ ] **1 — Alpha**
  *Change:* add \`a.txt\`.
  *Done when:* \`cat a.txt\` prints \`a\`.
  *Proof:* \`cat a.txt\` → \`a\`.

- [ ] **2 — Beta** (after: 1)
  *Change:* add \`b.txt\`.
  *Done when:* \`cat b.txt\` prints \`b\`.
  *Proof:* \`cat b.txt\` → \`b\`.

### 2. Beta details

- [ ] **3 — Gamma** (after: 1)
  *Change:* add \`c.txt\`.
  *Done when:* \`cat c.txt\` prints \`c\`.
  *Proof:* \`cat c.txt\` → \`c\`.

- [x] **4 — Reused**
  *Change:* nothing; an earlier plan already did it.
`;

const ONE_BULLET = `# Tiny plan

One bullet.

## Checklist

- [ ] **1 — Only**
  *Done when:* \`cat a\` prints \`a\`.
`;

const LINELESS = "# Bad plan\n\n- [ ] **1 — No acceptance**\n  *Change:* nothing.\n";

const COMMITTED = `# Committed plan

Only the committed copy counts.

## Checklist

- [ ] **1 — From origin**
  *Done when:* the working tree file was ignored.
`;

interface FakeIssue {
  id: number;
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: "open" | "closed";
  parent: number | null;
  blockedBy: number[];
}

/** Replaces the answer of one matched write; `applied` keeps the effect when only the answer was lost. */
interface Injection {
  on: RegExp;
  /** 1-based ordinal among the writes this pattern matches. */
  at: number;
  status: number;
  headers?: Record<string, string>;
  body?: string;
  applied?: boolean;
}

const REASONS: Record<number, string> = {
  200: "OK",
  201: "Created",
  403: "Forbidden",
  404: "Not Found",
  422: "Unprocessable Entity",
  500: "Internal Server Error",
  502: "Bad Gateway",
};

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: "" };
}

/** What `gh api --include` prints: the status line, headers, a blank line, then the body. */
function answered(status: number, body: string, headers: Record<string, string> = {}): ExecResult {
  const head = [
    `HTTP/2.0 ${status} ${REASONS[status] ?? "Status"}`,
    "content-type: application/json",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
  ];
  return { code: status >= 400 ? 1 : 0, stdout: `${head.join("\n")}\n\n${body}`, stderr: "" };
}

function text(fields: Map<string, string | string[]>, name: string): string {
  const value = fields.get(name);
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

function list(fields: Map<string, string | string[]>, name: string): string[] {
  const value = fields.get(name);
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/** An in-memory GitHub: issues, sub-issue parents, blocked-by edges and one paginated list endpoint. */
class FakeGitHub {
  time = 1_760_000_000_000;
  readonly sleeps: number[] = [];
  /** Clock reading of every write, in order. */
  readonly writes: number[] = [];
  readonly injections: Injection[] = [];
  readonly issues: FakeIssue[] = [];
  listCalls = 0;
  committed: string | undefined;
  committedMissing = false;
  /** Whether `origin/main` has docs/product/architecture.md. */
  architecture = false;
  private nextId = 900;
  private readonly injectionHits = new Map<Injection, number>();

  constructor(private readonly root: string) {}

  handle(cmd: string, args: string[]): ExecResult {
    if (cmd === "git") return this.git(args);
    if (cmd === "gh" && args[0] === "repo") return ok(REPO_JSON);
    if (cmd === "gh" && args[0] === "api") return this.api(args.slice(1));
    throw new Error(`unexpected command: ${[cmd, ...args].join(" ")}`);
  }

  seed(issue: {
    title: string;
    body: string;
    labels?: string[];
    parent?: number | null;
    blockedBy?: number[];
  }): FakeIssue {
    const created: FakeIssue = {
      id: (this.nextId += 1),
      number: this.issues.length + 1,
      title: issue.title,
      body: issue.body,
      labels: issue.labels ?? [],
      state: "open",
      parent: issue.parent ?? null,
      blockedBy: issue.blockedBy ?? [],
    };
    this.issues.push(created);
    return created;
  }

  private git(args: string[]): ExecResult {
    const sub = args[2] ?? "";
    if (sub === "rev-parse") return ok(`${this.root}\n`);
    if (sub === "fetch") return ok("");
    if (sub === "show") {
      if (this.committedMissing || this.committed === undefined) {
        return { code: 128, stdout: "", stderr: "fatal: path does not exist in 'origin/main'\n" };
      }
      return ok(this.committed);
    }
    if (sub === "cat-file") return this.architecture ? ok("") : { code: 1, stdout: "", stderr: "" };
    throw new Error(`unexpected git command: ${args.join(" ")}`);
  }

  private api(rest: string[]): ExecResult {
    let method = "GET";
    let path = "";
    const fields = new Map<string, string | string[]>();
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i] ?? "";
      if (arg === "--include" || arg === "--paginate" || arg === "--slurp") continue;
      if (arg === "-X") {
        method = rest[++i] ?? "GET";
        continue;
      }
      if (arg === "-f" || arg === "-F") {
        const pair = rest[++i] ?? "";
        const eq = pair.indexOf("=");
        const key = eq === -1 ? pair : pair.slice(0, eq);
        const value = eq === -1 ? "" : pair.slice(eq + 1);
        if (key.endsWith("[]")) {
          const name = key.slice(0, -2);
          const current = fields.get(name);
          fields.set(name, Array.isArray(current) ? [...current, value] : [value]);
        } else fields.set(key, value);
        continue;
      }
      path = arg;
    }
    const clean = path.split("?")[0] ?? "";
    if (method !== "GET") this.writes.push(this.time);

    if (method === "GET" && clean === "repos/o/r/issues") {
      this.listCalls += 1;
      return ok(JSON.stringify([this.issues.map((issue) => this.raw(issue))]));
    }
    if (method === "POST" && clean === "repos/o/r/issues") return this.create(fields);

    const sub = /^repos\/o\/r\/issues\/(\d+)\/(sub_issues|dependencies\/blocked_by)$/.exec(clean);
    if (sub !== null) return this.subResource(method, clean, Number(sub[1]), sub[2] ?? "", fields);

    const labels = /^repos\/o\/r\/issues\/(\d+)\/labels$/.exec(clean);
    if (labels !== null && method === "POST") {
      const issue = this.issue(Number(labels[1]));
      const injection = this.answer(clean);
      if (injection === undefined || injection.applied === true) {
        for (const name of list(fields, "labels")) if (!issue.labels.includes(name)) issue.labels.push(name);
      }
      if (injection !== undefined) return answered(injection.status, injection.body ?? "{}", injection.headers);
      return answered(200, JSON.stringify(issue.labels.map((name) => ({ name }))));
    }

    const single = /^repos\/o\/r\/issues\/(\d+)$/.exec(clean);
    if (single !== null && method === "GET") {
      return answered(200, JSON.stringify(this.raw(this.issue(Number(single[1])))));
    }
    throw new Error(`unexpected api call: ${method} ${path}`);
  }

  private issue(n: number): FakeIssue {
    const hit = this.issues.find((candidate) => candidate.number === n);
    if (hit === undefined) throw new Error(`no issue #${n} in the fake`);
    return hit;
  }

  private answer(clean: string): Injection | undefined {
    for (const injection of this.injections) {
      if (!injection.on.test(clean)) continue;
      const hits = (this.injectionHits.get(injection) ?? 0) + 1;
      this.injectionHits.set(injection, hits);
      if (hits === injection.at) return injection;
    }
    return undefined;
  }

  private create(fields: Map<string, string | string[]>): ExecResult {
    const injection = this.answer("repos/o/r/issues");
    if (injection !== undefined && injection.applied !== true) {
      return answered(injection.status, injection.body ?? "{}", injection.headers);
    }
    const issue = this.seed({ title: text(fields, "title"), body: text(fields, "body") });
    if (injection !== undefined) return answered(injection.status, injection.body ?? "{}", injection.headers);
    return answered(201, JSON.stringify(this.raw(issue)));
  }

  private subResource(
    method: string,
    clean: string,
    n: number,
    kind: string,
    fields: Map<string, string | string[]>,
  ): ExecResult {
    const issue = this.issue(n);
    if (kind === "dependencies/blocked_by" && method === "GET") {
      const blockers = issue.blockedBy.map((number) => this.raw(this.issue(number)));
      return ok(JSON.stringify([blockers]));
    }
    const injection = this.answer(clean);
    const apply = injection === undefined || injection.applied === true;
    let made: FakeIssue | undefined;
    if (kind === "sub_issues") {
      const child = this.issues.find((candidate) => candidate.id === Number(text(fields, "sub_issue_id")));
      if (child === undefined) return answered(404, '{"message":"Not Found"}');
      if (child.parent === n) return answered(422, '{"message":"already a sub-issue"}');
      if (apply) child.parent = n;
      made = child;
    } else {
      const blocker = this.issues.find((candidate) => candidate.id === Number(text(fields, "issue_id")));
      if (blocker === undefined) return answered(404, '{"message":"Not Found"}');
      if (issue.blockedBy.includes(blocker.number)) return answered(422, '{"message":"already blocked"}');
      if (apply) issue.blockedBy.push(blocker.number);
      made = blocker;
    }
    if (injection !== undefined) return answered(injection.status, injection.body ?? "{}", injection.headers);
    if (made === undefined) return answered(404, '{"message":"Not Found"}');
    return answered(201, JSON.stringify(this.raw(made)));
  }

  private raw(issue: FakeIssue): unknown {
    return {
      id: issue.id,
      number: issue.number,
      html_url: `https://github.com/o/r/issues/${issue.number}`,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      labels: issue.labels.map((name) => ({ name })),
      parent_issue_url:
        issue.parent === null ? null : `https://api.github.com/repos/o/r/issues/${issue.parent}`,
      issue_dependencies_summary: { blocked_by: issue.blockedBy.length, total_blocked_by: issue.blockedBy.length },
      sub_issues_summary: { total: 0, completed: 0 },
      created_at: "2026-11-19T00:00:00Z",
      updated_at: "2026-11-19T00:00:00Z",
    };
  }
}

interface Harness {
  root: string;
  gh: FakeGitHub;
  plan: string;
  run: (extra?: string[]) => Promise<Outcome>;
}

function harness(content = PLAN): Harness {
  const root = mkdtempSync(join(tmpdir(), "plan-import-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "plan.md"), content);
  const gh = new FakeGitHub(root);
  const ctx: Ctx = {
    exec: async (cmd, args) => gh.handle(cmd, args),
    env: {},
    paths: pathsFor(join(root, "home")),
    now: () => gh.time,
    sleep: async (ms) => {
      gh.sleeps.push(ms);
      gh.time += ms;
    },
    progress: () => {},
    fetch: async () => {
      throw new Error("fetch is not used here");
    },
    cwd: root,
  };
  return {
    root,
    gh,
    plan: "docs/plan.md",
    run: (extra = []) => planImportCommand([join(root, "docs", "plan.md"), ...extra], ctx),
  };
}

function titles(gh: FakeGitHub): string[] {
  return gh.issues.map((issue) => issue.title);
}

describe("plan-import", () => {
  test("creates the epic and the unchecked bullets, links them, then labels them", async () => {
    const h = harness();
    const outcome = await h.run();

    expect(outcome.code).toBe(0);
    expect(titles(h.gh)).toEqual(["Plan: Plain plan", "1 — Alpha", "2 — Beta", "3 — Gamma"]);
    const [epic, alpha, beta, gamma] = h.gh.issues;
    if (epic === undefined || alpha === undefined || beta === undefined || gamma === undefined) {
      throw new Error("expected four issues");
    }
    expect(epic.number).toBe(1);
    expect(epic.labels).toEqual(["factory", "factory:epic"]);
    expect(epic.body).toContain(planMarker("docs/plan.md"));
    expect(epic.body).toContain("Plan file: docs/plan.md");
    expect(epic.body).toContain("Adds a, b and c.");

    for (const bullet of [alpha, beta, gamma]) {
      expect(bullet.parent).toBe(epic.number);
      expect(bullet.labels).toEqual(["factory"]);
    }
    expect(alpha.blockedBy).toEqual([]);
    expect(beta.blockedBy).toEqual([alpha.number]);
    expect(gamma.blockedBy).toEqual([alpha.number]);

    expect(beta.body).toContain(bulletMarker("docs/plan.md", 2));
    expect(beta.body).toContain("Plan: docs/plan.md, bullet 2");
    expect(beta.body).toContain("*Change:* add `b.txt`.");
    expect(beta.body).toContain('Details: docs/plan.md section "2. Beta details"');

    expect(outcome.lines).toEqual([
      "b1 -> #2 (created)",
      "b2 -> #3 (created)",
      "b3 -> #4 (created)",
      "b4 -> - (done-skipped)",
      "IMPORT: epic #1 https://github.com/o/r/issues/1, 3 created, 0 existing, 5 links added",
    ]);
    const json = outcome.json as { linksAdded: number; writes: number; epic: { created: boolean } };
    expect(json.linksAdded).toBe(5);
    expect(json.epic.created).toBe(true);
    expect(json.writes).toBe(13);
  });

  test("a second run creates nothing, writes nothing and keeps the links", async () => {
    const h = harness();
    await h.run();
    const before = h.gh.issues.map((issue) => ({ ...issue, blockedBy: [...issue.blockedBy] }));

    const outcome = await h.run();

    expect(outcome.code).toBe(0);
    expect(h.gh.issues).toEqual(before);
    expect(outcome.lines).toEqual([
      "b1 -> #2 (existing)",
      "b2 -> #3 (existing)",
      "b3 -> #4 (existing)",
      "b4 -> - (done-skipped)",
      "IMPORT: epic #1 https://github.com/o/r/issues/1, 0 created, 3 existing, 0 links added",
    ]);
    const json = outcome.json as { writes: number; linksAdded: number; epic: { created: boolean } };
    expect(json.writes).toBe(0);
    expect(json.linksAdded).toBe(0);
    expect(json.epic.created).toBe(false);
  });

  test("a rate-limited create waits for retry-after and still makes one issue per bullet", async () => {
    const h = harness();
    h.gh.injections.push({
      on: /\/issues$/,
      at: 2,
      status: 403,
      headers: { "retry-after": "2" },
      body: '{"message":"You have exceeded a secondary rate limit."}',
    });

    const outcome = await h.run();

    expect(outcome.code).toBe(0);
    expect(h.gh.sleeps.some((ms) => ms >= 2000)).toBe(true);
    expect(titles(h.gh)).toEqual(["Plan: Plain plan", "1 — Alpha", "2 — Beta", "3 — Gamma"]);
    expect(h.gh.issues.filter((issue) => issue.body.includes(bulletMarker("docs/plan.md", 1)))).toHaveLength(1);
  });

  test("a 502 on a create re-lists and adopts the issue the server made", async () => {
    const h = harness();
    h.gh.injections.push({ on: /\/issues$/, at: 3, status: 502, body: '{"message":"Bad gateway"}', applied: true });

    const outcome = await h.run();

    expect(outcome.code).toBe(0);
    expect(h.gh.listCalls).toBeGreaterThanOrEqual(2);
    expect(titles(h.gh)).toEqual(["Plan: Plain plan", "1 — Alpha", "2 — Beta", "3 — Gamma"]);
    for (const n of [1, 2, 3]) {
      expect(h.gh.issues.filter((issue) => issue.body.includes(bulletMarker("docs/plan.md", n)))).toHaveLength(1);
    }
    const json = outcome.json as { bullets: Array<{ created: boolean }> };
    expect(json.bullets.filter((bullet) => bullet.created)).toHaveLength(3);
  });

  test("writes are paced by --pace-ms", async () => {
    const fast = harness();
    await fast.run(["--pace-ms", "1000"]);
    expect(fast.gh.writes.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < fast.gh.writes.length; i++) {
      expect((fast.gh.writes[i] ?? 0) - (fast.gh.writes[i - 1] ?? 0)).toBeGreaterThanOrEqual(1000);
    }

    const slow = harness();
    await slow.run(["--pace-ms", "3000"]);
    for (let i = 1; i < slow.gh.writes.length; i++) {
      expect((slow.gh.writes[i] ?? 0) - (slow.gh.writes[i - 1] ?? 0)).toBeGreaterThanOrEqual(3000);
    }
  });

  test("lint errors exit 4 before any write", async () => {
    const h = harness(LINELESS);

    const outcome = await h.run();

    expect(outcome.code).toBe(4);
    expect(outcome.lines[0] ?? "").toStartWith("LINT: error E3 bullet 1:");
    expect(h.gh.issues).toEqual([]);
    expect(h.gh.writes).toEqual([]);
  });

  test("--committed imports the committed plan, and a missing one is an E4", async () => {
    const h = harness();
    h.gh.committed = COMMITTED;

    const outcome = await h.run(["--committed"]);

    expect(outcome.code).toBe(0);
    expect(titles(h.gh)).toEqual(["Plan: Committed plan", "1 — From origin"]);
    expect(h.gh.issues[1]?.body).toContain(bulletMarker("docs/plan.md", 1));
    expect(h.gh.issues[1]?.body).toContain("the working tree file was ignored");

    const missing = harness();
    missing.gh.committedMissing = true;
    const failed = await missing.run(["--committed"]);

    expect(failed.code).toBe(4);
    expect(failed.lines[0] ?? "").toStartWith("LINT: error E4:");
    expect(missing.gh.writes).toEqual([]);
  });

  test("--committed refuses a plan that has not started and lacks the architecture section, where origin has the file", async () => {
    const h = harness();
    h.gh.committed = COMMITTED;
    h.gh.architecture = true;

    const outcome = await h.run(["--committed"]);

    expect(outcome.code).toBe(4);
    expect(outcome.lines[0] ?? "").toStartWith("LINT: error E5:");
    expect(h.gh.writes).toEqual([]);
  });

  test("an unconfirmed blocked-by link leaves the issue out of the queue until a rerun labels it", async () => {
    const h = harness();
    h.gh.injections.push({ on: /\/dependencies\/blocked_by$/, at: 1, status: 500, body: '{"message":"boom"}' });

    const first = await h.run();

    expect(first.code).toBe(1);
    expect(first.lines).toContain("LINK: unconfirmed b2 (#3) blocked by #2");
    expect(first.lines.at(-1) ?? "").toContain("1 link unconfirmed");
    const beta = h.gh.issues.find((issue) => issue.body.includes(bulletMarker("docs/plan.md", 2)));
    expect(beta?.labels).toEqual([]);
    expect(beta?.blockedBy).toEqual([]);
    expect(h.gh.issues[0]?.labels).toEqual(["factory", "factory:epic"]);

    h.gh.injections.length = 0;
    const second = await h.run();

    expect(second.code).toBe(0);
    expect(beta?.labels).toEqual(["factory"]);
    expect(beta?.blockedBy).toEqual([2]);
    expect(second.lines.at(-1) ?? "").toContain("0 created, 3 existing, 1 links added");
  });

  test("a 422 on a sub-issue write is only a link when the re-read shows that parent", async () => {
    const h = harness(ONE_BULLET);
    h.gh.seed({ title: "Plan: Tiny plan", body: planMarker("docs/plan.md") });
    const only = h.gh.seed({ title: "1 — Only", body: bulletMarker("docs/plan.md", 1), parent: 99 });
    h.gh.injections.push({ on: /\/sub_issues$/, at: 1, status: 422, body: '{"message":"Validation Failed"}' });

    const outcome = await h.run();

    expect(outcome.code).toBe(1);
    expect(outcome.lines).toContain("LINK: unconfirmed b1 (#2) sub-issue of #1");
    expect(only.parent).toBe(99);
    expect(only.labels).toEqual([]);
    expect(h.gh.issues[0]?.labels).toEqual([]);
  });
});
