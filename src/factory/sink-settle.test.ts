import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx, Outcome } from "./ctx.ts";
import { cleanupFakes, type FakeGitHub, fakeCtx, fakeGitHub, NOW, seed, seedPr } from "./fake-github.ts";
import { sinkCommand } from "./sink-cli.ts";
import {
  appendLedger,
  BLOCKED,
  CLAIMED,
  EPIC,
  ITEM,
  NEEDS_OWNER,
  readClaims,
  readLedger,
  readResult,
  REVIEW,
  TRIAGED,
  writeClaims,
} from "./sink.ts";

afterAll(cleanupFakes);

function setup(sinksYml?: string): { fake: FakeGitHub; ctx: Ctx } {
  const fake = fakeGitHub();
  fake.sinksYml = sinksYml;
  return { fake, ctx: fakeCtx(fake) };
}

function cli(ctx: Ctx, ...args: string[]): Promise<Outcome> {
  return sinkCommand(args, ctx);
}

function file(fake: FakeGitHub, name: string, text: string): string {
  const path = join(fake.home, name);
  writeFileSync(path, text);
  return path;
}

interface Claimed {
  fake: FakeGitHub;
  ctx: Ctx;
}

/** An item the factory sink holds: claimed, ready for a worker's report. */
async function claim(labels: string[] = [ITEM], sinksYml?: string, sink = "factory"): Promise<Claimed> {
  const { fake, ctx } = setup(sinksYml);
  seed(fake, { number: 1, labels, title: "Sign up page" });
  const out = await cli(ctx, "claim", sink, "1");
  expect(out.code).toBe(0);
  return { fake, ctx };
}

async function report(c: Claimed, flags: string[], summary = "Users can sign up.\nProof: ok", sink = "factory"): Promise<void> {
  const out = await cli(c.ctx, "report", sink, "1", ...flags, "--summary-file", file(c.fake, "summary.md", summary));
  expect(out.lines[0]).toStartWith("REPORT: recorded");
}

function bodies(fake: FakeGitHub, issue = 1): string[] {
  return fake.comments.filter((comment) => comment.issue === issue).map((comment) => comment.body);
}

describe("settle: merged", () => {
  test("closes the item with the PR link, clears every parked label and forgets the claim", async () => {
    const c = await claim();
    await report(c, ["--outcome", "merged", "--pr", "7", "--sha", "abc", "--main", "green"]);

    const out = await cli(c.ctx, "settle", "factory", "1");
    expect(out.code).toBe(0);
    expect(out.lines).toEqual(["SETTLE: merged o/r#1 https://github.com/o/r/pull/7"]);
    expect(bodies(c.fake)).toEqual(["factory: merged https://github.com/o/r/pull/7\n\nUsers can sign up.\nProof: ok"]);
    expect(c.fake.issues.get(1)?.labels).toEqual([ITEM]);
    expect(c.fake.issues.get(1)?.state).toBe("closed");
    expect(readClaims(c.ctx)).toEqual({});
    expect(readResult(c.ctx, "repo-i-1")).toBeUndefined();
    expect(readLedger(c.ctx).at(-1)).toMatchObject({ event: "settled", outcome: "merged", mode: "work", pr: 7, sink: "factory", ref: "o/r#1" });
  });

  test("the default-branch verdict rides on the line", async () => {
    for (const [flags, suffix] of [
      [["--main", "pending"], " main-pending"],
      [["--main", "no-fuel"], " no-fuel"],
      [["--main", "red", "--main-run", "https://ci/run/9"], " main-red https://ci/run/9"],
    ] as const) {
      const c = await claim();
      await report(c, ["--outcome", "merged", "--pr", "7", "--sha", "abc", ...flags]);
      expect((await cli(c.ctx, "settle", "factory", "1")).lines).toEqual([`SETTLE: merged o/r#1 https://github.com/o/r/pull/7${suffix}`]);
    }
  });

  test("a rerun after a crash between the comment and the labels posts no second comment", async () => {
    const c = await claim();
    await report(c, ["--outcome", "review", "--pr", "7"]);
    c.fake.failLabels = 500;
    c.fake.labelFailApplies = false;

    await expect(cli(c.ctx, "settle", "factory", "1")).rejects.toThrow("label o/r#1");
    expect(bodies(c.fake)).toHaveLength(1);
    expect(readResult(c.ctx, "repo-i-1")?.steps).toMatchObject({ comment: true });

    c.fake.failLabels = undefined;
    const out = await cli(c.ctx, "settle", "factory", "1");
    expect(out.code).toBe(0);
    expect(bodies(c.fake)).toHaveLength(1);
    expect(c.fake.issues.get(1)?.labels).toEqual([ITEM, REVIEW]);
  });
});

