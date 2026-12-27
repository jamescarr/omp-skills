import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Ctx } from "./ctx.ts";

/**
 * Reading worker runs out of omp session transcripts. A plan-loop transcript is
 * `sessions/<project>/<timestamp>_<uuid>.jsonl`; each dispatched worker's own transcript is
 * `<same path without .jsonl>/<TaskName>.jsonl`, and that worker's subagents (the reviewer) are
 * `*.jsonl` files under `<…>/<TaskName>/`.
 */

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (typeof block?.text === "string" ? block.text : ""))
    .filter((text) => text !== "")
    .join("\n");
}

/** Top-level transcripts (`sessions/<project>/<session>.jsonl`) modified at or after `cutoff`. */
export function sessionFiles(ctx: Ctx, cutoff: number): string[] {
  const root = join(ctx.paths.agent, "sessions");
  let projects: string[];
  try {
    projects = readdirSync(root);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const project of projects) {
    const dir = join(root, project);
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const path = join(dir, file);
      try {
        if (statSync(path).mtimeMs >= cutoff) found.push(path);
      } catch {
        continue;
      }
    }
  }
  return found;
}

export interface WorkerRun {
  /** `<session uuid>/<task name>`. */
  id: string;
  /** Path of the loop transcript this run was delivered in. */
  session: string;
  name: string;
  /** The subagent's name (`plan-worker`, `plan-worker-lite`). */
  worker: string;
  status: string;
  model: string;
  durationMs: number | null;
  bullet: number | null;
  bulletText: string;
  planPath: string;
  /** The closing `RESULT: merged|blocked|paused …` line, or `""`. */
  result: string;
  prUrl: string | null;
  /** Epoch ms of the transcript entry that delivered the result; 0 when it has no timestamp. */
  endedAt: number;
}

const TASK_RESULT = /<task-result id="([^"]+)" agent="([^"]+)" status="([^"]+)" model="([^"]*)" duration="([^"]*)">/g;
const RESULT_LINE = /RESULT: (?:merged|blocked|paused)[^\n]*/g;
const PR_URL = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/;
const DURATION = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;

function parseDuration(text: string): number | null {
  const m = DURATION.exec(text);
  if (m === null || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
  return ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000;
}

interface Entry {
  type?: string;
  timestamp?: string;
  message?: { role?: string; content?: unknown; model?: string; usage?: Usage };
  content?: unknown;
  usage?: Usage;
}

interface Usage {
  totalTokens?: number;
  cost?: { total?: number };
}

function entriesOf(text: string): Entry[] {
  const entries: Entry[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line) as Entry);
    } catch {
      continue;
    }
  }
  return entries;
}

function toolCallsOf(entry: Entry): Array<{ name: string; arguments: Record<string, unknown> }> {
  const content = entry.message?.content;
  if (entry.type !== "message" || entry.message?.role !== "assistant" || !Array.isArray(content)) return [];
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  for (const item of content as Array<Record<string, unknown>>) {
    if (item?.type !== "toolCall" || typeof item.name !== "string") continue;
    const args = item.arguments;
    calls.push({
      name: item.name,
      arguments: typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
    });
  }
  return calls;
}

/**
 * Worker runs whose `<task-result>` block appears in one loop transcript. A result delivered twice
 * (async notification, then the wait result) is one run; the dispatching `task` call supplies the bullet.
 */
export function parseRuns(sessionPath: string, text: string): WorkerRun[] {
  const uuid = basename(sessionPath, ".jsonl").split("_").pop() ?? "";
  const dispatched = new Map<string, { agent: string; task: string }>();
  const runs = new Map<string, WorkerRun>();
  for (const entry of entriesOf(text)) {
    for (const call of toolCallsOf(entry)) {
      if (call.name !== "task" || !Array.isArray(call.arguments.tasks)) continue;
      for (const task of call.arguments.tasks as Array<Record<string, unknown>>) {
        if (typeof task?.name === "string" && typeof task.task === "string") {
          dispatched.set(task.name, { agent: String(task.agent ?? ""), task: task.task });
        }
      }
    }
    const body = textOf(entry.message?.content ?? entry.content);
    if (!body.includes("<task-result ")) continue;
    const endedAt = Date.parse(entry.timestamp ?? "") || 0;
    for (const match of body.matchAll(TASK_RESULT)) {
      const [header = "", name = "", agent = "", status = "", model = "", duration = ""] = match;
      const id = `${uuid}/${name}`;
      if (runs.has(id)) continue;
      const start = (match.index ?? 0) + header.length;
      const next = body.indexOf("<task-result ", start);
      const block = body.slice(start, next === -1 ? undefined : next);
      const result = (block.match(RESULT_LINE) ?? []).filter((line) => !line.includes("<")).at(-1) ?? "";
      const task = dispatched.get(name)?.task ?? "";
      const bullet = /BULLET_NUM=(\d+)/.exec(task)?.[1];
      runs.set(id, {
        id,
        session: sessionPath,
        name,
        worker: agent,
        status,
        model,
        durationMs: parseDuration(duration),
        bullet: bullet === undefined ? null : Number(bullet),
        bulletText: /BULLET_TEXT=(.*?); PLAN_PATH=/.exec(task)?.[1] ?? "",
        planPath: /PLAN_PATH=([^;]+)/.exec(task)?.[1] ?? "",
        result,
        prUrl: PR_URL.exec(result)?.[0] ?? null,
        endedAt,
      });
    }
  }
  return [...runs.values()];
}

function jsonlUnder(dir: string): string[] {
  const found: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return found;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (statSync(path).isDirectory()) found.push(...jsonlUnder(path));
      else if (name.endsWith(".jsonl")) found.push(path);
    } catch {
      continue;
    }
  }
  return found;
}

