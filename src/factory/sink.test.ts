import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Fail, type GhRepo, UsageError } from "./ctx.ts";
import { cleanupFakes, fakeCtx, fakeGitHub, REPO } from "./fake-github.ts";
import {
  answered,
  BLOCKED,
  canAdd,
  CLAIMED,
  deriveState,
  EPIC,
  filedToday,
  type LedgerRow,
  loadSink,
  NEEDS_OWNER,
  parseSinksYaml,
  parseSinkUrl,
  REVIEW,
  reviseRounds,
  type SinkComment,
  type StateFacts,
  TRIAGED,
  tryLock,
  withLock,
} from "./sink.ts";

afterAll(cleanupFakes);

const FACTS: StateFacts = {
  closed: false,
  labels: [],
  trusted: true,
  assignedToOther: false,
  openBlockers: 0,
  answered: false,
  pr: null,
  reviseRounds: 0,
};

function state(overrides: Partial<StateFacts>): string {
  const { state: s, dispatch } = deriveState({ ...FACTS, ...overrides });
  return `${s}/${dispatch ?? "-"}`;
}

describe("deriveState", () => {
  test("closed is done whatever labels it still carries", () => {
    expect(state({ closed: true, labels: [CLAIMED, BLOCKED] })).toBe("done/-");
  });

  test("an epic outranks every other open signal", () => {
    expect(state({ labels: [EPIC, NEEDS_OWNER, BLOCKED, CLAIMED] })).toBe("epic/-");
  });

  test("needs-owner waits for an answer, then is dispatchable as work", () => {
    expect(state({ labels: [NEEDS_OWNER, BLOCKED, CLAIMED] })).toBe("needs-owner/-");
    expect(state({ labels: [NEEDS_OWNER], answered: true })).toBe("answered/work");
  });

  test("blocked outranks review, which outranks triaged and claimed", () => {
    expect(state({ labels: [BLOCKED, REVIEW] })).toBe("blocked/-");
    expect(state({ labels: [REVIEW, TRIAGED, CLAIMED] })).toBe("review/-");
    expect(state({ labels: [TRIAGED, CLAIMED] })).toBe("triaged/-");
    expect(state({ labels: [CLAIMED] })).toBe("claimed/-");
  });

  test("a review item with feedback is revised, until three rounds have been spent", () => {
    expect(state({ labels: [REVIEW], pr: "feedback", reviseRounds: 0 })).toBe("feedback/revise");
    expect(state({ labels: [REVIEW], pr: "feedback", reviseRounds: 2 })).toBe("feedback/revise");
    expect(state({ labels: [REVIEW], pr: "feedback", reviseRounds: 3 })).toBe("review/-");
    expect(state({ labels: [REVIEW], pr: "open" })).toBe("review/-");
    expect(state({ labels: [REVIEW], pr: null })).toBe("review/-");
  });

  test("an untrusted or foreign-assigned item is never dispatched; open blockers mean waiting", () => {
    expect(state({ trusted: false })).toBe("untrusted/-");
    expect(state({ assignedToOther: true })).toBe("assigned/-");
    expect(state({ openBlockers: 2 })).toBe("waiting/-");
    expect(state({})).toBe("ready/work");
  });

  test("claimed outranks the trust and blocker checks", () => {
    expect(state({ labels: [CLAIMED], trusted: false, openBlockers: 1 })).toBe("claimed/-");
  });
});

function comment(body: string, trusted = true): SinkComment {
  return { id: "1", author: "x", trusted, body, createdAt: "2026-11-19T12:00:00Z" };
}

describe("answered", () => {
  test("only a trusted comment after the factory's last question counts", () => {
    const ask = comment("factory: needs the owner\n\nA or B?");
    expect(answered([ask])).toBe(false);
    expect(answered([ask, comment("factory: blocked")])).toBe(false);
    expect(answered([ask, comment("A", false)])).toBe(false);
    expect(answered([ask, comment("A")])).toBe(true);
    expect(answered([comment("early chatter"), ask])).toBe(false);
  });

  test("a label with no factory question is not answered", () => {
    expect(answered([comment("hello")])).toBe(false);
  });
});

