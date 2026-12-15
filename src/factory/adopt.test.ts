import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { adoptCommand } from "./adopt.ts";
import { type Ctx, pathsFor, reposFile } from "./ctx.ts";
import type { Exec } from "./exec.ts";
import { LABELS } from "./items.ts";

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Fixture {
  home: string;
  root: string;
  ctx: Ctx;
  seen: string[][];
  /** `cwd` of each entry in `seen`, same order. */
  cwds: Array<string | undefined>;
}

const ALL_LABELS = LABELS.map((label) => label.name);

/** A checkout with the three habits `adopt` reports on, and a gh that answers for it. */
async function fixture(
  opts: {
    deleteBranchOnMerge?: boolean;
    agents?: string | false;
    mise?: string | false;
    labels?: string[];
    worktree?: boolean;
  } = {},
): Promise<Fixture> {
  const home = await mkdtemp(join(tmpdir(), "factory-adopt-"));
  tempDirs.push(home);
  const root = join(home, "proj");
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await writeFile(join(root, ".github", "workflows", "ci.yml"), "on: pull_request\njobs: {}\n");
  if (opts.agents !== false) await writeFile(join(root, "AGENTS.md"), `${opts.agents ?? "## Worktrees\n- setup\n"}`);
  if (opts.mise !== false) {
    await writeFile(join(root, ".mise.toml"), `${opts.mise ?? '[tasks.check]\nrun = "mix test"\n'}`);
  }
  const labels = opts.labels ?? ALL_LABELS;
  const seen: string[][] = [];
  const cwds: Array<string | undefined> = [];
  const exec: Exec = async (cmd, args, execOpts) => {
    seen.push([cmd, ...args]);
    cwds.push(execOpts?.cwd);
    if (cmd === "git" && args[2] === "rev-parse" && args[4] === "--git-common-dir") {
      // A worktree's common dir is the main checkout's .git; a plain checkout's is its own.
      return { code: 0, stdout: `${join(opts.worktree === true ? join(home, "proj") : (args[1] ?? ""), ".git")}\n`, stderr: "" };
    }
    if (cmd === "git" && args[2] === "rev-parse") return { code: 0, stdout: `${args[1]}\n`, stderr: "" };
    if (cmd === "gh" && args[0] === "repo" && args[1] === "view") {
      const repo = { nameWithOwner: "me/app", defaultBranchRef: { name: "main" }, isPrivate: true };
      return { code: 0, stdout: JSON.stringify(repo), stderr: "" };
    }
    if (cmd === "gh" && args[0] === "api") {
      return { code: 0, stdout: `${opts.deleteBranchOnMerge === true}\n`, stderr: "" };
    }
    if (cmd === "gh" && args[0] === "repo" && args[1] === "edit") return { code: 0, stdout: "", stderr: "" };
    if (cmd === "gh" && args[0] === "label" && args[1] === "list") {
      return { code: 0, stdout: JSON.stringify(labels.map((name) => ({ name }))), stderr: "" };
    }
    if (cmd === "gh" && args[0] === "label" && args[1] === "create") return { code: 0, stdout: "", stderr: "" };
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
      throw new Error("adopt never fetches");
    },
    cwd: home,
  };
  return { home, root, ctx, seen, cwds };
}

async function reposIn(ctx: Ctx): Promise<string[]> {
  const doc = parseYaml(await readFile(reposFile(ctx), "utf8")) as { repos?: Array<{ path?: string }> };
  return (doc.repos ?? []).map((entry) => entry.path ?? "");
}

