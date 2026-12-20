/**
 * The Linear sink adapter: `SinkAdapter` over Linear's GraphQL API. Every request goes through
 * `LinearSink.request`, which reads the API key lazily, waits out rate limits and turns each refusal
 * into a `SinkWriteError` (or `Fail(51)` once the retries run out).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Ctx, Fail, type GhRepo, UsageError } from "./ctx.ts";
import {
  EPIC,
  isRecord,
  LABELS,
  type NewItem,
  type RawItem,
  RISK_HIGH,
  type SinkAdapter,
  type SinkComment,
  type SinkDef,
  SinkWriteError,
} from "./sink.ts";

const ENDPOINT = "https://api.linear.app/graphql";
const MAX_RATE_RETRIES = 5;
const LIST_LIMIT = 250;
const DEFAULT_LABEL_COLOR = "5319e7";

/** The fields every issue read returns; appended to each query that reads issues. */
const SINK_ITEM = `fragment SinkItem on Issue { id identifier url title description priority createdAt updatedAt state { id name type } team { id key } creator { id name guest app } assignee { id } parent { identifier } labels(first: 20) { nodes { id name } } inverseRelations(first: 10) { nodes { type issue { identifier state { type } } } } }`;

/** Operation name → complete GraphQL document. Each one is validated against Linear's schema in the plan's checks. */
export const LINEAR_OPERATIONS: Record<string, string> = {
  SinkViewer: "query SinkViewer { viewer { id name } }",
  SinkIssues: `query SinkIssues($filter: IssueFilter, $after: String) { issues(filter: $filter, first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { ...SinkItem } } }\n${SINK_ITEM}`,
  SinkIssue: `query SinkIssue($id: String!) { issue(id: $id) { ...SinkItem children(first: 50) { nodes { identifier state { type } } } } }\n${SINK_ITEM}`,
  SinkComments: "query SinkComments($id: String!) { issue(id: $id) { comments(first: 100) { nodes { id body createdAt user { id name guest app } } } } }",
  SinkTeam:
    "query SinkTeam($key: String!) { teams(filter: { key: { eq: $key } }, first: 1) { nodes { id key states(first: 50) { nodes { id name type position } } } } }",
  SinkProject: "query SinkProject($id: String!) { project(id: $id) { id name slugId teams(first: 1) { nodes { id key } } } }",
  SinkLabel: "query SinkLabel($name: String!) { issueLabels(filter: { name: { eq: $name } }, first: 20) { nodes { id name team { id } } } }",
  SinkLabelCreate:
    "mutation SinkLabelCreate($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id } } }",
  SinkLabelAdd: "mutation SinkLabelAdd($id: String!, $labelId: String!) { issueAddLabel(id: $id, labelId: $labelId) { success } }",
  SinkLabelRemove: "mutation SinkLabelRemove($id: String!, $labelId: String!) { issueRemoveLabel(id: $id, labelId: $labelId) { success } }",
  SinkComment: "mutation SinkComment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }",
  SinkUpdate: "mutation SinkUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }",
  SinkAttach:
    "mutation SinkAttach($issueId: String!, $url: String!, $title: String) { attachmentLinkURL(issueId: $issueId, url: $url, title: $title) { success } }",
  SinkCreate:
    "mutation SinkCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }",
  SinkRelate: "mutation SinkRelate($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { success } }",
};

interface LinearError {
  message?: string;
  extensions?: { code?: string };
}

/** The response envelope; `data` is typed per operation at the call site. */
interface Envelope {
  data?: unknown;
  errors?: LinearError[];
}

interface LinearUser {
  id: string;
  name: string;
  guest: boolean;
  app: boolean;
}

/** A workspace member whose text may be dispatched: not a guest (limited-access) account and not an app. */
function isMember(user: LinearUser | null): user is LinearUser {
  return user !== null && !user.guest && !user.app;
}

