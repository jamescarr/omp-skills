import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx, Outcome } from "./ctx.ts";
import { cleanupFakes, type FakeGitHub, fakeCtx, fakeGitHub, seed } from "./fake-github.ts";
import { sinkCommand } from "./sink-cli.ts";
import { ITEM } from "./sink.ts";

afterAll(cleanupFakes);

function run(ctx: Ctx, ...args: string[]): Promise<Outcome> {
  return sinkCommand(["run", "factory", ...args], ctx);
}

function ompCalls(fake: FakeGitHub): string[] {
  return fake.calls.filter((call) => call.startsWith("omp --model"));
}

describe("factory sink run", () => {
  test("an idle sink starts no orchestrator", async () => {
    const fake = fakeGitHub();
    const out = await run(fakeCtx(fake));
    expect(out.code).toBe(0);
    expect(out.lines).toEqual(["RUN: idle factory"]);
    expect(ompCalls(fake)).toEqual([]);
  });

  test("a dispatchable item starts one orchestrator pass with the pinned model and time limit", async () => {
    const fake = fakeGitHub();
    seed(fake, { number: 1, labels: [ITEM] });
    fake.omp = () => ({ code: 0, stdout: "| ref | state |\n| o/r#1 | merged |\n", stderr: "" });
    const out = await run(fakeCtx(fake));
    expect(ompCalls(fake)).toEqual(["omp --model sonnet --max-time 6h --wait-async -p /sink-loop factory"]);
    expect(out.code).toBe(0);
    expect(out.lines).toEqual(["| ref | state |", "| o/r#1 | merged |", "RUN: pass 1 exit=0 settled=0"]);
  });

  test("the orchestrator model and the time limit are overridable, and omp's exit code is the command's", async () => {
    const fake = fakeGitHub();
    seed(fake, { number: 1, labels: [ITEM] });
    fake.omp = () => ({ code: 1, stdout: "", stderr: "boom" });
    const ctx = fakeCtx(fake, { env: { FACTORY_ORCHESTRATOR_MODEL: "anthropic/claude-opus-5-5" } });
    const out = await run(ctx, "--max-time", "90m");
    expect(ompCalls(fake)).toEqual(["omp --model anthropic/claude-opus-5-5 --max-time 90m --wait-async -p /sink-loop factory"]);
    expect(out.code).toBe(1);
    expect(out.lines).toEqual(["RUN: pass 1 exit=1 settled=0"]);
  });

  test("a pass counts the items settled while it ran", async () => {
    const fake = fakeGitHub();
    seed(fake, { number: 1, labels: [ITEM] });
    const ctx = fakeCtx(fake);
    fake.omp = () => {
      mkdirSync(ctx.paths.state, { recursive: true });
      writeFileSync(
        join(ctx.paths.state, "sink-ledger.jsonl"),
        `${JSON.stringify({ ts: new Date(ctx.now()).toISOString(), repo: "o/r", sink: "factory", ref: "o/r#1", event: "settled", outcome: "merged" })}\n`,
      );
      return { code: 0, stdout: "", stderr: "" };
    };
    expect((await run(ctx)).lines).toEqual(["RUN: pass 1 exit=0 settled=1"]);
  });

  test("a Claude fuel stop ends the pass with exit 30 and starts nothing", async () => {
    const fake = fakeGitHub();
    seed(fake, { number: 1, labels: [ITEM] });
    fake.fuel = 0.99;
    const out = await run(fakeCtx(fake));
    expect(out.code).toBe(30);
    expect(out.lines[0]).toStartWith("RUN: fuel FUEL: stop 99%");
    expect(ompCalls(fake)).toEqual([]);
  });

  test("a second run on the same sink is refused while the first holds the lock", async () => {
    const fake = fakeGitHub();
    const ctx = fakeCtx(fake);
    mkdirSync(ctx.paths.state, { recursive: true });
    writeFileSync(join(ctx.paths.state, "sink-run-repo-factory.lock"), `${process.pid} 2026-11-19T12:00:00.000Z\n`);
    const out = await run(ctx);
    expect(out.code).toBe(54);
    expect(out.lines).toEqual(["RUN: busy factory"]);
  });

  test("--watch waits out an idle sink, then stops after two passes that settle nothing", async () => {
    const fake = fakeGitHub();
    const sleeps: number[] = [];
    const ctx = fakeCtx(fake, {
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 1) seed(fake, { number: 1, labels: [ITEM] });
      },
    });
    fake.omp = () => ({ code: 0, stdout: "", stderr: "" });
    const out = await run(ctx, "--watch", "--interval", "30");
    expect(out.code).toBe(1);
    expect(out.lines).toEqual(["RUN: stalled factory"]);
    expect(sleeps).toEqual([30_000]);
    expect(ompCalls(fake)).toHaveLength(2);
  });

  test("a bad --max-time is a usage error", async () => {
    await expect(run(fakeCtx(fakeGitHub()), "--max-time", "soon")).rejects.toThrow("bad --max-time soon");
  });
});
