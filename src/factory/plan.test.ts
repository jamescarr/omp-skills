import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, defaultCtx, pathsFor } from "./ctx.ts";
import type { ExecResult } from "./exec.ts";
import {
  afterProblems,
  bulletBranch,
  bulletStates,
  lintPlan,
  parsePlan,
  type PlanPickReport,
  type PlanStateReport,
  planLintCommand,
  planPickCommand,
  planStateCommand,
  worktreePath,
} from "./plan.ts";

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "factory-plan-"));
  tempDirs.push(dir);
  return dir;
}

type Rule = Partial<ExecResult> | ((args: string[]) => Partial<ExecResult>);

/** A ctx whose commands are answered from `rules` (keyed by the full argv); anything else throws. */
function fakeCtx(cwd: string, rules: Record<string, Rule>): Ctx {
  return {
    ...defaultCtx(),
    cwd,
    paths: pathsFor(cwd),
    exec: async (cmd, args) => {
      const key = [cmd, ...args].join(" ");
      const rule = rules[key];
      if (rule === undefined) throw new Error(`unexpected command: ${key}`);
      const result = typeof rule === "function" ? rule(args) : rule;
      return { code: 0, stdout: "", stderr: "", ...result };
    },
  };
}

const ghRepoRule = {
  stdout: JSON.stringify({ nameWithOwner: "jamescarr/scratch", defaultBranchRef: { name: "main" }, isPrivate: true }),
};

describe("parsePlan", () => {
  const content = [
    "# Plan",
    "",
    "- [ ] **b1 — first** (after: 2, 3)",
    "  *Change:* a",
    "  *Done when:* x",
    "",
    "* [X] second",
    "  trailing",
    "## Section",
    "- [ ] third",
    "",
  ].join("\n");

  test("numbers bullets, reads both markers, strips the after tag and closes blocks", () => {
    const bullets = parsePlan(content);
    expect(bullets.map((b) => [b.n, b.checked, b.text, b.after])).toEqual([
      [1, false, "**b1 — first**", [2, 3]],
      [2, true, "second", []],
      [3, false, "third", []],
    ]);
    expect(bullets[0]?.block).toBe("- [ ] **b1 — first** (after: 2, 3)\n  *Change:* a\n  *Done when:* x\n");
    expect(bullets[1]?.block).toBe("* [X] second\n  trailing");
    expect(bullets[2]?.block).toBe("- [ ] third\n");
  });

  test("finds no bullets where none exist", () => {
    expect(parsePlan("# Plan\n\nprose\n- [ ]no space\n")).toEqual([]);
  });

  test("reads the lite tag next to an after tag and leaves the tag in the text", () => {
    const [a, b] = parsePlan("- [ ] **a — x** [lite] (after: 1)\n- [ ] **b — y**\n");
    expect([a?.lite, a?.after, a?.text]).toEqual([true, [1], "**a — x** [lite]"]);
    expect([b?.lite, b?.after]).toEqual([false, []]);
  });
});

describe("plan-worker-lite", () => {
  const dir = join(import.meta.dir, "../../.rulesync/subagents");
  const body = async (name: string): Promise<string> => {
    const lines = (await readFile(join(dir, name), "utf8")).split("\n");
    return lines.slice(lines.indexOf("---", 1) + 1).join("\n");
  };

  test("shares the plan-worker procedure byte for byte", async () => {
    const worker = await body("plan-worker.md");
    expect(worker.length).toBeGreaterThan(0);
    expect(await body("plan-worker-lite.md")).toBe(worker);
  });
});

