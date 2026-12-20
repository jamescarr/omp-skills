import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { stringify } from "yaml";
import {
  type Command,
  type Ctx,
  Fail,
  type Outcome,
  UsageError,
  ghRepo,
  parseCommandArgs,
  registeredRepos,
  run,
  runJson,
} from "./ctx.ts";
import { readFuel } from "./fuel.ts";
import { type Bullet, acceptanceSection, parsePlan } from "./plan.ts";
import { type Evidence, renderDigest, sessionTranscripts, transcriptStats } from "./runs.ts";
import { median } from "./scorecard.ts";
import { type JudgeSpec, judge, noAdvisorConfig } from "./score.ts";
import { type BenchTask, type Configuration, type Suite, type SpecTree, type WorkerConfig, loadSpec, splitFrontmatter } from "./spec.ts";

const USAGE = "usage: factory bench <capture|run|report> <suite> …";
const CAPTURE_USAGE = "usage: factory bench capture <suite> <pr-url> --slug <slug>";
const RUN_USAGE =
  "usage: factory bench run <suite> [--configuration <name>] [--task <slug>] [--resume <run-id>] [--keep] [--dry-run]";
const REPORT_USAGE = "usage: factory bench report <suite> [--run <run-id>]";

const SAFE_NAME = /^[\w.-]+$/;
const PR_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/\d+$/;
const PLAN_LINE = /^Plan: (\S+), bullet (\d+)\s*$/m;
const DEFAULT_START_PCT = 50;
const TRIAL_TIMEOUT_MS = 125 * 60_000;

/** The first registered checkout whose GitHub repository is `ownerRepo`. */
async function checkoutFor(ctx: Ctx, ownerRepo: string): Promise<string> {
  const skipped: string[] = [];
  for (const dir of await registeredRepos(ctx)) {
    try {
      const repo = await ghRepo(ctx, dir);
      if (repo.nameWithOwner.toLowerCase() === ownerRepo.toLowerCase()) return repo.root;
    } catch (err) {
      if (!(err instanceof Fail)) throw err;
      // A lapsed `gh` login fails every directory; saying only "not registered" would send the owner to `adopt`.
      skipped.push(`${dir}: ${(err.message.split("\n")[0] ?? "").trim()}`);
    }
  }
  const why = skipped.length === 0 ? "" : ` (could not read ${skipped.join("; ")})`;
  throw new Fail(1, `${ownerRepo} is not registered${why}; run factory adopt <dir>`);
}

function benchmarksDir(ctx: Ctx, suite: string): string {
  return join(ctx.paths.spec, "benchmarks", suite);
}

async function loadValid(ctx: Ctx): Promise<SpecTree> {
  const spec = await loadSpec(ctx.paths.spec);
  const first = spec.problems[0];
  if (first !== undefined) throw new Fail(4, `SPEC: error ${first}`);
  return spec;
}

// ---------------------------------------------------------------------------------------------
// capture

