import { type Command, type Ctx, ghRepo, intFlag, type Outcome, parseCommandArgs, run, UsageError } from "./ctx.ts";
import { basename } from "node:path";
import { readFuel } from "./fuel.ts";
import { mainHealth } from "./land.ts";
import { csv, listOpts, openSink } from "./sink-ops.ts";
import { recoverSink } from "./sink-settle.ts";
import { listItems, readLedger, tryLock } from "./sink.ts";

const USAGE =
  "usage: factory sink run <sink> [--labels a,b] [--watch] [--interval <seconds>] [--max-time <6h|90m|3600>] [--repo <dir>]";
const DEFAULT_MAX_TIME = "6h";
const DEFAULT_INTERVAL_S = 900;
/** omp gets its own `--max-time`; the process gets this much longer before it is killed. */
const KILL_GRACE_MS = 10 * 60_000;
const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 };

function durationMs(text: string): number {
  const match = /^(\d+)([smh]?)$/.exec(text);
  if (match === null) throw new UsageError(`bad --max-time ${text}\n${USAGE}`);
  return Number(match[1]) * (UNIT_MS[match[2] || "s"] ?? 1000);
}

interface Pass {
  kind: "idle" | "fuel" | "main-red" | "pass";
  code: number;
  lines: string[];
  settled: number;
}

/**
 * One pass over a sink: reconcile, check the governors, and start one orchestrator session only when something is
 * dispatchable, so an idle pass costs no tokens.
 */
async function onePass(
  ctx: Ctx,
  spec: string,
  labels: string[],
  repoFlag: string | boolean | undefined,
  maxTime: string,
  number: number,
): Promise<Pass> {
  // The sink definition is read from origin/<base>, so fetch before resolving it.
  const checkout = await ghRepo(ctx, typeof repoFlag === "string" ? repoFlag : undefined);
  await run(ctx, "git", ["-C", checkout.root, "fetch", "origin"]);
  const open = await openSink(ctx, spec, repoFlag, labels);
  const { repo, def, adapter } = open;
  await recoverSink(ctx, open);

  const fuel = await readFuel(ctx);
  if (fuel.verdict === "stop") return { kind: "fuel", code: 30, lines: [`RUN: fuel ${fuel.line}`], settled: 0 };
  const health = await mainHealth(ctx, repo);
  if (health.verdict === "red") return { kind: "main-red", code: 13, lines: [`RUN: main-red ${health.line}`], settled: 0 };
  if (health.verdict === "no-fuel") return { kind: "fuel", code: 16, lines: [`RUN: fuel ${health.line}`], settled: 0 };

  const { items } = await listItems(ctx, repo, def, adapter, listOpts(ctx, repo));
  if (!items.some((item) => item.dispatch !== null)) {
    return { kind: "idle", code: 0, lines: [`RUN: idle ${def.name}`], settled: 0 };
  }

  const startedAt = new Date(ctx.now()).toISOString();
  const model = ctx.env.FACTORY_ORCHESTRATOR_MODEL || "sonnet";
  const result = await ctx.exec("omp", ["--model", model, "--max-time", maxTime, "--wait-async", "-p", `/sink-loop ${def.name}`], {
    cwd: repo.root,
    timeoutMs: durationMs(maxTime) + KILL_GRACE_MS,
  });
  const settled = readLedger(ctx).filter(
    (row) => row.event === "settled" && row.sink === def.name && row.repo === repo.nameWithOwner && row.ts >= startedAt,
  ).length;
  const output = result.stdout.trim() === "" ? [] : result.stdout.trimEnd().split("\n");
  return {
    kind: "pass",
    code: result.code,
    lines: [...output, `RUN: pass ${number} exit=${result.code} settled=${settled}`],
    settled,
  };
}

/** `factory sink run`: one pass, or with `--watch` passes until the main branch is red or two in a row settle nothing. */
export const sinkRunCommand: Command = async (args, ctx): Promise<Outcome> => {
  const { positionals, values } = parseCommandArgs(
    args,
    USAGE,
    {
      repo: { type: "string" },
      labels: { type: "string" },
      watch: { type: "boolean" },
      interval: { type: "string" },
      "max-time": { type: "string" },
    },
    { min: 1, max: 1 },
  );
  const spec = positionals[0] ?? "";
  const labels = csv(values.labels);
  const maxTime = typeof values["max-time"] === "string" ? values["max-time"] : DEFAULT_MAX_TIME;
  durationMs(maxTime);
  const intervalMs = intFlag(values.interval, DEFAULT_INTERVAL_S, USAGE) * 1000;
  const first = await openSink(ctx, spec, values.repo, labels);
  const name = first.def.name;
  const release = tryLock(ctx, `sink-run-${basename(first.repo.root).replace(/[^A-Za-z0-9._-]/g, "-")}-${name}`);
  if (release === undefined) {
    return { code: 54, lines: [`RUN: busy ${name}`], json: { result: "busy", sink: name } };
  }
  try {
    let passes = 0;
    let idleStreak = 0;
    for (;;) {
      const pass = await onePass(ctx, spec, labels, values.repo, maxTime, passes + 1);
      if (pass.kind === "pass") passes += 1;
      if (values.watch !== true) return { code: pass.code, lines: pass.lines, json: { result: pass.kind, sink: name, passes, settled: pass.settled } };
      for (const line of pass.lines) ctx.progress(line);
      if (pass.kind === "main-red") return { code: 13, lines: pass.lines, json: { result: "main-red", sink: name, passes } };
      if (pass.kind === "pass") {
        idleStreak = pass.settled === 0 ? idleStreak + 1 : 0;
        if (idleStreak >= 2) {
          return { code: 1, lines: [`RUN: stalled ${name}`], json: { result: "stalled", sink: name, passes } };
        }
      } else {
        await ctx.sleep(intervalMs);
      }
    }
  } finally {
    release();
  }
};