describe("afterProblems", () => {
  const keys = (content: string): number[] => [...afterProblems(parsePlan(content)).keys()];

  test("flags a self reference and a number that is not a bullet", () => {
    expect(keys("- [ ] a (after: 1)")).toEqual([1]);
    expect(keys("- [ ] a (after: 4)")).toEqual([1]);
  });

  test("flags every bullet of a two- and a three-bullet cycle, and only them", () => {
    expect(keys("- [ ] a (after: 2)\n- [ ] b (after: 1)")).toEqual([1, 2]);
    expect(keys("- [ ] a (after: 3)\n- [ ] b (after: 1)\n- [ ] c (after: 2)")).toEqual([1, 2, 3]);
    expect(keys("- [ ] a (after: 3)\n- [ ] b (after: 1)\n- [ ] c (after: 2)\n- [ ] d (after: 1)")).toEqual([
      1, 2, 3,
    ]);
  });

  test("leaves the parsed bullets untouched", () => {
    const bullets = parsePlan("- [ ] a (after: 2)\n- [ ] b (after: 1)");
    afterProblems(bullets);
    expect(bullets.map((b) => b.after)).toEqual([[2], [1]]);
  });
});

describe("bulletStates", () => {
  const states = (content: string): string[] => bulletStates(parsePlan(content)).map((b) => b.state);

  test("done, ready and waiting", () => {
    expect(states("- [x] a\n- [ ] b\n- [ ] c (after: 2)")).toEqual(["done", "ready", "waiting"]);
    expect(states("- [x] a\n- [ ] b (after: 1)")).toEqual(["done", "ready"]);
  });

  test("a bad tag blocks the bullet and everything behind it", () => {
    const content = [
      "- [ ] root (after: 9)",
      "- [ ] child (after: 1)",
      "- [ ] grandchild (after: 2)",
      "- [ ] both (after: 1, 2)",
    ].join("\n");
    expect(states(content)).toEqual([
      "blocked: bad after tag",
      "blocked: depends on 1",
      "blocked: depends on 2",
      "blocked: depends on 1",
    ]);
  });

  test("a checked bullet is done even when its after tag is unusable", () => {
    expect(states("- [x] shipped (after: 5)")).toEqual(["done"]);
  });
});

describe("lintPlan", () => {
  const codes = (content: string): Array<[string, number]> => lintPlan(content).map((p) => [p.code, p.bullet]);

  test("E1 when the file has no checklist bullets", () => {
    expect(lintPlan("# Plan\n\nprose only\n")).toMatchObject([{ code: "E1", bullet: 0 }]);
  });

  test("E3 when an unchecked bullet has no acceptance and no section heading", () => {
    const [problem] = lintPlan("- [ ] no acceptance");
    expect(problem).toMatchObject({ code: "E3", bullet: 1 });
    expect(problem?.message).toContain("Done when");
  });

  test("acceptance in the block satisfies E3 and does not leak across bullets", () => {
    expect(codes("- [ ] a\n  *Done when:* `cat a` prints a\n")).toEqual([]);
    expect(codes("- [ ] a\n  DONE WHEN: anything\n")).toEqual([]);
    expect(codes("- [ ] a\n  *Done when:* x\n- [ ] b\n")).toEqual([["E3", 2]]);
    expect(codes("- [ ] a\n- [ ] b\n  *Done when:* y\n")).toEqual([["E3", 1]]);
  });

  test("a `### <n>. ` heading satisfies E3 for that bullet only", () => {
    expect(codes("- [ ] a\n- [x] b\n- [ ] c\n\n### 3. Third\n")).toEqual([["E3", 1]]);
    expect(codes("- [ ] a\n\n### 1. A\n")).toEqual([]);
  });

  test("E2 is reported for each bullet in a cycle, after the easier rules", () => {
    const two = "- [ ] a (after: 2)\n  *Done when:* x\n- [ ] b (after: 1)\n  *Done when:* y\n";
    expect(codes(two)).toEqual([
      ["E2", 1],
      ["E2", 2],
    ]);
    const three = "- [ ] a (after: 3)\n- [ ] b (after: 1)\n- [ ] c (after: 2)\n";
    expect(codes(three).filter(([code]) => code === "E2").map(([, bullet]) => bullet)).toEqual([1, 2, 3]);
  });

  test("E5 when the repository has an architecture file and a plan that has not started lacks the section", () => {
    const fresh = "- [ ] a\n  *Done when:* x\n";
    expect(lintPlan(fresh, { architecture: true })).toMatchObject([{ code: "E5", bullet: 0 }]);
    expect(lintPlan(`${fresh}\n## Architecture\n`, { architecture: true })).toEqual([]);
    expect(lintPlan("- [x] a\n- [ ] b\n  *Done when:* y\n", { architecture: true })).toEqual([]);
    expect(lintPlan(fresh)).toEqual([]);
  });
});

