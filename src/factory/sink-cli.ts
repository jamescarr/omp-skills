import { readFileSync } from "node:fs";
import {
  type Command,
  type Ctx,
  Fail,
  type Outcome,
  parseCommandArgs,
  resolveDir,
  run,
  UsageError,
} from "./ctx.ts";
import { csv, fileItem, listOpts, type Open, openSink } from "./sink-ops.ts";
import { ensurePr, findAnyPr, findOpenPr, prVerdict, type PrVerdict } from "./sink-pr.ts";
import { recoverSink, releaseLocked, settleLocked } from "./sink-settle.ts";
import { sinkRunCommand } from "./sink-run.ts";
import {
  branchFor,
  canAdd,
  CLAIMED,
  describeItem,
  type Dispatch,
  type FollowUp,
  type Item,
  ledgerPr,
  listItems,
  lockPathFor,
  type MainState,
  NEEDS_OWNER,
  RISK_HIGH,
  readClaims,
  readLedger,
  REVIEW,
  SINK_OUTCOMES,
  type SinkOutcome,
  type SinkResult,
  SinkWriteError,
  scopeOf,
  withLock,
  workerId,
  worktreeFor,
  writeClaims,
  writeResult,
} from "./sink.ts";

const REPO = { repo: { type: "string" } } as const;
const BODY_MAX = 20_000;
const PARENT_MAX = 4_000;
const COMMENT_MAX = 4_000;
const COMMENTS_SHOWN = 20;
const MAIN_STATES: Record<string, true> = { green: true, pending: true, red: true, "no-fuel": true };

function readFile(ctx: Ctx, path: string): string {
  const file = resolveDir(ctx, path);
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    throw new Fail(1, `cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Text from `--<flag> <text>` or `--<flag>-file <path>`; both is a usage error. */
function textFlag(
  ctx: Ctx,
  values: Record<string, string | boolean | undefined>,
  flag: string,
  usage: string,
): string | undefined {
  const text = values[flag];
  const file = values[`${flag}-file`];
  if (typeof text === "string" && typeof file === "string") throw new UsageError(usage);
  if (typeof file === "string") return readFile(ctx, file);
  return typeof text === "string" ? text : undefined;
}

/** Tracker text goes between tags the worker is told to treat as data; a closing tag inside it must not end the block early. */
function fence(text: string): string {
  return text.replace(/<\/(item|goal|comments|feedback)>/gi, "<\\/$1>");
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
}

// --- resolve, list -----------------------------------------------------------------------------------------------

async function resolveCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage = "usage: factory sink resolve <sink> [--labels a,b] [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(args, usage, { ...REPO, labels: { type: "string" } }, { min: 1, max: 1 });
  const open = await openSink(ctx, positionals[0] ?? "", values.repo, csv(values.labels));
  const add = canAdd(open.def);
  const line = `SINK: ${open.def.name} ${open.def.kind} ${scopeOf(open.def)} work=${open.def.work} land=${open.def.land} slots=${open.def.slots} add=${add ? "yes" : "no"}`;
  return {
    code: 0,
    lines: [line],
    json: {
      sink: open.def,
      base: open.repo.base,
      nameWithOwner: open.repo.nameWithOwner,
      root: open.repo.root,
      canAdd: add,
      lock: lockPathFor(ctx, open.repo.root),
    },
  };
}

function itemLine(item: Item, width: number): string {
  const progress = item.children === null ? "" : ` [${item.children.done}/${item.children.total}]`;
  const blockers = item.state === "waiting" ? ` (${item.openBlockers} open blockers)` : "";
  const pr = item.pr === null ? "" : ` pr=#${item.pr}`;
  return `${item.ref.padEnd(width)}  ${item.state.padEnd(11)}  ${(item.dispatch ?? "-").padEnd(6)}  ${item.title}${progress}${blockers}${pr}`;
}

async function listCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage = "usage: factory sink list <sink> [--ready] [--epic <ref>] [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(
    args,
    usage,
    { ...REPO, ready: { type: "boolean" }, epic: { type: "string" } },
    { min: 1, max: 1 },
  );
  const open = await openSink(ctx, positionals[0] ?? "", values.repo);
  const epic = typeof values.epic === "string" ? values.epic : undefined;
  const { items, notes } = await listItems(ctx, open.repo, open.def, open.adapter, listOpts(ctx, open.repo, epic));
  const dispatchable = items.filter((item) => item.dispatch !== null).length;
  const shown = values.ready === true ? items.filter((item) => item.dispatch !== null) : items;
  const width = Math.max(4, ...shown.map((item) => item.ref.length));
  return {
    code: 0,
    lines: [...shown.map((item) => itemLine(item, width)), ...notes, `ITEMS: ${shown.length} shown, ${dispatchable} dispatchable`],
    json: { sink: open.def.name, items, dispatchable, notes },
  };
}

