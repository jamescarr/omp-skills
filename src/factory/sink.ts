import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { type Ctx, Fail, type GhRepo, UsageError } from "./ctx.ts";

/** Every label the queue uses; `factory adopt --apply` creates them and adapters create a missing one on first use. */
export const LABELS: ReadonlyArray<{ name: string; color: string; description: string }> = [
  { name: "factory", color: "5319e7", description: "Work the factory may dispatch" },
  { name: "factory:epic", color: "3e1f99", description: "A goal; its sub-issues are the work" },
  { name: "factory:claimed", color: "fbca04", description: "A worker owns this item" },
  { name: "factory:blocked", color: "b60205", description: "A worker stopped; the reason is in the comments" },
  { name: "factory:needs-owner", color: "d93f0b", description: "Waiting on the owner's decision" },
  { name: "factory:review", color: "0e8a16", description: "A PR is open and waits for review" },
  { name: "factory:triaged", color: "c5def5", description: "Findings posted; no code change asked" },
  { name: "risk:high", color: "b60205", description: "The owner merges this one" },
];

export const ITEM = "factory";
export const EPIC = "factory:epic";
export const CLAIMED = "factory:claimed";
export const BLOCKED = "factory:blocked";
export const NEEDS_OWNER = "factory:needs-owner";
export const REVIEW = "factory:review";
export const TRIAGED = "factory:triaged";
export const RISK_HIGH = "risk:high";

/** The first line every factory comment starts with; `isFactoryComment` recognizes the owner's own account posting it. */
const FACTORY_PREFIX = "factory: ";
export const NEEDS_OWNER_LINE = "factory: needs the owner";

export type SinkKind = "github" | "linear";
export type Work = "implement" | "findings";
export type Land = "auto" | "low-risk" | "draft";
export type SinkSource = "builtin" | "committed" | "adhoc";

/** One sink as `.factory/sinks.yml` (or a tracker URL) defines it, defaults applied. */
export interface SinkDef {
  name: string;
  source: SinkSource;
  kind: SinkKind;
  /** github: `owner/name` of the repository whose issues the sink reads. */
  repo?: string;
  labels: string[];
  milestone?: number;
  query?: string;
  team?: string;
  project?: string;
  /** linear: dispatchable workflow-state types. Empty for github. */
  states: string[];
  filter?: Record<string, unknown>;
  work: Work;
  land: Land;
  /** github: author associations whose issues and comments count. */
  trust: string[];
  trustLabel?: string;
  slots: number;
  maxItems: number;
  roles: string[];
  filedPerDay: number;
}

export type ItemState =
  | "done"
  | "epic"
  | "answered"
  | "needs-owner"
  | "blocked"
  | "feedback"
  | "review"
  | "triaged"
  | "claimed"
  | "untrusted"
  | "assigned"
  | "waiting"
  | "ready";

/** `work` starts an item, `revise` answers feedback on its open PR, null means not dispatchable. */
export type Dispatch = "work" | "revise" | null;

export type PrKind = "open" | "feedback" | "merged" | "closed";

/** What an adapter reads from a tracker for one item. */
export interface RawItem {
  ref: string;
  key: string;
  url: string;
  title: string;
  body: string;
  author: string;
  trusted: boolean;
  labels: string[];
  /** Linear priority: 1 urgent … 4 low, 0 none. GitHub items are always 0. */
  priority: number;
  closed: boolean;
  assignedToOther: boolean;
  openBlockers: number;
  parent: string | null;
  children: { total: number; done: number } | null;
  createdAt: string;
  updatedAt: string;
}

export interface Item extends RawItem {
  sink: string;
  kind: SinkKind;
  state: ItemState;
  dispatch: Dispatch;
  riskHigh: boolean;
  /** The PR the item waits on (review and feedback items), or null. */
  pr: number | null;
  prState: PrKind | null;
  claimedBy: string | null;
}

export interface SinkComment {
  id: string;
  author: string;
  trusted: boolean;
  body: string;
  createdAt: string;
}

export interface NewItem {
  title: string;
  body: string;
  epic: boolean;
  parent?: string;
  after: string[];
  riskHigh: boolean;
}