describe("planLintCommand", () => {
  test("reports E3 for a local plan with no acceptance", async () => {
    const dir = await tempDir();
    const path = join(dir, "bad.md");
    await writeFile(path, "- [ ] no acceptance\n");
    const outcome = await planLintCommand([path], { ...defaultCtx(), cwd: dir });
    expect(outcome.code).toBe(4);
    expect(outcome.lines.at(-1)?.startsWith("LINT: error E3 bullet 1:")).toBe(true);
    expect(outcome.json).toMatchObject({ plan: path, total: 1, done: 0, errors: [{ code: "E3", bullet: 1 }] });
  });

  test("prints the ok line with the done count", async () => {
    const dir = await tempDir();
    const path = join(dir, "PLAN.md");
    await writeFile(path, "- [x] a\n- [ ] b\n  *Done when:* `cat b` prints b\n");
    const outcome = await planLintCommand([path], { ...defaultCtx(), cwd: dir });
    expect(outcome).toEqual({
      code: 0,
      lines: ["LINT: ok 2 bullets (1 done)"],
      json: { plan: path, base: null, total: 2, done: 1, errors: [] },
    });
  });

  test("lints the origin/<base> copy with --committed and reports E4 when it is missing there", async () => {
    const root = await tempDir();
    const rules: Record<string, Rule> = {
      [`git -C ${root} rev-parse --show-toplevel`]: { stdout: `${root}\n` },
      "gh repo view --json nameWithOwner,defaultBranchRef,isPrivate": ghRepoRule,
      [`git -C ${root} fetch origin`]: {},
      [`git -C ${root} show origin/main:PLAN.md`]: {
        code: 128,
        stderr: "fatal: path 'PLAN.md' does not exist in 'origin/main'\n",
      },
    };
    const outcome = await planLintCommand(["--committed", "PLAN.md", "--repo", root], fakeCtx(root, rules));
    expect(outcome.code).toBe(4);
    expect(outcome.lines).toEqual([
      "LINT: error E4: git show origin/main:PLAN.md failed: fatal: path 'PLAN.md' does not exist in 'origin/main'",
    ]);
    expect(outcome.json).toMatchObject({ plan: "PLAN.md", base: "main", errors: [{ code: "E4", bullet: 0 }] });
  });

  test("--committed lints the committed content, not the working tree", async () => {
    const root = await tempDir();
    await writeFile(join(root, "PLAN.md"), "- [ ] uncommitted\n");
    const rules: Record<string, Rule> = {
      [`git -C ${root} rev-parse --show-toplevel`]: { stdout: `${root}\n` },
      "gh repo view --json nameWithOwner,defaultBranchRef,isPrivate": ghRepoRule,
      [`git -C ${root} fetch origin`]: {},
      [`git -C ${root} show origin/main:PLAN.md`]: { stdout: "- [x] a\n- [ ] b\n  *Done when:* y\n" },
      [`git -C ${root} cat-file -e origin/main:docs/product/architecture.md`]: { code: 1 },
    };
    const outcome = await planLintCommand(["--committed", "PLAN.md", "--repo", root], fakeCtx(root, rules));
    expect(outcome).toEqual({
      code: 0,
      lines: ["LINT: ok 2 bullets (1 done)"],
      json: { plan: "PLAN.md", base: "main", total: 2, done: 1, errors: [] },
    });
  });

  const E5_LINE =
    'LINT: error E5: no "## Architecture" section: docs/product/architecture.md exists and no bullet is ticked yet';

  test("reports E5 for a local plan that has not started, in a checkout with an architecture file", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, ".git"), { recursive: true });
    await mkdir(join(dir, "docs", "product"), { recursive: true });
    await writeFile(join(dir, "docs", "product", "architecture.md"), "# Architecture\n");
    const path = join(dir, "PLAN.md");
    await writeFile(path, "- [ ] a\n  *Done when:* x\n");
    const outcome = await planLintCommand([path], { ...defaultCtx(), cwd: dir });
    expect(outcome.code).toBe(4);
    expect(outcome.lines).toEqual([E5_LINE]);
  });

  test("--committed reports E5 when origin/<base> has the architecture file", async () => {
    const root = await tempDir();
    const rules: Record<string, Rule> = {
      [`git -C ${root} rev-parse --show-toplevel`]: { stdout: `${root}\n` },
      "gh repo view --json nameWithOwner,defaultBranchRef,isPrivate": ghRepoRule,
      [`git -C ${root} fetch origin`]: {},
      [`git -C ${root} show origin/main:PLAN.md`]: { stdout: "- [ ] a\n  *Done when:* x\n" },
      [`git -C ${root} cat-file -e origin/main:docs/product/architecture.md`]: {},
    };
    const outcome = await planLintCommand(["--committed", "PLAN.md", "--repo", root], fakeCtx(root, rules));
    expect(outcome.code).toBe(4);
    expect(outcome.lines).toEqual([E5_LINE]);
    expect(outcome.json).toMatchObject({ plan: "PLAN.md", base: "main", errors: [{ code: "E5", bullet: 0 }] });
  });
});

