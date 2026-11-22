import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Command, type Ctx, type Outcome, Fail, UsageError, parseCommandArgs, resolveDir } from "./ctx.ts";

export type Level = "info" | "warn" | "alert";

const LEVELS: Level[] = ["info", "warn", "alert"];
const MAX_BODY = 3000;

export interface NotifyResult {
  delivered: boolean;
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
 * One alert to the owner's Slack webhook. Never throws and never makes a caller fail: the line is
 * always appended to STATE/notify.log, and only the delivery attempt can fail.
 */
export async function notify(ctx: Ctx, level: Level, title: string, body?: string): Promise<NotifyResult> {
  const truncated = (body ?? "").slice(0, MAX_BODY);
  const text = truncated === "" ? `[${level}] ${title}` : `[${level}] ${title}\n${truncated}`;
  const url = await webhookUrl(ctx);
  let delivered = false;
  let reason: string | undefined;
  if (url === undefined) {
    reason = "no webhook configured";
  } else {
    try {
      const response = await ctx.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      delivered = response.ok;
      if (!delivered) reason = `http ${response.status}`;
    } catch {
      // The thrown message can echo the URL, so it never reaches the output.
      reason = "request failed";
    }
  }
  const log = join(ctx.paths.state, "notify.log");
  await mkdir(dirname(log), { recursive: true });
  const entry = { ts: new Date(ctx.now()).toISOString(), level, title, body: truncated, delivered };
  await appendFile(log, `${JSON.stringify(entry)}\n`);
  return reason === undefined ? { delivered } : { delivered, reason };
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
    ? `NOTIFY: delivered ${level} ${title}`
    : `NOTIFY: logged ${level} ${title} (${reason})`;
  return { code: 0, lines: [line], json: { delivered: result.delivered, level, title, reason: result.reason } };
};
