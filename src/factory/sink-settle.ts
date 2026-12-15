import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Ctx, Fail, run } from "./ctx.ts";
import { notify } from "./notify.ts";
import { fileItem, listOpts, type Open } from "./sink-ops.ts";
import {
  allResults,
  appendLedger,
  BLOCKED,
  canAdd,
  CLAIMED,
  claimBelongs,
  deleteResult,
  EPIC,
  filedToday,
  type Item,
  type MainState,
  NEEDS_OWNER,
  NEEDS_OWNER_LINE,
  readClaims,
  readLedger,
  readResult,
  REVIEW,
  type SinkOutcome,
  type SinkResult,
  TRIAGED,
  listItems,
  withLock,
  workerId,
  writeClaims,
  writeResult,
} from "./sink.ts";

const RETRY_LINE = "To retry: remove the factory:blocked label.";
const ANSWER_LINE = "Answer in a comment; the factory picks this item up on its next pass.";
const SUMMARY_MAX = 8000;
/** A claim younger than this has not had time to write a heartbeat or a result. */
const CLAIM_GRACE_MS = 10 * 60_000;
const HEARTBEAT_STALE_MS = 2 * 3_600_000;
const RECENT_COMMENTS = 10;

export interface SettleReport {
  outcome: SinkOutcome;
  ref: string;
  /** The `SETTLE:` line. */
  line: string;
  summary: string;
  prUrl: string | null;
  main: MainState | null;
  filed: string[];
}