/** Everything the deterministic commands need from a tracker; one implementation per sink kind. */
export interface SinkAdapter {
  list(): Promise<{ items: RawItem[]; notes: string[] }>;
  get(ref: string): Promise<RawItem>;
  /** Oldest first. */
  comments(ref: string): Promise<SinkComment[]>;
  comment(ref: string, body: string): Promise<void>;
  setLabels(ref: string, add: string[], remove: string[]): Promise<void>;
  /** Move the item into work; returns what `restore` needs to put it back (Linear: the previous state id). */
  start(ref: string): Promise<string | undefined>;
  restore(ref: string, prev: string | undefined): Promise<void>;
  close(ref: string): Promise<void>;
  linkPr(ref: string, url: string, title: string): Promise<void>;
  create(input: NewItem): Promise<{ ref: string; url: string }>;
  /** Canonical ref, or a UsageError. */
  parseRef(text: string): string;
  keyOf(ref: string): string;
  /** First line of a PR body that closes the item when the PR lands. */
  closes(ref: string): string;
}

/** A tracker write the tracker did or may have applied; `definite` is true only for an outright refusal. */
export class SinkWriteError extends Fail {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(1, message);
  }

  /** 4xx (or a GraphQL error): nothing was applied. Anything else may have been. */
  get definite(): boolean {
    return this.status >= 400 && this.status < 500;
  }
}

// --- sink definitions -------------------------------------------------------------------------------------------

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_TRUST = ["OWNER", "MEMBER", "COLLABORATOR"];
const TRUST_VALUES = [
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
];
const LINEAR_STATES = ["triage", "backlog", "unstarted"];
const SINK_KEYS: Record<string, true> = {
  kind: true,
  repo: true,
  labels: true,
  milestone: true,
  query: true,
  team: true,
  project: true,
  states: true,
  filter: true,
  work: true,
  land: true,
  trust: true,
  trust_label: true,
  slots: true,
  max_items: true,
  roles: true,
  filed_per_day: true,
};
const GITHUB_ONLY = ["repo", "milestone", "query", "trust"];
const LINEAR_ONLY = ["team", "project", "states", "filter"];

