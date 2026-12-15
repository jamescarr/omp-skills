import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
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
  runJson,
} from "./ctx.ts";
import { LABELS } from "./items.ts";

/** The queue labels in one repository, as the labels the factory needs and as `--apply` left them. */
export interface LabelReport {
  /** Labels of `LABELS` the repository already had. */
  present: number;
  /** Labels of `LABELS` it lacked; 0 once `--apply` ran. */
  missing: number;
  /** Labels `--apply` created or refreshed; 0 without it. */
  ensured: number;
}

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
  labels: LabelReport;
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

/**
 * The checkout every worktree hangs off. Loops run in worktrees (`~/orca/workspaces/<repo>/<name>`
 * is one of `~/orca/<repo>`), and repos.yml lists checkouts, not worktrees: registering the worktree
 * would add a second row for the same repository and leave a dead entry when Orca removes it.
 */
async function mainCheckout(ctx: Ctx, root: string): Promise<string> {
  const common = (await run(ctx, "git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  return basename(common) === ".git" ? dirname(common) : root;
}

const USAGE = "usage: factory adopt <dir> [--apply]";

interface LabelRow {
  name: string;
}

/** Without `--apply`: one `gh label list`, and the queue labels the repository lacks. */
async function countLabels(ctx: Ctx, root: string): Promise<LabelReport> {
  const rows = await runJson<LabelRow[]>(ctx, "gh", ["label", "list", "--json", "name", "--limit", "200"], {
    cwd: root,
  });
  const names = new Set(rows.map((row) => row.name));
  const missing = LABELS.filter((label) => !names.has(label.name)).length;
  return { present: LABELS.length - missing, missing, ensured: 0 };
}

/**
 * `--apply`: create every queue label in the repository. `gh label create … --force` updates one that
 * already exists, so this is safe to repeat and a repository that has none is fixed by the same call.
 */
async function ensureLabels(ctx: Ctx, root: string): Promise<LabelReport> {
  for (const label of LABELS) {
    await run(
      ctx,
      "gh",
      ["label", "create", label.name, "--color", label.color, "--description", label.description, "--force"],
      { cwd: root },
    );
  }
  return { present: LABELS.length, missing: 0, ensured: LABELS.length };
}

export const adoptCommand: Command = async (args, ctx): Promise<Outcome> => {
  const { positionals, values } = parseCommandArgs(args, USAGE, { apply: { type: "boolean" } }, { min: 1, max: 1 });
  const apply = values.apply === true;
  const repo = await ghRepo(ctx, resolveDir(ctx, positionals[0] ?? ""));
  const root = await mainCheckout(ctx, repo.root);
  const home = ctx.paths.home;
  const inside = root.startsWith(`${home}/`) ? root.slice(home.length) : undefined;
  const path = root === home ? "~" : inside === undefined ? root : `~${inside}`;

  const alreadyRegistered = (await registeredRepos(ctx)).includes(root);
  if (!alreadyRegistered) await register(ctx, path);

  const apiArgs = ["api", `repos/${repo.nameWithOwner}`, "--jq", ".delete_branch_on_merge"];
  const current = (await run(ctx, "gh", apiArgs, { cwd: repo.root })).trim() === "true";
  let deleteBranchOnMerge = current;
  if (!current && apply) {
    await run(ctx, "gh", ["repo", "edit", repo.nameWithOwner, "--delete-branch-on-merge"], { cwd: repo.root });
    deleteBranchOnMerge = true;
  }
  const applied = apply && !current;
  const prWorkflow = await hasPrWorkflow(root);
  const agentsWorktrees = await fileState(root, "AGENTS.md", "Worktrees");
  const miseCheck = await fileState(root, ".mise.toml", "[tasks.check]");

  const labels = apply ? await ensureLabels(ctx, repo.root) : await countLabels(ctx, repo.root);

  return {
    code: 0,
    lines: [
      `delete_branch_on_merge: ${applied ? "on (set)" : deleteBranchOnMerge ? "on" : "off"}`,
      `pr workflow: ${prWorkflow ? "yes" : "no"}`,
      `AGENTS.md worktrees: ${agentsWorktrees}`,
      `mise check task: ${miseCheck}`,
      labels.ensured > 0
        ? `labels: ${labels.ensured} ensured`
        : `labels: missing ${labels.missing} (rerun with --apply)`,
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
      labels,
    } satisfies AdoptReport,
  };
};
