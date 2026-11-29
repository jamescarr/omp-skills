import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, pathsFor, UsageError } from "./ctx.ts";
import type { Exec, ExecResult } from "./exec.ts";
import { notify, notifyCommand } from "./notify.ts";

const WEBHOOK = "https://hooks.slack.test/services/T000/B000/secret-abc";
const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface FetchCall {
  url: string;
  init?: RequestInit;
}

interface FixtureOptions {
  status?: number;
  throwOnFetch?: boolean;
  env?: Record<string, string | undefined>;
  /** Answers `gh` calls; undefined means the stub's "not stubbed" failure. */
  gh?: (args: string[]) => ExecResult | undefined;
}

async function fixture(opts: FixtureOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), "factory-notify-"));
  tempDirs.push(home);
  const calls: FetchCall[] = [];
  const ghCalls: string[][] = [];
  const exec: Exec = async (cmd, args) => {
    if (cmd === "gh") {
      ghCalls.push(args);
      const answer = opts.gh?.(args);
      if (answer !== undefined) return answer;
    }
    return { code: 127, stdout: "", stderr: "not stubbed" };
  };
  const ctx: Ctx = {
    exec,
    env: opts.env ?? {},
    paths: pathsFor(home),
    now: () => Date.UTC(2026, 10, 19, 12, 0, 0),
    sleep: async () => {},
    progress: () => {},
    fetch: async (url, init) => {
      calls.push({ url, init });
      // A real fetch error embeds the URL; the output must never carry it through.
      if (opts.throwOnFetch) throw new Error(`Unable to connect to ${url}`);
      return new Response("ok", { status: opts.status ?? 200 });
    },
    cwd: home,
  };
  return { home, ctx, calls, ghCalls };
}

const INBOX = { FACTORY_INBOX_REPO: "o/factory" };

/** A `gh` that already has inbox issue #12 in a private repository and accepts comments on it. */
function inboxGh(args: string[]): ExecResult | undefined {
  if (args[0] === "repo" && args[1] === "view" && args[2] === "o/factory") return { code: 0, stdout: "true\n", stderr: "" };
  if (args[0] === "issue" && args[1] === "list") {
    return { code: 0, stdout: JSON.stringify([{ number: 3, title: "Other" }, { number: 12, title: "Factory inbox" }]), stderr: "" };
  }
  if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: "https://github.com/o/factory/issues/12#issuecomment-1\n", stderr: "" };
  return undefined;
}

/** The Slack `text` field of a recorded request, without trusting its shape. */
function sentText(call: FetchCall | undefined): string {
  const parsed: unknown = JSON.parse(String(call?.init?.body));
  if (typeof parsed === "object" && parsed !== null && "text" in parsed && typeof parsed.text === "string") {
    return parsed.text;
  }
  return "";
}

function sentHeader(call: FetchCall | undefined, name: string): string | undefined {
  const headers = call?.init?.headers;
  if (headers === undefined) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) return headers.find((pair) => pair[0]?.toLowerCase() === name)?.[1];
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

function captureStderr() {
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  return { lines, restore: () => spy.mockRestore() };
}

async function logEntries(ctx: Ctx): Promise<unknown[]> {
  const text = await readFile(join(ctx.paths.state, "notify.log"), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line));
}

