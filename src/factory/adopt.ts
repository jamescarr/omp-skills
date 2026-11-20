import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  type Command,
  type Ctx,
  type Outcome,
  ghRepo,
  parseCommandArgs,
  registeredRepos,
  reposFile,
  resolveDir,
  run,
} from "./ctx.ts";

/** What `factory adopt` found in one repository, and whether it changed it. */
export interface AdoptReport {
  /** Checkout path as written to CONF/repos.yml, home collapsed to `~`. */
  path: string;
  alreadyRegistered: boolean;
  deleteBranchOnMerge: boolean;
  /** `--apply` turned delete-branch-on-merge on. */
  applied: boolean;
  prWorkflow: boolean;
  agentsWorktrees: "yes" | "no" | "missing";
  miseCheck: "yes" | "no" | "missing";
}

async function hasPrWorkflow(root: string): Promise<boolean> {
  const glob = new Bun.Glob(".github/workflows/*.{yml,yaml}");
  for await (const rel of glob.scan({ cwd: root })) {
    const text = await readFile(join(root, rel), "utf8").catch(() => "");
    if (text.includes("pull_request")) return true;
  }
  return false;
}

async function fileState(root: string, rel: string, needle: string): Promise<"yes" | "no" | "missing"> {
  const file = join(root, rel);
  if (!existsSync(file)) return "missing";
  return (await readFile(file, "utf8")).includes(needle) ? "yes" : "no";
}

/** Add `{path}` to CONF/repos.yml, keeping every entry already there. */
async function register(ctx: Ctx, path: string): Promise<void> {
  const file = reposFile(ctx);
  const raw = existsSync(file) ? await readFile(file, "utf8") : "";
  const doc = ((raw.trim() === "" ? {} : parseYaml(raw)) ?? {}) as Record<string, unknown>;
  const repos = Array.isArray(doc.repos) ? doc.repos : [];
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, stringifyYaml({ ...doc, repos: [...repos, { path }] }));
}

const USAGE = "usage: factory adopt <dir> [--apply]";

export const adoptCommand: Command = async (args, ctx): Promise<Outcome> => {
  const { positionals, values } = parseCommandArgs(args, USAGE, { apply: { type: "boolean" } }, { min: 1, max: 1 });
  const apply = values.apply === true;
  const repo = await ghRepo(ctx, resolveDir(ctx, positionals[0] ?? ""));
  const home = ctx.paths.home;
  const inside = repo.root.startsWith(`${home}/`) ? repo.root.slice(home.length) : undefined;
  const path = repo.root === home ? "~" : inside === undefined ? repo.root : `~${inside}`;

  const alreadyRegistered = (await registeredRepos(ctx)).includes(repo.root);
  if (!alreadyRegistered) await register(ctx, path);

  const apiArgs = ["api", `repos/${repo.nameWithOwner}`, "--jq", ".delete_branch_on_merge"];
  const current = (await run(ctx, "gh", apiArgs, { cwd: repo.root })).trim() === "true";
  let deleteBranchOnMerge = current;
  if (!current && apply) {
    await run(ctx, "gh", ["repo", "edit", repo.nameWithOwner, "--delete-branch-on-merge"], { cwd: repo.root });
    deleteBranchOnMerge = true;
  }
  const applied = apply && !current;
  const prWorkflow = await hasPrWorkflow(repo.root);
  const agentsWorktrees = await fileState(repo.root, "AGENTS.md", "Worktrees");
  const miseCheck = await fileState(repo.root, ".mise.toml", "[tasks.check]");

  return {
    code: 0,
    lines: [
      `delete_branch_on_merge: ${applied ? "on (set)" : deleteBranchOnMerge ? "on" : "off"}`,
      `pr workflow: ${prWorkflow ? "yes" : "no"}`,
      `AGENTS.md worktrees: ${agentsWorktrees}`,
      `mise check task: ${miseCheck}`,
      `ADOPT: ${alreadyRegistered ? "already registered" : "registered"} ${path}`,
    ],
    json: {
      path,
      alreadyRegistered,
      deleteBranchOnMerge,
      applied,
      prWorkflow,
      agentsWorktrees,
      miseCheck,
    } satisfies AdoptReport,
  };
};