// --- claim, release, add -----------------------------------------------------------------------------------------

/** The PR an item's branch has: the ledger's newest, else the branch's open PR. */
async function prOf(ctx: Ctx, open: Open, ref: string, key: string): Promise<number | null> {
  const known = ledgerPr(readLedger(ctx), ref);
  if (known !== undefined) return known;
  return (await findAnyPr(ctx, open.repo, branchFor(key))) ?? null;
}

async function claimCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage = "usage: factory sink claim <sink> <ref> [--by <id>] [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(args, usage, { ...REPO, by: { type: "string" } }, { min: 2, max: 2 });
  const open = await openSink(ctx, positionals[0] ?? "", values.repo);
  const { repo, def, adapter } = open;
  const ref = adapter.parseRef(positionals[1] ?? "");
  const key = adapter.keyOf(ref);
  const by = typeof values.by === "string" && values.by.trim() !== "" ? values.by.trim() : workerId(repo.root, key);
  return withLock(ctx, "claims", async () => {
    const raw = await adapter.get(ref);
    const known = { claims: readClaims(ctx), ledger: readLedger(ctx) };
    const item = await describeItem(def, adapter, raw, known, listOpts(ctx, repo));
    if (item.dispatch === null) {
      return {
        code: 50,
        lines: [`CLAIM: not-ready ${ref} state=${item.state}`],
        json: { ref, claimed: false, state: item.state },
      };
    }
    const mode: Exclude<Dispatch, null> = item.dispatch;
    const at = new Date(ctx.now()).toISOString();
    // The record comes first so an ambiguous label write (no answer, 5xx) still leaves something `recover` and doctor can
    // reconcile; only a definite refusal removes it.
    const claims = readClaims(ctx);
    claims[ref] = { by, at, sink: def.name, root: repo.root, mode };
    writeClaims(ctx, claims);
    try {
      await adapter.setLabels(ref, [CLAIMED], [NEEDS_OWNER, REVIEW]);
    } catch (err) {
      if (err instanceof SinkWriteError && err.definite) {
        const after = readClaims(ctx);
        delete after[ref];
        writeClaims(ctx, after);
      }
      throw err;
    }
    const prev = await adapter.start(ref);
    if (prev !== undefined) {
      const after = readClaims(ctx);
      const mine = after[ref];
      if (mine !== undefined) {
        mine.prev = prev;
        writeClaims(ctx, after);
      }
    }
    const pr = mode === "revise" ? await prOf(ctx, open, ref, key) : ((await findOpenPr(ctx, repo, branchFor(key)))?.number ?? null);
    const branch = branchFor(key);
    const worktree = worktreeFor(repo.root, key);
    const lock = lockPathFor(ctx, repo.root);
    const riskHigh = raw.labels.includes(RISK_HIGH);
    const task =
      `REF=${ref}; SINK=${def.name}; KEY=${key}; MODE=${mode}; WORK=${def.work}; LAND=${def.land}; ` +
      `RISK_HIGH=${riskHigh ? "yes" : "no"}; BASE=${repo.base}; REPO_ROOT=${repo.root}; WORKTREE=${worktree}; ` +
      `BRANCH=${branch}; LOCK=${lock}; PR=${pr ?? "none"}. Follow your sink-worker procedure for this one item.`;
    return {
      code: 0,
      lines: [`CLAIM: ok ${ref} mode=${mode}`],
      json: {
        ref,
        claimed: true,
        by,
        at,
        mode,
        sink: def.name,
        key,
        work: def.work,
        land: def.land,
        riskHigh,
        title: raw.title,
        url: raw.url,
        branch,
        worktree,
        lock,
        pr,
        task,
      },
    };
  });
}

