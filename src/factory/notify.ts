import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Command, type Ctx, type Outcome, Fail, UsageError, parseCommandArgs, resolveDir } from "./ctx.ts";

export type Level = "info" | "warn" | "alert";
export type Via = "slack" | "github";

const LEVELS: Level[] = ["info", "warn", "alert"];
const MAX_BODY = 3000;
const GH_TIMEOUT_MS = 60_000;
const INBOX_TITLE = "Factory inbox";
const INBOX_BODY =
  "Notifications from `factory notify` land here as comments while no Slack webhook is configured " +
  "(`~/.config/factory/slack-webhook-url` or `FACTORY_SLACK_WEBHOOK_URL`). Closing this issue makes the next notification open a new one.";

export interface NotifyResult {
  delivered: boolean;
  via?: Via;
  /** Why delivery failed. Never contains the webhook URL. */
  reason?: string;
}

/** The Slack webhook: `FACTORY_SLACK_WEBHOOK_URL`, else the first line of `~/.config/factory/slack-webhook-url`. */
export async function webhookUrl(ctx: Ctx): Promise<string | undefined> {
  const fromEnv = ctx.env.FACTORY_SLACK_WEBHOOK_URL?.trim();
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const file = join(ctx.paths.conf, "slack-webhook-url");
  if (!existsSync(file)) return undefined;
  try {
    const first = (await readFile(file, "utf8")).split("\n")[0]?.trim();
    return first === "" || first === undefined ? undefined : first;
  } catch {
    return undefined;
  }
}

/**
 * The repository holding the inbox issue: `FACTORY_INBOX_REPO`, else the first line of
 * `~/.config/factory/inbox-repo`, else the factory's own checkout (this file's repository).
 */