/** The one object guard for the sink modules; fields stay `unknown` until a caller checks them. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function baseDef(name: string, source: SinkSource, kind: SinkKind): SinkDef {
  return {
    name,
    source,
    kind,
    labels: [],
    states: kind === "linear" ? ["backlog", "unstarted"] : [],
    work: "implement",
    land: "auto",
    trust: kind === "github" ? [...DEFAULT_TRUST] : [],
    slots: 5,
    maxItems: 0,
    roles: ["inspector"],
    filedPerDay: 10,
  };
}

function readSink(name: string, raw: unknown, defaults: { repo: string }, errors: string[]): SinkDef | undefined {
  const own: string[] = [];
  const at = (key: string, problem: string): void => {
    own.push(`sinks.${name}.${key}: ${problem}`);
  };
  if (!NAME_RE.test(name)) own.push(`sinks.${name}: the name must match ${NAME_RE.source}`);
  if (!isRecord(raw)) {
    errors.push(...own, `sinks.${name}: expected a mapping`);
    return undefined;
  }
  for (const key of Object.keys(raw)) if (SINK_KEYS[key] !== true) at(key, "unknown key");
  const kind = raw.kind;
  if (kind !== "github" && kind !== "linear") {
    errors.push(...own, `sinks.${name}.kind: required, github or linear`);
    return undefined;
  }
  for (const key of GITHUB_ONLY) if (raw[key] !== undefined && kind !== "github") at(key, "only for github sinks");
  for (const key of LINEAR_ONLY) if (raw[key] !== undefined && kind !== "linear") at(key, "only for linear sinks");

  const def = baseDef(name, "committed", kind);
  const strings = (key: string): string[] | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
      at(key, "expected a list of non-empty strings");
      return undefined;
    }
    return value.map((entry) => String(entry).trim());
  };
  const text = (key: string): string | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim() === "") {
      at(key, "expected a non-empty string");
      return undefined;
    }
    return value.trim();
  };
  const integer = (key: string, min: number, max: number): number | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      at(key, max === Number.MAX_SAFE_INTEGER ? `expected an integer of ${min} or more` : `expected an integer from ${min} to ${max}`);
      return undefined;
    }
    return value;
  };

  const labels = strings("labels");
  if (labels !== undefined) {
    if (labels.some((label) => label.includes(","))) at("labels", "a label name cannot contain a comma");
    else def.labels = [...new Set(labels)];
  }
  if (kind === "github") {
    const repo = text("repo");
    if (repo !== undefined && !REPO_RE.test(repo)) at("repo", "expected owner/name");
    def.repo = repo !== undefined && REPO_RE.test(repo) ? repo : defaults.repo;
    const milestone = integer("milestone", 1, Number.MAX_SAFE_INTEGER);
    if (milestone !== undefined) def.milestone = milestone;
    const query = text("query");
    if (query !== undefined) {
      if (query.includes("\n")) at("query", "must be one line");
      else def.query = query;
    }
    const trust = strings("trust");
    if (trust !== undefined) {
      const bad = trust.filter((entry) => !TRUST_VALUES.includes(entry));
      if (bad.length > 0) at("trust", `unknown author association ${bad.join(", ")}`);
      else def.trust = [...new Set(trust)];
    }
  } else {
    const team = text("team");
    if (team !== undefined) def.team = team.toUpperCase();
    const project = text("project");
    if (project !== undefined) def.project = project;
    if (team === undefined && project === undefined) at("team", "a linear sink needs team or project");
    const states = strings("states");
    if (states !== undefined) {
      const bad = states.filter((entry) => !LINEAR_STATES.includes(entry));
      if (bad.length > 0 || states.length === 0) at("states", `expected a non-empty subset of ${LINEAR_STATES.join(", ")}`);
      else def.states = [...new Set(states)];
    }
    const filter = raw.filter;
    if (filter !== undefined) {
      if (isRecord(filter)) def.filter = filter;
      else at("filter", "expected a mapping (a Linear IssueFilter)");
    }
  }

  const work = raw.work;
  if (work !== undefined) {
    if (work === "implement" || work === "findings") def.work = work;
    else at("work", "expected implement or findings");
  }
  const land = raw.land;
  if (land !== undefined) {
    if (land === "auto" || land === "low-risk" || land === "draft") def.land = land;
    else at("land", "expected auto, low-risk or draft");
  }
  const trustLabel = text("trust_label");
  if (trustLabel !== undefined) def.trustLabel = trustLabel;
  def.slots = integer("slots", 1, 5) ?? def.slots;
  def.maxItems = integer("max_items", 0, Number.MAX_SAFE_INTEGER) ?? def.maxItems;
  def.filedPerDay = integer("filed_per_day", 0, Number.MAX_SAFE_INTEGER) ?? def.filedPerDay;
  const roles = strings("roles");
  if (roles !== undefined) {
    const bad = roles.filter((role) => role !== "inspector");
    if (bad.length > 0) at("roles", `unknown role ${bad.join(", ")} (only inspector exists)`);
    else def.roles = [...new Set(roles)];
  }

  if (own.length > 0) {
    errors.push(...own);
    return undefined;
  }
  return def;
}

/**
 * `.factory/sinks.yml` text → sinks by name. Every problem is a string `sinks.<name>.<key>: <problem>`; a sink with
 * a problem is left out of `sinks`, so one broken entry never hides the others. A file that is not a mapping, or a
 * stray top-level key, is a problem of its own.
 */
export function parseSinksYaml(
  text: string,
  defaults: { repo: string },
): { sinks: Map<string, SinkDef>; errors: string[] } {
  const sinks = new Map<string, SinkDef>();
  const errors: string[] = [];
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    return { sinks, errors: [`yaml: ${firstLine(err instanceof Error ? err.message : String(err))}`] };
  }
  if (doc === null || doc === undefined) return { sinks, errors };
  if (!isRecord(doc)) return { sinks, errors: ["sinks: the file must be a mapping with one top-level key, sinks"] };
  for (const key of Object.keys(doc)) if (key !== "sinks") errors.push(`${key}: unknown top-level key (only sinks is allowed)`);
  const raw = doc.sinks;
  if (raw === undefined) {
    errors.push("sinks: missing; the file needs a top-level sinks mapping");
    return { sinks, errors };
  }
  if (!isRecord(raw)) {
    errors.push("sinks: expected a mapping of sink names");
    return { sinks, errors };
  }
  for (const [name, value] of Object.entries(raw)) {
    const def = readSink(name, value, defaults, errors);
    if (def !== undefined) sinks.set(name, def);
  }
  return { sinks, errors };
}