async function releaseCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage = "usage: factory sink release <sink> <ref> [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(args, usage, REPO, { min: 2, max: 2 });
  const open = await openSink(ctx, positionals[0] ?? "", values.repo);
  const ref = open.adapter.parseRef(positionals[1] ?? "");
  await withLock(ctx, "claims", () => releaseLocked(ctx, open, ref));
  return { code: 0, lines: [`RELEASE: ok ${ref}`], json: { ref, released: true } };
}

async function addCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage =
    "usage: factory sink add <sink> --title <t> (--body <text> | --body-file <path>) [--epic] [--parent <ref>] " +
    "[--after <refs>] [--risk-high] [--by <who>] [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(
    args,
    usage,
    {
      ...REPO,
      title: { type: "string" },
      body: { type: "string" },
      "body-file": { type: "string" },
      epic: { type: "boolean" },
      parent: { type: "string" },
      after: { type: "string" },
      "risk-high": { type: "boolean" },
      by: { type: "string" },
    },
    { min: 1, max: 1 },
  );
  const title = typeof values.title === "string" ? values.title.trim() : "";
  const body = textFlag(ctx, values, "body", usage);
  if (title === "" || body === undefined) throw new UsageError(usage);
  if (!/done when/i.test(body)) {
    throw new Fail(4, 'ADD: error the body needs a "Done when" line (see the sink-authoring skill)');
  }
  const open = await openSink(ctx, positionals[0] ?? "", values.repo);
  const { adapter } = open;
  const created = await fileItem(
    ctx,
    open,
    {
      title,
      body,
      epic: values.epic === true,
      parent: typeof values.parent === "string" ? adapter.parseRef(values.parent) : undefined,
      after: csv(values.after).map((ref) => adapter.parseRef(ref)),
      riskHigh: values["risk-high"] === true,
    },
    typeof values.by === "string" ? values.by : undefined,
  );
  return {
    code: 0,
    lines: [`ADD: created ${created.ref} ${created.url}`],
    json: { ref: created.ref, url: created.url, key: adapter.keyOf(created.ref) },
  };
}

// --- show, pr, report --------------------------------------------------------------------------------------------