interface LinearIssue {
  id: string;
  identifier: string;
  url: string;
  title: string;
  description: string | null;
  priority: number;
  createdAt: string;
  updatedAt: string;
  state: { id: string; name: string; type: string };
  team: { id: string; key: string };
  creator: LinearUser | null;
  assignee: { id: string } | null;
  parent: { identifier: string } | null;
  labels: { nodes: Array<{ id: string; name: string }> };
  inverseRelations: { nodes: Array<{ type: string; issue: { identifier: string; state: { type: string } } }> };
  children?: { nodes: Array<{ identifier: string; state: { type: string } }> };
}

interface IssuesPage {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: LinearIssue[];
}

interface LinearState {
  id: string;
  name: string;
  type: string;
  position: number;
}

interface LinearTeamRef {
  id: string;
  key: string;
}

interface Team {
  id: string;
  key: string;
  states: LinearState[];
}

interface ProjectRef {
  id: string;
  team: LinearTeamRef | undefined;
}

interface LinearLabel {
  id: string;
  name: string;
  team: { id: string } | null;
}

interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  user: LinearUser | null;
}

function isClosedType(type: string): boolean {
  return type === "completed" || type === "canceled";
}

function parseEnvelope(text: string): Envelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  return isRecord(parsed) ? (parsed as Envelope) : {};
}

/** Seconds from Retry-After, else the reset time, else exponential backoff from one minute. */
function rateLimitWaitMs(res: Response, attempt: number, nowMs: number): number {
  const retryAfter = Number(res.headers.get("Retry-After"));
  if (retryAfter > 0) return retryAfter * 1000;
  const reset = Number(res.headers.get("X-RateLimit-Requests-Reset"));
  if (reset > nowMs) return reset - nowMs + 1000;
  return 60_000 * 2 ** attempt;
}

