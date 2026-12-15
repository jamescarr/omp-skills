import { afterAll, describe, expect, test } from "bun:test";
import { UsageError } from "./ctx.ts";
import { cleanupFakes, fakeCtx, fakeGitHub, NOW, REPO, seed, seedComment } from "./fake-github.ts";
import { EPIC, ITEM, parseSinkUrl, RISK_HIGH, type SinkDef, SinkWriteError } from "./sink.ts";
import { githubAdapter, listGhItems } from "./sink-github.ts";

afterAll(cleanupFakes);

const FACTORY_SINK: SinkDef = {
  name: "factory",
  source: "builtin",
  kind: "github",
  repo: "o/r",
  labels: [ITEM],
  states: [],
  work: "implement",
  land: "auto",
  trust: ["OWNER", "MEMBER", "COLLABORATOR"],
  trustLabel: ITEM,
  slots: 5,
  maxItems: 0,
  roles: ["inspector"],
  filedPerDay: 10,
};

function adapterWith(overrides: Partial<SinkDef> = {}, fake = fakeGitHub()) {
  const ctx = fakeCtx(fake);
  return { fake, ctx, adapter: githubAdapter(ctx, REPO, { ...FACTORY_SINK, ...overrides }) };
}

describe("listGhItems", () => {
  test("reads every page of queue issues, drops pull requests and is not capped at 30", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    for (let n = 130; n >= 1; n--) seed(fake, { number: n, labels: [ITEM] });
    seed(fake, { number: 500, labels: [ITEM], pullRequest: true });
    seed(fake, { number: 501, labels: [] });

    const items = await listGhItems(ctx, REPO, { labels: [ITEM] });
    expect(items).toHaveLength(130);
    expect(items.map((item) => item.number)).toEqual(Array.from({ length: 130 }, (_, i) => i + 1));
    expect(items.every((item) => item.repo === "o/r")).toBe(true);
    expect(fake.calls.at(-1)).toBe("gh api --paginate --slurp repos/o/r/issues?state=open&labels=factory&per_page=100");
  });

  test("state all asks for closed issues too", async () => {
    const fake = fakeGitHub();
    seed(fake, { number: 1, labels: [ITEM], state: "closed" });
    const items = await listGhItems(fakeCtx(fake), REPO, { labels: [ITEM], state: "all" });
    expect(items.map((item) => item.number)).toEqual([1]);
    expect(fake.calls.at(-1)).toBe("gh api --paginate --slurp repos/o/r/issues?state=all&labels=factory&per_page=100");
  });
});

