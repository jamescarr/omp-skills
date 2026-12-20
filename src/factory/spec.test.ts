import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import { loadSpec, specCheckCommand, splitFrontmatter } from "./spec.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SHA = "a".repeat(40);

interface ScorerOpts {
  name?: string;
  selector?: string;
  model?: string | null;
  labels?: string;
  passingScore?: number;
  extra?: string;
  body?: string;
}

function scorer(o: ScorerOpts = {}): string {
  const model = o.model === null ? "" : `model: ${o.model ?? "anthropic/claude-sonnet-5-5"}\n`;
  return `---
name: ${o.name ?? "Quality"}
description: Is it good.
${o.selector ?? "workers:\n  - plan-worker"}
${model}labels:
${o.labels ?? "  - value: good\n    score: 1\n  - value: bad\n    score: 0"}
passingScore: ${o.passingScore ?? 0.5}
${o.extra ?? ""}---
${o.body ?? "# Rubric\n\nJudge it."}
`;
}

const SUITE = `name: Routing
worker: plan-worker
correctnessScorer:
  model: anthropic/claude-sonnet-5-5
configurations:
  - name: fable-opus
    workers:
      - worker: plan-worker
        harness:
          type: omp
          model: anthropic/claude-fable-5-2
        x-omp:
          thinking: high
          prewalkInto: anthropic/claude-opus-5-5
  - name: plain
    workers:
      - worker: plan-worker
        model: anthropic/claude-opus-5-5
tasks:
  - first
`;

function task(o: { refs?: string; xomp?: string; extra?: string } = {}): string {
  return `title: First
prompt: Do the first bullet.
successCriteria: Done when it works.
${o.extra ?? ""}startingRepoRefs:
${o.refs ?? `  - github.com:jamescarr/truebook@${SHA}`}
${o.xomp ?? "x-omp:\n  planPath: docs/plans/p.md\n  bullet: 3\n  base: main\n"}`;
}

