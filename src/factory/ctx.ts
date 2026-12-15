import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { type Exec, type ExecOptions, exec } from "./exec.ts";

export interface Paths {
  home: string;
  /** ~/.omp/agent */
  agent: string;
  /** ~/.local/state/factory */
  state: string;
  /** ~/.config/factory */
  conf: string;
  /** `factory/` in the checkout this CLI runs from: scorers, benchmarks, schemas. */
  spec: string;
}

/** Everything a subcommand touches outside its arguments; tests replace any of it. */
export interface Ctx {
  exec: Exec;
  env: Record<string, string | undefined>;
  paths: Paths;
  /** Current time in epoch milliseconds. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Progress for a human watching a long wait. Goes to stderr; never parsed. */
  progress: (line: string) => void;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Working directory used when `--repo` is omitted. */
  cwd: string;
}

/**
 * What a subcommand produced. The CLI prints `lines` (text mode) or `json` (`--json`) and exits
 * with `code`. In text mode the last line carries the subcommand's prefix (`LINT:`, `LAND:` …).
 */
export interface Outcome {
  code: number;
  lines: string[];
  json: unknown;
}

export type Command = (args: string[], ctx: Ctx) => Promise<Outcome>;

/** A handled failure: `message` is the final text line, `code` the exit status. */
export class Fail extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** Bad arguments: exit 2 with the usage line. */
export class UsageError extends Fail {
  constructor(message: string) {
    super(2, message);
  }
}

export function pathsFor(home: string, spec = join(import.meta.dir, "..", "..", "factory")): Paths {
  return {
    home,
    agent: join(home, ".omp", "agent"),
    state: join(home, ".local", "state", "factory"),
    conf: join(home, ".config", "factory"),
    spec,
  };
}

export function defaultCtx(): Ctx {
  return {
    exec,
    env: process.env,
    paths: pathsFor(homedir()),
    now: () => Date.now(),
    sleep: (ms) => Bun.sleep(ms),
    progress: (line) => console.error(line),
    fetch: (url, init) => fetch(url, init),
    cwd: process.cwd(),
  };
}

export type OptionSpec = Record<string, { type: "string" | "boolean"; short?: string }>;

export interface ParsedArgs {
  positionals: string[];
  values: Record<string, string | boolean | undefined>;
}

/** Strict argument parsing; anything unexpected throws UsageError(usage). */
export function parseCommandArgs(
  args: string[],
  usage: string,
  options: OptionSpec,
  positionals: { min: number; max: number },
): ParsedArgs {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(`${err instanceof Error ? err.message : String(err)}\n${usage}`);
  }
  if (parsed.positionals.length < positionals.min || parsed.positionals.length > positionals.max) {
    throw new UsageError(usage);
  }
  return { positionals: parsed.positionals, values: parsed.values as ParsedArgs["values"] };
}

/** Parse a non-negative integer flag value, or throw UsageError(usage). */
export function intFlag(value: string | boolean | undefined, fallback: number, usage: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new UsageError(usage);
  return Number(value);
}

export function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/** Resolve a user-supplied directory against ctx.cwd with `~` expansion. */
export function resolveDir(ctx: Ctx, dir: string): string {
  const expanded = expandHome(dir, ctx.paths.home);
  return isAbsolute(expanded) ? expanded : resolve(ctx.cwd, expanded);
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/** Run a command and return stdout; non-zero exit throws Fail(1, "<cmd …>: <first stderr line>"). */
export async function run(ctx: Ctx, cmd: string, args: string[], opts?: ExecOptions): Promise<string> {
  const r = await ctx.exec(cmd, args, opts);
  if (r.code !== 0) {
    throw new Fail(1, `${[cmd, ...args].join(" ")}: ${firstLine(r.stderr) || firstLine(r.stdout) || `exit ${r.code}`}`);
  }
  return r.stdout;
}

/** Run a command whose stdout is JSON. */
export async function runJson<T>(ctx: Ctx, cmd: string, args: string[], opts?: ExecOptions): Promise<T> {
  const out = await run(ctx, cmd, args, opts);
  try {
    return JSON.parse(out) as T;
  } catch {
    throw new Fail(1, `${[cmd, ...args].join(" ")}: output is not JSON`);
  }
}

/** Top-level directory of the git checkout containing `dir`. */
export async function gitRoot(ctx: Ctx, dir: string): Promise<string> {
  const r = await ctx.exec("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
  if (r.code !== 0) throw new Fail(1, `${dir}: not a git repository`);
  return r.stdout.trim();
}

export interface GhRepo {
  /** Checkout top-level directory; every `gh` call for this repo runs with this cwd. */
  root: string;
  nameWithOwner: string;
  /** Default branch name. */
  base: string;
  isPrivate: boolean;
}

/** Resolve `dir` (or ctx.cwd) to its checkout and GitHub repository. */
export async function ghRepo(ctx: Ctx, dir?: string): Promise<GhRepo> {
  const root = await gitRoot(ctx, dir === undefined ? ctx.cwd : resolveDir(ctx, dir));
  const view = await runJson<{ nameWithOwner: string; defaultBranchRef: { name: string } | null; isPrivate: boolean }>(
    ctx,
    "gh",
    ["repo", "view", "--json", "nameWithOwner,defaultBranchRef,isPrivate"],
    { cwd: root },
  );
  return { root, nameWithOwner: view.nameWithOwner, base: view.defaultBranchRef?.name || "main", isPrivate: view.isPrivate };
}

export function reposFile(ctx: Ctx): string {
  return join(ctx.paths.conf, "repos.yml");
}

/** Directories listed in CONF/repos.yml (`repos: [{path}]`), `~` expanded, in file order. */
export async function registeredRepos(ctx: Ctx): Promise<string[]> {
  const file = reposFile(ctx);
  if (!existsSync(file)) return [];
  const doc = parseYaml(await Bun.file(file).text()) as { repos?: Array<{ path?: unknown }> } | null;
  return (doc?.repos ?? [])
    .map((r) => (typeof r?.path === "string" ? expandHome(r.path, ctx.paths.home) : ""))
    .filter((p) => p !== "");
}

/** `--repo <dir>` when given, otherwise every registered repository. */
export async function targetRepos(ctx: Ctx, repoFlag: string | boolean | undefined): Promise<string[]> {
  if (typeof repoFlag === "string") return [resolveDir(ctx, repoFlag)];
  return registeredRepos(ctx);
}

/** Compact age: `45s`, `12m`, `5h`, `3d`. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/**
 * Call `probe` every `intervalMs` until it returns a value other than undefined or `timeoutMs`
 * elapses (then undefined). The first probe runs immediately.
 */
export async function poll<T>(
  ctx: Ctx,
  intervalMs: number,
  timeoutMs: number,
  probe: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const deadline = ctx.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (ctx.now() + intervalMs > deadline) return undefined;
    await ctx.sleep(intervalMs);
  }
}
