import { existsSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export type Emit = (path: string, content: string) => Promise<void>;

/**
 * Install the files rulesync does not generate: omp's RULES.md, omp extensions, the `factory`
 * launcher, and the synced commit (`factory doctor` compares it with HEAD).
 * Missing sources are skipped silently.
 */
export async function installStatic(repoRoot: string, emit: Emit, dryRun: boolean): Promise<void> {
  const agentDir = join(homedir(), ".omp", "agent");

  const rules = join(repoRoot, "omp", "RULES.md");
  if (existsSync(rules)) await emit(join(agentDir, "RULES.md"), await Bun.file(rules).text());

  const extensions = join(repoRoot, "omp", "extensions");
  if (existsSync(extensions)) {
    const files: string[] = [];
    for await (const file of new Bun.Glob("*.ts").scan({ cwd: extensions })) files.push(file);
    for (const file of files.sort()) {
      await emit(join(agentDir, "extensions", basename(file)), await Bun.file(join(extensions, file)).text());
    }
  }

  const factoryCli = join(repoRoot, "src", "factory", "cli.ts");
  if (existsSync(factoryCli)) {
    const launcher = join(homedir(), ".local", "bin", "factory");
    await emit(launcher, `#!/bin/sh\nexec bun "${factoryCli}" "$@"\n`);
    if (!dryRun) await chmod(launcher, 0o755);
  }

  const head = Bun.spawnSync(["git", "-C", repoRoot, "rev-parse", "HEAD"]);
  if (head.exitCode === 0) {
    await emit(join(homedir(), ".local", "state", "factory", "last-sync"), head.stdout.toString());
  }
}
