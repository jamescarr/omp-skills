import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import { linearAdapter } from "./sink-linear.ts";
import { type SinkDef, SinkWriteError } from "./sink.ts";

type Handler = (variables: Record<string, unknown>) => unknown;

interface Recorded {
  operation: string;
  variables: Record<string, unknown>;
}

function def(overrides: Partial<SinkDef> = {}): SinkDef {
  return {
    name: "launch",
    source: "committed",
    kind: "linear",
    labels: [],
    states: ["backlog", "unstarted"],
    work: "implement",
    land: "auto",
    trust: ["OWNER", "MEMBER", "COLLABORATOR"],
    slots: 5,
    maxItems: 0,
    roles: ["inspector"],
    filedPerDay: 10,
    ...overrides,
  };
}

function issue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "uuid-1",
    identifier: "SAN-1",
    url: "https://linear.app/acme/issue/SAN-1/title",
    title: "Title",
    description: "body",
    priority: 2,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
    state: { id: "st-backlog", name: "Backlog", type: "backlog" },
    team: { id: "team-1", key: "ENG" },
    creator: { id: "u-2", name: "Ada", guest: false, app: false },
    assignee: null,
    parent: null,
    labels: { nodes: [] },
    inverseRelations: { nodes: [] },
    ...overrides,
  };
}

const TEAM_STATES = {
  nodes: [
    { id: "st-started-2", name: "Doing", type: "started", position: 2 },
    { id: "st-started-1", name: "Working", type: "started", position: 1 },
    { id: "st-done-1", name: "Done", type: "completed", position: 5 },
    { id: "st-cancel", name: "Cancelled", type: "canceled", position: 6 },
    { id: "st-backlog", name: "Backlog", type: "backlog", position: 0 },
  ],
};

/** A fake Ctx whose fetch answers by operation name and records every call's variables. */
function fakeCtx(handlers: Record<string, Handler>, env: Record<string, string | undefined> = { LINEAR_API_KEY: "lin_test" }) {
  const calls: Recorded[] = [];
  const sleeps: number[] = [];
  const home = mkdtempSync(join(tmpdir(), "sink-linear-"));
  const ctx = {
    exec: () => {
      throw new Error("exec not expected");
    },
    env,
    paths: pathsFor(home),
    now: () => Date.parse("2026-12-15T12:00:00Z"),
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    progress: () => {},
    cwd: home,
    fetch: async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      const operation = /(?:query|mutation) (\w+)/.exec(body.query)?.[1] ?? "?";
      calls.push({ operation, variables: body.variables });
      const handler = handlers[operation];
      if (handler === undefined) throw new Error(`no handler for ${operation}`);
      return new Response(JSON.stringify({ data: handler(body.variables) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  } as unknown as Ctx;
  return { ctx, calls, sleeps };
}

const VIEWER = { SinkViewer: () => ({ viewer: { id: "u-me" } }) };
const PROJECT = {
  SinkProject: () => ({ project: { id: "proj-uuid", teams: { nodes: [{ id: "team-1", key: "ENG" }] } } }),
};

describe("linear list", () => {
  test("builds the filter from team, project, labels and the default states", async () => {
    const { ctx, calls } = fakeCtx({
      ...VIEWER,
      ...PROJECT,
      SinkIssues: () => ({ issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } }),
    });
    const adapter = linearAdapter(
      ctx,
      { root: "/r", nameWithOwner: "o/r" },
      def({ team: "ENG", project: "https://linear.app/acme/project/launch-proj-uuid", labels: ["factory"] }),
    );
    await adapter.list();
    const filter = calls.find((c) => c.operation === "SinkIssues")?.variables.filter;
    expect(filter).toEqual({
      and: [
        { team: { key: { eq: "ENG" } } },
        { project: { id: { eq: "proj-uuid" } } },
        { labels: { name: { in: ["factory"] } } },
        { state: { type: { in: ["backlog", "unstarted", "started"] } } },
      ],
    });
  });

  test("an issue blocked by an open issue has blockers; one blocked by a completed issue does not", async () => {
    const open = { type: "blocks", issue: { identifier: "SAN-9", state: { type: "started" } } };
    const done = { type: "blocks", issue: { identifier: "SAN-8", state: { type: "completed" } } };
    const { ctx } = fakeCtx({
      ...VIEWER,
      ...PROJECT,
      SinkIssues: () => ({
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            issue({ identifier: "SAN-1", inverseRelations: { nodes: [open] } }),
            issue({ identifier: "SAN-2", inverseRelations: { nodes: [done] } }),
          ],
        },
      }),
    });
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ project: "proj-uuid" }));
    const { items } = await adapter.list();
    expect(items.map((i) => [i.ref, i.openBlockers])).toEqual([
      ["SAN-1", 1],
      ["SAN-2", 0],
    ]);
  });

  test("a started issue with no factory label is assigned to someone else", async () => {
    const { ctx } = fakeCtx({
      ...VIEWER,
      ...PROJECT,
      SinkIssues: () => ({
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [issue({ state: { id: "st-s", name: "Working", type: "started" } })],
        },
      }),
    });
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ project: "proj-uuid" }));
    const { items } = await adapter.list();
    expect(items[0]?.assignedToOther).toBe(true);
  });

  test.each([
    ["no creator", null],
    ["a guest creator", { id: "u-9", name: "Guest", guest: true, app: false }],
    ["an app creator", { id: "u-8", name: "Bot", guest: false, app: true }],
  ])("an issue from %s is untrusted unless the trust label is present", async (_name, creator) => {
    const node = issue({ creator, labels: { nodes: [{ id: "l1", name: "ok" }] } });
    const { ctx } = fakeCtx({
      ...VIEWER,
      ...PROJECT,
      SinkIssues: () => ({ issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] } }),
    });
    const plain = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ project: "proj-uuid" }));
    expect((await plain.list()).items[0]?.trusted).toBe(false);
    const trusted = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ project: "proj-uuid", trustLabel: "ok" }));
    expect((await trusted.list()).items[0]?.trusted).toBe(true);
  });

  test("a guest's or an app's comment is not trusted", async () => {
    const { ctx } = fakeCtx({
      SinkComments: () => ({
        issue: {
          comments: {
            nodes: [
              { id: "c1", body: "member", createdAt: "2026-12-01T00:00:00Z", user: { id: "u-2", name: "Ada", guest: false, app: false } },
              { id: "c2", body: "guest", createdAt: "2026-12-01T00:01:00Z", user: { id: "u-9", name: "Guest", guest: true, app: false } },
              { id: "c3", body: "app", createdAt: "2026-12-01T00:02:00Z", user: { id: "u-8", name: "Bot", guest: false, app: true } },
              { id: "c4", body: "nobody", createdAt: "2026-12-01T00:03:00Z", user: null },
            ],
          },
        },
      }),
    });
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ project: "proj-uuid" }));
    expect((await adapter.comments("SAN-1")).map((comment) => [comment.body, comment.trusted])).toEqual([
      ["member", true],
      ["guest", false],
      ["app", false],
      ["nobody", false],
    ]);
  });
});

