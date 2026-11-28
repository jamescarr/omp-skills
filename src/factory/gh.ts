import { type Ctx, Fail } from "./ctx.ts";

/** One GitHub REST response. `status` 0 means no HTTP answer arrived (gh failed or timed out). */
export interface GhResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** A request field: strings go as `-f` (raw), numbers and booleans as `-F` (typed). Arrays repeat `key[]`. */
export type GhFields = Record<string, string | number | boolean | Array<string | number>>;

function fieldArgs(fields: GhFields): string[] {
  const args: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const values = Array.isArray(value) ? value : [value];
    const name = Array.isArray(value) ? `${key}[]` : key;
    for (const v of values) args.push(typeof v === "string" ? "-f" : "-F", `${name}=${v}`);
  }
  return args;
}

/** Split `gh api --include` output into status, lower-cased headers and body. */
export function parseIncluded(stdout: string): GhResponse {
  const normalized = stdout.replaceAll("\r\n", "\n");
  const split = normalized.indexOf("\n\n");
  const head = split === -1 ? normalized : normalized.slice(0, split);
  const body = split === -1 ? "" : normalized.slice(split + 2);
  const [statusLine = "", ...headerLines] = head.split("\n");
  const status = Number(/^HTTP\/\S+\s+(\d{3})/.exec(statusLine)?.[1] ?? 0);
  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status, headers, body };
}

/** One REST call with the status line kept, so callers can tell 2xx, 4xx, 5xx and "no answer" apart. */
export async function ghRequest(
  ctx: Ctx,
  root: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  fields: GhFields = {},
): Promise<GhResponse> {
  const r = await ctx.exec("gh", ["api", "--include", "-X", method, path, ...fieldArgs(fields)], {
    cwd: root,
    timeoutMs: 60_000,
  });
  const parsed = parseIncluded(r.stdout);
  return parsed.status === 0 ? { status: 0, headers: {}, body: r.stderr } : parsed;
}

/** Every element of a paginated REST list endpoint. Pages of 100; no silent cap. */
export async function ghList<T>(ctx: Ctx, root: string, path: string): Promise<T[]> {
  const sep = path.includes("?") ? "&" : "?";
  const r = await ctx.exec("gh", ["api", "--paginate", "--slurp", `${path}${sep}per_page=100`], {
    cwd: root,
    timeoutMs: 120_000,
  });
  if (r.code !== 0) throw new Fail(1, `gh api ${path}: ${r.stderr.trim().split("\n")[0] || `exit ${r.code}`}`);
  let pages: unknown;
  try {
    pages = JSON.parse(r.stdout);
  } catch {
    throw new Fail(1, `gh api ${path}: output is not JSON`);
  }
  if (!Array.isArray(pages)) throw new Fail(1, `gh api ${path}: expected pages of results`);
  return pages.flatMap((page) => (Array.isArray(page) ? (page as T[]) : []));
}

/**
 * A 403 or 429 that asks the client to slow down: a `retry-after`, an exhausted primary limit
 * (`x-ratelimit-remaining: 0`), or GitHub's "secondary rate limit" message. Any other 403 (no
 * permission) is final and must not be retried.
 */
export function isRateLimited(res: GhResponse): boolean {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  if (res.headers["retry-after"] !== undefined || res.headers["x-ratelimit-remaining"] === "0") return true;
  return /secondary rate limit|rate limit exceeded/i.test(res.body);
}

/**
 * How long to wait before retrying a rate-limited write, per GitHub's guidance: `retry-after` when
 * given; the primary limit's reset time when it is exhausted; otherwise at least a minute, doubling
 * with each further refusal.
 */
export function rateLimitWaitMs(res: GhResponse, attempt: number, nowMs: number): number {
  const retryAfter = Number(res.headers["retry-after"]);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
  const reset = Number(res.headers["x-ratelimit-reset"]);
  if (res.headers["x-ratelimit-remaining"] === "0" && Number.isFinite(reset) && reset * 1000 > nowMs) {
    return reset * 1000 - nowMs + 1000;
  }
  return 60_000 * 2 ** attempt;
}

export interface WriterOptions {
  /** Minimum gap between two writes. GitHub allows about 80 content-creating requests a minute. */
  paceMs: number;
  /** Rate-limited retries per write before giving up. */
  maxRetries: number;
}

/**
 * Serializes content-creating requests: at most one per `paceMs`, and a rate-limited answer waits for
 * `retry-after` (60 s when absent) and retries. Other failures are returned to the caller, which knows
 * whether a retry is safe (a create may have happened even when the answer was a 502 or a timeout).
 */
export class GhWriter {
  private lastWriteAt = Number.NEGATIVE_INFINITY;
  writes = 0;

  constructor(
    private readonly ctx: Ctx,
    private readonly root: string,
    private readonly options: WriterOptions = { paceMs: 1000, maxRetries: 5 },
  ) {}

  async write(method: "POST" | "PATCH" | "DELETE", path: string, fields: GhFields = {}): Promise<GhResponse> {
    for (let attempt = 0; ; attempt++) {
      const wait = this.lastWriteAt + this.options.paceMs - this.ctx.now();
      if (wait > 0) await this.ctx.sleep(wait);
      this.lastWriteAt = this.ctx.now();
      this.writes += 1;
      const res = await ghRequest(this.ctx, this.root, method, path, fields);
      if (!isRateLimited(res)) return res;
      if (attempt >= this.options.maxRetries) {
        throw new Fail(51, `GitHub rate limit: ${method} ${path} refused ${attempt + 1} times; rerun to resume`);
      }
      const waitMs = rateLimitWaitMs(res, attempt, this.ctx.now());
      this.ctx.progress(`github: rate limited on ${method} ${path}; waiting ${Math.round(waitMs / 1000)}s`);
      await this.ctx.sleep(waitMs);
    }
  }
}

export function isOk(res: GhResponse): boolean {
  return res.status >= 200 && res.status < 300;
}

/** Body JSON of a 2xx answer, or a Fail naming the request. */
export function jsonOf<T>(res: GhResponse, what: string): T {
  if (!isOk(res)) throw new Fail(1, `${what}: HTTP ${res.status || "no answer"} ${res.body.trim().slice(0, 200)}`);
  try {
    return JSON.parse(res.body) as T;
  } catch {
    throw new Fail(1, `${what}: response is not JSON`);
  }
}