describe("parseSinkUrl", () => {
  test("a repository URL selects every open issue", () => {
    const def = parseSinkUrl("https://github.com/o/r");
    expect(def.kind).toBe("github");
    expect(def.repo).toBe("o/r");
    expect(def.labels).toEqual([]);
    expect(def.query).toBeUndefined();
    expect(canAdd(def)).toBe(false);
    expect(def.name).toMatch(/^adhoc-[0-9a-f]{8}$/);
  });

  test("a label URL selects by label and can place new items", () => {
    const def = parseSinkUrl("https://github.com/o/r/labels/good%20first%20issue", ["factory"]);
    expect(def.labels).toEqual(["factory", "good first issue"]);
    expect(canAdd(def)).toBe(true);
  });

  test("a milestone URL selects by milestone number", () => {
    const def = parseSinkUrl("https://github.com/o/r/milestone/7");
    expect(def.milestone).toBe(7);
    expect(canAdd(def)).toBe(true);
  });

  test("an issues search keeps its qualifiers and drops the ones every sink already implies", () => {
    const def = parseSinkUrl(
      "https://github.com/o/r/issues?q=is%3Aissue+is%3Aopen+label%3Abug+-label%3Awontfix+repo%3Ao%2Fr+label%3A%22help+wanted%22",
    );
    expect(def.query).toBe('label:bug -label:wontfix label:"help wanted"');
    expect(canAdd(def)).toBe(false);
  });

  test("a search for pull requests is refused", () => {
    expect(() => parseSinkUrl("https://github.com/o/r/issues?q=is%3Apr")).toThrow(UsageError);
  });

  test("Linear project and team URLs", () => {
    const project = parseSinkUrl("https://linear.app/acme/project/launch-1a2b3c4d5e6f/overview", ["factory"]);
    expect(project.kind).toBe("linear");
    expect(project.project).toBe("launch-1a2b3c4d5e6f");
    expect(project.labels).toEqual(["factory"]);
    expect(project.states).toEqual(["backlog", "unstarted"]);
    const team = parseSinkUrl("https://linear.app/acme/team/san/active");
    expect(team.team).toBe("SAN");
  });

  test("equal selections get equal names, different ones do not", () => {
    const a = parseSinkUrl("https://github.com/o/r/labels/bug");
    expect(parseSinkUrl("https://github.com/o/r/labels/bug").name).toBe(a.name);
    expect(parseSinkUrl("https://github.com/o/r/labels/feature").name).not.toBe(a.name);
  });

  test("anything else is a usage error", () => {
    for (const url of ["not a url", "https://example.com/x", "https://github.com/o", "https://github.com/o/r/pulls"]) {
      expect(() => parseSinkUrl(url)).toThrow(UsageError);
    }
  });
});

describe("parseSinksYaml", () => {
  const DEFAULTS = { repo: "o/r" };

  test("a github sink gets its defaults; a linear sink its state types", () => {
    const { sinks, errors } = parseSinksYaml(
      "sinks:\n  bugs:\n    kind: github\n    labels: [bug]\n  launch:\n    kind: linear\n    project: launch-1a2b3c4d5e6f\n    land: draft\n",
      DEFAULTS,
    );
    expect(errors).toEqual([]);
    const bugs = sinks.get("bugs");
    expect(bugs).toMatchObject({ kind: "github", repo: "o/r", labels: ["bug"], work: "implement", land: "auto", slots: 5, source: "committed" });
    expect(bugs?.trust).toEqual(["OWNER", "MEMBER", "COLLABORATOR"]);
    expect(sinks.get("launch")).toMatchObject({ kind: "linear", states: ["backlog", "unstarted"], land: "draft", filedPerDay: 10 });
  });

  test("an unknown key, a linear sink without team or project and slots above five are each refused", () => {
    const { sinks, errors } = parseSinksYaml(
      [
        "sinks:",
        "  a:",
        "    kind: github",
        "    colour: red",
        "  b:",
        "    kind: linear",
        "  c:",
        "    kind: github",
        "    slots: 9",
        "  ok:",
        "    kind: github",
      ].join("\n"),
      DEFAULTS,
    );
    expect(errors).toEqual([
      "sinks.a.colour: unknown key",
      "sinks.b.team: a linear sink needs team or project",
      "sinks.c.slots: expected an integer from 1 to 5",
    ]);
    // One broken entry never hides the others.
    expect([...sinks.keys()]).toEqual(["ok"]);
  });

  test("kind-specific keys and bad values", () => {
    const { errors } = parseSinksYaml(
      "sinks:\n  a:\n    kind: github\n    team: SAN\n  b:\n    kind: linear\n    team: SAN\n    milestone: 3\n    states: [started]\n    roles: [boss]\n",
      DEFAULTS,
    );
    expect(errors).toContain("sinks.a.team: only for linear sinks");
    expect(errors).toContain("sinks.b.milestone: only for github sinks");
    expect(errors).toContain("sinks.b.states: expected a non-empty subset of triage, backlog, unstarted");
    expect(errors).toContain("sinks.b.roles: unknown role boss (only inspector exists)");
  });

  test("file-level problems", () => {
    expect(parseSinksYaml("sinks: [", DEFAULTS).errors[0]).toStartWith("yaml:");
    expect(parseSinksYaml("sync: {}", DEFAULTS).errors).toContain("sync: unknown top-level key (only sinks is allowed)");
    expect(parseSinksYaml("", DEFAULTS)).toEqual({ sinks: new Map(), errors: [] });
  });
});

