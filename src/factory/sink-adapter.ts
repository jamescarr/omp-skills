import type { Ctx, GhRepo } from "./ctx.ts";
import type { SinkAdapter, SinkDef } from "./sink.ts";
import { githubAdapter } from "./sink-github.ts";
import { linearAdapter } from "./sink-linear.ts";

/** The adapter for a sink's tracker. `repo` is the factory's own checkout (where PRs go and `gh` authenticates). */
export function adapterFor(ctx: Ctx, repo: Pick<GhRepo, "root" | "nameWithOwner">, def: SinkDef): SinkAdapter {
  return def.kind === "github" ? githubAdapter(ctx, repo, def) : linearAdapter(ctx, repo, def);
}