describe("linear writes", () => {
  test("claim moves the issue to the first started state and stores the previous state", async () => {
    const { ctx, calls } = fakeCtx({
      SinkIssue: () => ({ issue: issue({ children: { nodes: [] } }) }),
      SinkTeam: () => ({ teams: { nodes: [{ id: "team-1", key: "ENG", states: TEAM_STATES }] } }),
      SinkUpdate: () => ({ issueUpdate: { success: true } }),
    });
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ team: "ENG" }));
    const prev = await adapter.start("SAN-1");
    expect(prev).toBe("st-backlog");
    expect(calls.find((c) => c.operation === "SinkUpdate")?.variables).toEqual({
      id: "uuid-1",
      input: { stateId: "st-started-1" },
    });
  });

  test("release restores the stored state", async () => {
    const { ctx, calls } = fakeCtx({
      SinkIssue: () => ({ issue: issue() }),
      SinkUpdate: () => ({ issueUpdate: { success: true } }),
    });
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ team: "ENG" }));
    await adapter.restore("SAN-1", "st-backlog");
    expect(calls.find((c) => c.operation === "SinkUpdate")?.variables).toEqual({
      id: "uuid-1",
      input: { stateId: "st-backlog" },
    });
  });

  test("a merged item moves to the first completed state and links the PR", async () => {
    const { ctx, calls } = fakeCtx({
      SinkIssue: () => ({ issue: issue({ state: { id: "st-s", name: "Working", type: "started" } }) }),
      SinkTeam: () => ({ teams: { nodes: [{ id: "team-1", key: "ENG", states: TEAM_STATES }] } }),
      SinkUpdate: () => ({ issueUpdate: { success: true } }),
      SinkAttach: () => ({ attachmentLinkURL: { success: true } }),
    });
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ team: "ENG" }));
    await adapter.close("SAN-1");
    await adapter.linkPr("SAN-1", "https://github.com/o/r/pull/7", "PR 7");
    expect(calls.find((c) => c.operation === "SinkUpdate")?.variables).toEqual({
      id: "uuid-1",
      input: { stateId: "st-done-1" },
    });
    expect(calls.find((c) => c.operation === "SinkAttach")?.variables).toEqual({
      issueId: "uuid-1",
      url: "https://github.com/o/r/pull/7",
      title: "PR 7",
    });
  });

  test("setLabels adds a label found on the team and removes one the issue carries", async () => {
    const { ctx, calls } = fakeCtx({
      SinkIssue: () => ({ issue: issue({ labels: { nodes: [{ id: "l-review", name: "factory:review" }] } }) }),
      SinkLabel: () => ({
        issueLabels: { nodes: [{ id: "l-claimed", name: "factory:claimed", team: { id: "team-1" } }] },
      }),
      SinkLabelAdd: () => ({ issueAddLabel: { success: true } }),
      SinkLabelRemove: () => ({ issueRemoveLabel: { success: true } }),
    });
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ team: "ENG" }));
    await adapter.setLabels("SAN-1", ["factory:claimed"], ["factory:review"]);
    expect(calls.find((c) => c.operation === "SinkLabelAdd")?.variables).toEqual({ id: "uuid-1", labelId: "l-claimed" });
    expect(calls.find((c) => c.operation === "SinkLabelRemove")?.variables).toEqual({ id: "uuid-1", labelId: "l-review" });
  });

  test("create files the issue, links blockers, then sets labels and project last", async () => {
    const { ctx, calls } = fakeCtx({
      ...PROJECT,
      SinkTeam: () => ({ teams: { nodes: [{ id: "team-1", key: "ENG", states: TEAM_STATES }] } }),
      SinkIssue: (v) => ({ issue: issue({ id: `uuid-${v.id}`, identifier: String(v.id) }) }),
      SinkLabel: () => ({ issueLabels: { nodes: [{ id: "l-f", name: "factory", team: null }] } }),
      SinkCreate: () => ({ issueCreate: { success: true, issue: { id: "new-uuid", identifier: "ENG-9", url: "https://x/ENG-9" } } }),
      SinkRelate: () => ({ issueRelationCreate: { success: true } }),
      SinkUpdate: () => ({ issueUpdate: { success: true } }),
    });
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ project: "proj-uuid", labels: ["factory"] }));
    const made = await adapter.create({ title: "t", body: "b", epic: false, after: ["SAN-3"], riskHigh: false });
    expect(made).toEqual({ ref: "ENG-9", url: "https://x/ENG-9" });
    expect(calls.find((c) => c.operation === "SinkRelate")?.variables).toEqual({
      input: { issueId: "uuid-SAN-3", relatedIssueId: "new-uuid", type: "blocks" },
    });
    const names = calls.map((c) => c.operation);
    expect(names.indexOf("SinkUpdate")).toBeGreaterThan(names.indexOf("SinkRelate"));
    expect(calls.find((c) => c.operation === "SinkUpdate")?.variables).toEqual({
      id: "new-uuid",
      input: { labelIds: ["l-f"], projectId: "proj-uuid" },
    });
  });

  test("parseRef accepts an identifier or an issue URL, and rejects anything else", () => {
    const { ctx } = fakeCtx({});
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def());
    expect(adapter.parseRef("san-123")).toBe("SAN-123");
    expect(adapter.parseRef("https://linear.app/acme/issue/SAN-123/some-title")).toBe("SAN-123");
    expect(() => adapter.parseRef("#12")).toThrow();
    expect(adapter.closes("san-123")).toBe("Fixes SAN-123");
    expect(adapter.keyOf("SAN-123")).toBe("san-123");
  });
});

