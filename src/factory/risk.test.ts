import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import type { Exec } from "./exec.ts";
import { classifyFiles, riskCommand } from "./risk.ts";

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Call {
  argv: string[];
  cwd?: string;
}

/** A ctx whose git and gh answers describe one PR in one repo; `files` is the API's path-per-line output. */
async function commandCtx(opts: { isPrivate: boolean; files: string[] }): Promise<{ ctx: Ctx; seen: Call[] }> {
  const home = await mkdtemp(join(tmpdir(), "factory-risk-"));
  tempDirs.push(home);
  const root = join(home, "app");
  const seen: Call[] = [];
  const exec: Exec = async (cmd, args, execOpts) => {
    seen.push({ argv: [cmd, ...args], cwd: execOpts?.cwd });
    if (cmd === "git" && args[2] === "rev-parse") return { code: 0, stdout: `${root}\n`, stderr: "" };
    if (cmd === "gh" && args[0] === "repo") {
      const repo = { nameWithOwner: "me/app", defaultBranchRef: { name: "main" }, isPrivate: opts.isPrivate };
      return { code: 0, stdout: JSON.stringify(repo), stderr: "" };
    }
    if (cmd === "gh" && args[0] === "api") {
      return { code: 0, stdout: opts.files.map((path) => `${path}\n`).join(""), stderr: "" };
    }
    return { code: 127, stdout: "", stderr: `unstubbed: ${[cmd, ...args].join(" ")}` };
  };
  const ctx: Ctx = {
    exec,
    env: {},
    paths: pathsFor(home),
    now: () => 0,
    sleep: async () => {},
    progress: () => {},
    fetch: async () => {
      throw new Error("risk never fetches");
    },
    cwd: home,
  };
  return { ctx, seen };
}

describe("classifyFiles", () => {
  test("a dependency bump that carries a lockfile is deps, even with manifests beside it", () => {
    expect(classifyFiles(["bun.lock", "package.json"], true)).toEqual({
      lowRisk: true,
      classes: ["deps"],
      offending: [],
    });
    expect(classifyFiles(["bun.lock"], true)).toEqual({ lowRisk: true, classes: ["deps"], offending: [] });
    expect(classifyFiles(["apps/web/mix.lock", "apps/web/mix.exs"], false)).toEqual({
      lowRisk: true,
      classes: ["deps"],
      offending: [],
    });
  });

  test("a manifest on its own is not a dependency bump", () => {
    expect(classifyFiles(["package.json"], true)).toEqual({
      lowRisk: false,
      classes: [],
      offending: ["package.json"],
    });
  });

  test("CI config is its own class but a deploy workflow never is", () => {
    expect(classifyFiles([".github/workflows/ci.yml", ".gitignore", ".mise.toml"], true)).toEqual({
      lowRisk: true,
      classes: ["ci"],
      offending: [],
    });
    expect(classifyFiles([".github/workflows/deploy-prod.yml"], true)).toEqual({
      lowRisk: false,
      classes: [],
      offending: [".github/workflows/deploy-prod.yml"],
    });
    expect(classifyFiles([".github/workflows/release.yml"], true).lowRisk).toBe(false);
    expect(classifyFiles([".github/workflows/publish-docs.yaml"], true).lowRisk).toBe(false);
  });

  test("test files count wherever they live", () => {
    const paths = ["test/app_test.exs", "tests/test_views.py", "lib/app_test.go", "src/util.test.ts", "a/b.spec.js"];
    for (const path of paths) {
      expect(classifyFiles([path], false)).toEqual({ lowRisk: true, classes: ["tests"], offending: [] });
    }
  });

  test("docs are low risk only in a private repo", () => {
    expect(classifyFiles(["docs/guide.md", "docs/img/diagram.png"], true)).toEqual({
      lowRisk: true,
      classes: ["docs"],
      offending: [],
    });
    expect(classifyFiles(["docs/guide.md"], false)).toEqual({
      lowRisk: false,
      classes: [],
      offending: ["docs/guide.md"],
    });
  });

  test("READMEs, changelogs and site content are prose the owner decides", () => {
    expect(classifyFiles(["README.md"], true).lowRisk).toBe(false);
    expect(classifyFiles(["app/README.md"], true).lowRisk).toBe(false);
    expect(classifyFiles(["CHANGELOG.md"], true).lowRisk).toBe(false);
    expect(classifyFiles(["docs-site/index.md"], true).lowRisk).toBe(false);
    expect(classifyFiles(["marketing/copy.md"], true).lowRisk).toBe(false);
    expect(classifyFiles(["content/blog.md"], true).lowRisk).toBe(false);
  });

  test("one file in no class is enough to need a human", () => {
    expect(classifyFiles(["test/a_test.exs", "lib/app.ex"], true)).toEqual({
      lowRisk: false,
      classes: ["tests"],
      offending: ["lib/app.ex"],
    });
    expect(classifyFiles([], true)).toEqual({ lowRisk: false, classes: [], offending: [] });
  });
});

describe("riskCommand", () => {
  test("reports the classes of a low-risk PR and exits 0", async () => {
    const { ctx, seen } = await commandCtx({ isPrivate: true, files: [".github/workflows/ci.yml", "docs/x.md"] });
    const outcome = await riskCommand(["12"], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["RISK: low-risk classes=ci,docs"]);
    const filesCall = seen.find((call) => call.argv[1] === "api");
    expect(filesCall?.argv).toEqual([
      "gh",
      "api",
      "repos/me/app/pulls/12/files",
      "--paginate",
      "--jq",
      ".[] | .filename, (.previous_filename // empty)",
    ]);
    expect(filesCall?.cwd).toBe(join(ctx.paths.home, "app"));
  });

  test("prints at most five offending paths and exits 40", async () => {
    const files = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"];
    const { ctx } = await commandCtx({ isPrivate: true, files });
    const outcome = await riskCommand(["7"], ctx);
    expect(outcome.code).toBe(40);
    expect(outcome.lines).toEqual(["RISK: needs-human src/a.ts src/b.ts src/c.ts src/d.ts src/e.ts"]);
  });

  test("a PR with no files needs a human rather than passing the gate", async () => {
    const { ctx } = await commandCtx({ isPrivate: true, files: [] });
    const outcome = await riskCommand(["7"], ctx);
    expect(outcome.code).toBe(40);
    expect(outcome.lines).toEqual(["RISK: needs-human (no files)"]);
  });

  test("a rename out of app code is judged by its old path too", async () => {
    // The API lists test/app_test.exs (filename) and lib/app.ex (previous_filename) for one rename.
    const { ctx } = await commandCtx({ isPrivate: true, files: ["test/app_test.exs", "lib/app.ex"] });
    const outcome = await riskCommand(["9"], ctx);
    expect(outcome.code).toBe(40);
    expect(outcome.lines).toEqual(["RISK: needs-human lib/app.ex"]);
  });
});