async function showCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage = "usage: factory sink show <sink> <ref> [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(args, usage, REPO, { min: 2, max: 2 });
  const open = await openSink(ctx, positionals[0] ?? "", values.repo);
  const { repo, def, adapter } = open;
  const ref = adapter.parseRef(positionals[1] ?? "");
  const raw = await adapter.get(ref);
  const claims = readClaims(ctx);
  const item = await describeItem(def, adapter, raw, { claims, ledger: readLedger(ctx) }, listOpts(ctx, repo));
  const mode = claims[ref]?.mode ?? (item.dispatch === "revise" ? "revise" : "work");

  let goal: Item["title"] | undefined;
  let goalRef: string | undefined;
  if (raw.parent !== null) {
    try {
      const parent = await adapter.get(raw.parent);
      goalRef = parent.ref;
      goal = `${parent.title}\n\n${cut(parent.body, PARENT_MAX)}`;
    } catch {
      goal = undefined;
    }
  }
  const all = await adapter.comments(ref);
  const trusted = all.filter((comment) => comment.trusted).slice(-COMMENTS_SHOWN);
  const untrusted = all.filter((comment) => !comment.trusted).length;

  let feedback: { pr: number; verdict: PrVerdict } | undefined;
  if (mode === "revise" || item.state === "feedback") {
    const pr = await prOf(ctx, open, ref, raw.key);
    if (pr !== null) feedback = { pr, verdict: await prVerdict(ctx, repo, pr) };
  }

  const riskHigh = raw.labels.includes(RISK_HIGH);
  const lines = [
    `# ${ref} ${raw.title}`,
    `url: ${raw.url}`,
    `sink: ${def.name} (${def.kind}) work=${def.work} land=${def.land} risk-high=${riskHigh ? "yes" : "no"}`,
    `closes: ${adapter.closes(ref)}`,
    `mode: ${mode}`,
  ];
  if (goal !== undefined) lines.push(`<goal ref="${goalRef}">${fence(goal)}</goal>`);
  lines.push(`<item>${fence(cut(raw.body, BODY_MAX))}</item>`);
  lines.push(
    `<comments trusted="${trusted.length}" untrusted="${untrusted}">`,
    ...trusted.map((comment) => `[${comment.createdAt}] ${comment.author}: ${fence(cut(comment.body, COMMENT_MAX))}`),
    "</comments>",
  );
  if (feedback !== undefined) {
    const { verdict } = feedback;
    lines.push(
      `<feedback pr="${feedback.pr}">`,
      ...verdict.points.map((point) => `[${point.at}] ${point.author} (${point.where}): ${fence(cut(point.body, COMMENT_MAX))}`),
      ...verdict.failing.map((check) => `check failed: ${check.name} ${check.link}`),
      ...(verdict.conflicting ? [`conflicts with ${repo.base}`] : []),
      "</feedback>",
    );
  }
  return {
    code: 0,
    lines,
    json: {
      ref,
      title: raw.title,
      url: raw.url,
      sink: def.name,
      kind: def.kind,
      work: def.work,
      land: def.land,
      riskHigh,
      closes: adapter.closes(ref),
      mode,
      goal: goal === undefined ? null : { ref: goalRef, text: goal },
      body: raw.body,
      comments: trusted,
      untrusted,
      feedback: feedback === undefined ? null : { pr: feedback.pr, ...feedback.verdict },
    },
  };
}

async function gitBranch(ctx: Ctx, root: string): Promise<string> {
  return (await run(ctx, "git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"])).trim();
}

async function prCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage =
    "usage: factory sink pr <sink> <ref> (--title <t> --body-file <path> [--draft] | --ready) [--repo <worktree>]";
  const { positionals, values } = parseCommandArgs(
    args,
    usage,
    { ...REPO, title: { type: "string" }, "body-file": { type: "string" }, draft: { type: "boolean" }, ready: { type: "boolean" } },
    { min: 2, max: 2 },
  );
  const open = await openSink(ctx, positionals[0] ?? "", values.repo);
  const { repo, adapter } = open;
  const ref = adapter.parseRef(positionals[1] ?? "");
  const branch = branchFor(adapter.keyOf(ref));
  const current = await gitBranch(ctx, repo.root);
  if (current !== branch) throw new Fail(4, `PR: error ${repo.root} is on ${current}, expected ${branch}`);
  if (values.ready === true) {
    const existing = await findOpenPr(ctx, repo, branch);
    if (existing === undefined) throw new Fail(4, `PR: error no open PR on ${branch}`);
    await run(ctx, "gh", ["pr", "ready", String(existing.number)], { cwd: repo.root });
    return {
      code: 0,
      lines: [`PR: ${existing.number} ${existing.url} ready`],
      json: { number: existing.number, url: existing.url, state: "ready" },
    };
  }
  const title = typeof values.title === "string" ? values.title.trim() : "";
  const file = values["body-file"];
  if (title === "" || typeof file !== "string") throw new UsageError(usage);
  const body = `${adapter.closes(ref)}\n\n${readFile(ctx, file).trim()}`;
  const pr = await ensurePr(ctx, repo, { branch, base: repo.base, title, body, draft: values.draft === true });
  const state = pr.created ? "created" : "existing";
  return { code: 0, lines: [`PR: ${pr.number} ${pr.url} ${state}`], json: { number: pr.number, url: pr.url, state } };
}

function isSinkOutcome(value: string): value is SinkOutcome {
  return (SINK_OUTCOMES as readonly string[]).includes(value);
}