function clip(text: string): string {
  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}…[truncated]` : text;
}

function compose(first: string, parts: string[]): string {
  return [first, ...parts.map((part) => part.trim()).filter((part) => part !== "")].join("\n\n");
}

/** The settled result of a ref: the recorded one, found by the claim's worker id or by scanning for the ref. */
function findResult(ctx: Ctx, ref: string, by: string | undefined): SinkResult | undefined {
  return (by === undefined ? undefined : readResult(ctx, by)) ?? allResults(ctx).find((result) => result.ref === ref);
}

function blankResult(base: Pick<SinkResult, "ref" | "sink" | "by" | "at" | "mode" | "outcome" | "summary">): SinkResult {
  return {
    ...base,
    pr: null,
    prUrl: null,
    sha: null,
    main: null,
    mainRun: null,
    question: null,
    options: [],
    followUps: [],
    steps: {},
  };
}

interface Filing {
  allowed: number;
  created: string[];
}

function mainSuffix(result: SinkResult): string {
  if (result.outcome !== "merged") return "";
  if (result.main === "pending") return " main-pending";
  if (result.main === "no-fuel") return " no-fuel";
  if (result.main === "red") return ` main-red${result.mainRun === null ? "" : ` ${result.mainRun}`}`;
  return "";
}

/** Post a comment unless one of the item's last few already says exactly this (a settle rerun after a crash). */
async function commentOnce(open: Open, ref: string, body: string): Promise<void> {
  const recent = (await open.adapter.comments(ref)).slice(-RECENT_COMMENTS);
  if (recent.some((comment) => comment.body.trim() === body.trim())) return;
  await open.adapter.comment(ref, body);
}

/**
 * Apply a recorded result to the tracker, one write at a time, recording each in the result file so a rerun after a
 * crash resumes instead of repeating. The `claims` lock must be held. Undefined when there is nothing to settle (no
 * result, and no `failed` text to settle as blocked).
 */
export async function settleLocked(ctx: Ctx, open: Open, ref: string, failed?: string): Promise<SettleReport | undefined> {
  const { repo, def, adapter } = open;
  const claim = readClaims(ctx)[ref];
  let found = findResult(ctx, ref, claim?.by);
  if (found === undefined) {
    // A worker's failure text settles an item only while this machine still holds its claim. Without one, a
    // concurrent `recover` already settled the result the worker recorded; blocking the item now would undo it.
    if (failed === undefined || claim === undefined) return undefined;
    found = blankResult({
      ref,
      sink: def.name,
      by: claim?.by ?? workerId(repo.root, adapter.keyOf(ref)),
      at: new Date(ctx.now()).toISOString(),
      mode: claim?.mode ?? "work",
      outcome: "blocked",
      summary: `worker failed: ${failed.trim().slice(0, 500) || "(no output)"}`,
    });
    writeResult(ctx, found);
  }
  const result = found;
  const save = (): void => writeResult(ctx, result);
  const once = async (step: string, fn: () => Promise<void>): Promise<void> => {
    if (result.steps[step] === true) return;
    await fn();
    result.steps[step] = true;
    save();
  };

  const raw = await adapter.get(ref);
  if (result.outcome === "split" && !canAdd(def)) {
    const pieces = result.followUps.map((followUp, i) => `${i + 1}. ${followUp.title}`).join("\n");
    result.outcome = "needs-owner";
    result.question = `This is too big for one PR and sink ${def.name} has nowhere to file the pieces (it has no label, milestone or project). Proposed split:\n${pieces}`;
    result.options = [];
    result.followUps = [];
    save();
  }

  // Follow-ups first, so the comment can name them. The quota is read once and kept: a rerun resumes the same filing.
  let filing = result.steps.filing as Filing | undefined;
  if (filing === undefined && result.followUps.length > 0) {
    const room = canAdd(def)
      ? Math.max(0, def.filedPerDay - filedToday(readLedger(ctx), repo.nameWithOwner, def.name, ctx.now()))
      : 0;
    filing = { allowed: Math.min(room, result.followUps.length), created: [] };
    result.steps.filing = filing;
    save();
  }
  if (filing !== undefined) {
    const parent = result.outcome === "split" ? ref : (raw.parent ?? undefined);
    for (let i = filing.created.length; i < filing.allowed; i++) {
      const followUp = result.followUps[i];
      if (followUp === undefined) break;
      const after = followUp.after.map((n) => filing?.created[n - 1]).filter((made): made is string => made !== undefined);
      try {
        const made = await fileItem(ctx, open, { title: followUp.title, body: followUp.body, epic: false, parent, after, riskHigh: false }, result.by);
        filing.created.push(made.ref);
      } catch (err) {
        if (!(err instanceof Fail) || err.code !== 52) throw err;
        filing.allowed = filing.created.length;
      }
      save();
    }
  }
  const created = filing?.created ?? [];
  const skipped = result.followUps.slice(created.length);
  const filedPart = created.length > 0 ? `Filed: ${created.join(", ")}` : "";
  const skippedPart =
    skipped.length > 0
      ? `Not filed (${canAdd(def) ? "daily limit" : "this sink cannot place new items"}):\n${skipped.map((followUp) => `- ${followUp.title}`).join("\n")}`
      : "";

  const summary = clip(result.summary);
  const prUrl = result.prUrl ?? "";
  let comment: string | undefined;
  let add: string[] = [];
  let remove: string[] = [CLAIMED];
  let state: "close" | "restore" | undefined;
  switch (result.outcome) {
    case "merged":
      comment = compose(`factory: merged ${prUrl}`, [summary, filedPart, skippedPart]);
      remove = [CLAIMED, REVIEW, NEEDS_OWNER, BLOCKED];
      state = "close";
      break;
    case "review":
      comment = compose(`factory: PR ready for review ${prUrl}`, [summary, filedPart, skippedPart]);
      add = [REVIEW];
      break;
    case "done":
      comment = compose("factory: resolved without a code change", [summary, filedPart, skippedPart]);
      state = "close";
      break;
    case "findings":
      comment = compose("factory: findings", [summary]);
      add = [TRIAGED];
      state = "restore";
      break;
    case "needs-owner":
      comment = compose(NEEDS_OWNER_LINE, [
        result.question ?? "",
        result.options.length > 0 ? `Options: ${result.options.join(" / ")}` : "",
        summary === "" ? "" : `Context:\n${summary}`,
        ANSWER_LINE,
      ]);
      add = [NEEDS_OWNER];
      break;
    case "split":
      comment = compose(`factory: split into ${created.length} items`, [summary, filedPart, skippedPart]);
      add = [EPIC];
      state = "restore";
      break;
    case "blocked":
      comment = compose("factory: blocked", [summary, RETRY_LINE]);
      add = [BLOCKED];
      remove = [CLAIMED, REVIEW];
      break;
    case "paused":
      add = result.mode === "revise" ? [REVIEW] : [];
      state = "restore";
      break;
  }

  if (comment !== undefined) {
    const body = comment;
    await once("comment", () => commentOnce(open, ref, body));
  }
  await once("labels", () => adapter.setLabels(ref, add, remove));
  if (state === "close") {
    await once("state", async () => {
      if (!(await adapter.get(ref)).closed) await adapter.close(ref);
    });
  } else if (state === "restore") {
    await once("state", () => adapter.restore(ref, claim?.prev));
  }
  if (result.prUrl !== null && (result.outcome === "merged" || result.outcome === "review")) {
    const url = result.prUrl;
    await once("link", () => adapter.linkPr(ref, url, raw.title));
  }
  if (result.outcome === "review" && result.mode === "revise" && result.pr !== null) {
    const pr = String(result.pr);
    await once("prComment", async () => {
      await run(ctx, "gh", ["pr", "comment", pr, "--body", compose("factory: addressed review feedback", [summary])], { cwd: repo.root });
    });
  }
  if (result.outcome === "needs-owner") {
    await once("notify", async () => {
      await notify(ctx, "warn", `needs you: ${ref} ${raw.title}`, `${result.question ?? ""}\n${raw.url}`);
    });
  }

  appendLedger(ctx, {
    repo: repo.nameWithOwner,
    sink: def.name,
    ref,
    event: "settled",
    outcome: result.outcome,
    mode: result.mode,
    pr: result.pr ?? undefined,
    by: result.by,
  });
  const claims = readClaims(ctx);
  delete claims[ref];
  writeClaims(ctx, claims);
  deleteResult(ctx, result.by);
  const withPr = result.outcome === "merged" || result.outcome === "review" ? (result.prUrl === null ? "" : ` ${result.prUrl}`) : "";
  return {
    outcome: result.outcome,
    ref,
    line: `SETTLE: ${result.outcome} ${ref}${withPr}${mainSuffix(result)}`,
    summary: result.summary,
    prUrl: result.prUrl,
    main: result.main,
    filed: created,
  };
}

/** Put a claimed item back in the queue. The `claims` lock must be held. */
export async function releaseLocked(ctx: Ctx, open: Open, ref: string): Promise<void> {
  const claims = readClaims(ctx);
  const claim = claims[ref];
  await open.adapter.setLabels(ref, claim?.mode === "revise" ? [REVIEW] : [], [CLAIMED]);
  await open.adapter.restore(ref, claim?.prev);
  if (claim !== undefined) {
    delete claims[ref];
    writeClaims(ctx, claims);
    deleteResult(ctx, claim.by);
  }
  appendLedger(ctx, { repo: open.repo.nameWithOwner, sink: open.def.name, ref, event: "released", by: claim?.by });
}

function heartbeatStale(ctx: Ctx, by: string): boolean {
  try {
    const beat = JSON.parse(readFileSync(join(ctx.paths.state, "heartbeat", `${by}.json`), "utf8")) as {
      state?: string;
      since?: string;
    };
    if (beat.state === "ended") return true;
    const since = Date.parse(beat.since ?? "");
    return Number.isNaN(since) || ctx.now() - since > HEARTBEAT_STALE_MS;
  } catch {
    return true;
  }
}

export interface RecoverReport {
  released: number;
  settled: number;
  completed: number;
  epicsClosed: number;
  /** Items `recover` could not read or write; they are left as they were. */
  warnings: string[];
}

async function settleAs(
  ctx: Ctx,
  open: Open,
  item: Item,
  outcome: "merged" | "blocked",
  summary: string,
  prUrl: string,
): Promise<void> {
  const { repo, def, adapter } = open;
  const by = readClaims(ctx)[item.ref]?.by ?? workerId(repo.root, adapter.keyOf(item.ref));
  const result = blankResult({ ref: item.ref, sink: def.name, by, at: new Date(ctx.now()).toISOString(), mode: "work", outcome, summary });
  result.pr = item.pr;
  result.prUrl = prUrl;
  writeResult(ctx, result);
  await settleLocked(ctx, open, item.ref);
}

/**
 * Reconcile the tracker with what happened while nobody was watching: apply results workers recorded but nobody
 * settled, release claims whose worker is gone, finish items whose PR the owner merged or closed, and close epics whose
 * children are all done.
 */
export async function recoverSink(ctx: Ctx, open: Open): Promise<RecoverReport> {
  const { repo, def, adapter } = open;
  const report: RecoverReport = { released: 0, settled: 0, completed: 0, epicsClosed: 0, warnings: [] };
  const guarded = async (ref: string, fn: () => Promise<void>): Promise<boolean> => {
    try {
      await withLock(ctx, "claims", fn);
      return true;
    } catch (err) {
      if (err instanceof Fail && err.code === 51) throw err;
      report.warnings.push(`${ref}: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`);
      return false;
    }
  };

  for (const result of allResults(ctx)) {
    if (result.sink !== def.name) continue;
    if (await guarded(result.ref, async () => void (await settleLocked(ctx, open, result.ref)))) report.settled += 1;
  }
  for (const [ref, claim] of Object.entries(readClaims(ctx))) {
    if (!claimBelongs(claim, ref, def, repo)) continue;
    const age = ctx.now() - Date.parse(claim.at);
    if (!Number.isNaN(age) && age <= CLAIM_GRACE_MS) continue;
    if (!heartbeatStale(ctx, claim.by)) continue;
    if (await guarded(ref, () => releaseLocked(ctx, open, ref))) report.released += 1;
  }

  const { items } = await listItems(ctx, repo, def, adapter, listOpts(ctx, repo));
  for (const item of items) {
    if (item.state === "review" && item.prState === "merged") {
      const done = await guarded(item.ref, () => settleAs(ctx, open, item, "merged", "The PR was merged.", prUrlOf(repo.nameWithOwner, item.pr)));
      if (done) report.completed += 1;
    } else if (item.state === "review" && item.prState === "closed") {
      const url = prUrlOf(repo.nameWithOwner, item.pr);
      const done = await guarded(item.ref, () => settleAs(ctx, open, item, "blocked", `PR ${url} was closed without merging.`, url));
      if (done) report.completed += 1;
    } else if (item.state === "epic") {
      try {
        const epic = await adapter.get(item.ref);
        const children = epic.children;
        if (children === null || children.done < children.total) continue;
        await withLock(ctx, "claims", async () => {
          await commentOnce(open, item.ref, `factory: epic complete (${children.total}/${children.total})`);
          if (!(await adapter.get(item.ref)).closed) await adapter.close(item.ref);
        });
        report.epicsClosed += 1;
      } catch (err) {
        if (err instanceof Fail && err.code === 51) throw err;
        report.warnings.push(`${item.ref}: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`);
      }
    }
  }
  return report;
}

function prUrlOf(nameWithOwner: string, pr: number | null): string {
  return pr === null ? "" : `https://github.com/${nameWithOwner}/pull/${pr}`;
}