describe("settle: the other outcomes", () => {
  test("review: waits for the owner with the PR linked in a comment, item stays open", async () => {
    const c = await claim();
    await report(c, ["--outcome", "review", "--pr", "7"], "Needs a human look: it changes billing.");
    const out = await cli(c.ctx, "settle", "factory", "1");
    expect(out.lines).toEqual(["SETTLE: review o/r#1 https://github.com/o/r/pull/7"]);
    expect(bodies(c.fake)[0]).toStartWith("factory: PR ready for review https://github.com/o/r/pull/7\n\nNeeds a human look");
    expect(c.fake.issues.get(1)?.labels).toEqual([ITEM, REVIEW]);
    expect(c.fake.issues.get(1)?.state).toBe("open");
  });

  test("review in revise mode also comments on the PR", async () => {
    const { fake, ctx } = setup();
    seed(fake, { number: 1, labels: [ITEM, REVIEW] });
    seedPr(fake, { number: 7, branch: "item/1", commits: ["2026-11-19T10:00:00Z"], comments: [{ login: "owner", assoc: "OWNER", body: "rename", at: "2026-11-19T11:00:00Z" }] });
    appendLedger(ctx, { repo: "o/r", sink: "factory", ref: "o/r#1", event: "settled", outcome: "review", mode: "work", pr: 7 });
    expect((await cli(ctx, "claim", "factory", "1")).lines).toEqual(["CLAIM: ok o/r#1 mode=revise"]);
    await report({ fake, ctx }, ["--outcome", "review", "--pr", "7"], "Renamed it.");

    await cli(ctx, "settle", "factory", "1");
    expect(fake.prs.get(7)?.posted).toEqual(["factory: addressed review feedback\n\nRenamed it."]);
    expect(fake.issues.get(1)?.labels).toEqual([ITEM, REVIEW]);
    expect(readLedger(ctx).at(-1)).toMatchObject({ outcome: "review", mode: "revise" });
  });

  test("done: resolved without a code change, closed", async () => {
    const c = await claim();
    await report(c, ["--outcome", "done"], "Already true on main: src/a.ts:10.");
    const out = await cli(c.ctx, "settle", "factory", "1");
    expect(out.lines).toEqual(["SETTLE: done o/r#1"]);
    expect(bodies(c.fake)).toEqual(["factory: resolved without a code change\n\nAlready true on main: src/a.ts:10."]);
    expect(c.fake.issues.get(1)).toMatchObject({ state: "closed", labels: [ITEM] });
  });

  test("findings: posted, labelled triaged and left open", async () => {
    const yml = "sinks:\n  findings:\n    kind: github\n    labels: [factory]\n    work: findings\n    trust_label: factory\n";
    const c = await claim([ITEM], yml, "findings");
    await report(c, ["--outcome", "findings"], "Cause: src/a.ts:10. Fix: guard it. Size: small.", "findings");
    const out = await cli(c.ctx, "settle", "findings", "1");
    expect(out.lines).toEqual(["SETTLE: findings o/r#1"]);
    expect(bodies(c.fake)).toEqual(["factory: findings\n\nCause: src/a.ts:10. Fix: guard it. Size: small."]);
    expect(c.fake.issues.get(1)).toMatchObject({ state: "open", labels: [ITEM, TRIAGED] });
  });

  test("needs-owner: asks the question, tells the owner and parks the item", async () => {
    const c = await claim();
    const summary = file(c.fake, "s.md", "Two designs fit.");
    const question = file(c.fake, "q.md", "Store sessions in cookies or JWTs?");
    const out0 = await cli(c.ctx, "report", "factory", "1", "--outcome", "needs-owner", "--summary-file", summary, "--question-file", question, "--options", "cookies,JWTs");
    expect(out0.code).toBe(0);

    const out = await cli(c.ctx, "settle", "factory", "1");
    expect(out.lines).toEqual(["SETTLE: needs-owner o/r#1"]);
    expect(bodies(c.fake)[0]).toBe(
      "factory: needs the owner\n\nStore sessions in cookies or JWTs?\n\nOptions: cookies / JWTs\n\nContext:\nTwo designs fit.\n\nAnswer in a comment; the factory picks this item up on its next pass.",
    );
    expect(c.fake.issues.get(1)?.labels).toEqual([ITEM, NEEDS_OWNER]);
    const log = readFileSync(join(c.ctx.paths.state, "notify.log"), "utf8").trim().split("\n");
    expect(JSON.parse(log.at(-1) ?? "{}")).toMatchObject({ level: "warn", title: "needs you: o/r#1 Sign up page" });
  });

  test("blocked: records the reason and how to retry", async () => {
    const c = await claim();
    await report(c, ["--outcome", "blocked"], "Checks never appeared; tried twice.");
    const out = await cli(c.ctx, "settle", "factory", "1");
    expect(out.lines).toEqual(["SETTLE: blocked o/r#1"]);
    expect(bodies(c.fake)[0]).toBe("factory: blocked\n\nChecks never appeared; tried twice.\n\nTo retry: remove the factory:blocked label.");
    expect(c.fake.issues.get(1)?.labels).toEqual([ITEM, BLOCKED]);
  });

  test("paused: no comment, claim removed, back in the queue", async () => {
    const c = await claim();
    const out0 = await cli(c.ctx, "report", "factory", "1", "--outcome", "paused");
    expect(out0.code).toBe(0);
    const out = await cli(c.ctx, "settle", "factory", "1");
    expect(out.lines).toEqual(["SETTLE: paused o/r#1"]);
    expect(bodies(c.fake)).toEqual([]);
    expect(c.fake.issues.get(1)?.labels).toEqual([ITEM]);
  });

  test("a worker that left nothing: no result is exit 53, --failed-file settles it as blocked", async () => {
    const c = await claim();
    const none = await cli(c.ctx, "settle", "factory", "1");
    expect(none.code).toBe(53);
    expect(none.lines).toEqual(["SETTLE: no-result o/r#1"]);
    expect(c.fake.issues.get(1)?.labels).toEqual([ITEM, CLAIMED]);

    const failed = await cli(c.ctx, "settle", "factory", "1", "--failed-file", file(c.fake, "failed.txt", "rate limited 429\nmore text"));
    expect(failed.lines).toEqual(["SETTLE: blocked o/r#1"]);
    expect(bodies(c.fake)[0]).toStartWith("factory: blocked\n\nworker failed: rate limited 429");
    expect(c.fake.issues.get(1)?.labels).toEqual([ITEM, BLOCKED]);
  });
});

