import { afterAll, describe, expect, test } from "bun:test";
import { cleanupFakes, fakeCtx, fakeGitHub, REPO, seedPr } from "./fake-github.ts";
import { ensurePr, findAnyPr, findOpenPr, prVerdict } from "./sink-pr.ts";

afterAll(cleanupFakes);

const BEFORE = "2026-11-19T09:00:00Z";
const COMMIT = "2026-11-19T10:00:00Z";
const AFTER = "2026-11-19T11:00:00Z";

function setup(spec: Parameters<typeof seedPr>[1] = { number: 7, branch: "item/1" }) {
  const fake = fakeGitHub();
  seedPr(fake, { commits: [COMMIT], ...spec });
  return { fake, ctx: fakeCtx(fake) };
}

describe("prVerdict", () => {
  test("a PR nobody has commented on, with green checks, is open", async () => {
    const { ctx } = setup();
    const verdict = await prVerdict(ctx, REPO, 7);
    expect(verdict).toEqual({ verdict: "open", url: "https://github.com/o/r/pull/7", points: [], failing: [], conflicting: false });
  });

  test("a trusted comment after the newest commit is feedback; one before it was already answered", async () => {
    const { ctx } = setup({
      number: 7,
      branch: "item/1",
      comments: [
        { login: "owner", assoc: "OWNER", body: "old note", at: BEFORE },
        { login: "owner", assoc: "OWNER", body: "rename this", at: AFTER },
      ],
    });
    const verdict = await prVerdict(ctx, REPO, 7);
    expect(verdict.verdict).toBe("feedback");
    expect(verdict.points).toEqual([{ at: AFTER, author: "owner", where: "comment", body: "rename this" }]);
  });

  test("the factory's own comments and outsiders' comments are not feedback", async () => {
    const { ctx } = setup({
      number: 7,
      branch: "item/1",
      comments: [
        { login: "me", assoc: "OWNER", body: "factory: addressed review feedback\n\ndone", at: AFTER },
        { login: "rando", assoc: "NONE", body: "please also add X", at: AFTER },
        { login: "member", assoc: "MEMBER", body: "   ", at: AFTER },
      ],
    });
    expect((await prVerdict(ctx, REPO, 7)).verdict).toBe("open");
  });

  test("reviews: changes requested and comments with a body count; approvals and empty reviews do not", async () => {
    const { ctx } = setup({
      number: 7,
      branch: "item/1",
      reviews: [
        { login: "a", assoc: "MEMBER", body: "split this up", state: "CHANGES_REQUESTED", at: AFTER },
        { login: "b", assoc: "COLLABORATOR", body: "nit: name", state: "COMMENTED", at: AFTER },
        { login: "c", assoc: "OWNER", body: "lgtm", state: "APPROVED", at: AFTER },
        { login: "d", assoc: "OWNER", body: "", state: "CHANGES_REQUESTED", at: AFTER },
      ],
    });
    const verdict = await prVerdict(ctx, REPO, 7);
    expect(verdict.points.map((p) => `${p.author}:${p.where}`)).toEqual(["a:review", "b:review"]);
  });

  test("inline comments carry their file and line", async () => {
    const { ctx } = setup({
      number: 7,
      branch: "item/1",
      inline: [{ login: "owner", assoc: "OWNER", body: "why a loop?", at: AFTER, path: "src/a.ts", line: 12 }],
    });
    const verdict = await prVerdict(ctx, REPO, 7);
    expect(verdict.verdict).toBe("feedback");
    expect(verdict.points[0]).toMatchObject({ where: "src/a.ts:12", body: "why a loop?" });
  });

  test("a failed check or a merge conflict is feedback even with no comments", async () => {
    const failing = setup({ number: 7, branch: "item/1", checks: [{ name: "ci", bucket: "fail", link: "https://ci/9" }, { name: "lint", bucket: "pass", link: "x" }] });
    const a = await prVerdict(failing.ctx, REPO, 7);
    expect(a).toMatchObject({ verdict: "feedback", failing: [{ name: "ci", link: "https://ci/9" }] });

    const conflicting = setup({ number: 7, branch: "item/1", mergeable: "CONFLICTING" });
    expect(await prVerdict(conflicting.ctx, REPO, 7)).toMatchObject({ verdict: "feedback", conflicting: true });
  });

  test("merged and closed PRs say so without reading feedback", async () => {
    expect((await prVerdict(setup({ number: 7, branch: "b", state: "MERGED" }).ctx, REPO, 7)).verdict).toBe("merged");
    expect((await prVerdict(setup({ number: 7, branch: "b", state: "CLOSED" }).ctx, REPO, 7)).verdict).toBe("closed");
  });
});

describe("finding and opening PRs", () => {
  test("findOpenPr ignores closed PRs; findAnyPr takes the newest of any state", async () => {
    const fake = fakeGitHub();
    seedPr(fake, { number: 5, branch: "item/1", state: "CLOSED" });
    seedPr(fake, { number: 6, branch: "item/1", state: "MERGED" });
    const ctx = fakeCtx(fake);
    expect(await findOpenPr(ctx, REPO, "item/1")).toBeUndefined();
    expect(await findAnyPr(ctx, REPO, "item/1")).toBe(6);
    expect(await findAnyPr(ctx, REPO, "item/2")).toBeUndefined();
  });

  test("ensurePr opens a PR once and returns it afterwards", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    const opts = { branch: "item/1", base: "main", title: "T", body: "Fixes #1\n\nB", draft: true };
    const made = await ensurePr(ctx, REPO, opts);
    expect(made).toEqual({ number: 100, url: "https://github.com/o/r/pull/100", created: true });
    expect(fake.prs.get(100)).toMatchObject({ draft: true, title: "T", body: "Fixes #1\n\nB" });
    expect(await ensurePr(ctx, REPO, opts)).toEqual({ number: 100, url: "https://github.com/o/r/pull/100", created: false });
  });
});