/** The follow-ups a worker listed, checked: each has a title and a *Done when*, and `after` names only earlier ones. */
function readFollowUps(text: string): FollowUp[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Fail(4, "REPORT: error the follow-ups file is not JSON");
  }
  if (!Array.isArray(parsed)) throw new Fail(4, "REPORT: error the follow-ups file must be a JSON array");
  return parsed.map((entry: unknown, i): FollowUp => {
    const at = `follow-up ${i + 1}`;
    const row = entry as { title?: unknown; body?: unknown; after?: unknown } | null;
    if (typeof row?.title !== "string" || row.title.trim() === "") throw new Fail(4, `REPORT: error ${at} needs a title`);
    if (typeof row.body !== "string" || !/done when/i.test(row.body)) throw new Fail(4, `REPORT: error ${at} needs a "Done when" line`);
    const after = row.after === undefined ? [] : row.after;
    if (!Array.isArray(after) || after.some((n) => !Number.isInteger(n) || n < 1 || n > i)) {
      throw new Fail(4, `REPORT: error ${at}: after lists the 1-based positions of earlier follow-ups (1 to ${i})`);
    }
    return { title: row.title.trim(), body: row.body, after: after as number[] };
  });
}

async function reportCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage =
    "usage: factory sink report <sink> <ref> --outcome <o> [--pr <n>] [--sha <sha>] [--main <green|pending|red|no-fuel>] " +
    "[--main-run <url>] [--summary-file <path>] [--question-file <path>] [--options a,b] [--follow-ups-file <path>] [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(
    args,
    usage,
    {
      ...REPO,
      outcome: { type: "string" },
      pr: { type: "string" },
      sha: { type: "string" },
      main: { type: "string" },
      "main-run": { type: "string" },
      "summary-file": { type: "string" },
      "question-file": { type: "string" },
      options: { type: "string" },
      "follow-ups-file": { type: "string" },
    },
    { min: 2, max: 2 },
  );
  const open = await openSink(ctx, positionals[0] ?? "", values.repo);
  const { repo, def, adapter } = open;
  const ref = adapter.parseRef(positionals[1] ?? "");
  const outcome = typeof values.outcome === "string" ? values.outcome : "";
  if (!isSinkOutcome(outcome)) throw new Fail(4, `REPORT: error --outcome must be one of ${SINK_OUTCOMES.join(", ")}`);
  const claim = readClaims(ctx)[ref];
  if (claim === undefined) throw new Fail(4, `REPORT: error ${ref} is not claimed on this machine`);

  const pr = values.pr === undefined ? null : Number(values.pr);
  if (pr !== null && (!Number.isInteger(pr) || pr < 1)) throw new Fail(4, "REPORT: error --pr must be a PR number");
  const sha = typeof values.sha === "string" && values.sha !== "" ? values.sha : null;
  const main = typeof values.main === "string" ? values.main : null;
  if (main !== null && MAIN_STATES[main] !== true) throw new Fail(4, "REPORT: error --main must be green, pending, red or no-fuel");
  const summary = typeof values["summary-file"] === "string" ? readFile(ctx, values["summary-file"]).trim() : "";
  const question = typeof values["question-file"] === "string" ? readFile(ctx, values["question-file"]).trim() : "";
  const followUps = typeof values["follow-ups-file"] === "string" ? readFollowUps(readFile(ctx, values["follow-ups-file"])) : [];

  if (outcome === "merged" && (pr === null || sha === null)) throw new Fail(4, "REPORT: error merged needs --pr and --sha");
  if (outcome === "review" && pr === null) throw new Fail(4, "REPORT: error review needs --pr");
  if (outcome === "needs-owner" && question === "") throw new Fail(4, "REPORT: error needs-owner needs a question");
  if (outcome === "split" && (followUps.length < 2 || followUps.length > 6)) {
    throw new Fail(4, "REPORT: error split needs 2 to 6 follow-ups");
  }
  if (followUps.length > 0 && outcome !== "merged" && outcome !== "review" && outcome !== "done" && outcome !== "split") {
    throw new Fail(4, "REPORT: error follow-ups only go with merged, review, done or split");
  }
  if (outcome === "findings" && def.work !== "findings") {
    throw new Fail(4, `REPORT: error sink ${def.name} has work=${def.work}; findings is only for work=findings sinks`);
  }
  if (outcome !== "paused" && summary === "") throw new Fail(4, `REPORT: error ${outcome} needs a summary`);

  const result: SinkResult = {
    ref,
    sink: def.name,
    by: claim.by,
    at: new Date(ctx.now()).toISOString(),
    mode: claim.mode ?? "work",
    outcome,
    summary,
    pr,
    prUrl: pr === null ? null : `https://github.com/${repo.nameWithOwner}/pull/${pr}`,
    sha,
    main: main as MainState | null,
    mainRun: typeof values["main-run"] === "string" ? values["main-run"] : null,
    question: question === "" ? null : question,
    options: csv(values.options),
    followUps,
    steps: {},
  };
  writeResult(ctx, result);
  return { code: 0, lines: [`REPORT: recorded ${ref} ${outcome}`], json: { ref, outcome, by: claim.by } };
}