/** Split a search string on whitespace, keeping a double-quoted run (`label:"good first issue"`) in one token. */
function searchTokens(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && /\s/.test(ch)) {
      if (current !== "") tokens.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

const DROPPED_TOKENS: Record<string, true> = { "is:issue": true, "is:open": true, "state:open": true };

/** The fields that define an ad-hoc sink, in a fixed order, so equal definitions hash equally. */
function adhocName(def: SinkDef): string {
  const normalized = JSON.stringify({
    kind: def.kind,
    repo: def.repo,
    labels: [...def.labels].sort(),
    milestone: def.milestone,
    query: def.query,
    team: def.team,
    project: def.project,
  });
  return `adhoc-${createHash("sha256").update(normalized).digest("hex").slice(0, 8)}`;
}

/** A tracker URL as a sink, named by a hash of what it selects. `labels` are added to the URL's own. */
export function parseSinkUrl(url: string, labels: string[] = []): SinkDef {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UsageError(`not a tracker URL: ${url}`);
  }
  const parts = parsed.pathname
    .split("/")
    .filter((part) => part !== "")
    .map((part) => decodeURIComponent(part));
  let def: SinkDef;
  if (parsed.hostname === "github.com") {
    const [owner, name, section, arg] = parts;
    if (owner === undefined || name === undefined) throw new UsageError(`not a GitHub repository URL: ${url}`);
    def = baseDef("", "adhoc", "github");
    def.repo = `${owner}/${name}`;
    def.labels = [...labels];
    if (parts.length === 2 || (parts.length === 3 && section === "issues")) {
      const q = parsed.searchParams.get("q");
      if (q !== null) {
        const tokens = searchTokens(q);
        if (tokens.some((token) => token === "is:pr" || token === "type:pr")) {
          throw new UsageError(`${url} searches pull requests; a sink reads issues`);
        }
        const kept = tokens.filter((token) => DROPPED_TOKENS[token] !== true && !token.startsWith("repo:"));
        if (kept.length > 0) def.query = kept.join(" ");
      }
    } else if (parts.length === 4 && section === "labels" && arg !== undefined) {
      def.labels = [...new Set([...labels, arg])];
    } else if (parts.length === 4 && section === "milestone" && arg !== undefined && /^\d+$/.test(arg)) {
      def.milestone = Number(arg);
    } else {
      throw new UsageError(
        `unsupported GitHub URL: ${url} (use .../<owner>/<repo>, .../issues?q=..., .../labels/<label> or .../milestone/<n>)`,
      );
    }
  } else if (parsed.hostname === "linear.app") {
    const [, section, arg] = parts;
    def = baseDef("", "adhoc", "linear");
    def.labels = [...labels];
    if (section === "project" && arg !== undefined) def.project = arg;
    else if (section === "team" && arg !== undefined) def.team = arg.toUpperCase();
    else throw new UsageError(`unsupported Linear URL: ${url} (use .../<workspace>/project/<slug> or .../<workspace>/team/<KEY>)`);
  } else {
    throw new UsageError(`not a GitHub or Linear URL: ${url}`);
  }
  def.name = adhocName(def);
  return def;
}

/** github: a label or milestone places new items; linear: a label or a project does. */
export function canAdd(def: SinkDef): boolean {
  if (def.kind === "github") return def.labels.length > 0 || def.milestone !== undefined;
  return def.labels.length > 0 || def.project !== undefined;
}

/** What a sink selects, in the words of `resolve`'s last line. */
export function scopeOf(def: SinkDef): string {
  const parts: string[] = [];
  if (def.kind === "github") {
    parts.push(def.repo ?? "");
    if (def.labels.length > 0) parts.push(`labels=${def.labels.join(",")}`);
    if (def.milestone !== undefined) parts.push(`milestone=${def.milestone}`);
    if (def.query !== undefined) parts.push(`query="${def.query}"`);
  } else {
    if (def.team !== undefined) parts.push(`team=${def.team}`);
    if (def.project !== undefined) parts.push(`project=${def.project}`);
    if (def.labels.length > 0) parts.push(`labels=${def.labels.join(",")}`);
  }
  return parts.join(" ");
}

function adhocFile(ctx: Ctx): string {
  return join(ctx.paths.state, "adhoc-sinks.json");
}

function readAdhoc(ctx: Ctx): Record<string, Record<string, SinkDef>> {
  const file = adhocFile(ctx);
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(parsed) ? (parsed as Record<string, Record<string, SinkDef>>) : {};
  } catch {
    return {};
  }
}