describe("notifyCommand", () => {
  test("posts the tagged title and body as Slack text and logs the delivery", async () => {
    const { ctx, calls } = await fixture({ env: { FACTORY_SLACK_WEBHOOK_URL: WEBHOOK } });
    const outcome = await notifyCommand(["warn", "blocked: app b2", "--body", "check failed"], ctx);
    expect(outcome.code).toBe(0);
    expect(outcome.lines.at(-1)).toBe("NOTIFY: delivered warn blocked: app b2 via slack");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(WEBHOOK);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(sentHeader(calls[0], "content-type")).toBe("application/json");
    expect(sentText(calls[0])).toBe("[warn] blocked: app b2\ncheck failed");
    expect(await logEntries(ctx)).toEqual([
      {
        ts: "2026-11-19T12:00:00.000Z",
        level: "warn",
        title: "blocked: app b2",
        body: "check failed",
        delivered: true,
        via: "slack",
      },
    ]);
  });

  test("sends no trailing newline when there is no body", async () => {
    const { ctx, calls } = await fixture({ env: { FACTORY_SLACK_WEBHOOK_URL: WEBHOOK } });
    await notifyCommand(["info", "factory online"], ctx);
    expect(sentText(calls[0])).toBe("[info] factory online");
  });

  test("truncates the body to 3000 characters in both the message and the log", async () => {
    const { ctx, calls } = await fixture({ env: { FACTORY_SLACK_WEBHOOK_URL: WEBHOOK } });
    await notifyCommand(["alert", "fuel", "--body", "x".repeat(4000)], ctx);
    expect(sentText(calls[0])).toBe(`[alert] fuel\n${"x".repeat(3000)}`);
    expect(await logEntries(ctx)).toMatchObject([{ body: "x".repeat(3000) }]);
  });

  test("reads --body-file relative to the working directory", async () => {
    const { home, ctx, calls } = await fixture({ env: { FACTORY_SLACK_WEBHOOK_URL: WEBHOOK } });
    await writeFile(join(home, "body.txt"), "from the file");
    await notifyCommand(["info", "brief", "--body-file", "body.txt"], ctx);
    expect(sentText(calls[0])).toBe("[info] brief\nfrom the file");
  });

  test("an HTTP failure without an inbox exits 0, logs delivered false, and keeps the URL out of every line", async () => {
    const { ctx, calls } = await fixture({ env: { FACTORY_SLACK_WEBHOOK_URL: WEBHOOK }, status: 404 });
    const stderr = captureStderr();
    try {
      const outcome = await notifyCommand(["alert", "main red"], ctx);
      expect(outcome.code).toBe(0);
      expect(outcome.lines.at(-1)).toBe("NOTIFY: logged alert main red (http 404; no inbox repo)");
      expect(stderr.lines).toEqual(["notify: not delivered (http 404; no inbox repo)"]);
      expect(JSON.stringify(outcome)).not.toContain(WEBHOOK);
      expect(stderr.lines.join("\n")).not.toContain(WEBHOOK);
    } finally {
      stderr.restore();
    }
    expect(calls).toHaveLength(1);
    expect(await logEntries(ctx)).toMatchObject([{ level: "alert", title: "main red", delivered: false }]);
  });

  test("an HTTP failure falls back to a comment on the inbox issue", async () => {
    const { ctx, ghCalls } = await fixture({ env: { FACTORY_SLACK_WEBHOOK_URL: WEBHOOK, ...INBOX }, status: 500, gh: inboxGh });
    const outcome = await notifyCommand(["alert", "main red", "--body", "| # | state |\n| 1 | done |"], ctx);
    expect(outcome.lines.at(-1)).toBe("NOTIFY: delivered alert main red via github");
    expect(ghCalls).toEqual([
      ["repo", "view", "o/factory", "--json", "isPrivate", "-q", ".isPrivate"],
      ["issue", "list", "--repo", "o/factory", "--state", "open", "--limit", "100", "--json", "number,title"],
      ["issue", "comment", "12", "--repo", "o/factory", "--body", "**[alert] main red**\n\n| # | state |\n| 1 | done |"],
    ]);
    expect(await logEntries(ctx)).toMatchObject([{ title: "main red", delivered: true, via: "github" }]);
  });

  test("no webhook posts straight to the inbox, remembers the issue, and recreates it after a failed comment", async () => {
    const created: string[][] = [];
    const gh = (args: string[]): ExecResult | undefined => {
      if (args[0] === "repo" && args[1] === "view") return { code: 0, stdout: "true\n", stderr: "" };
      if (args[0] === "issue" && args[1] === "list") return { code: 0, stdout: "[]", stderr: "" };
      if (args[0] === "issue" && args[1] === "create") {
        created.push(args);
        return { code: 0, stdout: "https://github.com/o/factory/issues/41\n", stderr: "" };
      }
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "41") {
        return created.length === 1 ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "GraphQL: Could not resolve to an Issue" };
      }
      return undefined;
    };
    const { ctx, ghCalls, calls } = await fixture({ env: INBOX, gh });
    expect((await notifyCommand(["info", "brief"], ctx)).lines.at(-1)).toBe("NOTIFY: delivered info brief via github");
    expect(calls).toHaveLength(0);
    expect(created).toHaveLength(1);
    expect(created[0]?.slice(0, 6)).toEqual(["issue", "create", "--repo", "o/factory", "--title", "Factory inbox"]);
    expect(JSON.parse(await readFile(join(ctx.paths.state, "inbox.json"), "utf8"))).toEqual({ repo: "o/factory", number: 41 });

    // Second call: the cached issue is used without listing; the inbox was closed meanwhile.
    created.push(["closed"]);
    const stderr = captureStderr();
    try {
      const second = await notifyCommand(["warn", "blocked"], ctx);
      expect(second.lines.at(-1)).toBe(
        "NOTIFY: logged warn blocked (no webhook configured; gh issue comment o/factory#41: GraphQL: Could not resolve to an Issue)",
      );
    } finally {
      stderr.restore();
    }
    expect(ghCalls.filter((args) => args[1] === "list")).toHaveLength(1);
    expect(await readFile(join(ctx.paths.state, "inbox.json"), "utf8")).toBe("");
  });

  test("a public inbox repository is refused: briefs name private work", async () => {
    const gh = (args: string[]): ExecResult | undefined =>
      args[0] === "repo" && args[1] === "view" ? { code: 0, stdout: "false\n", stderr: "" } : undefined;
    const { ctx, ghCalls } = await fixture({ env: INBOX, gh });
    const stderr = captureStderr();
    try {
      const outcome = await notifyCommand(["info", "brief"], ctx);
      expect(outcome.lines.at(-1)).toBe(
        "NOTIFY: logged info brief (no webhook configured; inbox repo o/factory is public; set FACTORY_INBOX_REPO to a private repository)",
      );
    } finally {
      stderr.restore();
    }
    expect(ghCalls.map((args) => args[1])).toEqual(["view"]);
  });

  test("a thrown fetch never leaks the URL it failed to reach", async () => {
    const { ctx } = await fixture({ env: { FACTORY_SLACK_WEBHOOK_URL: WEBHOOK }, throwOnFetch: true });
    const stderr = captureStderr();
    try {
      const outcome = await notifyCommand(["info", "ping"], ctx);
      expect(outcome.lines.at(-1)).toBe("NOTIFY: logged info ping (request failed; no inbox repo)");
      expect(stderr.lines).toEqual(["notify: not delivered (request failed; no inbox repo)"]);
      expect(`${JSON.stringify(outcome)}${stderr.lines.join("")}`).not.toContain(WEBHOOK);
    } finally {
      stderr.restore();
    }
  });

  test("no webhook and no inbox skips the request and still logs the line", async () => {
    const { ctx, calls } = await fixture();
    const stderr = captureStderr();
    let outcome;
    try {
      outcome = await notifyCommand(["info", "offline"], ctx);
      expect(stderr.lines).toEqual(["notify: not delivered (no webhook configured; no inbox repo)"]);
    } finally {
      stderr.restore();
    }
    expect(outcome.code).toBe(0);
    expect(outcome.lines.at(-1)).toBe("NOTIFY: logged info offline (no webhook configured; no inbox repo)");
    expect(calls).toHaveLength(0);
    expect(await logEntries(ctx)).toMatchObject([{ level: "info", title: "offline", body: "", delivered: false }]);
  });

  test("falls back to the first line of CONF/slack-webhook-url", async () => {
    const { ctx, calls } = await fixture();
    await mkdir(ctx.paths.conf, { recursive: true });
    await writeFile(join(ctx.paths.conf, "slack-webhook-url"), `${WEBHOOK}\n`);
    await notifyCommand(["info", "from the file"], ctx);
    expect(calls[0]?.url).toBe(WEBHOOK);
  });

  test("a level outside info|warn|alert is a usage error", async () => {
    const { ctx } = await fixture();
    const err = await notifyCommand(["debug", "nope"], ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as UsageError).code).toBe(2);
  });

  test("both --body and --body-file is a usage error", async () => {
    const { home, ctx } = await fixture();
    await writeFile(join(home, "body.txt"), "text");
    const err = await notifyCommand(["info", "t", "--body", "a", "--body-file", "body.txt"], ctx).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UsageError);
  });
});

describe("notify", () => {
  test("callers get delivered false instead of an exception when delivery fails", async () => {
    const { ctx } = await fixture({ env: { FACTORY_SLACK_WEBHOOK_URL: WEBHOOK }, status: 500 });
    expect(await notify(ctx, "warn", "title", "body")).toEqual({ delivered: false, reason: "http 500; no inbox repo" });
  });
});
