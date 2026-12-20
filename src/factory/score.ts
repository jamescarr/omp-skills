import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Command,
  type Ctx,
  Fail,
  formatAge,
  intFlag,
  parseCommandArgs,
  type Outcome,
  UsageError,
} from "./ctx.ts";
import { readFuel } from "./fuel.ts";
import { acceptanceSection, parsePlan } from "./plan.ts";
import {
  type Evidence,
  parseRuns,
  renderDigest,
  runTranscripts,
  sessionFiles,
  transcriptStats,
  type WorkerRun,
} from "./runs.ts";
import { loadSpec, type ScorerLabel } from "./spec.ts";

const DAY_MS = 86_400_000;
const USAGE = "usage: factory score [--days <n>] [--limit <n>] [--scorer <slug>] [--run <id>] [--dry-run]";
const FUEL_ERROR = /429|rate.?limit|usage limit|quota|insufficient_balance/i;

const JUDGE_SYSTEM =
  "You are a strict evaluator of software-agent runs. The attached file holds one scorer (its labels and rubric) " +
  "and the evidence for one run. Apply the rubric to that evidence only. Answer through the yield tool with exactly " +
  "one of the listed label values and a reason of one to three sentences.";

export interface JudgeSpec {
  name: string;
  description: string;
  labels: ScorerLabel[];
  rubric: string;
  model: string;
}

/** A label and reason, or the failure; `fuel` marks a rate or quota failure that should stop a batch. */
export type Judgment = { label: string; reason: string } | { error: string; fuel: boolean };

function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Deterministic sampling: the same (run, scorer) pair is in or out on every call. `rate` is a percentage. */
export function sampled(runId: string, scorerName: string, rate: number): boolean {
  return fnv1a32(`${runId}\n${scorerName}`) % 10_000 < rate * 100;
}

/**
 * An `omp --config` overlay that switches advisors off. The user's config enables them, which would spend
 * Opus tokens on every judge call and benchmark trial; production workers are subagents and get none.
 */
export function noAdvisorConfig(ctx: Ctx): string {
  const path = join(ctx.paths.state, "no-advisor.yml");
  if (!existsSync(path)) {
    mkdirSync(ctx.paths.state, { recursive: true });
    writeFileSync(path, "advisor:\n  enabled: false\n");
  }
  return path;
}

function firstOutputLine(...texts: string[]): string {
  for (const text of texts) {
    const line = text.split("\n").find((l) => l.trim() !== "");
    if (line !== undefined) return line.trim();
  }
  return "";
}

function parseJudgment(stdout: string, labels: ScorerLabel[]): { label: string; reason: string } | undefined {
  const last = stdout.split("\n").filter((l) => l.trim() !== "").at(-1);
  if (last === undefined) return undefined;
  try {
    const data = JSON.parse(last) as { label?: unknown; reason?: unknown };
    if (typeof data.label !== "string" || !labels.some((l) => l.value === data.label)) return undefined;
    return { label: data.label, reason: typeof data.reason === "string" ? data.reason : "" };
  } catch {
    return undefined;
  }
}

/** Ask a model to apply one scorer's rubric to one digest. A bad answer is retried once. */
export async function judge(ctx: Ctx, spec: JudgeSpec, digest: string): Promise<Judgment> {
  const config = noAdvisorConfig(ctx);
  const dir = join(ctx.paths.state, "judge");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${fnv1a32(digest + spec.name).toString(16).padStart(8, "0")}.md`);
  const labelLines = spec.labels.map((l) => `- \`${l.value}\`: ${l.description ?? ""}`.trimEnd());
  writeFileSync(
    file,
    [`# Scorer: ${spec.name}`, spec.description, "", "## Labels", ...labelLines, "", spec.rubric, "", "---", digest].join("\n"),
  );
  const schema = JSON.stringify({
    type: "object",
    required: ["label", "reason"],
    additionalProperties: false,
    properties: { label: { enum: spec.labels.map((l) => l.value) }, reason: { type: "string" } },
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await ctx.exec(
        "omp",
        [
          "-p",
          "--no-session",
          "--no-tools",
          "--config",
          config,
          "--model",
          spec.model,
          "--system-prompt",
          JUDGE_SYSTEM,
          "--output-schema",
          schema,
          `@${file}`,
          "Score this run.",
        ],
        { cwd: ctx.paths.state, timeoutMs: 300_000 },
      );
      if (result.code !== 0) {
        return {
          error: firstOutputLine(result.stderr, result.stdout) || `omp exited ${result.code}`,
          fuel: FUEL_ERROR.test(`${result.stdout}\n${result.stderr}`),
        };
      }
      const judgment = parseJudgment(result.stdout, spec.labels);
      if (judgment !== undefined) return judgment;
    }
    return { error: "judge returned no usable label", fuel: false };
  } finally {
    rmSync(file, { force: true });
  }
}