describe("githubAdapter reads", () => {
  test("list reads open issues carrying every sink label and maps the tracker fields", async () => {
    const { fake, adapter } = adapterWith({ labels: ["bug", "p1"] });
    seed(fake, { number: 1, labels: ["bug", "p1"], title: "both", parent: 9, blockedBy: [2], subIssues: { total: 2, completed: 1 } });
    seed(fake, { number: 2, labels: ["bug"], title: "only bug" });
    seed(fake, { number: 3, labels: ["bug", "p1"], state: "closed" });

    const { items, notes } = await adapter.list();
    expect(notes).toEqual([]);
    expect(items.map((item) => item.ref)).toEqual(["o/r#1"]);
    expect(items[0]).toMatchObject({
      key: "1",
      title: "both",
      closed: false,
      trusted: true,
      openBlockers: 1,
      parent: "o/r#9",
      children: { total: 2, done: 1 },
      priority: 0,
    });
    expect(fake.calls.at(-1)).toBe("gh api --paginate --slurp repos/o/r/issues?state=open&labels=bug,p1&sort=created&direction=asc&per_page=100");
  });

  test("a blocker that is closed no longer blocks", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 2, labels: [], state: "closed" });
    seed(fake, { number: 1, labels: [ITEM], blockedBy: [2] });
    expect((await adapter.get("o/r#1")).openBlockers).toBe(0);
  });

  test("trust: author association, or the trust label whoever wrote it", async () => {
    const { fake, adapter } = adapterWith({ trustLabel: "ok-to-factory" });
    seed(fake, { number: 1, assoc: "OWNER" });
    seed(fake, { number: 2, assoc: "NONE" });
    seed(fake, { number: 3, assoc: "NONE", labels: ["ok-to-factory"] });
    expect((await adapter.get("o/r#1")).trusted).toBe(true);
    expect((await adapter.get("o/r#2")).trusted).toBe(false);
    expect((await adapter.get("o/r#3")).trusted).toBe(true);
  });

  test("assigned to someone other than the authenticated user is flagged; assigned to them is not", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 1, assignees: ["somebody"] });
    seed(fake, { number: 2, assignees: ["me"] });
    seed(fake, { number: 3 });
    expect((await adapter.get("o/r#1")).assignedToOther).toBe(true);
    expect((await adapter.get("o/r#2")).assignedToOther).toBe(false);
    expect((await adapter.get("o/r#3")).assignedToOther).toBe(false);
    // The login is read once, and only when someone is assigned.
    expect(fake.calls.filter((call) => call === "gh api user --jq .login")).toHaveLength(1);
  });

  test("comments are oldest first and trusted by author association", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 1 });
    seedComment(fake, { issue: 1, body: "first", assoc: "OWNER" });
    seedComment(fake, { issue: 1, body: "second", assoc: "NONE", login: "rando" });
    const comments = await adapter.comments("o/r#1");
    expect(comments.map((c) => [c.body, c.author, c.trusted])).toEqual([
      ["first", "owner", true],
      ["second", "rando", false],
    ]);
  });

  test("a query sink searches, reads each hit again and notes what it did not read", async () => {
    const def = parseSinkUrl("https://github.com/o/r/issues?q=is%3Aopen+label%3Abug+-label%3Awontfix");
    const { fake, adapter } = adapterWith({ ...def, name: "q", source: "committed" });
    for (let n = 1; n <= 32; n++) seed(fake, { number: n, labels: ["bug"], parent: n === 1 ? 9 : undefined });
    seed(fake, { number: 40, labels: ["bug", "wontfix"] });

    const { items, notes } = await adapter.list();
    expect(items).toHaveLength(30);
    expect(notes).toEqual(["2 more matches not read"]);
    // The search result has no parent link; the re-read supplies it.
    expect(items.find((item) => item.ref === "o/r#1")?.parent).toBe("o/r#9");
    const search = fake.calls.find((call) => call.includes("search/issues"));
    expect(search).toContain('q=repo:o/r is:issue is:open label:bug -label:wontfix');
  });

  test("a sink on another repository reads that repository and keys its items by name", async () => {
    const { adapter } = adapterWith({ repo: "acme/Web.App" });
    expect(adapter.keyOf("acme/Web.App#12")).toBe("web-app-12");
    expect(adapter.keyOf("o/r#12")).toBe("12");
    expect(adapter.closes("acme/Web.App#12")).toBe("Fixes acme/Web.App#12");
    expect(adapter.closes("o/r#12")).toBe("Fixes #12");
  });

  test("parseRef accepts owner/name#n, an issue URL, #n and n, and refuses another repository", () => {
    const { adapter } = adapterWith();
    expect(adapter.parseRef("o/r#12")).toBe("o/r#12");
    expect(adapter.parseRef("https://github.com/o/r/issues/12")).toBe("o/r#12");
    expect(adapter.parseRef("#12")).toBe("o/r#12");
    expect(adapter.parseRef("12")).toBe("o/r#12");
    for (const ref of ["", "o/r", "o/r#", "12a", "o/r#x", "#", "x/y#3"]) {
      expect(() => adapter.parseRef(ref)).toThrow(UsageError);
    }
  });
});