function rememberAdhoc(ctx: Ctx, scope: string, def: SinkDef): void {
  const all = readAdhoc(ctx);
  const mine = all[scope] ?? {};
  if (JSON.stringify(mine[def.name]) === JSON.stringify(def)) return;
  mkdirSync(ctx.paths.state, { recursive: true });
  writeFileSync(adhocFile(ctx), `${JSON.stringify({ ...all, [scope]: { ...mine, [def.name]: def } }, null, 2)}\n`);
}

/** The committed sinks of a factory repository: read from `origin/<base>`, never from the working tree. */
export async function committedSinks(
  ctx: Ctx,
  repo: Pick<GhRepo, "root" | "base" | "nameWithOwner">,
): Promise<{ sinks: Map<string, SinkDef>; errors: string[]; found: boolean }> {
  const shown = await ctx.exec("git", ["-C", repo.root, "show", `origin/${repo.base}:.factory/sinks.yml`]);
  if (shown.code !== 0) return { sinks: new Map(), errors: [], found: false };
  return { ...parseSinksYaml(shown.stdout, { repo: repo.nameWithOwner }), found: true };
}

function builtinSink(repo: GhRepo): SinkDef {
  const def = baseDef(ITEM, "builtin", "github");
  def.repo = repo.nameWithOwner;
  def.labels = [ITEM];
  def.trustLabel = ITEM;
  return def;
}

/**
 * A sink by name or tracker URL. Order: a name in `origin/<base>:.factory/sinks.yml`, the built-in `factory` sink,
 * a name registered by an earlier URL, then a URL (parsed, named, remembered). `labels` only apply to a URL.
 */
export async function loadSink(ctx: Ctx, repo: GhRepo, spec: string, labels: string[] = []): Promise<SinkDef> {
  if (/^https?:\/\//i.test(spec)) {
    const def = parseSinkUrl(spec, labels);
    rememberAdhoc(ctx, repo.nameWithOwner, def);
    return def;
  }
  if (labels.length > 0) throw new UsageError("--labels only applies to a tracker URL");
  if (!NAME_RE.test(spec)) throw new UsageError(`not a sink name or tracker URL: ${spec}`);
  const committed = await committedSinks(ctx, repo);
  const hit = committed.sinks.get(spec);
  if (hit !== undefined) return hit;
  const problem = committed.errors.find(
    (error) => error.startsWith(`sinks.${spec}.`) || error.startsWith(`sinks.${spec}:`) || !error.startsWith("sinks."),
  );
  if (problem !== undefined) throw new Fail(4, `SINK: error ${problem}`);
  if (spec === ITEM) return builtinSink(repo);
  const adhoc = readAdhoc(ctx)[repo.nameWithOwner]?.[spec];
  if (adhoc !== undefined) return { ...adhoc, source: "adhoc" };
  throw new Fail(3, `SINK: none ${spec} (not in origin/${repo.base}:.factory/sinks.yml)`);
}

// --- item state -------------------------------------------------------------------------------------------------

export function isFactoryComment(body: string): boolean {
  return body.startsWith(FACTORY_PREFIX);
}

/** The owner replied after the factory's last question: a trusted comment that is not the factory's own. */
export function answered(comments: SinkComment[]): boolean {
  let asked = -1;
  comments.forEach((comment, i) => {
    if (comment.body.startsWith(NEEDS_OWNER_LINE)) asked = i;
  });
  if (asked < 0) return false;
  return comments.slice(asked + 1).some((comment) => comment.trusted && !isFactoryComment(comment.body));
}

const MAX_REVISE_ROUNDS = 3;

export interface StateFacts {
  closed: boolean;
  labels: string[];
  trusted: boolean;
  assignedToOther: boolean;
  openBlockers: number;
  answered: boolean;
  pr: PrKind | null;
  reviseRounds: number;
}

