import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type Command,
  type Ctx,
  expandHome,
  Fail,
  ghRepo,
  parseCommandArgs,
  resolveDir,
  run,
  runJson,
  UsageError,
} from "./ctx.ts";

const BULLET_LINE = /^\s*[-*] \[([ xX])\] (.*)$/;
const HEADING_LINE = /^#{1,6}\s/;
/** `(after: 2, 5)` — the only ordering `/plan-loop` reads. */
const AFTER_TAG = /\(\s*after:\s*([\d,\s]*)\)/i;
/** `[lite]` in the bullet line: `/plan-loop` hands the bullet to `plan-worker-lite`. */
const LITE_TAG = /\[lite\]/i;
const DONE_WHEN = /done when/i;
const ACCEPT_HEADING = /^#{2,4}\s+(\d+)\.\s/;
/** Where a repository states its load model and its rules for reads; a plan there carries `## Architecture`. */
export const ARCHITECTURE_FILE = "docs/product/architecture.md";
const ARCHITECTURE_HEADING = /^##\s+Architecture\b/m;

export interface Bullet {
  /** 1-based position in file order. */
  n: number;
  /** Bullet text with the `(after: …)` tag removed. */
  text: string;
  checked: boolean;
  /** Bullet ordinals this bullet waits for. */
  after: number[];
  /** `[lite]` in the bullet line: applied by `plan-worker-lite`. */
  lite: boolean;
  /** Bullet line plus the following lines, up to the next bullet, heading or EOF. */
  block: string;
}

export type BulletState =
  | "done"
  | "ready"
  | "waiting"
  | "blocked: bad after tag"
  | `blocked: depends on ${number}`;

export interface StatedBullet extends Bullet {
  state: BulletState;
}

export interface PlanProblem {
  code: "E1" | "E2" | "E3" | "E4" | "E5";
  /** 0 when the problem is not about a single bullet (E1, E4, E5). */
  bullet: number;
  message: string;
}

/** Checklist bullets with their blocks, numbered 1..N in file order. */
export function parsePlan(content: string): Bullet[] {
  const bullets: Bullet[] = [];
  let open: { bullet: Bullet; lines: string[] } | undefined;
  const close = (): void => {
    if (open) open.bullet.block = open.lines.join("\n");
    open = undefined;
  };
  for (const line of content.split("\n")) {
    const match = BULLET_LINE.exec(line);
    if (match) {
      close();
      const raw = match[2] ?? "";
      const tag = AFTER_TAG.exec(raw);
      const bullet: Bullet = {
        n: bullets.length + 1,
        text: (tag ? raw.replace(AFTER_TAG, "") : raw).replace(/\s+/g, " ").trim(),
        checked: (match[1] ?? "").toLowerCase() === "x",
        after: tag ? (tag[1] ?? "").split(/[,\s]+/).filter((part) => /^\d+$/.test(part)).map(Number) : [],
        lite: LITE_TAG.test(raw),
        block: "",
      };
      bullets.push(bullet);
      open = { bullet, lines: [line] };
      continue;
    }
    if (HEADING_LINE.test(line)) close();
    else open?.lines.push(line);
  }
  close();
  return bullets;
}

/**
 * The `## <n>. …` section of a plan (heading level 2–4): from that heading line to the next heading of
 * the same or a higher level, ignoring `#` lines inside code fences. Plans put a bullet's long proof
 * there; `""` when the plan has no such heading.
 */
export function acceptanceSection(content: string, n: number): string {
  const opener = new RegExp(`^(#{2,4})\\s+${n}\\.\\s`);
  const lines = content.split("\n");
  let level = 0;
  let fenced = false;
  const section: string[] = [];
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (level === 0) {
      const match = fenced ? null : opener.exec(line);
      if (match === null) continue;
      level = (match[1] ?? "").length;
    } else if (!fenced) {
      const heading = /^(#{1,6})\s/.exec(line);
      if (heading !== null && (heading[1] ?? "").length <= level) break;
    }
    section.push(line);
  }
  return section.join("\n").trim();
}

function reaches(byN: Map<number, Bullet>, from: Bullet, target: number): boolean {
  const seen = new Set<number>();
  const stack = [...from.after];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (n === target) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    const next = byN.get(n);
    if (next) stack.push(...next.after);
  }
  return false;
}