describe("planStateCommand", () => {
  const plan = ["- [x] add a.txt", "- [ ] add b.txt", "  *Done when:* `cat b.txt`", "- [ ] add c.txt (after: 2)", ""];

  async function fixture(show: Partial<ExecResult>): Promise<{ root: string; ctx: Ctx }> {
    const root = await tempDir();
    tempDirs.push(`${root}.plan-loop`);
    await mkdir(worktreePath(root, 1), { recursive: true });
    await mkdir(worktreePath(root, 2), { recursive: true });
    const rules: Record<string, Rule> = {
      [`git -C ${root} rev-parse --show-toplevel`]: { stdout: `${root}\n` },
      "gh repo view --json nameWithOwner,defaultBranchRef,isPrivate": ghRepoRule,
      [`git -C ${root} fetch origin`]: {},
      [`git -C ${root} show origin/main:PLAN.md`]: show,
      "gh pr list --state open --json number,url,headRefName --limit 200": {
        stdout: JSON.stringify([
          { number: 7, url: "https://github.com/jamescarr/scratch/pull/7", headRefName: "plan/PLAN-b2" },
          { number: 9, url: "https://github.com/jamescarr/scratch/pull/9", headRefName: "plan/other-b2" },
        ]),
      },
      [`git -C ${worktreePath(root, 1)} status --porcelain`]: { stdout: " M PLAN.md\n" },
      [`git -C ${worktreePath(root, 2)} status --porcelain`]: { stdout: "" },
    };
    return { root, ctx: fakeCtx(root, rules) };
  }

  test("reports state, branch, worktree and open PR per bullet", async () => {
    const { root, ctx } = await fixture({ stdout: plan.join("\n") });
    const outcome = await planStateCommand(["PLAN.md", "--repo", root], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines.at(-1)).toBe("PLAN: 1/3 done, 1 ready");
    expect(outcome.lines[0]).toBe("#  state    pr  text");
    const report = outcome.json as PlanStateReport;
    expect(report).toMatchObject({ base: "main", plan: "PLAN.md", total: 3, done: 1 });
    expect(report.bullets.map((b) => b.state)).toEqual(["done", "ready", "waiting"]);
    expect(report.bullets[0]?.branch).toBe("plan/PLAN-b1");
    expect(report.bullets[0]?.worktree).toEqual({ path: worktreePath(root, 1), exists: true, dirty: true });
    expect(report.bullets[1]?.worktree).toEqual({ path: worktreePath(root, 2), exists: true, dirty: false });
    expect(report.bullets[1]?.pr).toEqual({ number: 7, url: "https://github.com/jamescarr/scratch/pull/7" });
    expect(report.bullets[2]?.worktree).toEqual({ path: worktreePath(root, 3), exists: false, dirty: false });
    expect(report.bullets[2]?.pr).toBeNull();
  });

  test("exits 3 when the plan is not on the default branch", async () => {
    const { root, ctx } = await fixture({ code: 128, stderr: "fatal: invalid object name 'origin/main'\n" });
    const outcome = await planStateCommand(["PLAN.md", "--repo", root], ctx);
    expect(outcome.code).toBe(3);
    expect(outcome.lines).toEqual(["PLAN: PLAN.md is not on origin/main: fatal: invalid object name 'origin/main'"]);
    expect(outcome.json).toMatchObject({ code: 3, base: "main", plan: "PLAN.md" });
  });
});