describe("settle: concurrent loops", () => {
  test("a failure report after recover already settled the item changes nothing", async () => {
    const c = await claim();
    await report(c, ["--outcome", "merged", "--pr", "7", "--sha", "abc", "--main", "green"]);
    await cli(c.ctx, "recover", "factory");
    expect(c.fake.issues.get(1)?.state).toBe("closed");
    const comments = bodies(c.fake).length;

    const none = await cli(c.ctx, "settle", "factory", "1");
    expect(none.code).toBe(53);
    const late = await cli(c.ctx, "settle", "factory", "1", "--failed-file", file(c.fake, "failed.txt", "worker output"));
    expect(late.code).toBe(0);
    expect(late.lines).toEqual(["SETTLE: none o/r#1"]);
    expect(bodies(c.fake)).toHaveLength(comments);
    expect(c.fake.issues.get(1)).toMatchObject({ state: "closed", labels: [ITEM] });
  });
});

describe("settle: follow-ups and splits", () => {
  const FOLLOW_UPS = [
    { title: "Schema", body: "Change: tables.\nDone when: the migration runs." },
    { title: "API", body: "Change: endpoints.\nDone when: the API answers.", after: [1] },
    { title: "UI", body: "Change: form.\nDone when: the form posts.", after: [1, 2] },
  ];

  test("split files each piece under the item, in order, and turns the item into an epic", async () => {
    const c = await claim();
    const fu = file(c.fake, "fu.json", JSON.stringify(FOLLOW_UPS));
    const out0 = await cli(c.ctx, "report", "factory", "1", "--outcome", "split", "--summary-file", file(c.fake, "s.md", "Too big: three layers."), "--follow-ups-file", fu);
    expect(out0.code).toBe(0);

    const out = await cli(c.ctx, "settle", "factory", "1");
    expect(out.lines).toEqual(["SETTLE: split o/r#1"]);
    expect(c.fake.created).toHaveLength(3);
    const [a, b, d] = c.fake.created.map((n) => c.fake.issues.get(n));
    expect(a?.parent).toBe(1);
    expect(b?.parent).toBe(1);
    expect(b?.blockedBy).toEqual([a?.number ?? 0]);
    expect(d?.blockedBy).toEqual([a?.number ?? 0, b?.number ?? 0]);
    expect(a?.labels).toEqual([ITEM]);
    expect(a?.body).toContain("_Filed by the factory (repo-i-1)._");
    expect(bodies(c.fake)[0]).toStartWith("factory: split into 3 items\n\nToo big: three layers.\n\nFiled: ");
    expect(c.fake.issues.get(1)?.labels).toEqual([ITEM, EPIC]);
    expect(readLedger(c.ctx).filter((row) => row.event === "added")).toHaveLength(3);
  });

  test("a split in a sink with nowhere to file the pieces becomes a question for the owner", async () => {
    const yml = "sinks:\n  search:\n    kind: github\n    query: label:bug\n";
    const { fake, ctx } = setup(yml);
    seed(fake, { number: 1, labels: ["bug"], title: "Big" });
    await cli(ctx, "claim", "search", "1");
    const fu = file(fake, "fu.json", JSON.stringify(FOLLOW_UPS.slice(0, 2)));
    await cli(ctx, "report", "search", "1", "--outcome", "split", "--summary-file", file(fake, "s.md", "Too big."), "--follow-ups-file", fu);

    const out = await cli(ctx, "settle", "search", "1");
    expect(out.lines).toEqual(["SETTLE: needs-owner o/r#1"]);
    expect(fake.created).toEqual([]);
    expect(bodies(fake)[0]).toContain("Proposed split:\n1. Schema\n2. API");
  });

  test("follow-ups on a merged item are siblings, and what the daily quota refuses is listed", async () => {
    const yml = "sinks:\n  small:\n    kind: github\n    labels: [factory]\n    trust_label: factory\n    filed_per_day: 2\n";
    const c = await claim([ITEM], yml, "small");
    seed(c.fake, { number: 9, labels: [ITEM, EPIC], title: "Goal" });
    const issue = c.fake.issues.get(1);
    if (issue !== undefined) issue.parent = 9;
    const fu = file(c.fake, "fu.json", JSON.stringify(FOLLOW_UPS));
    await cli(c.ctx, "report", "small", "1", "--outcome", "done", "--summary-file", file(c.fake, "s.md", "Nothing to change here."), "--follow-ups-file", fu);

    const out = await cli(c.ctx, "settle", "small", "1");
    expect(out.code).toBe(0);
    expect(c.fake.created).toHaveLength(2);
    expect(c.fake.created.every((n) => c.fake.issues.get(n)?.parent === 9)).toBe(true);
    expect(bodies(c.fake)[0]).toContain("Not filed (daily limit):\n- UI");
  });
});