// --- settle, recover ---------------------------------------------------------------------------------------------

async function settleCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage = "usage: factory sink settle <sink> <ref> [--failed-file <path>] [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(args, usage, { ...REPO, "failed-file": { type: "string" } }, { min: 2, max: 2 });
  const open = await openSink(ctx, positionals[0] ?? "", values.repo);
  const ref = open.adapter.parseRef(positionals[1] ?? "");
  const failed = typeof values["failed-file"] === "string" ? readFile(ctx, values["failed-file"]) : undefined;
  const report = await withLock(ctx, "claims", () => settleLocked(ctx, open, ref, failed));
  if (report === undefined) {
    if (failed !== undefined) return { code: 0, lines: [`SETTLE: none ${ref}`], json: { ref, settled: false } };
    return { code: 53, lines: [`SETTLE: no-result ${ref}`], json: { ref, settled: false } };
  }
  return { code: 0, lines: [report.line], json: { ...report, settled: true } };
}

async function recoverCmd(args: string[], ctx: Ctx): Promise<Outcome> {
  const usage = "usage: factory sink recover <sink> [--repo <dir>]";
  const { positionals, values } = parseCommandArgs(args, usage, REPO, { min: 1, max: 1 });
  const open = await openSink(ctx, positionals[0] ?? "", values.repo);
  const report = await recoverSink(ctx, open);
  return {
    code: 0,
    lines: [
      ...report.warnings.map((warning) => `WARN recover ${warning}`),
      `RECOVER: ${report.released} released, ${report.settled} settled, ${report.completed} completed, ${report.epicsClosed} epics closed`,
    ],
    json: report,
  };
}

const USAGE =
  "usage: factory sink <resolve|list|show|claim|pr|report|settle|release|add|recover|run> <sink> [args]";

/**
 * `factory sink …`: the deterministic half of a tracker-backed queue. A failure whose message is itself a final line
 * (`SINK: none …`, `REPORT: error …`, `ADD: quota …`) is returned as the command's output with its exit code, so the
 * agent that ran it reads the line on stdout; any other failure is thrown for the CLI to print.
 */
export const sinkCommand: Command = async (args, ctx) => {
  const [sub, ...rest] = args;
  try {
    switch (sub) {
      case "resolve":
        return await resolveCmd(rest, ctx);
      case "list":
        return await listCmd(rest, ctx);
      case "show":
        return await showCmd(rest, ctx);
      case "claim":
        return await claimCmd(rest, ctx);
      case "pr":
        return await prCmd(rest, ctx);
      case "report":
        return await reportCmd(rest, ctx);
      case "settle":
        return await settleCmd(rest, ctx);
      case "release":
        return await releaseCmd(rest, ctx);
      case "add":
        return await addCmd(rest, ctx);
      case "recover":
        return await recoverCmd(rest, ctx);
      case "run":
        return await sinkRunCommand(rest, ctx);
      default:
        throw new UsageError(USAGE);
    }
  } catch (err) {
    if (err instanceof Fail && /^[A-Z]+: /.test(err.message)) {
      return { code: err.code, lines: [err.message], json: { error: err.message, code: err.code } };
    }
    throw err;
  }
};
