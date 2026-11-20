import { type Command, type Ctx, type Outcome, ghRepo, parseCommandArgs, run } from "./ctx.ts";

/** What `factory risk` decided about one PR's files. */
export interface RiskReport {
  lowRisk: boolean;
  /** Low-risk classes at least one file fell into, sorted. */
  classes: string[];
  /** Files in no class: what a human has to look at. */
  offending: string[];
}

const DEPS_LOCKFILE = "**/{mix.lock,package-lock.json,bun.lock,uv.lock,Cargo.lock,go.sum,Gemfile.lock,composer.lock}";
const DEPS_MANIFEST = "**/{mix.exs,package.json,pyproject.toml,Cargo.toml,go.mod,Gemfile,composer.json}";

const CI_GLOBS = [
  ".github/**",
  ".mise.toml",
  "mise.toml",
  ".mise/**",
  ".credo.exs",
  ".formatter.exs",
  ".dialyzer_ignore.exs",
  ".sobelow-conf",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".tool-versions",
];
/** Deploy-shaped workflows are never low risk, whatever else they touch. */
const CI_DEPLOY_GLOBS = [".github/workflows/*{deploy,release,publish}*"];
const TEST_GLOBS = [
  "{test,tests}/**",
  "**/{test,tests}/**",
  "**/*_test.{exs,go,py}",
  "**/test_*.py",
  "**/*.{test,spec}.{ts,js}",
];
const DOC_GLOBS = ["docs/**", "**/*.md"];
/** Prose that ships to users (README, changelog, site, marketing) is decided by the owner, not CI. */
const DOC_EXCLUDED_GLOBS = ["**/README.md", "CHANGELOG.md", "LICENSE*", "docs-site/**", "content/**", "marketing/**"];

function matcher(...patterns: string[]): (path: string) => boolean {
  const globs = patterns.map((pattern) => new Bun.Glob(pattern));
  return (path) => globs.some((glob) => glob.match(path));
}

/**
 * Sort a PR's files into the classes an agent may land unattended. Dependency bumps are
 * all-or-nothing: one lockfile plus nothing but manifests. Docs only count in private repos.
 */
export function classifyFiles(paths: string[], isPrivate: boolean): RiskReport {
  const isLockfile = matcher(DEPS_LOCKFILE);
  const isManifest = matcher(DEPS_MANIFEST);
  const isDeps = paths.length > 0 && paths.some(isLockfile) && paths.every((p) => isLockfile(p) || isManifest(p));
  const isCi = matcher(...CI_GLOBS);
  const isCiDeploy = matcher(...CI_DEPLOY_GLOBS);
  const isTest = matcher(...TEST_GLOBS);
  const isDoc = matcher(...DOC_GLOBS);
  const isDocExcluded = matcher(...DOC_EXCLUDED_GLOBS);

  const classes = new Set<string>();
  const offending: string[] = [];
  for (const path of paths) {
    if (isDeps) classes.add("deps");
    else if (isCi(path) && !isCiDeploy(path)) classes.add("ci");
    else if (isTest(path)) classes.add("tests");
    else if (isPrivate && isDoc(path) && !isDocExcluded(path)) classes.add("docs");
    else offending.push(path);
  }
  return { lowRisk: paths.length > 0 && offending.length === 0, classes: [...classes].sort(), offending };
}

const USAGE = "usage: factory risk <pr> [--repo <dir>]";

export const riskCommand: Command = async (args, ctx): Promise<Outcome> => {
  const { positionals, values } = parseCommandArgs(args, USAGE, { repo: { type: "string" } }, { min: 1, max: 1 });
  const pr = positionals[0] ?? "";
  const repo = await ghRepo(ctx, typeof values.repo === "string" ? values.repo : undefined);
  const files = await prFiles(ctx, repo.root, repo.nameWithOwner, pr);
  const report = classifyFiles(files, repo.isPrivate);
  const line = report.lowRisk
    ? `RISK: low-risk classes=${report.classes.join(",")}`
    : `RISK: needs-human ${report.offending.slice(0, 5).join(" ") || "(no files)"}`;
  return { code: report.lowRisk ? 0 : 40, lines: [line], json: { pr, ...report } };
};

/**
 * Every path the PR touches, paginated (`gh pr view --json files` stops at 100), including the old path of
 * a rename so that moving `lib/x.ex` to `test/x.ex` is judged by both ends.
 */
async function prFiles(ctx: Ctx, root: string, nameWithOwner: string, pr: string): Promise<string[]> {
  const number = /^\d+$/.test(pr)
    ? pr
    : (await run(ctx, "gh", ["pr", "view", pr, "--json", "number", "-q", ".number"], { cwd: root })).trim();
  const out = await run(
    ctx,
    "gh",
    [
      "api",
      `repos/${nameWithOwner}/pulls/${number}/files`,
      "--paginate",
      "--jq",
      ".[] | .filename, (.previous_filename // empty)",
    ],
    { cwd: root },
  );
  return [...new Set(out.split("\n").filter((path) => path !== ""))];
}
