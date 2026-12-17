import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRepo, mergeWatchdog, renderWatchdogEntry, type WatchdogEntry } from "./advisors.ts";

const repoRoot = join(import.meta.dir, "..");
const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Build a throwaway repo with skills `a` and `b` and one advisor. */
async function fixture(opts: { skills: string[]; autoload: string[] }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omp-skills-test-"));
  tempDirs.push(root);
  for (const name of ["a", "b"]) {
    const dir = join(root, ".rulesync", "skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Use when testing ${name}.\n---\n\n# ${name}\n`);
  }
  await mkdir(join(root, ".rulesync", "subagents"), { recursive: true });
  await writeFile(
    join(root, ".rulesync", "subagents", "demo.md"),
    [
      "---",
      "name: demo",
      "description: Demo advisor.",
      "omp:",
      `  autoloadSkills: [${opts.autoload.join(", ")}]`,
      "advisor:",
      `  skills: [${opts.skills.join(", ")}]`,
      "  watchdog:",
      "    name: Demo",
      "    instructions: Review things.",
      "---",
      "",
      "Prompt body.",
      "",
    ].join("\n"),
  );
  return root;
}

const generated: WatchdogEntry = {
  name: "Scalability",
  enabled: true,
  reviewMode: "agent-end",
  instructions: "generated\n",
};

describe("mergeWatchdog", () => {
  test("creates a roster that keeps omp's default advisor alive", () => {
    expect(mergeWatchdog(undefined, [generated], "w.yml")).toEqual({
      advisors: [{ name: "General" }, generated],
    });
  });

  test("replaces a matching entry in place, keeps the rest, and does not add General", () => {
    const existing = {
      instructions: "x",
      advisors: [{ name: "Architecture" }, { name: "scalability", enabled: false }],
    };
    const merged = mergeWatchdog(existing, [generated], "w.yml");
    expect(merged).toEqual({ instructions: "x", advisors: [{ name: "Architecture" }, generated] });
  });

  test("is idempotent", () => {
    const once = mergeWatchdog(undefined, [generated], "w.yml");
    expect(mergeWatchdog(once, [generated], "w.yml")).toEqual(once);
  });

  test("rejects a malformed advisors value and names the source", () => {
    expect(() => mergeWatchdog({ advisors: "oops" }, [generated], "/x/WATCHDOG.yml")).toThrow("/x/WATCHDOG.yml");
  });
});

describe("loadRepo", () => {
  test("flags omp.autoloadSkills that differs from advisor.skills in order", async () => {
    const root = await fixture({ skills: ["a", "b"], autoload: ["b", "a"] });
    const { errors } = await loadRepo(root);
    expect(errors.join("\n")).toContain("omp.autoloadSkills must equal advisor.skills");
  });

  test("flags a skill that does not exist", async () => {
    const root = await fixture({ skills: ["a", "nope"], autoload: ["a", "nope"] });
    const { errors } = await loadRepo(root);
    expect(errors.join("\n")).toContain('unknown skill "nope"');
  });

  test("accepts a consistent advisor", async () => {
    const root = await fixture({ skills: ["a", "b"], autoload: ["a", "b"] });
    const { errors, advisors } = await loadRepo(root);
    expect(errors).toEqual([]);
    expect(advisors.map((a) => a.name)).toEqual(["demo"]);
  });

  test("the real repo is valid and defines its advisors", async () => {
    const { errors, advisors } = await loadRepo(repoRoot);
    expect(errors).toEqual([]);
    expect(advisors.map((a) => a.name)).toEqual(["ddd-advisor", "eda-advisor", "scalability-advisor"]);
  });
});

describe("renderWatchdogEntry", () => {
  test("inlines every skill via @ imports in advisor.skills order", async () => {
    const { advisors } = await loadRepo(repoRoot);
    let count = 0;
    for (const advisor of advisors) {
      if (!advisor.watchdog) continue;
      const entry = renderWatchdogEntry(advisor);
      const imports = advisor.skills.map((s) => `@skills/${s}/SKILL.md`);
      expect(entry.instructions!.trimEnd().split("\n\n").slice(-imports.length)).toEqual(imports);
      count++;
    }
    expect(count).toBe(3);
  });
});