describe("naming", () => {
  test("branches use the plan stem and worktrees sit beside the checkout", () => {
    expect(bulletBranch("docs/plans/drawdown-v1.md", 3)).toBe("plan/drawdown-v1-b3");
    expect(worktreePath("/Users/x/ankusa", 2)).toBe("/Users/x/ankusa.plan-loop/b2");
    expect(worktreePath("/Users/x/trailing/", 1)).toBe("/Users/x/trailing.plan-loop/b1");
  });
});

describe("planPickCommand", () => {
  const openPlan = ["- [x] add a.txt", "- [ ] add b.txt", "  *Done when:* `cat b.txt`", ""].join("\n");
  const donePlan = ["- [x] add a.txt", "- [x] add b.txt", ""].join("\n");
  const unlintable = ["- [ ] no done-when line here", ""].join("\n");

  async function fixture(
    files: Record<string, { content: string; added: string; at?: number }>,
    architecture = false,
  ): Promise<{ root: string; ctx: Ctx }> {
    const root = await tempDir();
    const rules: Record<string, Rule> = {
      [`git -C ${root} rev-parse --show-toplevel`]: { stdout: `${root}\n` },
      "gh repo view --json nameWithOwner,defaultBranchRef,isPrivate": ghRepoRule,
      [`git -C ${root} fetch origin`]: {},
      [`git -C ${root} cat-file -e origin/main:docs/product/architecture.md`]: { code: architecture ? 0 : 1 },
      [`git -C ${root} grep -l -E ^[[:space:]]*[-*] \\[[ xX]\\]  origin/main -- *.md`]: {
        code: Object.keys(files).length === 0 ? 1 : 0,
        stdout: Object.keys(files)
          .map((path) => `origin/main:${path}\n`)
          .join(""),
      },
    };
    for (const [path, file] of Object.entries(files)) {
      rules[`git -C ${root} show origin/main:${path}`] = { stdout: file.content };
      rules[`git -C ${root} log -1 --diff-filter=A --format=%ct %cs origin/main -- ${path}`] = {
        stdout: `${file.at ?? Date.parse(file.added) / 1000} ${file.added}\n`,
      };
    }
    return { root, ctx: fakeCtx(root, rules) };
  }

  test("picks the newest-added lint-clean plan with unchecked bullets and lists the other open ones", async () => {
    const { root, ctx } = await fixture({
      "docs/plans/old.md": { content: openPlan, added: "2026-12-01" },
      "docs/plans/new.md": { content: openPlan, added: "2026-12-13" },
      "docs/plans/finished.md": { content: donePlan, added: "2026-12-12" },
      "README.md": { content: unlintable, added: "2026-12-13" },
    });
    const outcome = await planPickCommand(["--repo", root], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual([
      "PLAN: docs/plans/new.md 1/2 done (added 2026-12-13)",
      "  also open: docs/plans/old.md 1/2 done (added 2026-12-01)",
    ]);
    const report = outcome.json as PlanPickReport;
    expect(report.pick?.plan).toBe("docs/plans/new.md");
    expect(report.candidates.map((c) => c.plan)).toEqual([
      "README.md",
      "docs/plans/new.md",
      "docs/plans/finished.md",
      "docs/plans/old.md",
    ]);
    expect(report.candidates[0]?.errors).toEqual([
      'LINT: error E3 bullet 1: no *Done when:* line in the bullet and no "### <n>. " heading for it',
    ]);
  });

  test("exits 3 and names what it skipped when no plan is open", async () => {
    const { root, ctx } = await fixture({
      "docs/plans/finished.md": { content: donePlan, added: "2026-12-12" },
      "README.md": { content: unlintable, added: "2026-12-13" },
    });
    const outcome = await planPickCommand(["--repo", root], ctx);
    expect(outcome.code).toBe(3);
    expect(outcome.lines).toEqual([
      "PLAN: none (no lint-clean plan with unchecked bullets on origin/main)",
      '  skipped: README.md 0/1 done (added 2026-12-13, lint: LINT: error E3 bullet 1: no *Done when:* line in the bullet and no "### <n>. " heading for it)',
      "  skipped: docs/plans/finished.md 2/2 done (added 2026-12-12)",
    ]);
    expect((outcome.json as PlanPickReport).pick).toBeNull();
  });

  test("exits 3 when the branch has no checklist at all", async () => {
    const { root, ctx } = await fixture({});
    const outcome = await planPickCommand(["--repo", root], ctx);
    expect(outcome.code).toBe(3);
    expect(outcome.lines).toEqual(["PLAN: none (no lint-clean plan with unchecked bullets on origin/main)"]);
  });

  test("skips a plan that has not started and lacks the architecture section when the repository has the file", async () => {
    const { root, ctx } = await fixture(
      { "docs/plans/new.md": { content: "- [ ] a\n  *Done when:* x\n", added: "2026-12-13" } },
      true,
    );
    const outcome = await planPickCommand(["--repo", root], ctx);
    expect(outcome.code).toBe(3);
    expect(outcome.lines[1]).toContain("LINT: error E5:");
  });
});

describe("planPickCommand same-day plans", () => {
  test("two plans added on one day: the later commit wins, not the alphabetically first path", async () => {
    const root = await tempDir();
    const openPlan = ["- [ ] add b.txt", "  *Done when:* `cat b.txt`", ""].join("\n");
    const files: Record<string, number> = { "docs/plans/a-first.md": 1765560000, "docs/plans/z-later.md": 1765570000 };
    const rules: Record<string, Rule> = {
      [`git -C ${root} rev-parse --show-toplevel`]: { stdout: `${root}\n` },
      "gh repo view --json nameWithOwner,defaultBranchRef,isPrivate": ghRepoRule,
      [`git -C ${root} fetch origin`]: {},
      [`git -C ${root} cat-file -e origin/main:docs/product/architecture.md`]: { code: 1 },
      [`git -C ${root} grep -l -E ^[[:space:]]*[-*] \\[[ xX]\\]  origin/main -- *.md`]: {
        stdout: Object.keys(files)
          .map((path) => `origin/main:${path}\n`)
          .join(""),
      },
    };
    for (const [path, at] of Object.entries(files)) {
      rules[`git -C ${root} show origin/main:${path}`] = { stdout: openPlan };
      rules[`git -C ${root} log -1 --diff-filter=A --format=%ct %cs origin/main -- ${path}`] = { stdout: `${at} 2026-12-12\n` };
    }
    const outcome = await planPickCommand(["--repo", root], fakeCtx(root, rules));
    expect(outcome.lines).toEqual([
      "PLAN: docs/plans/z-later.md 0/1 done (added 2026-12-12)",
      "  also open: docs/plans/a-first.md 0/1 done (added 2026-12-12)",
    ]);
    expect((outcome.json as PlanPickReport).pick?.addedAt).toBe(1765570000);
  });
});