/** First match wins; the table is C3 of the sinks design. */
export function deriveState(facts: StateFacts): { state: ItemState; dispatch: Dispatch } {
  const has = (label: string): boolean => facts.labels.includes(label);
  if (facts.closed) return { state: "done", dispatch: null };
  if (has(EPIC)) return { state: "epic", dispatch: null };
  if (has(NEEDS_OWNER)) {
    return facts.answered ? { state: "answered", dispatch: "work" } : { state: "needs-owner", dispatch: null };
  }
  if (has(BLOCKED)) return { state: "blocked", dispatch: null };
  if (has(REVIEW)) {
    return facts.pr === "feedback" && facts.reviseRounds < MAX_REVISE_ROUNDS
      ? { state: "feedback", dispatch: "revise" }
      : { state: "review", dispatch: null };
  }
  if (has(TRIAGED)) return { state: "triaged", dispatch: null };
  if (has(CLAIMED)) return { state: "claimed", dispatch: null };
  if (!facts.trusted) return { state: "untrusted", dispatch: null };
  if (facts.assignedToOther) return { state: "assigned", dispatch: null };
  if (facts.openBlockers > 0) return { state: "waiting", dispatch: null };
  return { state: "ready", dispatch: "work" };
}

// --- identity (C2) ----------------------------------------------------------------------------------------------

/** `<repo dir>-i-<key>`: the claim's `by`, the heartbeat key and the status row of a sink worker. */
export function workerId(repoRoot: string, key: string): string {
  return `${basename(repoRoot)}-i-${key}`;
}

export function worktreeFor(repoRoot: string, key: string): string {
  return resolve(repoRoot, "..", `${basename(repoRoot)}.plan-loop`, `i-${key}`);
}

export function branchFor(key: string): string {
  return `item/${key}`;
}

/** The check lock `/plan-loop` workers share, so a sink loop and a plan loop never run heavy checks together. */
export function lockPathFor(ctx: Ctx, repoRoot: string): string {
  return join(ctx.env.TMPDIR || "/tmp", `plan-loop-${basename(repoRoot)}.lock`);
}

// --- locks ------------------------------------------------------------------------------------------------------

const LOCK_WAIT_MS = 60_000;

/**
 * Run `fn` holding an exclusive lock file in STATE (`<name>.lock`). Claims read, check and write a
 * label under it, so two dispatchers on this machine can never both claim one item.
 */
export async function withLock<T>(ctx: Ctx, name: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(ctx.paths.state, { recursive: true });
  const file = join(ctx.paths.state, `${name}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      closeSync(fd);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      breakIfHolderDead(file);
      if (Date.now() > deadline) throw new Fail(1, `${file}: held for over ${LOCK_WAIT_MS / 1000}s`);
      await Bun.sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(file, { force: true });
  }
}

/** One attempt at the lock (a dead holder's is taken over): a release function, or undefined when a live process holds it. */
export function tryLock(ctx: Ctx, name: string): (() => void) | undefined {
  mkdirSync(ctx.paths.state, { recursive: true });
  const file = join(ctx.paths.state, `${name}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      breakIfHolderDead(file);
    }
  }
  return undefined;
}