describe("recover", () => {
  function beat(ctx: Ctx, by: string, state: string, ageMs: number): void {
    mkdirSync(join(ctx.paths.state, "heartbeat"), { recursive: true });
    writeFileSync(join(ctx.paths.state, "heartbeat", `${by}.json`), JSON.stringify({ state, since: new Date(Date.parse(NOW) - ageMs).toISOString() }));
  }

  function staleClaim(ctx: Ctx, n: number, ageMs: number): void {
    writeClaims(ctx, {
      ...readClaims(ctx),
      [`o/r#${n}`]: { by: `repo-i-${n}`, at: new Date(Date.parse(NOW) - ageMs).toISOString(), sink: "factory", root: "/repo", mode: "work" },
    });
  }

  test("releases a claim whose worker ended; keeps a young one and one still beating", async () => {
    const { fake, ctx } = setup();
    for (const n of [1, 2, 3]) seed(fake, { number: n, labels: [ITEM, CLAIMED] });
    staleClaim(ctx, 1, 20 * 60_000);
    beat(ctx, "repo-i-1", "ended", 5 * 60_000);
    staleClaim(ctx, 2, 5 * 60_000);
    staleClaim(ctx, 3, 20 * 60_000);
    beat(ctx, "repo-i-3", "tool", 10 * 60_000);

    const out = await cli(ctx, "recover", "factory");
    expect(out.lines).toEqual(["RECOVER: 1 released, 0 settled, 0 completed, 0 epics closed"]);
    expect(fake.issues.get(1)?.labels).toEqual([ITEM]);
    expect(fake.issues.get(2)?.labels).toEqual([ITEM, CLAIMED]);
    expect(fake.issues.get(3)?.labels).toEqual([ITEM, CLAIMED]);
    expect(Object.keys(readClaims(ctx)).sort()).toEqual(["o/r#2", "o/r#3"]);
  });

  test("a claim with no heartbeat at all is released once it is past the grace period", async () => {
    const { fake, ctx } = setup();
    seed(fake, { number: 1, labels: [ITEM, CLAIMED] });
    staleClaim(ctx, 1, 30 * 60_000);
    expect((await cli(ctx, "recover", "factory")).lines).toEqual(["RECOVER: 1 released, 0 settled, 0 completed, 0 epics closed"]);
  });

  test("settles a result a worker recorded and nobody settled", async () => {
    const c = await claim();
    await report(c, ["--outcome", "done"], "Already true.");
    const out = await cli(c.ctx, "recover", "factory");
    expect(out.lines).toEqual(["RECOVER: 0 released, 1 settled, 0 completed, 0 epics closed"]);
    expect(c.fake.issues.get(1)?.state).toBe("closed");
  });

  test("an item whose PR the owner merged is completed", async () => {
    const { fake, ctx } = setup();
    seed(fake, { number: 1, labels: [ITEM, REVIEW] });
    seedPr(fake, { number: 7, branch: "item/1", state: "MERGED" });
    appendLedger(ctx, { repo: "o/r", sink: "factory", ref: "o/r#1", event: "settled", outcome: "review", mode: "work", pr: 7 });

    const out = await cli(ctx, "recover", "factory");
    expect(out.lines).toEqual(["RECOVER: 0 released, 0 settled, 1 completed, 0 epics closed"]);
    expect(bodies(fake)[0]).toStartWith("factory: merged https://github.com/o/r/pull/7");
    expect(fake.issues.get(1)).toMatchObject({ state: "closed", labels: [ITEM] });
  });

  test("an item whose PR was closed without merging is blocked with the reason", async () => {
    const { fake, ctx } = setup();
    seed(fake, { number: 1, labels: [ITEM, REVIEW] });
    seedPr(fake, { number: 7, branch: "item/1", state: "CLOSED" });
    appendLedger(ctx, { repo: "o/r", sink: "factory", ref: "o/r#1", event: "settled", outcome: "review", mode: "work", pr: 7 });

    await cli(ctx, "recover", "factory");
    expect(bodies(fake)[0]).toBe("factory: blocked\n\nPR https://github.com/o/r/pull/7 was closed without merging.\n\nTo retry: remove the factory:blocked label.");
    expect(fake.issues.get(1)?.labels).toEqual([ITEM, BLOCKED]);
  });

  test("an epic whose children are all done is closed, one still open is left alone", async () => {
    const { fake, ctx } = setup();
    seed(fake, { number: 1, labels: [ITEM, EPIC], subIssues: { total: 2, completed: 2 } });
    seed(fake, { number: 2, labels: [ITEM, EPIC], subIssues: { total: 2, completed: 1 } });

    const out = await cli(ctx, "recover", "factory");
    expect(out.lines).toEqual(["RECOVER: 0 released, 0 settled, 0 completed, 1 epics closed"]);
    expect(bodies(fake, 1)).toEqual(["factory: epic complete (2/2)"]);
    expect(fake.issues.get(1)?.state).toBe("closed");
    expect(fake.issues.get(2)?.state).toBe("open");
    // A second pass finds nothing more to do.
    expect((await cli(ctx, "recover", "factory")).lines).toEqual(["RECOVER: 0 released, 0 settled, 0 completed, 0 epics closed"]);
  });

  test("a claim on an item the tracker no longer has is reported, and the rest of the pass still runs", async () => {
    const { fake, ctx } = setup();
    seed(fake, { number: 1, labels: [ITEM, CLAIMED] });
    staleClaim(ctx, 1, 30 * 60_000);
    staleClaim(ctx, 99, 30 * 60_000);

    const out = await cli(ctx, "recover", "factory");
    expect(out.code).toBe(0);
    expect(out.lines[0]).toStartWith("WARN recover o/r#99:");
    expect(out.lines.at(-1)).toBe("RECOVER: 1 released, 0 settled, 0 completed, 0 epics closed");
    expect(fake.issues.get(1)?.labels).toEqual([ITEM]);
    expect(Object.keys(readClaims(ctx))).toEqual(["o/r#99"]);
  });
});