export interface ScoreRow {
  ts: string;
  run: string;
  worker: string;
  pr: string | null;
  /** Scorer slug. */
  scorer: string;
  name: string;
  /** A label value, `error`, or `would score` (dry runs only; never stored). */
  label: string;
  score: number | null;
  passed: boolean | null;
  reason: string;
  model: string;
}

export interface ScoreSummary {
  scorers: { scorer: string; name: string; scored: number; passed: number; mean: number }[];
  failing: { run: string; pr: string | null; scorer: string; label: string; reason: string }[];
}

function parseRows(text: string): ScoreRow[] {
  const rows: ScoreRow[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      rows.push(JSON.parse(line) as ScoreRow);
    } catch {
      continue;
    }
  }
  return rows;
}

/** Per-scorer totals of the rows at or after `cutoff` (errors excluded), and the five newest failures. */
export function summarizeScores(text: string, cutoff: number): ScoreSummary {
  const rows = parseRows(text).filter((row) => {
    const ts = Date.parse(row.ts);
    return !Number.isNaN(ts) && ts >= cutoff && row.label !== "error";
  });
  const bySlug = new Map<string, { name: string; scored: number; passed: number; sum: number }>();
  for (const row of rows) {
    const entry = bySlug.get(row.scorer) ?? { name: row.name, scored: 0, passed: 0, sum: 0 };
    entry.scored += 1;
    if (row.passed === true) entry.passed += 1;
    entry.sum += row.score ?? 0;
    bySlug.set(row.scorer, entry);
  }
  const failing = rows
    .filter((row) => row.passed === false)
    .reverse()
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
    .slice(0, 5)
    .map((row) => ({ run: row.run, pr: row.pr, scorer: row.scorer, label: row.label, reason: row.reason }));
  return {
    scorers: [...bySlug.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([scorer, e]) => ({ scorer, name: e.name, scored: e.scored, passed: e.passed, mean: e.sum / e.scored })),
    failing,
  };
}

export function scoresFile(ctx: Ctx): string {
  return join(ctx.paths.state, "scores.jsonl");
}

const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+$/;
const PLAN_LINE = /^Plan: (\S+), bullet (\d+)\s*$/m;

async function ghText(ctx: Ctx, args: string[]): Promise<string | undefined> {
  const result = await ctx.exec("gh", args, { timeoutMs: 120_000 });
  return result.code === 0 ? result.stdout : undefined;
}

/** Everything one run's judges read. Each part of the evidence that cannot be fetched is left out. */
async function gatherEvidence(ctx: Ctx, run: WorkerRun): Promise<Evidence> {
  const evidence: Evidence = {
    title: `Run ${run.name} (${run.worker})`,
    header: [
      ["worker", run.worker],
      ["status", run.status],
      ["model", run.model],
      ["duration", run.durationMs === null ? "unknown" : formatAge(run.durationMs)],
      ["result", run.result || "none"],
    ],
    task: run.bulletText,
    stats: transcriptStats(runTranscripts(run)),
  };
  const url = run.prUrl;
  const repo = url === null ? null : PR_URL.exec(url);
  if (url === null || repo === null) return evidence;
  const [owner, name] = [repo[1], repo[2]];
  const view = await ghText(ctx, ["pr", "view", url, "--json", "title,body"]);
  let planPath = run.planPath;
  let bullet = run.bullet;
  if (view !== undefined) {
    try {
      const pr = JSON.parse(view) as { title?: string; body?: string };
      evidence.prTitle = pr.title;
      evidence.prBody = pr.body;
      // The PR body names the plan and bullet; the transcript's copy of the path may be redacted.
      const plan = PLAN_LINE.exec(pr.body ?? "");
      if (plan !== null) {
        planPath = plan[1] ?? planPath;
        bullet = Number(plan[2]);
      }
    } catch {
      // The PR title and body are left out.
    }
  }
  evidence.diff = await ghText(ctx, ["pr", "diff", url]);
  if (planPath !== "" && bullet !== null) {
    const planText = await ghText(ctx, [
      "api",
      "-H",
      "Accept: application/vnd.github.raw",
      `repos/${owner}/${name}/contents/${planPath}`,
    ]);
    const block = planText === undefined ? undefined : parsePlan(planText)[bullet - 1]?.block;
    if (planText !== undefined && block !== undefined) {
      const section = acceptanceSection(planText, bullet);
      evidence.task = section === "" ? block : `${block}\n\n${section}`;
    }
  }
  return evidence;
}

function cell(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return (flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat).replace(/\|/g, "\\|");
}

