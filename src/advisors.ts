import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";

export type ReviewMode = "turn" | "agent-end";

/** One entry of omp's WATCHDOG.yml `advisors` list (subset of omp's `advisorEntrySchema`). */
export interface WatchdogEntry {
  name: string;
  enabled?: boolean;
  model?: string;
  tools?: string[];
  reviewMode?: ReviewMode;
  instructions?: string;
}

export interface AdvisorDefinition {
  /** Repo-relative path, e.g. `.rulesync/subagents/scalability-advisor.md`. */
  file: string;
  name: string;
  description: string;
  prompt: string;
  skills: string[];
  watchdog?: {
    name: string;
    enabled: boolean;
    reviewMode: ReviewMode;
    tools?: string[];
    model?: string;
    instructions: string;
  };
  hermes?: { bundle: boolean; description?: string };
}

export interface RepoState {
  skills: Map<string, { file: string; frontmatter: Record<string, unknown> }>;
  advisors: AdvisorDefinition[];
  errors: string[];
}

export interface HermesBundle {
  name: string;
  description: string;
  skills: string[];
  instruction: string;
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Copy of omp's `slugifyAdvisorName` (src/advisor/config.ts). */
export function slugifyAdvisorName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "advisor";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** The file must start with `---\n`; frontmatter ends at the next line that is exactly `---`. */
function splitFrontmatter(text: string): { frontmatter: string; body: string } {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  if (lines[0] !== "---") throw new Error("missing frontmatter: file must start with '---'");
  const end = lines.indexOf("---", 1);
  if (end === -1) throw new Error("unterminated frontmatter: no closing '---' line");
  return {
    frontmatter: lines.slice(1, end).join("\n"),
    body: lines.slice(end + 1).join("\n").trim(),
  };
}

function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const { frontmatter, body } = splitFrontmatter(text);
  const data: unknown = parse(frontmatter);
  if (!isPlainObject(data)) throw new Error("frontmatter must be a mapping");
  return { data, body };
}

async function scan(root: string, pattern: string): Promise<string[]> {
  const found: string[] = [];
  for await (const file of new Bun.Glob(pattern).scan({ cwd: root })) found.push(file);
  return found.sort();
}

/** Parse + validate a watchdog block. Pushes messages into `errors`; returns undefined when invalid. */
function readWatchdog(raw: unknown, errors: string[]): AdvisorDefinition["watchdog"] {
  if (!isPlainObject(raw)) {
    errors.push("advisor.watchdog must be a mapping");
    return undefined;
  }
  const before = errors.length;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) errors.push("advisor.watchdog.name is required");
  const instructions = typeof raw.instructions === "string" ? raw.instructions : "";
  if (!instructions.trim()) errors.push("advisor.watchdog.instructions is required");

  const reviewMode = raw.reviewMode ?? "turn";
  if (reviewMode !== "turn" && reviewMode !== "agent-end") {
    errors.push('advisor.watchdog.reviewMode must be "turn" or "agent-end"');
  }
  const enabled = raw.enabled ?? true;
  if (typeof enabled !== "boolean") errors.push("advisor.watchdog.enabled must be a boolean");
  if (raw.tools !== undefined && !isStringList(raw.tools)) {
    errors.push("advisor.watchdog.tools must be a list of strings");
  }
  if (raw.model !== undefined && typeof raw.model !== "string") {
    errors.push("advisor.watchdog.model must be a string");
  }
  if (errors.length > before) return undefined;

  return {
    name,
    enabled: enabled as boolean,
    reviewMode: reviewMode as ReviewMode,
    ...(raw.tools !== undefined && { tools: raw.tools as string[] }),
    ...(raw.model !== undefined && { model: raw.model as string }),
    instructions,
  };
}

