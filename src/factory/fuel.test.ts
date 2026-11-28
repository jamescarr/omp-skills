import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { type Ctx, pathsFor } from "./ctx.ts";
import { type Exec, type ExecResult } from "./exec.ts";
import { fuelCommand, fuelVerdict, readFuel } from "./fuel.ts";

/** One `omp usage --json --provider anthropic` limit, in the shape the binary really prints. */
function limit(label: string, usedFraction: number, resetsAt = 1795327199925) {
  return {
    id: `anthropic:${label.toLowerCase().replace(/\s+/g, "-")}`,
    label,
    scope: { provider: "anthropic", windowId: "7d" },
    window: { id: "7d", label: "7 Day", durationMs: 604800000, resetsAt },
    amount: { used: usedFraction * 100, limit: 100, remaining: 100 - usedFraction * 100, usedFraction },
    status: "ok",
  };
}

function usage(limits: object[]) {
  return { generatedAt: 1795120478254, reports: [{ provider: "anthropic", fetchedAt: 1795120477910, limits }] };
}

function ctxWith(result: ExecResult, env: Record<string, string | undefined> = {}): Ctx {
  const exec: Exec = async () => result;
  return {
    exec,
    env,
    paths: pathsFor(tmpdir()),
    now: () => 1795120478254,
    sleep: async () => {},
    progress: () => {},
    fetch: async () => {
      throw new Error("fuel never fetches");
    },
    cwd: tmpdir(),
  };
}

const okUsage = usage([limit("Claude 7 Day", 0.4), limit("Claude 7 Day (Fable)", 0.37)]);

describe("fuelVerdict", () => {
  test("89% of the fullest window is still ok and names the reset", () => {
    const fuel = fuelVerdict(usage([limit("Claude 7 Day", 0.89)]), 90);
    expect(fuel).toEqual({
      verdict: "ok",
      pct: 89,
      label: "Claude 7 Day",
      resetsAt: "2026-11-22T05:59:59.925Z",
      line: "FUEL: ok 89% Claude 7 Day resets 2026-11-22T05:59:59.925Z",
    });
  });

  test("90% is a stop, rounding up a fraction that lands on the threshold", () => {
    expect(fuelVerdict(usage([limit("Claude 7 Day", 0.9)]), 90).verdict).toBe("stop");
    expect(fuelVerdict(usage([limit("Claude 7 Day", 0.8953)]), 90).pct).toBe(90);
  });

  test("the fullest window across all limits decides, not the first or the last", () => {
    const fuel = fuelVerdict(usage([limit("Claude 7 Day", 0.37), limit("Claude 7 Day (Fable)", 0.94)]), 90);
    expect(fuel.line).toBe("FUEL: stop 94% Claude 7 Day (Fable) resets 2026-11-22T05:59:59.925Z");
    expect(fuel.label).toBe("Claude 7 Day (Fable)");
  });

  test("no limits at all is unknown, not a stop", () => {
    expect(fuelVerdict(usage([]), 90)).toEqual({ verdict: "unknown", line: "FUEL: unknown (no limits reported)" });
    expect(fuelVerdict({}, 90).verdict).toBe("unknown");
  });
});

describe("fuelCommand", () => {
  test("exits 30 when the gauge is at the threshold, printing the FUEL line", async () => {
    const ctx = ctxWith({ code: 0, stdout: JSON.stringify(usage([limit("Claude 7 Day", 0.98)])), stderr: "" });
    const outcome = await fuelCommand([], ctx);
    expect(outcome.code).toBe(30);
    expect(outcome.lines.at(-1)).toBe("FUEL: stop 98% Claude 7 Day resets 2026-11-22T05:59:59.925Z");
  });

  test("--stop-pct overrides the default threshold", async () => {
    const ctx = ctxWith({ code: 0, stdout: JSON.stringify(usage([limit("Claude 7 Day", 0.95)])), stderr: "" });
    expect((await fuelCommand(["--stop-pct", "90"], ctx)).code).toBe(30);
  });

  test("FACTORY_FUEL_STOP_PCT is the threshold when no flag is given", async () => {
    const stdout = JSON.stringify(usage([limit("Claude 7 Day", 0.95)]));
    expect((await fuelCommand([], ctxWith({ code: 0, stdout, stderr: "" }))).code).toBe(0);
    const env = { FACTORY_FUEL_STOP_PCT: "90" };
    expect((await fuelCommand([], ctxWith({ code: 0, stdout, stderr: "" }, env))).code).toBe(30);
  });

  test("a failing omp usage fails open with the first stderr line", async () => {
    const ctx = ctxWith({ code: 1, stdout: "", stderr: "oauth token expired\nmore detail\n" });
    const outcome = await fuelCommand([], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines).toEqual(["FUEL: unknown (oauth token expired)"]);
  });

  test("non-JSON output fails open", async () => {
    const ctx = ctxWith({ code: 0, stdout: "not json", stderr: "" });
    expect((await fuelCommand([], ctx)).lines[0]?.startsWith("FUEL: unknown (")).toBe(true);
  });

  test("readFuel asks omp for the anthropic provider", async () => {
    const seen: string[][] = [];
    const ctx = ctxWith({ code: 0, stdout: JSON.stringify(okUsage), stderr: "" });
    const inner: Exec = ctx.exec;
    ctx.exec = async (cmd, args, opts) => {
      seen.push([cmd, ...args]);
      return inner(cmd, args, opts);
    };
    const fuel = await readFuel(ctx);
    expect(seen).toEqual([["omp", "usage", "--json", "--provider", "anthropic"]]);
    expect(fuel.line).toBe("FUEL: ok 40% Claude 7 Day resets 2026-11-22T05:59:59.925Z");
  });
});