export const scoreCommand: Command = async (args, ctx): Promise<Outcome> => {
  const { values } = parseCommandArgs(
    args,
    USAGE,
    {
      days: { type: "string" },
      limit: { type: "string" },
      scorer: { type: "string" },
      run: { type: "string" },
      "dry-run": { type: "boolean" },
    },
    { min: 0, max: 0 },
  );
  const days = intFlag(values.days, 7, USAGE);
  const limit = intFlag(values.limit, 20, USAGE);
  const dryRun = values["dry-run"] === true;

  const spec = await loadSpec(ctx.paths.spec);
  const first = spec.problems[0];
  if (first !== undefined) throw new Fail(4, `SPEC: error ${first}`);
  if (typeof values.scorer === "string" && !spec.scorers.some((s) => s.slug === values.scorer)) {
    throw new UsageError(`unknown scorer ${values.scorer}; scorers: ${spec.scorers.map((s) => s.slug).join(", ")}\n${USAGE}`);
  }

  if (!dryRun) {
    const fuel = await readFuel(ctx);
    if (fuel.verdict === "stop") return { code: 30, lines: [fuel.line, "SCORE: not started (fuel)"], json: { fuel } };
  }

  const cutoff = ctx.now() - days * DAY_MS;
  const workers = new Set(spec.scorers.flatMap((s) => s.workers));
  const candidates: WorkerRun[] = [];
  for (const path of sessionFiles(ctx, cutoff)) {
    try {
      candidates.push(...parseRuns(path, readFileSync(path, "utf8")));
    } catch {
      continue;
    }
  }
  // A session that merely quotes another loop's `<task-result>` blocks (an analysis chat) has no worker
  // transcript beside it; only real dispatches do.
  let runs = candidates
    .filter((run) => workers.has(run.worker) && (run.endedAt === 0 || run.endedAt >= cutoff))
    .filter((run) => runTranscripts(run).length > 0)
    .sort((a, b) => b.endedAt - a.endedAt);
  if (typeof values.run === "string") {
    runs = runs.filter((run) => run.id === values.run);
    if (runs.length === 0) throw new Fail(1, `no such run in the last ${days} days`);
  } else runs = runs.slice(0, limit);

  const file = scoresFile(ctx);
  const done = new Set<string>();
  for (const row of parseRows(existsSync(file) ? readFileSync(file, "utf8") : "")) {
    if (row.label !== "error") done.add(`${row.run}\n${row.scorer}`);
  }

  const rows: ScoreRow[] = [];
  let skipped = 0;
  let stoppedForFuel = false;
  for (const run of runs) {
    const pairs = spec.scorers.filter(
      (s) =>
        s.workers.includes(run.worker) &&
        (values.scorer === undefined || s.slug === values.scorer) &&
        !done.has(`${run.id}\n${s.slug}`) &&
        (typeof values.run === "string" || sampled(run.id, s.name, s.samplingRate)),
    );
    if (pairs.length === 0) {
      skipped += 1;
      continue;
    }
    const base = { run: run.id, worker: run.worker, pr: run.prUrl };
    if (dryRun) {
      for (const s of pairs) {
        const ts = new Date(ctx.now()).toISOString();
        rows.push({ ts, ...base, scorer: s.slug, name: s.name, label: "would score", score: null, passed: null, reason: "", model: s.model });
      }
      continue;
    }
    const digest = renderDigest(await gatherEvidence(ctx, run));
    for (const s of pairs) {
      const judgment = await judge(ctx, s, digest);
      if ("fuel" in judgment && judgment.fuel) {
        stoppedForFuel = true;
        break;
      }
      const ts = new Date(ctx.now()).toISOString();
      if ("error" in judgment) {
        rows.push({ ts, ...base, scorer: s.slug, name: s.name, label: "error", score: null, passed: null, reason: judgment.error, model: s.model });
        continue;
      }
      const score = s.labels.find((l) => l.value === judgment.label)?.score ?? null;
      rows.push({
        ts,
        ...base,
        scorer: s.slug,
        name: s.name,
        label: judgment.label,
        score,
        passed: score === null ? null : score >= s.passingScore,
        reason: judgment.reason,
        model: s.model,
      });
    }
    if (stoppedForFuel) break;
  }

  if (!dryRun && rows.length > 0) {
    mkdirSync(ctx.paths.state, { recursive: true });
    appendFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  }

  const lines = [
    "| run | worker | scorer | label | score | reason |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${cell(row.run, 80)} | ${row.worker} | ${row.scorer} | ${row.label} | ${row.score === null ? "–" : row.score.toFixed(2)} | ${cell(row.reason, 120)} |`,
    ),
  ];
  const scored = rows.filter((r) => r.label !== "error" && r.label !== "would score");
  const counts = dryRun
    ? `SCORE: dry-run, ${rows.length} would score, ${skipped} skipped`
    : `SCORE: ${scored.length} scored, ${scored.filter((r) => r.passed === true).length} passed, ` +
      `${scored.filter((r) => r.passed === false).length} failed, ${rows.filter((r) => r.label === "error").length} errors, ` +
      `${skipped} skipped`;
  lines.push(stoppedForFuel ? `${counts}; stopped (fuel)` : counts);
  return { code: stoppedForFuel ? 30 : 0, lines, json: { rows, skipped } };
};