/** The last path segment of a project URL, or the value itself (slug, slug-id or UUID). */
function projectSegment(value: string): string {
  if (!/^https?:\/\//.test(value)) return value;
  return new URL(value).pathname.split("/").filter(Boolean).at(-1) ?? value;
}

function firstState(team: Team, type: string): LinearState {
  const state = team.states.filter((s) => s.type === type).sort((a, b) => a.position - b.position)[0];
  if (state === undefined) throw new Fail(1, `linear: team ${team.key} has no ${type} state`);
  return state;
}

class LinearSink implements SinkAdapter {
  private apiKeyValue: string | undefined;
  private viewerId: Promise<string> | undefined;
  private projectCache: Promise<ProjectRef> | undefined;
  private readonly teams = new Map<string, Promise<Team>>();

  constructor(
    private readonly ctx: Ctx,
    private readonly def: SinkDef,
  ) {}

  async list(): Promise<{ items: RawItem[]; notes: string[] }> {
    const filter = await this.listFilter();
    const nodes: LinearIssue[] = [];
    let after: string | undefined;
    let more = false;
    for (;;) {
      const { issues } = await this.request<{ issues: IssuesPage }>("SinkIssues", { filter, after });
      nodes.push(...issues.nodes);
      if (!issues.pageInfo.hasNextPage) break;
      if (nodes.length >= LIST_LIMIT) {
        more = true;
        break;
      }
      after = issues.pageInfo.endCursor ?? undefined;
    }
    const items = await Promise.all(nodes.map((node) => this.raw(node, null)));
    return { items, notes: more ? [`more than ${LIST_LIMIT} matches; narrow the filter`] : [] };
  }

  async get(ref: string): Promise<RawItem> {
    const issue = await this.issue(ref);
    const nodes = issue.children?.nodes ?? [];
    const children = nodes.length === 0 ? null : { total: nodes.length, done: nodes.filter((c) => isClosedType(c.state.type)).length };
    return this.raw(issue, children);
  }

  async comments(ref: string): Promise<SinkComment[]> {
    const { issue } = await this.request<{ issue: { comments: { nodes: LinearComment[] } } | null }>("SinkComments", { id: ref });
    if (issue === null) throw new Fail(1, `linear: no issue ${ref}`);
    return issue.comments.nodes
      .map((c) => ({ id: c.id, author: c.user?.name ?? "unknown", trusted: isMember(c.user), body: c.body, createdAt: c.createdAt }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async comment(ref: string, body: string): Promise<void> {
    const issue = await this.issue(ref);
    await this.request("SinkComment", { input: { issueId: issue.id, body } });
  }

  async setLabels(ref: string, add: string[], remove: string[]): Promise<void> {
    const issue = await this.issue(ref);
    const have = issue.labels.nodes;
    for (const name of add) {
      if (have.some((label) => label.name === name)) continue;
      const labelId = await this.labelId(issue.team.id, name);
      await this.request("SinkLabelAdd", { id: issue.id, labelId });
    }
    for (const name of remove) {
      const label = have.find((l) => l.name === name);
      if (label === undefined) continue;
      await this.request("SinkLabelRemove", { id: issue.id, labelId: label.id });
    }
  }

  async start(ref: string): Promise<string | undefined> {
    const issue = await this.issue(ref);
    if (issue.state.type !== "started") {
      const team = await this.teamFor(issue.team.key);
      await this.request("SinkUpdate", { id: issue.id, input: { stateId: firstState(team, "started").id } });
    }
    return issue.state.id;
  }

  async restore(ref: string, prev: string | undefined): Promise<void> {
    if (prev === undefined) return;
    const issue = await this.issue(ref);
    await this.request("SinkUpdate", { id: issue.id, input: { stateId: prev } });
  }

  async close(ref: string): Promise<void> {
    const issue = await this.issue(ref);
    const team = await this.teamFor(issue.team.key);
    await this.request("SinkUpdate", { id: issue.id, input: { stateId: firstState(team, "completed").id } });
  }

  async linkPr(ref: string, url: string, title: string): Promise<void> {
    const issue = await this.issue(ref);
    await this.request("SinkAttach", { issueId: issue.id, url, title });
  }

  async create(input: NewItem): Promise<{ ref: string; url: string }> {
    const project = this.def.project === undefined ? undefined : await this.projectRef();
    const team = await this.newItemTeam(project);
    const labelNames = [...this.def.labels, ...(input.epic ? [EPIC] : []), ...(input.riskHigh ? [RISK_HIGH] : [])];
    const labelIds = await this.labelIds(team.id, labelNames);
    const parentId = input.parent === undefined ? undefined : (await this.issue(input.parent)).id;
    const blockers: string[] = [];
    for (const ref of input.after) blockers.push((await this.issue(ref)).id);

    const { issueCreate } = await this.request<{
      issueCreate: { success: boolean; issue: { id: string; identifier: string; url: string } | null };
    }>("SinkCreate", { input: { teamId: team.id, title: input.title, description: input.body, parentId } });
    const created = issueCreate.issue;
    if (!issueCreate.success || created === null) throw new Fail(1, "linear: issue create refused");

    try {
      for (const blocker of blockers) {
        await this.request("SinkRelate", { input: { issueId: blocker, relatedIssueId: created.id, type: "blocks" } });
      }
      const projectId = project === undefined ? undefined : project.id;
      await this.request("SinkUpdate", { id: created.id, input: { labelIds, projectId } });
    } catch (err) {
      throw new Fail(1, `ADD: unqueued ${created.url} (${err instanceof Error ? err.message : String(err)})`);
    }
    return { ref: created.identifier, url: created.url };
  }

  parseRef(text: string): string {
    const trimmed = text.trim();
    const fromUrl = /^https?:\/\/linear\.app\/[^/]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:[/?#]|$)/.exec(trimmed);
    const id = fromUrl?.[1] ?? trimmed;
    if (!/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(id)) throw new UsageError(`not a Linear issue: ${text}`);
    return id.toUpperCase();
  }

  keyOf(ref: string): string {
    return ref.toLowerCase();
  }

  closes(ref: string): string {
    return `Fixes ${ref.toUpperCase()}`;
  }

  /** One transport for reads and writes: rate-limit waits, GraphQL errors and network failures. */
  private async request<T = unknown>(operation: string, variables: Record<string, unknown>): Promise<T> {
    const query = LINEAR_OPERATIONS[operation];
    if (query === undefined) throw new Error(`unknown Linear operation ${operation}`);
    const body = JSON.stringify({ query, variables });
    const headers = { "content-type": "application/json", authorization: this.apiKey() };
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.ctx.fetch(ENDPOINT, { method: "POST", headers, body });
      } catch (err) {
        throw new SinkWriteError(`linear ${operation}: ${err instanceof Error ? err.message : String(err)}`, 0);
      }
      const envelope = parseEnvelope(await res.text());
      const errors = envelope.errors ?? [];
      const rateLimited = errors.some((e) => e.extensions?.code === "RATELIMITED");
      if (rateLimited && (res.status === 400 || res.status === 429)) {
        if (attempt >= MAX_RATE_RETRIES) throw new Fail(51, `linear: rate limited on ${operation}; rerun to resume`);
        const waitMs = rateLimitWaitMs(res, attempt, this.ctx.now());
        this.ctx.progress(`linear rate limited on ${operation}; waiting ${Math.ceil(waitMs / 1000)} s`);
        await this.ctx.sleep(waitMs);
        continue;
      }
      if (errors.length > 0) {
        throw new SinkWriteError(`linear ${operation}: ${errors[0]?.message ?? res.status}`, res.ok ? 400 : res.status);
      }
      if (!res.ok) throw new SinkWriteError(`linear ${operation}: HTTP ${res.status}`, res.status);
      if (envelope.data === undefined) throw new SinkWriteError(`linear ${operation}: response has no data`, 0);
      return envelope.data as T;
    }
  }

  private apiKey(): string {
    if (this.apiKeyValue !== undefined) return this.apiKeyValue;
    const key = linearApiKey(this.ctx);
    if (key === undefined) throw new Fail(1, "linear: no API key (set LINEAR_API_KEY or write ~/.config/factory/linear-api-key)");
    this.apiKeyValue = key;
    return key;
  }

  private viewer(): Promise<string> {
    this.viewerId ??= this.request<{ viewer: { id: string } }>("SinkViewer", {}).then((d) => d.viewer.id);
    return this.viewerId;
  }

  private projectRef(): Promise<ProjectRef> {
    this.projectCache ??= this.resolveProject();
    return this.projectCache;
  }

  private async resolveProject(): Promise<ProjectRef> {
    const value = this.def.project ?? "";
    const segment = projectSegment(value);
    const candidates = [segment];
    const dash = segment.lastIndexOf("-");
    if (dash >= 0) candidates.push(segment.slice(dash + 1));
    for (const id of candidates) {
      try {
        const { project } = await this.request<{ project: { id: string; teams: { nodes: LinearTeamRef[] } } | null }>(
          "SinkProject",
          { id },
        );
        if (project !== null) return { id: project.id, team: project.teams.nodes[0] };
      } catch (err) {
        if (!(err instanceof SinkWriteError)) throw err;
      }
    }
    throw new Fail(4, `SINK: error sinks.${this.def.name}.project: linear cannot find project ${value}`);
  }

  private teamFor(key: string): Promise<Team> {
    let team = this.teams.get(key);
    if (team === undefined) {
      team = this.readTeam(key);
      this.teams.set(key, team);
    }
    return team;
  }

  private async readTeam(key: string): Promise<Team> {
    const { teams } = await this.request<{ teams: { nodes: Array<LinearTeamRef & { states: { nodes: LinearState[] } }> } }>(
      "SinkTeam",
      { key },
    );
    const team = teams.nodes[0];
    if (team === undefined) throw new Fail(1, `linear: no team ${key}`);
    return { id: team.id, key: team.key, states: team.states.nodes };
  }

  private async newItemTeam(project: ProjectRef | undefined): Promise<Team> {
    if (this.def.team !== undefined) return this.teamFor(this.def.team);
    if (project?.team !== undefined) return this.teamFor(project.team.key);
    throw new Fail(1, `linear: sink ${this.def.name} has no team for new items`);
  }

  private async issue(ref: string): Promise<LinearIssue> {
    const { issue } = await this.request<{ issue: LinearIssue | null }>("SinkIssue", { id: ref });
    if (issue === null) throw new Fail(1, `linear: no issue ${ref}`);
    return issue;
  }

  /** The id of the team's label of this name, else the workspace's; created in the team when neither exists. */
  private async labelId(teamId: string, name: string): Promise<string> {
    const { issueLabels } = await this.request<{ issueLabels: { nodes: LinearLabel[] } }>("SinkLabel", { name });
    const found =
      issueLabels.nodes.find((label) => label.team?.id === teamId) ?? issueLabels.nodes.find((label) => label.team === null);
    if (found !== undefined) return found.id;
    const color = LABELS.find((label) => label.name === name)?.color ?? DEFAULT_LABEL_COLOR;
    const { issueLabelCreate } = await this.request<{ issueLabelCreate: { success: boolean; issueLabel: { id: string } | null } }>(
      "SinkLabelCreate",
      { input: { name, color, teamId } },
    );
    if (!issueLabelCreate.success || issueLabelCreate.issueLabel === null) throw new Fail(1, `linear: could not create label ${name}`);
    return issueLabelCreate.issueLabel.id;
  }

  private async labelIds(teamId: string, names: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const name of names) ids.push(await this.labelId(teamId, name));
    return ids;
  }

  private async listFilter(): Promise<Record<string, unknown>> {
    const clauses: Array<Record<string, unknown>> = [];
    if (this.def.team !== undefined) clauses.push({ team: { key: { eq: this.def.team } } });
    if (this.def.project !== undefined) clauses.push({ project: { id: { eq: (await this.projectRef()).id } } });
    if (this.def.labels.length > 0) clauses.push({ labels: { name: { in: this.def.labels } } });
    clauses.push({ state: { type: { in: [...this.def.states, "started"] } } });
    if (this.def.filter !== undefined) clauses.push(this.def.filter);
    return { and: clauses };
  }

  private async raw(issue: LinearIssue, children: RawItem["children"]): Promise<RawItem> {
    const labels = issue.labels.nodes.map((label) => label.name);
    const trusted = isMember(issue.creator) || (this.def.trustLabel !== undefined && labels.includes(this.def.trustLabel));
    const startedUnowned = issue.state.type === "started" && !labels.some((label) => label.startsWith("factory:"));
    const assignedToOther =
      startedUnowned || (issue.assignee !== null && (await this.viewer()) !== issue.assignee.id);
    const openBlockers = issue.inverseRelations.nodes.filter(
      (relation) => relation.type === "blocks" && !isClosedType(relation.issue.state.type),
    ).length;
    return {
      ref: issue.identifier,
      key: this.keyOf(issue.identifier),
      url: issue.url,
      title: issue.title,
      body: issue.description ?? "",
      author: issue.creator?.name ?? "unknown",
      trusted,
      labels,
      priority: issue.priority,
      closed: isClosedType(issue.state.type),
      assignedToOther,
      openBlockers,
      parent: issue.parent?.identifier ?? null,
      children,
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
    };
  }
}

/** The Linear API key: `LINEAR_API_KEY`, else the first line of `~/.config/factory/linear-api-key`; undefined when neither is set. */
export function linearApiKey(ctx: Ctx): string | undefined {
  const fromEnv = ctx.env.LINEAR_API_KEY?.trim();
  const file = join(ctx.paths.conf, "linear-api-key");
  const fromFile = existsSync(file) ? (readFileSync(file, "utf8").split("\n")[0] ?? "").trim() : "";
  return fromEnv || fromFile || undefined;
}

/** The Linear adapter for one sink. `repo` is unused: a Linear sink is addressed by its workspace, not a checkout. */
export function linearAdapter(ctx: Ctx, _repo: Pick<GhRepo, "root" | "nameWithOwner">, def: SinkDef): SinkAdapter {
  return new LinearSink(ctx, def);
}