export async function loadRepo(root: string): Promise<RepoState> {
  const skills: RepoState["skills"] = new Map();
  const advisors: AdvisorDefinition[] = [];
  const errors: string[] = [];

  for (const file of await scan(root, ".rulesync/skills/*/SKILL.md")) {
    const dir = basename(dirname(file));
    const fail = (msg: string) => errors.push(`${file}: ${msg}`);
    let data: Record<string, unknown>;
    try {
      data = parseFrontmatter(await Bun.file(join(root, file)).text()).data;
    } catch (err) {
      fail(err instanceof Error ? err.message.split("\n")[0]! : String(err));
      continue;
    }
    if (data.name !== dir || !SLUG.test(dir) || dir.length > 64) {
      fail("name must equal directory name and be lowercase-hyphenated (≤64)");
    }
    if (typeof data.description !== "string" || data.description.length < 1 || data.description.length > 1024) {
      fail("description must be 1-1024 characters");
    }
    skills.set(dir, { file, frontmatter: data });
  }

  const watchdogSlugs = new Map<string, string>();
  for (const file of await scan(root, ".rulesync/subagents/*.md")) {
    let data: Record<string, unknown>;
    let body: string;
    try {
      ({ data, body } = parseFrontmatter(await Bun.file(join(root, file)).text()));
    } catch (err) {
      errors.push(`${file}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
      continue;
    }
    if (!("advisor" in data)) continue;

    const own: string[] = [];
    const advisor = data.advisor;
    const name = typeof data.name === "string" ? data.name : "";
    const description = typeof data.description === "string" ? data.description.trim() : "";

    if (!SLUG.test(name)) own.push("name must be lowercase-hyphenated");
    if (!description || !body) own.push("description and prompt body are required");

    let skillNames: string[] = [];
    let watchdog: AdvisorDefinition["watchdog"];
    let hermes: AdvisorDefinition["hermes"];

    if (!isPlainObject(advisor)) {
      own.push("advisor must be a mapping");
    } else {
      const list = advisor.skills;
      if (!isStringList(list) || list.length === 0) {
        own.push("advisor.skills must be a non-empty list");
      } else {
        skillNames = list;
        for (const s of list) {
          if (!skills.has(s)) own.push(`advisor.skills references unknown skill "${s}"`);
        }
        const omp = data.omp;
        const autoload = isPlainObject(omp) ? omp.autoloadSkills : undefined;
        if (!isDeepStrictEqual(autoload, list)) own.push("omp.autoloadSkills must equal advisor.skills");
      }

      if (advisor.watchdog !== undefined) watchdog = readWatchdog(advisor.watchdog, own);

      if (advisor.hermes !== undefined) {
        const h = advisor.hermes;
        if (!isPlainObject(h)) {
          own.push("advisor.hermes must be a mapping");
        } else {
          if (h.bundle !== undefined && typeof h.bundle !== "boolean") {
            own.push("advisor.hermes.bundle must be a boolean");
          }
          if (h.description !== undefined && typeof h.description !== "string") {
            own.push("advisor.hermes.description must be a string");
          }
          hermes = {
            bundle: h.bundle === true,
            ...(typeof h.description === "string" && { description: h.description }),
          };
        }
      }
    }

    if (watchdog) {
      const slug = slugifyAdvisorName(watchdog.name);
      if (watchdogSlugs.has(slug)) own.push(`duplicate watchdog advisor slug "${slug}"`);
      else watchdogSlugs.set(slug, file);
    }

    if (own.length > 0) {
      errors.push(...own.map((m) => `${file}: ${m}`));
      continue;
    }
    advisors.push({
      file,
      name,
      description,
      prompt: body,
      skills: skillNames,
      ...(watchdog && { watchdog }),
      ...(hermes && { hermes }),
    });
  }

  return { skills, advisors, errors };
}

/**
 * Build the WATCHDOG.yml entry. omp expands `@` imports relative to the WATCHDOG.yml directory,
 * so `@skills/<s>/SKILL.md` resolves to `~/.omp/agent/skills/<s>/SKILL.md` (written by rulesync).
 */
export function renderWatchdogEntry(def: AdvisorDefinition): WatchdogEntry {
  const w = def.watchdog;
  if (!w) throw new Error(`${def.file}: advisor has no watchdog block`);
  const imports = def.skills.map((s) => `@skills/${s}/SKILL.md`).join("\n\n");
  return {
    name: w.name,
    enabled: w.enabled,
    reviewMode: w.reviewMode,
    ...(w.tools && { tools: w.tools }),
    ...(w.model && { model: w.model }),
    instructions: `${w.instructions.trimEnd()}\n\n${imports}\n`,
  };
}

/**
 * Upsert generated entries into an existing WATCHDOG.yml document. Never deletes entries.
 * omp drops its built-in default advisor once any roster entry exists, so an empty roster
 * gets an explicit `General` entry first to keep that default alive.
 */
export function mergeWatchdog(
  existing: unknown,
  generated: WatchdogEntry[],
  sourceLabel: string,
): Record<string, unknown> {
  const doc = existing ?? {};
  if (!isPlainObject(doc) || (doc.advisors !== undefined && !Array.isArray(doc.advisors))) {
    throw new Error(`${sourceLabel}: expected a mapping with an 'advisors' list; fix or move it, then rerun`);
  }

  const roster: unknown[] = Array.isArray(doc.advisors) ? [...doc.advisors] : [];
  if (roster.length === 0) roster.push({ name: "General" });

  for (const entry of generated) {
    const slug = slugifyAdvisorName(entry.name);
    const index = roster.findIndex(
      (e) => isPlainObject(e) && typeof e.name === "string" && slugifyAdvisorName(e.name) === slug,
    );
    if (index === -1) roster.push(entry);
    else roster[index] = entry;
  }
  return { ...doc, advisors: roster };
}

export function renderBundle(def: AdvisorDefinition): HermesBundle {
  return {
    name: def.name,
    description: def.hermes?.description ?? def.description,
    skills: def.skills,
    instruction: def.prompt,
  };
}