/** Bullets whose `after` list cannot be resolved, with the reason (the E2 set). */
export function afterProblems(bullets: Bullet[]): Map<number, string> {
  const byN = new Map(bullets.map((bullet) => [bullet.n, bullet]));
  const problems = new Map<number, string>();
  const add = (n: number, message: string): void => {
    if (!problems.has(n)) problems.set(n, message);
  };
  for (const bullet of bullets) {
    for (const after of bullet.after) {
      if (after === bullet.n) add(bullet.n, "the after tag names the bullet itself");
      else if (!byN.has(after)) add(bullet.n, `after ${after} is not a bullet`);
    }
  }
  for (const bullet of bullets) {
    if (problems.has(bullet.n)) continue;
    if (reaches(byN, bullet, bullet.n)) add(bullet.n, "the after chain loops back to this bullet");
  }
  return problems;
}

/** Every bullet with its state; `blocked` propagates through `after` chains. */
export function bulletStates(bullets: Bullet[]): StatedBullet[] {
  const problems = afterProblems(bullets);
  const byN = new Map(bullets.map((bullet) => [bullet.n, bullet]));
  const states = new Map<number, BulletState>();
  const stateOf = (n: number): BulletState => {
    const known = states.get(n);
    if (known !== undefined) return known;
    const bullet = byN.get(n);
    if (bullet === undefined) return "blocked: bad after tag";
    let state: BulletState;
    if (bullet.checked) state = "done";
    else if (problems.has(n)) state = "blocked: bad after tag";
    else {
      const prereqs = [...bullet.after].sort((a, b) => a - b);
      const blocked = prereqs.find((prereq) => stateOf(prereq).startsWith("blocked"));
      if (blocked !== undefined) state = `blocked: depends on ${blocked}`;
      else if (prereqs.some((prereq) => stateOf(prereq) !== "done")) state = "waiting";
      else state = "ready";
    }
    states.set(n, state);
    return state;
  };
  return bullets.map((bullet) => ({ ...bullet, state: stateOf(bullet.n) }));
}

/** Whether `origin/<base>` has the architecture file. */
export async function architectureOnBase(ctx: Ctx, root: string, base: string): Promise<boolean> {
  const found = await ctx.exec("git", ["-C", root, "cat-file", "-e", `origin/${base}:${ARCHITECTURE_FILE}`]);
  return found.code === 0;
}