describe("linear transport", () => {
  test("a RATELIMITED answer waits Retry-After seconds and retries once", async () => {
    let attempt = 0;
    const { ctx, sleeps } = fakeCtx({});
    ctx.fetch = async () => {
      attempt++;
      if (attempt === 1) {
        return new Response(JSON.stringify({ errors: [{ message: "slow", extensions: { code: "RATELIMITED" } }] }), {
          status: 400,
          headers: { "Retry-After": "2" },
        });
      }
      return new Response(JSON.stringify({ data: { issue: issue() } }), { status: 200 });
    };
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ team: "ENG" }));
    expect((await adapter.get("SAN-1")).ref).toBe("SAN-1");
    expect(sleeps).toEqual([2000]);
    expect(attempt).toBe(2);
  });

  test("a 200 answer carrying errors fails", async () => {
    const { ctx } = fakeCtx({});
    ctx.fetch = async () =>
      new Response(JSON.stringify({ errors: [{ message: "Entity not found" }] }), { status: 200 });
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ team: "ENG" }));
    const err = await adapter.get("SAN-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SinkWriteError);
    expect((err as Error).message).toContain("Entity not found");
  });

  test("a missing key fails before any request", async () => {
    const { ctx, calls } = fakeCtx({}, {});
    const adapter = linearAdapter(ctx, { root: "/r", nameWithOwner: "o/r" }, def({ team: "ENG" }));
    const err = await adapter.get("SAN-1").catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      "linear: no API key (set LINEAR_API_KEY or write ~/.config/factory/linear-api-key)",
    );
    expect(calls).toEqual([]);
  });
});