export async function inboxRepo(ctx: Ctx): Promise<string | undefined> {
  const fromEnv = ctx.env.FACTORY_INBOX_REPO?.trim();
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const file = join(ctx.paths.conf, "inbox-repo");
  if (existsSync(file)) {
    const first = (await readFile(file, "utf8").catch(() => "")).split("\n")[0]?.trim();
    if (first !== undefined && first !== "") return first;
  }
  const root = join(import.meta.dir, "..", "..");
  const view = await ctx.exec("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: root, timeoutMs: GH_TIMEOUT_MS });
  const name = view.code === 0 ? view.stdout.trim() : "";
  return name === "" ? undefined : name;
}

/** Briefs name private repositories, PRs and people: the inbox never lives in a public repository. */
async function isPrivateRepo(ctx: Ctx, repo: string): Promise<boolean | string> {
  const view = await ctx.exec("gh", ["repo", "view", repo, "--json", "isPrivate", "-q", ".isPrivate"], { timeoutMs: GH_TIMEOUT_MS });
  if (view.code !== 0) return `gh repo view ${repo}: ${firstLine(view.stderr) || `exit ${view.code}`}`;
  return view.stdout.trim() === "true";
}

interface InboxCache {
  repo: string;
  number: number;
}

async function cachedInbox(ctx: Ctx, repo: string): Promise<number | undefined> {
  try {
    const cache = JSON.parse(await readFile(join(ctx.paths.state, "inbox.json"), "utf8")) as Partial<InboxCache>;
    return cache.repo === repo && typeof cache.number === "number" ? cache.number : undefined;
  } catch {
    return undefined;
  }
}

async function rememberInbox(ctx: Ctx, cache: InboxCache | undefined): Promise<void> {
  const file = join(ctx.paths.state, "inbox.json");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, cache === undefined ? "" : JSON.stringify(cache));
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/** The open `Factory inbox` issue's number, created when missing; a string is the reason there is none. */
async function inboxIssue(ctx: Ctx, repo: string): Promise<number | string> {
  const priv = await isPrivateRepo(ctx, repo);
  if (typeof priv === "string") return priv;
  if (!priv) return `inbox repo ${repo} is public; set FACTORY_INBOX_REPO to a private repository`;
  const list = await ctx.exec(
    "gh",
    ["issue", "list", "--repo", repo, "--state", "open", "--limit", "100", "--json", "number,title"],
    { timeoutMs: GH_TIMEOUT_MS },
  );
  if (list.code !== 0) return `gh issue list: ${firstLine(list.stderr) || `exit ${list.code}`}`;
  let rows: Array<{ number?: unknown; title?: unknown }>;
  try {
    const parsed = JSON.parse(list.stdout) as unknown;
    rows = Array.isArray(parsed) ? (parsed as Array<{ number?: unknown; title?: unknown }>) : [];
  } catch {
    return "gh issue list: output is not JSON";
  }
  const existing = rows.find((row) => row.title === INBOX_TITLE);
  if (existing !== undefined && typeof existing.number === "number") return existing.number;
  const create = await ctx.exec("gh", ["issue", "create", "--repo", repo, "--title", INBOX_TITLE, "--body", INBOX_BODY], { timeoutMs: GH_TIMEOUT_MS });
  if (create.code !== 0) return `gh issue create: ${firstLine(create.stderr) || `exit ${create.code}`}`;
  const number = /\/issues\/(\d+)\s*$/.exec(create.stdout.trim())?.[1];
  return number === undefined ? "gh issue create: no issue URL in its output" : Number(number);
}

/** Post the notification as a comment on the inbox issue. */
async function deliverGithub(ctx: Ctx, text: string): Promise<NotifyResult> {
  const repo = await inboxRepo(ctx);
  if (repo === undefined) return { delivered: false, reason: "no inbox repo" };
  let number = await cachedInbox(ctx, repo);
  if (number === undefined) {
    const found = await inboxIssue(ctx, repo);
    if (typeof found === "string") return { delivered: false, reason: found };
    number = found;
    await rememberInbox(ctx, { repo, number });
  }
  const comment = await ctx.exec("gh", ["issue", "comment", String(number), "--repo", repo, "--body", text], { timeoutMs: GH_TIMEOUT_MS });
  if (comment.code === 0) return { delivered: true, via: "github" };
  // A closed or deleted inbox is found again (or recreated) on the next call.
  await rememberInbox(ctx, undefined);
  return { delivered: false, reason: `gh issue comment ${repo}#${number}: ${firstLine(comment.stderr) || `exit ${comment.code}`}` };
}

async function deliverSlack(ctx: Ctx, url: string, text: string): Promise<NotifyResult> {
  try {
    const response = await ctx.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    return response.ok ? { delivered: true, via: "slack" } : { delivered: false, reason: `http ${response.status}` };
  } catch {
    // The thrown message can echo the URL, so it never reaches the output.
    return { delivered: false, reason: "request failed" };
  }
}

/**
 * One notification to the owner: the Slack webhook when configured and answering, otherwise a comment
 * on the `Factory inbox` GitHub issue. Never throws and never makes a caller fail: the line is always
 * appended to STATE/notify.log, and only delivery can fail.
 */
export async function notify(ctx: Ctx, level: Level, title: string, body?: string): Promise<NotifyResult> {
  const truncated = (body ?? "").slice(0, MAX_BODY);
  const url = await webhookUrl(ctx);
  let result: NotifyResult =
    url === undefined
      ? { delivered: false, reason: "no webhook configured" }
      : await deliverSlack(ctx, url, truncated === "" ? `[${level}] ${title}` : `[${level}] ${title}\n${truncated}`);
  if (!result.delivered) {
    const slackReason = result.reason;
    result = await deliverGithub(ctx, truncated === "" ? `**[${level}] ${title}**` : `**[${level}] ${title}**\n\n${truncated}`);
    if (!result.delivered) result = { delivered: false, reason: `${slackReason}; ${result.reason}` };
  }
  const log = join(ctx.paths.state, "notify.log");
  await mkdir(dirname(log), { recursive: true });
  const entry = { ts: new Date(ctx.now()).toISOString(), level, title, body: truncated, delivered: result.delivered, via: result.via };
  await appendFile(log, `${JSON.stringify(entry)}\n`);
  return result;
}

const USAGE = "usage: factory notify <info|warn|alert> <title> [--body <text> | --body-file <path>]";

export const notifyCommand: Command = async (args, ctx): Promise<Outcome> => {
  const { positionals, values } = parseCommandArgs(
    args,
    USAGE,
    { body: { type: "string" }, "body-file": { type: "string" } },
    { min: 2, max: 2 },
  );
  const level = positionals[0] ?? "";
  const title = positionals[1] ?? "";
  if (!LEVELS.includes(level as Level)) throw new UsageError(USAGE);
  if (values.body !== undefined && values["body-file"] !== undefined) throw new UsageError(USAGE);
  let body: string | undefined = typeof values.body === "string" ? values.body : undefined;
  if (typeof values["body-file"] === "string") {
    const file = resolveDir(ctx, values["body-file"]);
    try {
      body = await readFile(file, "utf8");
    } catch (err) {
      throw new Fail(1, `notify: cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const result = await notify(ctx, level as Level, title, body);
  const reason = result.reason ?? "not delivered";
  if (!result.delivered) console.error(`notify: not delivered (${reason})`);
  const line = result.delivered
    ? `NOTIFY: delivered ${level} ${title} via ${result.via}`
    : `NOTIFY: logged ${level} ${title} (${reason})`;
  return { code: 0, lines: [line], json: { delivered: result.delivered, via: result.via, level, title, reason: result.reason } };
};