/** Whether the checkout holding `planPath` has the architecture file: the nearest directory above it with a `.git` entry decides. */
export function architectureBeside(planPath: string): boolean {
  for (let dir = dirname(resolve(planPath)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return existsSync(join(dir, ARCHITECTURE_FILE));
    if (dirname(dir) === dir) return false;
  }
}

/**
 * Lint errors in file order; an empty list means `/plan-loop` may walk the plan. `architecture` says the
 * repository has `ARCHITECTURE_FILE`: a plan that has not started then carries an `## Architecture` section.
 */
export function lintPlan(content: string, options: { architecture?: boolean } = {}): PlanProblem[] {
  const bullets = parsePlan(content);
  if (bullets.length === 0) return [{ code: "E1", bullet: 0, message: "no checklist bullets (`- [ ] …`) found" }];
  const problems: PlanProblem[] = [];
  for (const [bullet, message] of afterProblems(bullets)) problems.push({ code: "E2", bullet, message });
  const accepted = new Set<number>();
  for (const line of content.split("\n")) {
    const heading = ACCEPT_HEADING.exec(line);
    if (heading?.[1] !== undefined) accepted.add(Number(heading[1]));
  }
  for (const bullet of bullets) {
    if (bullet.checked || DONE_WHEN.test(bullet.block) || accepted.has(bullet.n)) continue;
    problems.push({
      code: "E3",
      bullet: bullet.n,
      message: 'no *Done when:* line in the bullet and no "### <n>. " heading for it',
    });
  }
  if (options.architecture === true && !bullets.some((bullet) => bullet.checked) && !ARCHITECTURE_HEADING.test(content)) {
    problems.push({
      code: "E5",
      bullet: 0,
      message: `no "## Architecture" section: ${ARCHITECTURE_FILE} exists and no bullet is ticked yet`,
    });
  }
  return problems.sort((a, b) => a.bullet - b.bullet);
}

/** `plan/<plan file stem>-b<n>`, shared with `plan-worker`. */
export function bulletBranch(plan: string, n: number): string {
  return `plan/${basename(plan).replace(/\.[^.]*$/, "")}-b${n}`;
}

/** `<root>/../<basename root>.plan-loop/b<n>`, shared with `plan-worker`. */
export function worktreePath(root: string, n: number): string {
  return resolve(root, "..", `${basename(root)}.plan-loop`, `b${n}`);
}

/** Repo-relative plan path; markers and messages use it, so two spellings of one file stay one plan. */
export function repoRelative(root: string, plan: string, ctx: Ctx): string {
  const expanded = expandHome(plan, ctx.paths.home);
  return isAbsolute(expanded) ? relative(root, expanded) : expanded.replace(/^\.\//, "");
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

export function formatProblem(problem: PlanProblem): string {
  const where = problem.bullet === 0 ? "" : ` bullet ${problem.bullet}`;
  return `LINT: error ${problem.code}${where}: ${problem.message}`;
}

export const planLintCommand: Command = async (args, ctx) => {
  const usage = "usage: factory plan-lint <plan> [--committed] [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(
    args,
    usage,
    { committed: { type: "boolean" }, repo: { type: "string" } },
    { min: 1, max: 1 },
  );
  const planArg = positionals[0];
  if (planArg === undefined) throw new UsageError(usage);
  let plan = planArg;
  let base: string | undefined;
  let content: string;
  let architecture: boolean;
  if (values.committed === true) {
    const repo = await ghRepo(ctx, typeof values.repo === "string" ? values.repo : undefined);
    base = repo.base;
    plan = repoRelative(repo.root, planArg, ctx);
    await run(ctx, "git", ["-C", repo.root, "fetch", "origin"]);
    const show = await ctx.exec("git", ["-C", repo.root, "show", `origin/${repo.base}:${plan}`]);
    if (show.code !== 0) {
      const message = `git show origin/${repo.base}:${plan} failed: ${firstLine(show.stderr)}`;
      const problem: PlanProblem = { code: "E4", bullet: 0, message };
      const json = { plan, base: base ?? null, total: 0, done: 0, errors: [problem] };
      return { code: 4, lines: [formatProblem(problem)], json };
    }
    content = show.stdout;
    architecture = await architectureOnBase(ctx, repo.root, repo.base);
  } else {
    const path = resolveDir(ctx, planArg);
    if (!existsSync(path)) throw new UsageError(`plan not found: ${path}\n${usage}`);
    content = readFileSync(path, "utf8");
    architecture = architectureBeside(path);
  }
  const bullets = parsePlan(content);
  const done = bullets.filter((bullet) => bullet.checked).length;
  const problems = lintPlan(content, { architecture });
  const json = { plan, base: base ?? null, total: bullets.length, done, errors: problems };
  if (problems.length > 0) return { code: 4, lines: problems.map(formatProblem), json };
  return { code: 0, lines: [`LINT: ok ${bullets.length} bullets (${done} done)`], json };
};

export interface PlanBulletReport {
  n: number;
  text: string;
  checked: boolean;
  after: number[];
  lite: boolean;
  state: BulletState;
  branch: string;
  worktree: { path: string; exists: boolean; dirty: boolean };
  pr: { number: number; url: string } | null;
}

export interface PlanStateReport {
  base: string;
  plan: string;
  total: number;
  done: number;
  bullets: PlanBulletReport[];
}

function renderTable(rows: PlanBulletReport[]): string[] {
  const header = ["#", "state", "pr", "text"];
  const cells = rows.map((row) => [String(row.n), row.state, row.pr ? `#${row.pr.number}` : "-", row.text]);
  const widths = header.map((_, i) => Math.max(header[i]?.length ?? 0, ...cells.map((cell) => cell[i]?.length ?? 0)));
  return [header, ...cells].map((line) =>
    line.map((cell, i) => (i === line.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join("  "),
  );
}

export const planStateCommand: Command = async (args, ctx) => {
  const usage = "usage: factory plan-state <plan> [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(args, usage, { repo: { type: "string" } }, { min: 1, max: 1 });
  const planArg = positionals[0];
  if (planArg === undefined) throw new UsageError(usage);
  const repo = await ghRepo(ctx, typeof values.repo === "string" ? values.repo : undefined);
  const plan = repoRelative(repo.root, planArg, ctx);
  await run(ctx, "git", ["-C", repo.root, "fetch", "origin"]);
  const show = await ctx.exec("git", ["-C", repo.root, "show", `origin/${repo.base}:${plan}`]);
  if (show.code !== 0) {
    const line = `PLAN: ${plan} is not on origin/${repo.base}: ${firstLine(show.stderr)}`;
    return { code: 3, lines: [line], json: { error: line, code: 3, base: repo.base, plan } };
  }
  const openPrs = await runJson<Array<{ number: number; url: string; headRefName: string }>>(
    ctx,
    "gh",
    ["pr", "list", "--state", "open", "--json", "number,url,headRefName", "--limit", "200"],
    { cwd: repo.root },
  );
  const prByBranch = new Map(openPrs.map((pr) => [pr.headRefName, { number: pr.number, url: pr.url }]));
  const bullets: PlanBulletReport[] = [];
  for (const bullet of bulletStates(parsePlan(show.stdout))) {
    const branch = bulletBranch(plan, bullet.n);
    const path = worktreePath(repo.root, bullet.n);
    let exists = false;
    try {
      exists = statSync(path).isDirectory();
    } catch {
      // no worktree for this bullet yet
    }
    const dirty = exists && (await ctx.exec("git", ["-C", path, "status", "--porcelain"])).stdout.trim() !== "";
    bullets.push({
      n: bullet.n,
      text: bullet.text,
      checked: bullet.checked,
      after: bullet.after,
      lite: bullet.lite,
      state: bullet.state,
      branch,
      worktree: { path, exists, dirty },
      pr: prByBranch.get(branch) ?? null,
    });
  }
  const done = bullets.filter((bullet) => bullet.checked).length;
  const ready = bullets.filter((bullet) => bullet.state === "ready").length;
  const json: PlanStateReport = { base: repo.base, plan, total: bullets.length, done, bullets };
  return { code: 0, lines: [...renderTable(bullets), `PLAN: ${done}/${bullets.length} done, ${ready} ready`], json };
};

export interface PlanCandidate {
  plan: string;
  total: number;
  done: number;
  /** Date (YYYY-MM-DD) of the commit that added the file to `origin/<base>`. */
  added: string;
  /** The same commit's time in epoch seconds: the sort key, since several plans land on one day. */
  addedAt: number;
  /** `plan-lint` messages; a plan with any is listed but never picked. */
  errors: string[];
}

export interface PlanPickReport {
  base: string;
  /** The newest-added lint-clean plan with unchecked bullets, or null. */
  pick: PlanCandidate | null;
  /** Every markdown file on `origin/<base>` with checklist bullets, newest-added first. */
  candidates: PlanCandidate[];
}

function describe(candidate: PlanCandidate): string {
  const lint = candidate.errors.length > 0 ? `, lint: ${candidate.errors[0]}` : "";
  return `${candidate.plan} ${candidate.done}/${candidate.total} done (added ${candidate.added}${lint})`;
}

/**
 * `factory plan-pick`: the plan `/plan-loop` walks when it is started without one. Every markdown
 * file on `origin/<base>` with a checklist bullet is a candidate; the pick is the lint-clean one
 * with unchecked bullets that was added to the branch most recently.
 */
export const planPickCommand: Command = async (args, ctx) => {
  const usage = "usage: factory plan-pick [--repo <dir>]";
  const { values } = parseCommandArgs(args, usage, { repo: { type: "string" } }, { min: 0, max: 0 });
  const repo = await ghRepo(ctx, typeof values.repo === "string" ? values.repo : undefined);
  const ref = `origin/${repo.base}`;
  await run(ctx, "git", ["-C", repo.root, "fetch", "origin"]);
  const grep = await ctx.exec("git", [
    "-C",
    repo.root,
    "grep",
    "-l",
    "-E",
    "^[[:space:]]*[-*] \\[[ xX]\\] ",
    ref,
    "--",
    "*.md",
  ]);
  if (grep.code > 1) throw new Fail(1, `git grep ${ref} failed: ${firstLine(grep.stderr)}`);
  const prefix = `${ref}:`;
  const paths = grep.stdout
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length));
  const architecture = await architectureOnBase(ctx, repo.root, repo.base);
  const candidates: PlanCandidate[] = [];
  for (const plan of paths) {
    const content = await run(ctx, "git", ["-C", repo.root, "show", `${ref}:${plan}`]);
    const bullets = parsePlan(content);
    if (bullets.length === 0) continue;
    const log = await run(ctx, "git", ["-C", repo.root, "log", "-1", "--diff-filter=A", "--format=%ct %cs", ref, "--", plan]);
    const [epoch, date] = log.trim().split(" ");
    candidates.push({
      plan,
      total: bullets.length,
      done: bullets.filter((bullet) => bullet.checked).length,
      added: date ?? "",
      addedAt: Number(epoch),
      errors: lintPlan(content, { architecture }).map(formatProblem),
    });
  }
  candidates.sort((a, b) => b.addedAt - a.addedAt || (a.plan < b.plan ? -1 : a.plan > b.plan ? 1 : 0));
  const open = candidates.filter((candidate) => candidate.errors.length === 0 && candidate.done < candidate.total);
  const pick = open[0] ?? null;
  const json: PlanPickReport = { base: repo.base, pick, candidates };
  if (pick === null) {
    const lines = [`PLAN: none (no lint-clean plan with unchecked bullets on ${ref})`];
    for (const candidate of candidates) lines.push(`  skipped: ${describe(candidate)}`);
    return { code: 3, lines, json };
  }
  const lines = [`PLAN: ${describe(pick)}`];
  for (const candidate of open.slice(1)) lines.push(`  also open: ${describe(candidate)}`);
  return { code: 0, lines, json };
};