describe("loadSink", () => {
  const repo: GhRepo = { root: REPO.root, nameWithOwner: REPO.nameWithOwner, base: "main", isPrivate: true };

  test("the built-in factory sink needs no file", async () => {
    const ctx = fakeCtx(fakeGitHub());
    const def = await loadSink(ctx, repo, "factory");
    expect(def).toMatchObject({ name: "factory", source: "builtin", kind: "github", repo: "o/r", labels: ["factory"], trustLabel: "factory" });
  });

  test("a committed sink wins over the built-in and over an ad-hoc one of the same name", async () => {
    const fake = fakeGitHub();
    fake.sinksYml = "sinks:\n  factory:\n    kind: github\n    labels: [queue]\n";
    const ctx = fakeCtx(fake);
    expect((await loadSink(ctx, repo, "factory")).labels).toEqual(["queue"]);
  });

  test("a URL is remembered, so its name resolves later", async () => {
    const ctx = fakeCtx(fakeGitHub());
    const url = await loadSink(ctx, repo, "https://github.com/o/r/labels/bug");
    const again = await loadSink(ctx, repo, url.name);
    expect(again).toMatchObject({ name: url.name, source: "adhoc", labels: ["bug"] });
  });

  test("an unknown name is exit 3, a broken entry exit 4, and --labels needs a URL", async () => {
    const fake = fakeGitHub();
    fake.sinksYml = "sinks:\n  broken:\n    kind: linear\n";
    const ctx = fakeCtx(fake);
    await expect(loadSink(ctx, repo, "nope")).rejects.toMatchObject({ code: 3, message: expect.stringContaining("SINK: none nope") });
    await expect(loadSink(ctx, repo, "broken")).rejects.toMatchObject({
      code: 4,
      message: "SINK: error sinks.broken.team: a linear sink needs team or project",
    });
    await expect(loadSink(ctx, repo, "factory", ["x"])).rejects.toBeInstanceOf(UsageError);
    await expect(loadSink(ctx, repo, "Not A Name")).rejects.toBeInstanceOf(UsageError);
  });

  test("a syntax error in the file blocks name lookups with exit 4", async () => {
    const fake = fakeGitHub();
    fake.sinksYml = "sinks: [";
    const ctx = fakeCtx(fake);
    const err = await loadSink(ctx, repo, "factory").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fail);
    expect((err as Fail).code).toBe(4);
  });
});

describe("ledger helpers", () => {
  const row = (overrides: Partial<LedgerRow>): LedgerRow => ({
    ts: "2026-11-19T01:00:00.000Z",
    repo: "o/r",
    sink: "factory",
    ref: "o/r#1",
    event: "added",
    by: "factory-inspector",
    ...overrides,
  });

  test("the daily quota counts today's adds by roles and workers in this repository and sink only", () => {
    const now = Date.parse("2026-11-19T23:00:00Z");
    const ledger = [
      row({}),
      row({ ref: "o/r#2" }),
      row({ ref: "o/r#3", by: undefined }),
      row({ ts: "2026-11-18T23:59:59.000Z" }),
      row({ sink: "bugs" }),
      row({ repo: "x/y" }),
      row({ event: "settled" }),
    ];
    expect(filedToday(ledger, "o/r", "factory", now)).toBe(2);
  });

  test("revise rounds count settled revise rows of one item", () => {
    const ledger = [
      row({ event: "settled", mode: "revise" }),
      row({ event: "settled", mode: "work" }),
      row({ event: "settled", mode: "revise", ref: "o/r#2" }),
      row({ event: "settled", mode: "revise" }),
    ];
    expect(reviseRounds(ledger, "o/r#1")).toBe(2);
  });
});

describe("locks", () => {
  test("withLock takes over a lock whose holder process is gone", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    const file = join(ctx.paths.state, "claims.lock");
    mkdirSync(ctx.paths.state, { recursive: true });
    writeFileSync(file, "999999 2026-11-19T12:00:00.000Z\n");

    expect(await withLock(ctx, "claims", async () => "ran")).toBe("ran");
    expect(existsSync(file)).toBe(false);
  });

  test("withLock waits for a live holder instead of stealing the lock", async () => {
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

  test("tryLock refuses a live holder, takes a dead one's and releases", () => {
    const ctx = fakeCtx(fakeGitHub());
    const release = tryLock(ctx, "run-x");
    expect(release).toBeDefined();
    expect(tryLock(ctx, "run-x")).toBeUndefined();
    release?.();
    const file = join(ctx.paths.state, "run-x.lock");
    writeFileSync(file, "999999 2026-11-19T12:00:00.000Z\n");
    const taken = tryLock(ctx, "run-x");
    expect(taken).toBeDefined();
    taken?.();
    expect(existsSync(file)).toBe(false);
  });
});