describe("adoptCommand", () => {
  test("registers the checkout under ~ and reports what it still lacks", async () => {
    const { ctx, root, seen } = await fixture();
    const outcome = await adoptCommand(["proj"], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual([
      "delete_branch_on_merge: off",
      "pr workflow: yes",
      "AGENTS.md worktrees: yes",
      "mise check task: yes",
      "labels: missing 0 (rerun with --apply)",
      "ADOPT: registered ~/proj",
    ]);
    expect(await reposIn(ctx)).toEqual(["~/proj"]);
    const api = seen.find((argv) => argv[1] === "api");
    expect(api).toEqual(["gh", "api", "repos/me/app", "--jq", ".delete_branch_on_merge"]);
    expect(seen.some((argv) => argv[1] === "edit")).toBe(false);
    expect(root).toBe(join(ctx.paths.home, "proj"));
  });

  test("adopting twice registers one entry and says so", async () => {
    const { ctx } = await fixture();
    await adoptCommand(["proj"], ctx);
    const second = await adoptCommand(["proj"], ctx);
    expect(second.lines.at(-1)).toBe("ADOPT: already registered ~/proj");
    expect(await reposIn(ctx)).toEqual(["~/proj"]);
  });

  test("adopting from a worktree registers the main checkout, once", async () => {
    const { ctx, home } = await fixture({ worktree: true });
    await mkdir(join(home, "workspaces", "proj", "feature"), { recursive: true });
    const fromWorktree = await adoptCommand(["workspaces/proj/feature"], ctx);
    expect(fromWorktree.lines.at(-1)).toBe("ADOPT: registered ~/proj");
    expect(fromWorktree.lines).toContain("AGENTS.md worktrees: yes");
    const again = await adoptCommand(["proj"], ctx);
    expect(again.lines.at(-1)).toBe("ADOPT: already registered ~/proj");
    expect(await reposIn(ctx)).toEqual(["~/proj"]);
  });

  test("keeps the entries already in repos.yml", async () => {
    const { ctx, root } = await fixture();
    await mkdir(ctx.paths.conf, { recursive: true });
    await writeFile(reposFile(ctx), "repos:\n  - path: ~/other\n");
    await adoptCommand([root], ctx);
    expect(await reposIn(ctx)).toEqual(["~/other", "~/proj"]);
  });

  test("--apply turns delete-branch-on-merge on and says it set it", async () => {
    const { ctx, seen } = await fixture();
    const outcome = await adoptCommand(["proj", "--apply"], ctx);
    expect(outcome.lines[0]).toBe("delete_branch_on_merge: on (set)");
    expect(seen).toContainEqual(["gh", "repo", "edit", "me/app", "--delete-branch-on-merge"]);
    expect(outcome.json).toMatchObject({ applied: true, deleteBranchOnMerge: true });
  });

  test("--apply leaves an already-on repo alone", async () => {
    const { ctx, seen } = await fixture({ deleteBranchOnMerge: true });
    const outcome = await adoptCommand(["proj", "--apply"], ctx);
    expect(outcome.lines[0]).toBe("delete_branch_on_merge: on");
    expect(seen.some((argv) => argv[1] === "edit")).toBe(false);
  });

  test("reports missing files instead of guessing", async () => {
    const { ctx, root } = await fixture({ agents: false, mise: false });
    await rm(join(root, ".github"), { recursive: true, force: true });
    const outcome = await adoptCommand([root], ctx);
    expect(outcome.lines).toEqual([
      "delete_branch_on_merge: off",
      "pr workflow: no",
      "AGENTS.md worktrees: missing",
      "mise check task: missing",
      "labels: missing 0 (rerun with --apply)",
      "ADOPT: registered ~/proj",
    ]);
  });

  test("an AGENTS.md without a Worktrees section is reported as no", async () => {
    const { ctx, root } = await fixture({ agents: "# App\n\nRun mise run check.\n" });
    const outcome = await adoptCommand([root], ctx);
    expect(outcome.lines[2]).toBe("AGENTS.md worktrees: no");
  });

  test("reports the queue labels the repo lacks without creating anything", async () => {
    const { ctx, root, seen } = await fixture({ labels: ["factory"] });
    const outcome = await adoptCommand([root], ctx);
    expect(outcome.lines[4]).toBe(`labels: missing ${LABELS.length - 1} (rerun with --apply)`);
    expect(outcome.json).toMatchObject({
      labels: { present: 1, missing: LABELS.length - 1, ensured: 0 },
    });
    expect(seen.some((argv) => argv[0] === "gh" && argv[1] === "label" && argv[2] === "create")).toBe(false);
  });

  test("--apply creates every queue label in the repository with --force", async () => {
    const { ctx, root, seen, cwds } = await fixture({ labels: ["factory"] });
    const outcome = await adoptCommand([root, "--apply"], ctx);
    expect(outcome.lines[4]).toBe(`labels: ${LABELS.length} ensured`);
    expect(outcome.json).toMatchObject({
      labels: { present: LABELS.length, missing: 0, ensured: LABELS.length },
    });

    const creates = seen.filter((argv) => argv[0] === "gh" && argv[1] === "label" && argv[2] === "create");
    expect(creates).toHaveLength(LABELS.length);
    expect(creates[0]).toEqual([
      "gh",
      "label",
      "create",
      "factory",
      "--color",
      "5319e7",
      "--description",
      "Work the factory may dispatch",
      "--force",
    ]);
    for (const create of creates) {
      expect(cwds[seen.indexOf(create)]).toBe(root);
    }
  });
});
