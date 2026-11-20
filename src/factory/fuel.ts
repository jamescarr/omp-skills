import { type Command, type Ctx, type Outcome, intFlag, parseCommandArgs } from "./ctx.ts";

/** The fuel governor's reading; `line` is the final `FUEL: …` text line. */
export interface Fuel {
  verdict: "ok" | "stop" | "unknown";
  pct?: number;
  label?: string;
  resetsAt?: string;
  line: string;
}

/** One entry of `reports[].limits[]` in `omp usage --json`, reduced to what the governor reads. */
interface UsageLimit {
  id?: unknown;
  label?: unknown;
  window?: { resetsAt?: unknown };
  amount?: { usedFraction?: unknown };
}

const DEFAULT_STOP_PCT = 90;

function limitsOf(usageJson: unknown): UsageLimit[] {
  const reports = (usageJson as { reports?: unknown } | null)?.reports;
  if (!Array.isArray(reports)) return [];
  const limits: UsageLimit[] = [];
  for (const report of reports) {
    const list = (report as { limits?: unknown } | null)?.limits;
    if (Array.isArray(list)) limits.push(...(list as UsageLimit[]));
  }
  return limits;
}

function isoOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value !== "") {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  return undefined;
}

/**
 * The governor's reading of an `omp usage --json` document: the fullest window across every
 * provider's limits decides, so a hot Fable window stops the loop even when the shared one is cool.
 */
export function fuelVerdict(usageJson: unknown, stopPct: number): Fuel {
  let worst: { fraction: number; label: string; resetsAt?: string } | undefined;
  for (const limit of limitsOf(usageJson)) {
    const fraction = limit.amount?.usedFraction;
    if (typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
    if (worst !== undefined && fraction <= worst.fraction) continue;
    const label = typeof limit.label === "string" && limit.label !== "" ? limit.label : limit.id;
    worst = {
      fraction,
      label: typeof label === "string" && label !== "" ? label : "limit",
      resetsAt: isoOf(limit.window?.resetsAt),
    };
  }
  if (worst === undefined) return { verdict: "unknown", line: "FUEL: unknown (no limits reported)" };
  const pct = Math.round(worst.fraction * 100);
  const verdict = pct >= stopPct ? "stop" : "ok";
  const line = `FUEL: ${verdict} ${pct}% ${worst.label}${worst.resetsAt ? ` resets ${worst.resetsAt}` : ""}`;
  return { verdict, pct, label: worst.label, resetsAt: worst.resetsAt, line };
}

/** Read the Claude fuel gauge once. Never waits and never fails open into a stop. */
export async function readFuel(ctx: Ctx, stopPct?: number): Promise<Fuel> {
  const raw = ctx.env.FACTORY_FUEL_STOP_PCT?.trim();
  const threshold = stopPct ?? (raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : DEFAULT_STOP_PCT);
  const result = await ctx.exec("omp", ["usage", "--json", "--provider", "anthropic"], { timeoutMs: 60_000 });
  if (result.code !== 0) {
    const first = [result.stderr, result.stdout]
      .map((text) => text.trim().split("\n")[0] ?? "")
      .find((line) => line !== "");
    return { verdict: "unknown", line: `FUEL: unknown (${first ?? `exit ${result.code}`})` };
  }
  let usage: unknown;
  try {
    usage = JSON.parse(result.stdout);
  } catch {
    return { verdict: "unknown", line: "FUEL: unknown (omp usage output is not JSON)" };
  }
  return fuelVerdict(usage, threshold);
}

const USAGE = "usage: factory fuel [--stop-pct N]";

export const fuelCommand: Command = async (args, ctx): Promise<Outcome> => {
  const { values } = parseCommandArgs(args, USAGE, { "stop-pct": { type: "string" } }, { min: 0, max: 0 });
  const stopPct = values["stop-pct"] === undefined ? undefined : intFlag(values["stop-pct"], DEFAULT_STOP_PCT, USAGE);
  const fuel = await readFuel(ctx, stopPct);
  return { code: fuel.verdict === "stop" ? 30 : 0, lines: [fuel.line], json: fuel };
};