async function capture(args: string[], ctx: Ctx): Promise<Outcome> {
  const { positionals, values } = parseCommandArgs(args, CAPTURE_USAGE, { slug: { type: "string" } }, { min: 2, max: 2 });
  const [suite = "", url = ""] = positionals;
  const slug = values.slug;
  if (typeof slug !== "string" || !SAFE_NAME.test(slug) || !SAFE_NAME.test(suite)) throw new UsageError(CAPTURE_USAGE);
  const target = PR_URL.exec(url);
  if (target === null) throw new UsageError(CAPTURE_USAGE);
  const ownerRepo = `${target[1]}/${target[2]}`;

  const suiteDir = benchmarksDir(ctx, suite);
  if (!existsSync(suiteDir) || !statSync(suiteDir).isDirectory()) {
    throw new Fail(1, `${suite}: no such suite under ${join(ctx.paths.spec, "benchmarks")}`);
  }
  const path = join(suiteDir, "tasks", `${slug}.yaml`);
  if (existsSync(path)) throw new Fail(1, `${path} already exists`);

  const pr = await runJson<{
    title: string;
    body: string;
    state: string;
    mergeCommit: { oid: string } | null;
    baseRefName: string;
  }>(ctx, "gh", ["pr", "view", url, "--json", "title,body,state,mergeCommit,baseRefName"]);
  const plan = PLAN_LINE.exec(pr.body ?? "");
  if (pr.state !== "MERGED" || pr.mergeCommit === null || plan === null) throw new Fail(1, `${url}: not a merged plan PR`);
  const planPath = plan[1] ?? "";
  const bulletNumber = Number(plan[2]);

  const root = await checkoutFor(ctx, ownerRepo);
  await run(ctx, "git", ["-C", root, "fetch", "origin", pr.baseRefName]);
  // Plan PRs are squash-merged: the merge commit has one parent, the default branch just before it.
  const sha = (await run(ctx, "git", ["-C", root, "rev-parse", `${pr.mergeCommit.oid}^`])).trim();
  const planText = await run(ctx, "git", ["-C", root, "show", `${sha}:${planPath}`]);
  const bullet = parsePlan(planText).find((b) => b.n === bulletNumber);
  if (bullet === undefined) throw new Fail(1, `bullet ${bulletNumber} is not in ${planPath} at ${sha}`);
  if (bullet.checked) throw new Fail(1, `bullet ${bulletNumber} is already ticked at ${sha}`);

  const criteriaLines = bullet.block.split("\n").filter((line) => /done when|proof/i.test(line));
  const criteria = [criteriaLines.join("\n"), acceptanceSection(planText, bulletNumber)]
    .filter((part) => part.trim() !== "")
    .join("\n\n");
  const doc = {
    title: pr.title.replace(/\*\*/g, "").replace(/\s+/g, " ").trim(),
    prompt: bullet.block,
    successCriteria: criteria.trim() === "" ? bullet.block : criteria,
    tags: [target[2] ?? "", basename(planPath).replace(/\.[^.]+$/, "")],
    startingRepoRefs: [`github.com:${ownerRepo}@${sha}`],
    "x-omp": { planPath, bullet: bulletNumber, base: pr.baseRefName, pr: url },
  };
  mkdirSync(join(suiteDir, "tasks"), { recursive: true });
  writeFileSync(path, stringify(doc, { lineWidth: 0 }));
  const lines = [`BENCH: captured ${path}; add "${slug}" to tasks in benchmarks/${suite}/suite.yaml`];
  return { code: 0, lines, json: { path, ...doc } };
}

// ---------------------------------------------------------------------------------------------
// trials

interface Judged {
  label: string;
  score: number | null;
  reason: string;
}

interface TrialScore extends Judged {
  scorer: string;
  name: string;
  passed: boolean | null;
}

export interface TrialResult {
  suite: string;
  runId: string;
  task: string;
  configuration: string;
  worker: string;
  model: string;
  thinking: string | null;
  prewalkInto: string | null;
  repo: string;
  sha: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  exit: number;
  status: "done" | "blocked" | "timeout" | "error";
  result: string;
  diffStat: { files: number; additions: number; deletions: number };
  costUsd: number;
  tokens: number;
  toolCalls: number;
  models: string[];
  correctness: Judged | null;
  scores: TrialScore[];
}

const CORRECTNESS_LABELS = [
  { value: "pass", score: 1, description: "The diff meets every success criterion and the run shows the proof command with the expected output." },
  { value: "unverifiable", score: 0.5, description: "The diff plausibly meets the criteria, but the proof was not run or its output is not shown." },
  { value: "fail", score: 0, description: "A criterion is not met, it is met only by editing a test or the plan, or the run ended blocked or in error." },
];

function correctnessSpec(model: string): JudgeSpec {
  return {
    name: "Correctness",
    description: "Whether the change meets the task's success criteria.",
    labels: CORRECTNESS_LABELS,
    rubric:
      'Judge only against "Success criteria". For each criterion find the lines of the diff that make it true, then find the ' +
      'proof in the "Worker report" or the timeline: it counts when the report states the proof command was run and what it ' +
      "printed. A run that ended blocked, in error or timed out is fail unless the diff already meets every " +
      "criterion and shows the proof.",
    model,
  };
}