describe("githubAdapter writes", () => {
  test("setLabels creates a missing factory label once, adds only what is absent and removes only what is present", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 1, labels: [ITEM, "factory:claimed"] });

    await adapter.setLabels("o/r#1", ["factory:review", ITEM], ["factory:claimed", "factory:blocked"]);
    expect(fake.issues.get(1)?.labels).toEqual([ITEM, "factory:review"]);
    expect(fake.labelAdds).toEqual([{ issue: 1, label: "factory:review" }]);
    expect(fake.labelCreates).toEqual(["factory:review"]);
    // The second time the cache knows the label exists in o/r.
    seed(fake, { number: 2, labels: [] });
    await adapter.setLabels("o/r#2", ["factory:review"], []);
    expect(fake.labelCreates).toEqual(["factory:review"]);
  });

  test("a label already gone by the time the DELETE arrives is not an error", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 1, labels: ["factory:claimed"] });
    fake.deleteReturns404 = true;
    await adapter.setLabels("o/r#1", [], ["factory:claimed"]);
    expect(fake.issues.get(1)?.labels).toEqual([]);
  });

  test("a refused label write is a definite SinkWriteError; an ambiguous one is not", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 1 });
    fake.failLabels = 403;
    fake.labelFailApplies = false;
    const refused = await adapter.setLabels("o/r#1", ["factory:review"], []).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SinkWriteError);
    expect((refused as SinkWriteError).definite).toBe(true);
    expect((refused as SinkWriteError).message).toContain("label o/r#1");

    fake.failLabels = 502;
    fake.labelFailApplies = true;
    const ambiguous = await adapter.setLabels("o/r#1", ["factory:review"], []).catch((e: unknown) => e);
    expect((ambiguous as SinkWriteError).definite).toBe(false);
    expect(fake.issues.get(1)?.labels).toContain("factory:review");
  });

  test("close sets state closed with reason completed", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 1 });
    await adapter.close("o/r#1");
    expect(fake.issues.get(1)?.state).toBe("closed");
    expect(fake.calls.at(-1)).toBe("gh api --include -X PATCH repos/o/r/issues/1 -f state=closed -f state_reason=completed");
  });

  test("create makes the issue unplaced, links parent and blocker, then adds the sink labels last", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 5, labels: [EPIC], title: "the plan" });
    seed(fake, { number: 3, title: "prerequisite" });

    const made = await adapter.create({ title: "Add a", body: "Done when: a exists.", epic: false, parent: "o/r#5", after: ["o/r#3"], riskHigh: true });
    const number = fake.created[0] ?? 0;
    const created = fake.issues.get(number);
    expect(made).toEqual({ ref: `o/r#${number}`, url: `https://github.com/o/r/issues/${number}` });
    expect(created?.labels).toEqual([ITEM, RISK_HIGH]);
    expect(created?.parent).toBe(5);
    expect(created?.blockedBy).toEqual([3]);

    // The create carries no label, so a failed link can never leave an item a dispatcher could pick up without its blockers.
    const createCall = fake.calls.find((call) => call.startsWith("gh api --include -X POST repos/o/r/issues "));
    expect(createCall).not.toContain("labels[]=");
    expect(fake.calls).toContain(`gh api --include -X POST repos/o/r/issues/5/sub_issues -F sub_issue_id=${created?.id}`);
    expect(fake.calls).toContain(`gh api --include -X POST repos/o/r/issues/${number}/dependencies/blocked_by -F issue_id=103`);
    const lastWrite = fake.calls.filter((call) => call.includes("-X ")).at(-1);
    expect(lastWrite?.startsWith(`gh api --include -X POST repos/o/r/issues/${number}/labels`)).toBe(true);
  });

  test("a blocked-by write that keeps failing leaves the issue created but unlabelled", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 3, title: "prerequisite" });
    fake.failBlockedBy = 500;

    const err = await adapter
      .create({ title: "X", body: "Done when: yes.", epic: false, after: ["o/r#3"], riskHigh: false })
      .catch((e: unknown) => e);
    const number = fake.created[0] ?? 0;
    expect((err as Error).message).toStartWith(`ADD: unqueued https://github.com/o/r/issues/${number} (could not confirm blocked by #3`);
    expect(fake.issues.get(number)?.labels).toEqual([]);
  });

  test("a 422 link counts when a re-read confirms it", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 3, title: "prerequisite" });
    seed(fake, { number: 5, labels: [EPIC] });
    fake.failBlockedBy = 422;
    fake.failSubIssue = 422;

    await adapter.create({ title: "X", body: "Done when: yes.", epic: false, parent: "o/r#5", after: ["o/r#3"], riskHigh: false });
    const number = fake.created[0] ?? 0;
    expect(fake.calls).toContain(`gh api --include -X GET repos/o/r/issues/${number}`);
    expect(fake.calls).toContain(`gh api --paginate --slurp repos/o/r/issues/${number}/dependencies/blocked_by?per_page=100`);
    expect(fake.issues.get(number)?.labels).toEqual([ITEM]);
  });

  test("a sink with a milestone sets it after the labels", async () => {
    const { fake, adapter } = adapterWith({ labels: [], milestone: 4 });
    await adapter.create({ title: "X", body: "Done when: yes.", epic: false, after: [], riskHigh: false });
    expect(fake.calls.at(-1)).toBe(`gh api --include -X PATCH repos/o/r/issues/${fake.created[0]} -F milestone=4`);
  });

  test("comment posts as the authenticated user", async () => {
    const { fake, adapter } = adapterWith();
    seed(fake, { number: 1 });
    await adapter.comment("o/r#1", "factory: merged x");
    expect(fake.comments).toEqual([{ id: 1, issue: 1, body: "factory: merged x", login: "me", assoc: "OWNER", at: NOW }]);
  });
});