/** The worker's own transcript first, then its subagents' (the reviewer's); only files that exist. */
export function runTranscripts(run: { session: string; name: string }): string[] {
  const base = run.session.replace(/\.jsonl$/, "");
  const own = join(base, `${run.name}.jsonl`);
  return [...(existsSync(own) ? [own] : []), ...jsonlUnder(join(base, run.name))];
}

/**
 * Every transcript under a `--session-dir`. `main` are the top-level sessions; the rest are their
 * subagents', which sit in a directory named like the parent transcript without `.jsonl`.
 */
export function sessionTranscripts(dir: string): { main: string[]; sub: string[] } {
  const main: string[] = [];
  const sub: string[] = [];
  for (const file of jsonlUnder(dir)) {
    let nested = false;
    for (let parent = join(file, ".."); parent.length > dir.length && parent.startsWith(dir); parent = join(parent, "..")) {
      if (existsSync(`${parent}.jsonl`)) nested = true;
    }
    (nested ? sub : main).push(file);
  }
  return { main, sub };
}

export interface TranscriptStats {
  costUsd: number;
  tokens: number;
  toolCalls: number;
  startedAt: number | null;
  endedAt: number | null;
  /** Distinct `message.model` values in first-seen order. */
  models: string[];
  /** The first file's tool calls, `HH:MM:SS <name> <summary>` (UTC). */
  timeline: string[];
}

function summaryOf(name: string, args: Record<string, unknown>): string {
  const raw = name === "bash" ? args.command : (args.path ?? args.i);
  const text = typeof raw === "string" ? (raw.split("\n")[0] ?? "") : "";
  return text.slice(0, 160);
}

/** Cost, tokens, tool calls, span and models over a worker's transcripts. */
export function transcriptStats(files: string[]): TranscriptStats {
  const stats: TranscriptStats = {
    costUsd: 0,
    tokens: 0,
    toolCalls: 0,
    startedAt: null,
    endedAt: null,
    models: [],
    timeline: [],
  };
  files.forEach((file, index) => {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return;
    }
    for (const entry of entriesOf(text)) {
      const ts = Date.parse(entry.timestamp ?? "");
      if (!Number.isNaN(ts)) {
        stats.startedAt = stats.startedAt === null ? ts : Math.min(stats.startedAt, ts);
        stats.endedAt = stats.endedAt === null ? ts : Math.max(stats.endedAt, ts);
      }
      const assistant = entry.type === "message" && entry.message?.role === "assistant";
      const usage = assistant ? entry.message?.usage : entry.type === "model_usage" ? entry.usage : undefined;
      if (usage !== undefined) {
        stats.tokens += usage.totalTokens ?? 0;
        stats.costUsd += usage.cost?.total ?? 0;
      }
      if (!assistant) continue;
      const model = entry.message?.model;
      if (typeof model === "string" && model !== "" && !stats.models.includes(model)) stats.models.push(model);
      for (const call of toolCallsOf(entry)) {
        stats.toolCalls += 1;
        if (index === 0) {
          const clock = Number.isNaN(ts) ? "--:--:--" : new Date(ts).toISOString().slice(11, 19);
          stats.timeline.push(`${clock} ${call.name} ${summaryOf(call.name, call.arguments)}`.trimEnd());
        }
      }
    }
  });
  return stats;
}

export interface Evidence {
  title: string;
  header: [string, string][];
  task: string;
  criteria?: string;
  prTitle?: string;
  prBody?: string;
  /** The worker's own final answer. A benchmark trial has no pull request, so this is where it reports its proof. */
  report?: string;
  diff?: string;
  stats: TranscriptStats;
}

const DIFF_LIMIT = 60_000;
const BODY_LIMIT = 6_000;
const TIMELINE_LIMIT = 300;

/** What a judge model reads: one Markdown document per run. */
export function renderDigest(e: Evidence): string {
  const out: string[] = [`# ${e.title}`];
  for (const [key, value] of e.header) out.push(`${key}: ${value}`);
  out.push(
    `cost: $${e.stats.costUsd.toFixed(2)} | tokens: ${e.stats.tokens} | tool calls: ${e.stats.toolCalls} | ` +
      `models: ${e.stats.models.join(", ")}`,
    "",
    "## Task",
    e.task,
  );
  if (e.criteria !== undefined && e.criteria !== "") out.push("", "## Success criteria", e.criteria);
  if (e.prTitle !== undefined || e.prBody !== undefined) {
    out.push("", "## Pull request");
    if (e.prTitle !== undefined) out.push(e.prTitle);
    if (e.prBody !== undefined) out.push("", e.prBody.slice(0, BODY_LIMIT));
  }
  if (e.report !== undefined && e.report.trim() !== "") {
    out.push("", "## Worker report", e.report.trim().slice(0, BODY_LIMIT));
  }
  out.push("", "## Diff");
  if (e.diff === undefined || e.diff.trim() === "") out.push("No diff available.");
  else {
    out.push("```diff", e.diff.slice(0, DIFF_LIMIT), "```");
    if (e.diff.length > DIFF_LIMIT) {
      out.push(`[diff truncated: showing ${DIFF_LIMIT} of ${e.diff.length} characters]`);
    }
  }
  const timeline = e.stats.timeline;
  out.push("", "## Timeline");
  if (timeline.length > TIMELINE_LIMIT) {
    out.push(
      ...timeline.slice(0, 100),
      `… ${timeline.length - TIMELINE_LIMIT} tool calls omitted …`,
      ...timeline.slice(-200),
    );
  } else out.push(...timeline);
  return out.join("\n");
}