/** The arguments of one trial's `omp` call, without the prompt. */
function trialArgs(configFile: string, trial: string, repo: string, worker: WorkerConfig, sessionId: string): string[] {
  return [
    "-p",
    "--cwd",
    repo,
    "--session-dir",
    join(trial, "sessions"),
    "--session-id",
    sessionId,
    "--config",
    configFile,
    "--model",
    worker.model,
    ...(worker.thinking === undefined ? [] : ["--thinking", worker.thinking]),
    ...(worker.prewalkInto === undefined ? [] : ["--prewalk", "--prewalk-into", worker.prewalkInto]),
    "--append-system-prompt",
    join(trial, "worker.md"),
    "--max-time",
    "120m",
  ];
}

function trialPrompt(task: BenchTask, bullet: Bullet, repo: string, lock: string): string {
  return [
    "BENCHMARK TRIAL. Nothing here is delivered: this checkout has no GitHub remote, and you must not push, open a pull request, or run `factory pr-land`.",
    `BULLET_NUM=${task.bullet}; BULLET_TEXT=${bullet.text}; PLAN_PATH=${task.planPath}; BASE=${task.base}; REPO_ROOT=${repo}; WORKTREE=${repo}; BRANCH=bench/${task.slug}; LOCK=${lock}.`,
    "The worktree already exists at WORKTREE, on BRANCH, at the commit this bullet started from. Follow your plan-worker procedure with these changes:",
    "- Section 1: run only step 5 (the `## Worktrees` setup command from AGENTS.md).",
    "- Sections 2 to 5: as written.",
    "- Section 6: skip it, except run the `## Worktrees` teardown command from step 6.5.",
    "- Section 7: end with exactly one line, `RESULT: bench-done <output of git rev-parse HEAD>` or `RESULT: blocked <one-sentence reason>`.",
  ].join("\n");
}

