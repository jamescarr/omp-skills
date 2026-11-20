import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor } from "./ctx.ts";
import { buildBrief, recentAlerts, renderBrief } from "./brief.ts";

const NOW = Date.parse("2026-11-19T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 86_400_000;

const ago = (ms: number) => new Date(NOW - ms).toISOString();

interface Reply {
  code?: number;
  stdout?: string;
  stderr?: string;
}

const PRS = [
  {
    repository: { nameWithOwner: "jamescarr/ankusa" },
    number: 5,
    isDraft: true,
    createdAt: ago(3 * DAY),
    title: "old draft",
    url: "https://example.test/5",
  },
  {
    repository: { nameWithOwner: "jamescarr/ankusa" },
    number: 6,
    isDraft: true,
    createdAt: ago(HOUR),
    title: "new draft",
    url: "https://example.test/6",
  },
  {
    repository: { nameWithOwner: "jamescarr/ankusa" },
    number: 7,
    isDraft: false,
    createdAt: ago(5 * DAY),
    title: "ready for review",
    url: "https://example.test/7",
  },
  {
    repository: { nameWithOwner: "someone-else/fork" },
    number: 8,
    isDraft: true,
    createdAt: ago(9 * DAY),
    title: "not mine to land",
    url: "https://example.test/8",
  },
];

function responder(cmd: string, args: string[]): Reply | undefined {
  if (cmd === "omp") {
    return {
      stdout: JSON.stringify({
        reports: [
          { limits: [{ label: "Claude 7 Day", window: { resetsAt: NOW + DAY }, amount: { usedFraction: 0.4 } }] },
        ],
      }),
    };
  }
  if (cmd === "gh" && args[0] === "api") return { stdout: "jamescarr\n" };
  if (cmd === "gh" && args[0] === "search") return { stdout: JSON.stringify(PRS) };
  if (cmd === "docker") return { stdout: "[]" };
  if (cmd === "df") {
    return { stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk 100 50 99999999 1% /\n" };
  }
  if (cmd === "du") return { stdout: "1048576\t/path/to/sessions\n" };
  if (cmd === "git" && args[2] === "rev-parse") return { stdout: "abcdef1234567890\n" };
  return undefined;
}

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "factory-brief-"));
  const state = join(home, ".local", "state", "factory");
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(state, "notify.log"),
    [
      JSON.stringify({ ts: ago(HOUR), level: "alert", title: "main red: ankusa", delivered: true }),
      JSON.stringify({ ts: ago(2 * HOUR), level: "info", title: "plan-loop finished", delivered: true }),
      JSON.stringify({ ts: ago(2 * DAY), level: "alert", title: "old alert", delivered: true }),
    ].join("\n"),
  );
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function ctxFor(): Ctx {
  return {
    exec: async (cmd, args) => {
      const reply = responder(cmd, args);
      if (reply === undefined) throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
      return { code: reply.code ?? 0, stdout: reply.stdout ?? "", stderr: reply.stderr ?? "" };
    },
    env: {},
    paths: pathsFor(home),
    now: () => NOW,
    sleep: async () => {},
    progress: () => {},
    fetch: async () => new Response(""),
    cwd: home,
  };
}

test("recentAlerts keeps only alerts from the last day", () => {
  const alerts = recentAlerts(ctxFor());
  expect(alerts.length).toBe(1);
  expect(alerts[0]?.title).toBe("main red: ankusa");
});

test("buildBrief lists own drafts oldest first and counts today's alerts", async () => {
  const brief = await buildBrief(ctxFor());
  const titles = brief.sections.map((section) => section.title);

  expect(titles).toEqual(["Stalled", "Waiting on you", "Red", "Fuel", "Clutter", "Since yesterday"]);

  const waiting = brief.sections[1]?.lines ?? [];
  expect(waiting.length).toBe(2);
  expect(waiting[0]).toContain("jamescarr/ankusa#5");
  expect(waiting[0]).toContain("3d old");
  expect(waiting[1]).toContain("jamescarr/ankusa#6");
  expect(waiting.some((line) => line.includes("someone-else/fork"))).toBe(false);
  expect(waiting.some((line) => line.includes("ready for review"))).toBe(false);

  expect(brief.sections[2]?.lines).toEqual(["- none"]);
  expect(brief.sections[3]?.lines[0]?.startsWith("- FUEL: ok 40% Claude 7 Day")).toBe(true);

  const since = brief.sections[5]?.lines ?? [];
  expect(since).toContain("- 1 alerts: main red: ankusa");
});

test("renderBrief keeps the chief of staff's section order as markdown", async () => {
  const lines = renderBrief(await buildBrief(ctxFor()));

  expect(lines[0]).toStartWith("# Factory brief 2026-11-19");
  expect(lines.indexOf("## Waiting on you")).toBeGreaterThan(lines.indexOf("## Stalled"));
  expect(lines.indexOf("## Red")).toBeGreaterThan(lines.indexOf("## Waiting on you"));
  expect(lines.indexOf("## Since yesterday")).toBeGreaterThan(lines.indexOf("## Clutter"));
  expect(lines.join("\n")).toContain("## Fuel\n\n- FUEL: ok 40%");
});