function lockHolder(file: string): number | undefined {
  try {
    const pid = Number(readFileSync(file, "utf8").split(/\s/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A lock is stale only when its holder process is gone, however long it has been held: a claim may
 * spend minutes in tracker calls. The holder is read again right before removal, so a waiter never
 * deletes a lock another waiter has just taken.
 */
function breakIfHolderDead(file: string): void {
  const pid = lockHolder(file);
  if (pid === undefined) return;
  try {
    process.kill(pid, 0);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") return;
  }
  if (lockHolder(file) === pid) rmSync(file, { force: true });
}

// --- state files (C6) -------------------------------------------------------------------------------------------

export interface Claim {
  by: string;
  at: string;
  sink?: string;
  root?: string;
  mode?: "work" | "revise";
  prev?: string;
}

function claimsFile(ctx: Ctx): string {
  return join(ctx.paths.state, "claims.json");
}

/** Local record of claims made from this machine: `ref → {by, at, …}`. `factory doctor` and `recover` read it. */
export function readClaims(ctx: Ctx): Record<string, Claim> {
  const file = claimsFile(ctx);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, Claim>;
  } catch {
    return {};
  }
}

export function writeClaims(ctx: Ctx, claims: Record<string, Claim>): void {
  mkdirSync(ctx.paths.state, { recursive: true });
  writeFileSync(claimsFile(ctx), `${JSON.stringify(claims, null, 2)}\n`);
}

/** Whether a claim record belongs to this sink of this checkout. Records from the old item queue carry neither field. */
export function claimBelongs(claim: Claim, ref: string, def: Pick<SinkDef, "name">, repo: Pick<GhRepo, "root" | "nameWithOwner">): boolean {
  if (claim.sink !== undefined) return claim.sink === def.name && claim.root === repo.root;
  return def.name === ITEM && ref.startsWith(`${repo.nameWithOwner}#`);
}

export type SinkOutcome = "merged" | "review" | "done" | "findings" | "needs-owner" | "split" | "blocked" | "paused";
export const SINK_OUTCOMES: readonly SinkOutcome[] = [
  "merged",
  "review",
  "done",
  "findings",
  "needs-owner",
  "split",
  "blocked",
  "paused",
];
export type MainState = "green" | "pending" | "red" | "no-fuel";

export interface FollowUp {
  title: string;
  body: string;
  /** 1-based positions of earlier follow-ups in the same list. */
  after: number[];
}

/** What a worker recorded with `factory sink report`; `steps` remembers which settle writes already happened. */
export interface SinkResult {
  ref: string;
  sink: string;
  by: string;
  at: string;
  mode: "work" | "revise";
  outcome: SinkOutcome;
  summary: string;
  pr: number | null;
  prUrl: string | null;
  sha: string | null;
  main: MainState | null;
  mainRun: string | null;
  question: string | null;
  options: string[];
  followUps: FollowUp[];
  steps: Record<string, unknown>;
}

function resultsDir(ctx: Ctx): string {
  return join(ctx.paths.state, "sink-results");
}

function resultFile(ctx: Ctx, by: string): string {
  return join(resultsDir(ctx), `${by}.json`);
}

export function readResult(ctx: Ctx, by: string): SinkResult | undefined {
  try {
    return JSON.parse(readFileSync(resultFile(ctx, by), "utf8")) as SinkResult;
  } catch {
    return undefined;
  }
}

export function writeResult(ctx: Ctx, result: SinkResult): void {
  mkdirSync(resultsDir(ctx), { recursive: true });
  writeFileSync(resultFile(ctx, result.by), `${JSON.stringify(result, null, 2)}\n`);
}

export function deleteResult(ctx: Ctx, by: string): void {
  rmSync(resultFile(ctx, by), { force: true });
}

/** Every recorded result, oldest file first, so `recover` settles in the order workers finished. */
export function allResults(ctx: Ctx): SinkResult[] {
  let names: string[];
  try {
    names = readdirSync(resultsDir(ctx)).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const results: SinkResult[] = [];
  for (const name of names.sort()) {
    try {
      results.push(JSON.parse(readFileSync(join(resultsDir(ctx), name), "utf8")) as SinkResult);
    } catch {
      // an unreadable file is not a result; doctor flags results that stay unsettled
    }
  }
  return results;
}

export interface LedgerRow {
  ts: string;
  repo: string;
  sink: string;
  ref: string;
  event: "settled" | "added" | "released";
  outcome?: string;
  mode?: string;
  pr?: number;
  by?: string;
}

function ledgerFile(ctx: Ctx): string {
  return join(ctx.paths.state, "sink-ledger.jsonl");
}

export function appendLedger(ctx: Ctx, row: Omit<LedgerRow, "ts">): void {
  mkdirSync(ctx.paths.state, { recursive: true });
  appendFileSync(ledgerFile(ctx), `${JSON.stringify({ ts: new Date(ctx.now()).toISOString(), ...row })}\n`);
}

export function readLedger(ctx: Ctx): LedgerRow[] {
  const file = ledgerFile(ctx);
  if (!existsSync(file)) return [];
  const rows: LedgerRow[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      rows.push(JSON.parse(line) as LedgerRow);
    } catch {
      // a torn line is skipped
    }
  }
  return rows;
}

/** Settled revise rounds of one item; three of them stop the factory answering feedback on its own. */
export function reviseRounds(ledger: LedgerRow[], ref: string): number {
  return ledger.filter((row) => row.event === "settled" && row.mode === "revise" && row.ref === ref).length;
}

/** The newest PR the ledger knows for an item. */
export function ledgerPr(ledger: LedgerRow[], ref: string): number | undefined {
  for (let i = ledger.length - 1; i >= 0; i--) {
    const row = ledger[i];
    if (row !== undefined && row.ref === ref && typeof row.pr === "number") return row.pr;
  }
  return undefined;
}

/**
 * Items roles and workers created in this sink today (UTC): the quota's count. An owner-session add has no `by` and
 * is neither refused nor counted, so it cannot use up a role's room.
 */
export function filedToday(ledger: LedgerRow[], repo: string, sink: string, nowMs: number): number {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  return ledger.filter(
    (row) => row.event === "added" && row.by !== undefined && row.repo === repo && row.sink === sink && row.ts.slice(0, 10) === day,
  ).length;
}

// --- listing ----------------------------------------------------------------------------------------------------

export interface ListOptions {
  /** Only the items whose parent is this ref. */
  epic?: string;
  /** The PR behind a `factory:review` item, by branch, when the ledger does not know it. */
  findPr?: (branch: string) => Promise<number | undefined>;
  /** How a PR stands: open, with feedback, merged or closed. */
  prVerdict?: (pr: number) => Promise<PrKind>;
}

const PRIORITY_RANK = [5, 1, 2, 3, 4];

function byOrder(a: Item, b: Item): number {
  const aOn = a.dispatch !== null;
  const bOn = b.dispatch !== null;
  if (aOn !== bOn) return aOn ? -1 : 1;
  if (aOn && bOn) {
    const rank = (PRIORITY_RANK[a.priority] ?? 5) - (PRIORITY_RANK[b.priority] ?? 5);
    if (rank !== 0) return rank;
    const created = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (created !== 0 && !Number.isNaN(created)) return created;
  }
  return a.ref.localeCompare(b.ref, undefined, { numeric: true });
}

/** One tracker item with its state: the extra reads a state needs (comments for `needs-owner`, the PR for `factory:review`). */
export async function describeItem(
  def: SinkDef,
  adapter: SinkAdapter,
  raw: RawItem,
  known: { claims: Record<string, Claim>; ledger: LedgerRow[] },
  opts: ListOptions = {},
): Promise<Item> {
  const isAnswered = raw.labels.includes(NEEDS_OWNER) ? answered(await adapter.comments(raw.ref)) : false;
  let pr: number | null = null;
  let prState: PrKind | null = null;
  if (raw.labels.includes(REVIEW)) {
    pr = ledgerPr(known.ledger, raw.ref) ?? (await opts.findPr?.(branchFor(raw.key))) ?? null;
    if (pr !== null && opts.prVerdict !== undefined) prState = await opts.prVerdict(pr);
  }
  const { state, dispatch } = deriveState({
    closed: raw.closed,
    labels: raw.labels,
    trusted: raw.trusted,
    assignedToOther: raw.assignedToOther,
    openBlockers: raw.openBlockers,
    answered: isAnswered,
    pr: prState,
    reviseRounds: reviseRounds(known.ledger, raw.ref),
  });
  return {
    ...raw,
    sink: def.name,
    kind: def.kind,
    state,
    dispatch,
    riskHigh: raw.labels.includes(RISK_HIGH),
    pr,
    prState,
    claimedBy: known.claims[raw.ref]?.by ?? null,
  };
}

/**
 * Every item of a sink with its state: the adapter's list plus the sink's claimed items the list lacks, then
 * the extra reads a state needs (comments for `needs-owner`, the PR for `factory:review`). Dispatchable items
 * come first: urgent before low, then oldest first.
 */
export async function listItems(
  ctx: Ctx,
  repo: Pick<GhRepo, "root" | "nameWithOwner">,
  def: SinkDef,
  adapter: SinkAdapter,
  opts: ListOptions = {},
): Promise<{ items: Item[]; notes: string[] }> {
  const listed = await adapter.list();
  const notes = [...listed.notes];
  const raws = [...listed.items];
  const claims = readClaims(ctx);
  for (const [ref, claim] of Object.entries(claims)) {
    if (!claimBelongs(claim, ref, def, repo) || raws.some((raw) => raw.ref === ref)) continue;
    try {
      raws.push(await adapter.get(ref));
    } catch (err) {
      notes.push(`unreadable claim ${ref}: ${firstLine(err instanceof Error ? err.message : String(err))}`);
    }
  }
  const epic = opts.epic === undefined ? undefined : adapter.parseRef(opts.epic);
  const known = { claims, ledger: readLedger(ctx) };
  const items: Item[] = [];
  for (const raw of raws) {
    if (epic !== undefined && raw.parent !== epic) continue;
    items.push(await describeItem(def, adapter, raw, known, opts));
  }
  return { items: items.sort(byOrder), notes };
}