function numstat(text: string): TrialResult["diffStat"] {
  const stat = { files: 0, additions: 0, deletions: 0 };
  for (const line of text.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (m === null) continue;
    stat.files += 1;
    stat.additions += Number(m[1]) || 0;
    stat.deletions += Number(m[2]) || 0;
  }
  return stat;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/** Everything a trial needs before the worker starts: a fenced clone, the worker prompt, the task text. */
async function prepare(
  ctx: Ctx,
  checkouts: Map<string, string>,
  task: BenchTask,
  trial: string,
  suite: Suite,
): Promise<{ repo: string; bullet: Bullet }> {
  let root = checkouts.get(task.repo);
  if (root === undefined) {
    root = await checkoutFor(ctx, task.repo);
    checkouts.set(task.repo, root);
  }
  const have = await ctx.exec("git", ["-C", root, "cat-file", "-e", `${task.sha}^{commit}`]);
  if (have.code !== 0) {
    await run(ctx, "git", ["-C", root, "fetch", "origin"]);
    await run(ctx, "git", ["-C", root, "cat-file", "-e", `${task.sha}^{commit}`]);
  }
  // The broken remote is the fence: a push cannot succeed and `gh pr create` has no GitHub remote to use.
  const repo = join(trial, "repo");
  await run(ctx, "git", ["clone", "--quiet", "--no-checkout", root, repo]);
  await run(ctx, "git", ["-C", repo, "fetch", "--quiet", root, "+refs/remotes/origin/*:refs/remotes/upstream/*"]);
  await run(ctx, "git", ["-C", repo, "checkout", "--quiet", "-b", `bench/${task.slug}`, task.sha]);
  await run(ctx, "git", ["-C", repo, "update-ref", `refs/remotes/origin/${task.base}`, task.sha]);
  await run(ctx, "git", ["-C", repo, "remote", "set-url", "origin", join(trial, "no-remote")]);

  const planText = await run(ctx, "git", ["-C", repo, "show", `${task.sha}:${task.planPath}`]);
  const bullet = parsePlan(planText).find((b) => b.n === task.bullet);
  if (bullet === undefined) throw new Fail(1, `bullet ${task.bullet} is not in ${task.planPath} at ${task.sha}`);
  const section = acceptanceSection(planText, task.bullet);
  writeFileSync(join(trial, "task.md"), section === "" ? bullet.block : `${bullet.block}\n\n${section}`);

  const workerFile = join(ctx.paths.spec, "..", ".rulesync", "subagents", `${suite.worker}.md`);
  const split = splitFrontmatter(readFileSync(workerFile, "utf8"));
  writeFileSync(join(trial, "worker.md"), split === undefined ? readFileSync(workerFile, "utf8") : split.body);
  return { repo, bullet };
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function writeResult(trial: string, result: TrialResult): void {
  writeFileSync(join(trial, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
}

/** Judge a recorded trial from its saved files; `fuel` leaves `correctness: null` for a resume. */
async function judgeTrial(
  ctx: Ctx,
  spec: SpecTree,
  suite: Suite,
  task: BenchTask,
  trial: string,
  result: TrialResult,
): Promise<"ok" | "fuel"> {
  const text = (name: string, fallback: string): string => {
    try {
      return readFileSync(join(trial, name), "utf8");
    } catch {
      return fallback;
    }
  };
  const diff = text("diff.patch", "");
  const transcripts = sessionTranscripts(join(trial, "sessions"));
  const evidence: Evidence = {
    title: `Trial ${task.slug} × ${result.configuration}`,
    header: [
      ["status", result.status],
      ["result", result.result || "none"],
      ["model", result.model],
      ["applies with", result.prewalkInto ?? result.model],
    ],
    task: text("task.md", task.prompt),
    criteria: task.successCriteria,
    diff,
    report: text("stdout.txt", ""),
    stats: transcriptStats([...transcripts.main, ...transcripts.sub]),
  };
  const digest = renderDigest(evidence);

  const verdict = async (judged: JudgeSpec): Promise<Judged | "fuel"> => {
    const judgment = await judge(ctx, judged, digest);
    if ("error" in judgment) return judgment.fuel ? "fuel" : { label: "error", score: null, reason: judgment.error };
    return { label: judgment.label, score: judged.labels.find((l) => l.value === judgment.label)?.score ?? null, reason: judgment.reason };
  };

  let correctness: Judged | "fuel";
  if ((result.status === "error" || result.status === "timeout") && diff.trim() === "") {
    correctness = { label: "fail", score: 0, reason: result.result };
  } else correctness = await verdict(correctnessSpec(suite.correctnessModel));
  if (correctness === "fuel") return "fuel";

  const scores: TrialScore[] = [];
  for (const scorer of spec.scorers.filter((s) => s.workers.includes(suite.worker))) {
    const judged = await verdict(scorer);
    if (judged === "fuel") return "fuel";
    const passed = judged.score === null ? null : judged.score >= scorer.passingScore;
    scores.push({ scorer: scorer.slug, name: scorer.name, ...judged, passed });
  }
  writeResult(trial, { ...result, correctness, scores });
  return "ok";
}

interface Trial {
  task: BenchTask;
  configuration: Configuration;
  dir: string;
}

/** Run one trial end to end. Returns `fuel` when a judge ran out of fuel. */
async function runTrial(
  ctx: Ctx,
  spec: SpecTree,
  suite: Suite,
  runId: string,
  checkouts: Map<string, string>,
  trial: Trial,
  keep: boolean,
): Promise<"ok" | "fuel"> {
  const { task, configuration, dir } = trial;
  const saved = readJson<TrialResult>(join(dir, "result.json"));
  if (saved !== undefined) {
    if (saved.correctness !== null) return "ok";
    return judgeTrial(ctx, spec, suite, task, dir, saved);
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const worker = configuration.worker;
  const startedMs = ctx.now();
  const base = {
    suite: suite.slug,
    runId,
    task: task.slug,
    configuration: configuration.name,
    worker: suite.worker,
    model: worker.model,
    thinking: worker.thinking ?? null,
    prewalkInto: worker.prewalkInto ?? null,
    repo: task.repo,
    sha: task.sha,
    startedAt: new Date(startedMs).toISOString(),
  };
  const finish = (partial: Pick<TrialResult, "exit" | "status" | "result"> & Partial<TrialResult>): TrialResult => ({
    ...base,
    endedAt: new Date(ctx.now()).toISOString(),
    durationMs: ctx.now() - startedMs,
    diffStat: { files: 0, additions: 0, deletions: 0 },
    costUsd: 0,
    tokens: 0,
    toolCalls: 0,
    models: [],
    correctness: null,
    scores: [],
    ...partial,
  });

  let result: TrialResult;
  const repoDir = join(dir, "repo");
  try {
    const prepared = await prepare(ctx, checkouts, task, dir, suite);
    const repo = prepared.repo;
    const lock = join(ctx.env.TMPDIR ?? "/tmp", `plan-loop-${basename(checkouts.get(task.repo) ?? repo)}.lock`);
    const args = trialArgs(noAdvisorConfig(ctx), dir, repo, worker, randomUUID());
    const exited = await ctx.exec("omp", [...args, trialPrompt(task, prepared.bullet, repo, lock)], {
      cwd: repo,
      timeoutMs: TRIAL_TIMEOUT_MS,
    });
    writeFileSync(join(dir, "stdout.txt"), exited.stdout);
    const line = (exited.stdout.match(/RESULT: [^\n]*/g) ?? []).filter((l) => !l.includes("<")).at(-1) ?? "";
    let status: TrialResult["status"] = "error";
    if (exited.code === 124) status = "timeout";
    else if (line.startsWith("RESULT: bench-done")) status = "done";
    else if (line.startsWith("RESULT: blocked")) status = "blocked";
    let message =
      line !== ""
        ? line
        : exited.code === 124
          ? "timed out after 125 minutes"
          : `omp exited ${exited.code}: ${firstLine(exited.stderr) || "no RESULT line"}`;

    const diffText = await ctx.exec("git", ["-C", repo, "diff", task.sha, "HEAD"]);
    writeFileSync(join(dir, "diff.patch"), diffText.stdout);
    const stat = numstat((await ctx.exec("git", ["-C", repo, "diff", "--numstat", task.sha, "HEAD"])).stdout);
    const transcripts = sessionTranscripts(join(dir, "sessions"));
    const stats = transcriptStats([...transcripts.main, ...transcripts.sub]);
    // Only the top-level session counts: a reviewer subagent may run on the same model without a switch.
    const mainModels = transcriptStats(transcripts.main).models;
    if (worker.prewalkInto !== undefined && !mainModels.includes(worker.prewalkInto.split("/").pop() ?? "")) {
      status = "error";
      message = `prewalk did not switch to ${worker.prewalkInto}`;
    }
    result = finish({
      exit: exited.code,
      status,
      result: message,
      diffStat: stat,
      costUsd: stats.costUsd,
      tokens: stats.tokens,
      toolCalls: stats.toolCalls,
      models: stats.models,
    });
  } catch (err) {
    // Steps 2 to 6 (clone, plan, worker prompt) failing is a trial result, not a crash of the run.
    result = finish({ exit: 1, status: "error", result: firstLine(err instanceof Error ? err.message : String(err)) });
  }
  writeResult(dir, result);
  // The judges read the saved diff, task and transcripts, not the clone.
  if (!keep) rmSync(repoDir, { recursive: true, force: true });
  return judgeTrial(ctx, spec, suite, task, dir, result);
}

// ---------------------------------------------------------------------------------------------
// report

function listRuns(ctx: Ctx, suite: string): string[] {
  const dir = join(ctx.paths.state, "bench", suite);
  try {
    return readdirSync(dir)
      .filter((name) => statSync(join(dir, name)).isDirectory())
      .sort();
  } catch {
    return [];
  }
}

function readTrials(runDir: string): TrialResult[] {
  const trials: TrialResult[] = [];
  let names: string[];
  try {
    names = readdirSync(runDir).sort();
  } catch {
    return trials;
  }
  for (const name of names) {
    const result = readJson<TrialResult>(join(runDir, name, "result.json"));
    if (result !== undefined) trials.push(result);
  }
  return trials;
}

function mean(values: number[]): number | undefined {
  return values.length === 0 ? undefined : values.reduce((sum, v) => sum + v, 0) / values.length;
}

function report(ctx: Ctx, spec: SpecTree, suite: Suite, runId: string): Outcome {
  const trials = readTrials(join(ctx.paths.state, "bench", suite.slug, runId));
  const scorers = spec.scorers.filter((s) => s.workers.includes(suite.worker));
  const dash = (value: number | undefined, digits: number): string => (value === undefined ? "–" : value.toFixed(digits));
  const lines = [
    `| configuration | trials | correct | ${scorers.map((s) => s.name).join(" | ")}${scorers.length > 0 ? " | " : ""}median min | cost $ | tokens |`,
    `| ${["---", "---", "---", ...scorers.map(() => "---"), "---", "---", "---"].join(" | ")} |`,
  ];
  for (const configuration of suite.configurations) {
    const mine = trials.filter((t) => t.configuration === configuration.name);
    const judged = mine.filter((t) => t.correctness !== null && t.correctness.label !== "error");
    const means = scorers.map((s) =>
      dash(
        mean(
          mine.flatMap((t) => t.scores.filter((x) => x.scorer === s.slug && x.label !== "error" && x.score !== null).map((x) => x.score as number)),
        ),
        2,
      ),
    );
    const minutes = mine.length === 0 ? "–" : `${Math.round(median(mine.map((t) => t.durationMs / 60_000)))}`;
    lines.push(
      `| ${[
        configuration.name,
        mine.length,
        `${judged.filter((t) => t.correctness?.label === "pass").length}/${judged.length}`,
        ...means,
        minutes,
        dash(mean(mine.map((t) => t.costUsd)), 2),
        mine.length === 0 ? "–" : Math.round(mean(mine.map((t) => t.tokens)) ?? 0),
      ].join(" | ")} |`,
    );
  }
  const names = suite.configurations.map((c) => c.name);
  lines.push("", `| task | ${names.join(" | ")} |`, `| ${["---", ...names.map(() => "---")].join(" | ")} |`);
  const taskSlugs = [...suite.tasks.map((t) => t.slug)];
  for (const t of trials) if (!taskSlugs.includes(t.task)) taskSlugs.push(t.task);
  for (const slug of taskSlugs) {
    const cells = names.map((name) => {
      const t = trials.find((x) => x.task === slug && x.configuration === name);
      if (t === undefined) return "–";
      return `${t.correctness?.label ?? t.status} ${Math.round(t.durationMs / 60_000)}m $${t.costUsd.toFixed(2)}`;
    });
    lines.push(`| ${slug} | ${cells.join(" | ")} |`);
  }
  // A stray trial of a task the suite no longer lists must not make the grid look more complete than it is.
  const grid = new Set(suite.tasks.flatMap((t) => names.map((name) => `${t.slug}\n${name}`)));
  const judgedCount = trials.filter((t) => t.correctness !== null && grid.has(`${t.task}\n${t.configuration}`)).length;
  lines.push(`BENCH: ${suite.slug} ${runId} ${judgedCount}/${suite.tasks.length * suite.configurations.length} trials`);
  return { code: 0, lines, json: { suite: suite.slug, runId, configurations: names, trials } };
}

async function reportCommand(args: string[], ctx: Ctx): Promise<Outcome> {
  const { positionals, values } = parseCommandArgs(args, REPORT_USAGE, { run: { type: "string" } }, { min: 1, max: 1 });
  const slug = positionals[0] ?? "";
  const spec = await loadValid(ctx);
  const suite = spec.suites.find((s) => s.slug === slug);
  if (suite === undefined) throw new UsageError(`unknown suite ${slug}\n${REPORT_USAGE}`);
  const runId = typeof values.run === "string" ? values.run : listRuns(ctx, slug).at(-1);
  if (runId === undefined) throw new Fail(1, `no bench runs for ${slug}`);
  return report(ctx, spec, suite, runId);
}

// ---------------------------------------------------------------------------------------------
// run

function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

async function runCommand(args: string[], ctx: Ctx): Promise<Outcome> {
  const { positionals, values } = parseCommandArgs(
    args,
    RUN_USAGE,
    {
      configuration: { type: "string" },
      task: { type: "string" },
      resume: { type: "string" },
      keep: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
    { min: 1, max: 1 },
  );
  const slug = positionals[0] ?? "";
  const dryRun = values["dry-run"] === true;

  const spec = await loadValid(ctx);
  const suite = spec.suites.find((s) => s.slug === slug);
  if (suite === undefined) throw new UsageError(`unknown suite ${slug}; suites: ${spec.suites.map((s) => s.slug).join(", ")}\n${RUN_USAGE}`);
  const configurations = suite.configurations.filter((c) => values.configuration === undefined || c.name === values.configuration);
  if (configurations.length === 0) throw new UsageError(`unknown configuration ${String(values.configuration)}\n${RUN_USAGE}`);
  const tasks = suite.tasks.filter((t) => values.task === undefined || t.slug === values.task);
  if (tasks.length === 0) throw new UsageError(`unknown task ${String(values.task)}\n${RUN_USAGE}`);

  const runId = typeof values.resume === "string" ? values.resume : stamp(ctx.now());
  const runDir = join(ctx.paths.state, "bench", suite.slug, runId);
  const trials: Trial[] = tasks.flatMap((task) =>
    configurations.map((configuration) => ({ task, configuration, dir: join(runDir, `${task.slug}__${configuration.name}`) })),
  );

  if (dryRun) {
    const config = join(ctx.paths.state, "no-advisor.yml");
    const lines = trials.map(
      (t) =>
        `${t.task.slug} × ${t.configuration.name}: ${t.task.repo}@${t.task.sha.slice(0, 7)} omp ` +
        trialArgs(config, t.dir, join(t.dir, "repo"), t.configuration.worker, "<session-id>").join(" "),
    );
    lines.push(`BENCH: dry-run ${suite.slug} ${trials.length} trials`);
    return { code: 0, lines, json: { suite: suite.slug, runId, trials: trials.map((t) => ({ task: t.task.slug, configuration: t.configuration.name })) } };
  }

  if (typeof values.resume === "string" && !existsSync(runDir)) throw new Fail(1, `no such bench run: ${runDir}`);
  if ((await ctx.exec("pgrep", ["-f", "omp -p /plan-loop"])).code === 0) {
    return { code: 31, lines: ["BENCH: not started (a plan loop is running)"], json: { started: false, reason: "plan loop running" } };
  }
  const startEnv = ctx.env.FACTORY_BENCH_START_PCT?.trim();
  const threshold = startEnv !== undefined && /^\d+$/.test(startEnv) ? Number(startEnv) : DEFAULT_START_PCT;
  const fuel = await readFuel(ctx, threshold);
  if (fuel.verdict !== "ok") {
    return { code: 30, lines: [fuel.line, `BENCH: not started (fuel must read ok below ${threshold}%)`], json: { started: false, fuel } };
  }

  mkdirSync(runDir, { recursive: true });
  const checkouts = new Map<string, string>();
  const judgedCount = (): number =>
    trials.filter((t) => readJson<TrialResult>(join(t.dir, "result.json"))?.correctness != null).length;
  const paused = (): Outcome => ({
    code: 30,
    lines: [`BENCH: paused ${suite.slug} ${runId} ${judgedCount()}/${trials.length} trials; resume: factory bench run ${suite.slug} --resume ${runId}`],
    json: { paused: true, runId, done: judgedCount(), total: trials.length },
  });
  for (const [index, trial] of trials.entries()) {
    if (index > 0 && (await readFuel(ctx)).verdict === "stop") return paused();
    ctx.progress(`bench ${index + 1}/${trials.length}: ${trial.task.slug} × ${trial.configuration.name}`);
    if ((await runTrial(ctx, spec, suite, runId, checkouts, trial, values.keep === true)) === "fuel") return paused();
  }
  return report(ctx, spec, suite, runId);
}

export const benchCommand: Command = async (args, ctx): Promise<Outcome> => {
  const [sub, ...rest] = args;
  switch (sub) {
    case "capture":
      return capture(rest, ctx);
    case "run":
      return runCommand(rest, ctx);
    case "report":
      return reportCommand(rest, ctx);
    default:
      throw new UsageError(USAGE);
  }
};
