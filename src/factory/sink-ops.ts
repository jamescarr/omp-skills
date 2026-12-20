import { type Ctx, Fail, type GhRepo, ghRepo } from "./ctx.ts";
import { adapterFor } from "./sink-adapter.ts";
import { findAnyPr, prVerdict } from "./sink-pr.ts";
import {
  appendLedger,
  canAdd,
  filedToday,
  type ListOptions,
  loadSink,
  type NewItem,
  readLedger,
  type SinkAdapter,
  type SinkDef,
} from "./sink.ts";

/** A sink opened for use: the factory's repository, the definition and the tracker adapter. */
export interface Open {
  repo: GhRepo;
  def: SinkDef;
  adapter: SinkAdapter;
}

export async function openSink(
  ctx: Ctx,
  spec: string,
  repoFlag: string | boolean | undefined,
  labels: string[] = [],
): Promise<Open> {
  const repo = await ghRepo(ctx, typeof repoFlag === "string" ? repoFlag : undefined);
  const def = await loadSink(ctx, repo, spec, labels);
  return { repo, def, adapter: adapterFor(ctx, repo, def) };
}

/** What `listItems` needs to see through a `factory:review` item to its PR. */
export function listOpts(ctx: Ctx, repo: GhRepo, epic?: string): ListOptions {
  return {
    epic,
    findPr: (branch) => findAnyPr(ctx, repo, branch),
    prVerdict: async (pr) => (await prVerdict(ctx, repo, pr)).verdict,
  };
}

/** `a,b` → `["a", "b"]`; anything that is not a string is empty. */
export function csv(value: string | boolean | undefined): string[] {
  if (typeof value !== "string") return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * Create an item in a sink: it needs somewhere to go (`canAdd`) and, when a role or worker files it (`by`), room in the
 * sink's daily quota. The quota bounds what the factory files without approval; an add from an owner session (no `by`)
 * is the approval, so it passes the quota and still writes the ledger row the quota and the brief count.
 */
export async function fileItem(
  ctx: Ctx,
  open: Open,
  input: NewItem,
  by: string | undefined,
): Promise<{ ref: string; url: string }> {
  const { repo, def, adapter } = open;
  if (!canAdd(def)) {
    throw new Fail(4, `ADD: error sink ${def.name} has no label, milestone or project to place new items in`);
  }
  if (by !== undefined) {
    const used = filedToday(readLedger(ctx), repo.nameWithOwner, def.name, ctx.now());
    if (used >= def.filedPerDay) throw new Fail(52, `ADD: quota ${def.name} ${used}/${def.filedPerDay} today`);
  }
  const body = `${input.body.trim()}\n\n_Filed by the factory (${by ?? "owner session"})._`;
  const created = await adapter.create({ ...input, body });
  appendLedger(ctx, { repo: repo.nameWithOwner, sink: def.name, ref: created.ref, event: "added", by });
  return created;
}