/** A spec tree under a temp root with `plan-worker` defined; `files` are paths relative to `factory/`. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "spec-"));
  temps.push(root);
  const all: Record<string, string> = { "../.rulesync/subagents/plan-worker.md": "---\nname: plan-worker\n---\nbody\n", ...files };
  for (const [rel, content] of Object.entries(all)) {
    const path = join(root, "factory", rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return join(root, "factory");
}

async function problems(files: Record<string, string>): Promise<string[]> {
  return (await loadSpec(tree(files))).problems;
}

const GOOD = { "scorers/quality/scorer.md": scorer(), "benchmarks/routing/suite.yaml": SUITE, "benchmarks/routing/tasks/first.yaml": task() };

describe("splitFrontmatter", () => {
  test("splits fenced YAML from the body, normalising CRLF; empty frontmatter is {}", () => {
    expect(splitFrontmatter("---\r\nname: a\r\n---\r\nbody\r\n")).toEqual({ data: { name: "a" }, body: "body\n" });
    expect(splitFrontmatter("---\n---\nbody")).toEqual({ data: {}, body: "body" });
  });

  test("undefined without an opening or a closing fence", () => {
    expect(splitFrontmatter("name: a\n---\n")).toBeUndefined();
    expect(splitFrontmatter("---\nname: a\n")).toBeUndefined();
  });

  test("duplicate keys throw", () => {
    expect(() => splitFrontmatter("---\na: 1\na: 2\n---\n")).toThrow();
  });
});

describe("loadSpec", () => {
  test("a valid tree loads, with the defaults and mappings applied", async () => {
    const spec = await loadSpec(tree(GOOD));
    expect(spec.problems).toEqual([]);
    expect(spec.scorers).toEqual([
      {
        slug: "quality",
        name: "Quality",
        description: "Is it good.",
        workers: ["plan-worker"],
        model: "anthropic/claude-sonnet-5-5",
        labels: [
          { value: "good", score: 1 },
          { value: "bad", score: 0 },
        ],
        passingScore: 0.5,
        samplingRate: 100,
        rubric: "# Rubric\n\nJudge it.",
      },
    ]);
    expect(spec.suites).toHaveLength(1);
    const suite = spec.suites[0];
    expect(suite).toMatchObject({
      slug: "routing",
      name: "Routing",
      worker: "plan-worker",
      correctnessModel: "anthropic/claude-sonnet-5-5",
      configurations: [
        { name: "fable-opus", worker: { model: "anthropic/claude-fable-5-2", thinking: "high", prewalkInto: "anthropic/claude-opus-5-5" } },
        { name: "plain", worker: { model: "anthropic/claude-opus-5-5" } },
      ],
    });
    expect(suite?.tasks).toEqual([
      {
        slug: "first",
        title: "First",
        prompt: "Do the first bullet.",
        successCriteria: "Done when it works.",
        repo: "jamescarr/truebook",
        sha: SHA,
        planPath: "docs/plans/p.md",
        bullet: 3,
        base: "main",
      },
    ]);
  });

  test("a missing directory, or one with neither scorers nor benchmarks, is an empty tree", async () => {
    expect(await loadSpec(join(tmpdir(), "does-not-exist-spec"))).toEqual({ scorers: [], suites: [], problems: [] });
    expect(await loadSpec(tree({ "README.md": "hi" }))).toEqual({ scorers: [], suites: [], problems: [] });
  });

  test("symlinked scorer directories are not followed", async () => {
    const dir = tree({ "scorers/quality/scorer.md": scorer() });
    symlinkSync(join(dir, "scorers", "quality"), join(dir, "scorers", "alias"));
    const spec = await loadSpec(dir);
    expect(spec.scorers.map((s) => s.slug)).toEqual(["quality"]);
  });

  describe("scorers", () => {
    const only = (md: string) => ({ "scorers/quality/scorer.md": md });
    const P = "scorers/quality/scorer.md";

    test("S1: no frontmatter, unparsable YAML, a schema violation; x- keys are accepted, other keys are not", async () => {
      expect((await problems(only("# no frontmatter\n")))[0]).toStartWith(`${P}: unparsable frontmatter`);
      expect((await problems(only("---\na: 1\na: 2\n---\nbody")))[0]).toStartWith(`${P}: unparsable frontmatter`);
      expect(await problems(only(scorer({ extra: "foo: 1\n" })))).toEqual([`${P}: must NOT have additional properties (foo)`]);
      expect(await problems(only(scorer({ extra: "x-notes: 1\n" })))).toEqual([]);
      expect(await problems(only(scorer({ passingScore: 2 })))).toEqual([`${P}: /passingScore must be <= 1`]);
    });

    test("S2: an empty rubric", async () => {
      expect(await problems(only(scorer({ body: "  \n" })))).toEqual([`${P}: rubric (the Markdown body) is empty`]);
    });

    test("S3: stages and scopeMode are not supported", async () => {
      expect(await problems(only(scorer({ selector: "stages:\n  - review" })))).toEqual([`${P}: this runtime scores workers only`]);
      expect(await problems(only(scorer({ selector: "scopeMode: task" })))).toEqual([`${P}: this runtime scores workers only`]);
    });

    test("S4: a worker without a .rulesync/subagents file", async () => {
      expect(await problems(only(scorer({ selector: "workers:\n  - plan-worker\n  - ghost" })))).toEqual([
        `${P}: worker ghost has no .rulesync/subagents/ghost.md`,
      ]);
    });

    test("S5: model is required", async () => {
      expect(await problems(only(scorer({ model: null })))).toEqual([`${P}: model is required (there is no factory.yaml to inherit from)`]);
    });

    test("S6: two scorers with one name", async () => {
      expect(await problems({ "scorers/a/scorer.md": scorer(), "scorers/b/scorer.md": scorer() })).toEqual([
        "scorers/b/scorer.md: name \"Quality\" is also used by scorers/a/scorer.md",
      ]);
    });

    test("S7: duplicate label values, and labels that are all passing or all failing", async () => {
      const labels = (...rows: Array<[string, number]>) => rows.map(([v, s]) => `  - value: ${v}\n    score: ${s}`).join("\n");
      expect(await problems(only(scorer({ labels: labels(["a", 1], ["a", 0]) })))).toEqual([`${P}: label values must be unique`]);
      expect(await problems(only(scorer({ labels: labels(["a", 1], ["b", 0.9]) })))).toEqual([`${P}: no label scores below passingScore`]);
      expect(await problems(only(scorer({ labels: labels(["a", 0.4], ["b", 0.1]) })))).toEqual([`${P}: no label scores at or above passingScore`]);
    });
  });

  describe("benchmarks", () => {
    const S = "benchmarks/routing/suite.yaml";
    const T = "benchmarks/routing/tasks/first.yaml";
    const withSuite = (suite: string, t = task()) => ({ [S]: suite, "benchmarks/routing/tasks/first.yaml": t });

    test("B1: unparsable YAML and schema violations in a suite and in a task", async () => {
      expect((await problems(withSuite("name: a\nname: b\n")))[0]).toStartWith(`${S}: unparsable YAML`);
      expect(await problems(withSuite(`${SUITE}bogus: 1\n`))).toEqual([`${S}: must NOT have additional properties (bogus)`]);
      expect(await problems(withSuite(SUITE, task({ extra: "bogus: 1\n" })))).toEqual([`${T}: must NOT have additional properties (bogus)`]);
      expect(await problems(withSuite(SUITE, task({ extra: "x-note: 1\n" })))).toEqual([]);
    });

    test("B2: stage and scopeMode targets, and a worker without a file", async () => {
      const retarget = (line: string) => SUITE.replace("worker: plan-worker\ncorrectnessScorer", `${line}\ncorrectnessScorer`);
      expect(await problems(withSuite(retarget("stage: build")))).toEqual([`${S}: this runtime benchmarks one worker`]);
      expect(await problems(withSuite(retarget("scopeMode: task")))).toEqual([`${S}: this runtime benchmarks one worker`]);
      const ghost = SUITE.replace("worker: plan-worker\ncorrectnessScorer", "worker: ghost\ncorrectnessScorer");
      expect((await problems(withSuite(ghost)))[0]).toBe(`${S}: worker ghost has no .rulesync/subagents/ghost.md`);
    });

    test("B3: a listed task without a file, and a task file that is not listed", async () => {
      expect(await problems(withSuite(SUITE.replace("  - first", "  - first\n  - second")))).toEqual([`${S}: task second has no tasks/second.yaml`]);
      expect(await problems({ ...withSuite(SUITE), "benchmarks/routing/tasks/extra.yaml": task() })).toEqual([`${S}: tasks/extra.yaml is not listed in tasks`]);
    });

    test("B4: duplicate suite names and duplicate configuration names", async () => {
      expect(await problems({ ...withSuite(SUITE), "benchmarks/zeta/suite.yaml": SUITE.replace("tasks:\n  - first\n", "") })).toEqual([
        `benchmarks/zeta/suite.yaml: name "Routing" is also used by ${S}`,
      ]);
      expect(await problems(withSuite(SUITE.replace("name: plain", "name: fable-opus")))).toEqual([`${S}: duplicate configuration name "fable-opus"`]);
    });

    test("B5: one workers entry naming the suite's worker, with an omp harness", async () => {
      const two = SUITE.replace("  - name: plain\n    workers:\n", "  - name: plain\n    workers:\n      - worker: plan-worker\n        model: x/y\n");
      expect(await problems(withSuite(two))).toEqual([`${S}: configuration plain needs exactly one workers entry`]);
      expect(await problems(withSuite(SUITE.replace("      - worker: plan-worker\n        model", "      - worker: other\n        model")))).toEqual([
        `${S}: configuration plain: the workers entry must name plan-worker`,
      ]);
      expect(await problems(withSuite(SUITE.replace("type: omp", "type: claude")))).toEqual([`${S}: configuration fable-opus: harness.type must be omp`]);
      expect(await problems(withSuite(SUITE.replace("thinking: high", "thinking: [1]")))).toEqual([`${S}: configuration fable-opus: x-omp.thinking must be a string`]);
    });

    test("B6: correctnessScorer.model is required", async () => {
      expect(await problems(withSuite(SUITE.replace("  model: anthropic/claude-sonnet-5-5\n", "  runner: r\n")))).toEqual([`${S}: correctnessScorer.model is required`]);
    });

    test("B7: exactly one github.com ref and the x-omp fields", async () => {
      const two = `  - github.com:a/b@${SHA}\n  - github.com:c/d@${SHA}`;
      expect(await problems(withSuite(SUITE, task({ refs: two })))).toEqual([`${T}: startingRepoRefs must have exactly one entry`]);
      expect(await problems(withSuite(SUITE, task({ refs: `  - gitlab.com:a/b@${SHA}` })))).toEqual([
        `${T}: startingRepoRefs entry must be "github.com:<owner>/<repo>@<40-hex sha>"`,
      ]);
      expect(await problems(withSuite(SUITE, task({ xomp: "x-omp:\n  bullet: 0\n" })))).toEqual([
        `${T}: x-omp.planPath is required (a string)`,
        `${T}: x-omp.bullet is required (a positive integer)`,
        `${T}: x-omp.base is required (a string)`,
      ]);
    });
  });

  test("the repository's own factory/ tree is valid", async () => {
    const spec = await loadSpec(pathsFor(tmpdir()).spec);
    expect(spec.problems).toEqual([]);
    expect(spec.scorers.map((s) => s.slug)).toEqual(["acceptance", "code-quality", "efficiency"]);
  });
});

describe("specCheckCommand", () => {
  function ctxFor(spec: string): Ctx {
    return {
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      env: {},
      paths: pathsFor(tmpdir(), spec),
      now: () => 0,
      sleep: async () => {},
      progress: () => {},
      fetch: async () => {
        throw new Error("no network");
      },
      cwd: tmpdir(),
    };
  }

  test("prints the counts and exits 0 for a valid tree", async () => {
    const dir = tree(GOOD);
    const outcome = await specCheckCommand([], ctxFor(dir));
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["SPEC: ok 1 scorers, 1 suites, 1 tasks"]);
  });

  test("prints one SPEC: error line per problem and exits 4; --dir overrides the default", async () => {
    const bad = tree({ "scorers/quality/scorer.md": scorer({ model: null, body: "" }) });
    const outcome = await specCheckCommand(["--dir", bad], ctxFor(tree(GOOD)));
    expect(outcome.code).toBe(4);
    expect(outcome.lines).toEqual([
      "SPEC: error scorers/quality/scorer.md: rubric (the Markdown body) is empty",
      "SPEC: error scorers/quality/scorer.md: model is required (there is no factory.yaml to inherit from)",
    ]);
  });
});
