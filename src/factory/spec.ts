import { type Dirent, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Ajv2020, { type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import { parse } from "yaml";
import benchmarkSuite from "../../factory/schemas/benchmark-suite.schema.json";
import benchmarkTask from "../../factory/schemas/benchmark-task.schema.json";
import common from "../../factory/schemas/common.schema.json";
import scorerSchema from "../../factory/schemas/scorer.schema.json";
import { type Command, type Outcome, parseCommandArgs, resolveDir } from "./ctx.ts";

/**
 * Loader for the scorer and benchmark files of the Open Factory Spec v0.1 (`factory/`). This runtime
 * has no `factory.yaml` and no `workers/`: worker names resolve against `.rulesync/subagents/<name>.md`
 * next to the spec directory, scorers grade workers only, and a suite benchmarks one worker.
 */

export interface ScorerLabel {
  value: string;
  score: number;
  description?: string | null;
}

export interface Scorer {
  /** Directory name under `scorers/`. */
  slug: string;
  name: string;
  description: string;
  workers: string[];
  model: string;
  labels: ScorerLabel[];
  passingScore: number;
  /** Percentage of eligible runs to score, 0–100. */
  samplingRate: number;
  /** The Markdown body after the frontmatter. */
  rubric: string;
}

export interface WorkerConfig {
  model: string;
  thinking?: string;
  prewalkInto?: string;
}

export interface Configuration {
  name: string;
  worker: WorkerConfig;
}

export interface BenchTask {
  slug: string;
  title: string;
  prompt: string;
  successCriteria: string;
  /** `<owner>/<repo>` on github.com. */
  repo: string;
  sha: string;
  /** Repo-relative path of the plan file the bullet comes from. */
  planPath: string;
  bullet: number;
  /** Default branch the original run started from. */
  base: string;
}

export interface Suite {
  /** Directory name under `benchmarks/`. */
  slug: string;
  name: string;
  worker: string;
  correctnessModel: string;
  configurations: Configuration[];
  tasks: BenchTask[];
}

export interface SpecTree {
  scorers: Scorer[];
  suites: Suite[];
  /** `<path relative to the spec directory>: <message>`; empty when the tree is valid. */
  problems: string[];
}

type Json = Record<string, unknown>;

const isObj = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isStr = (value: unknown): value is string => typeof value === "string";
const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

interface Validators {
  scorer: ValidateFunction;
  suite: ValidateFunction;
  task: ValidateFunction;
}

let validators: Validators | undefined;

/** The schema files carry no `$id`; give each one so the relative `common.schema.json#/$defs/…` refs resolve. */
function compile(): Validators {
  if (validators !== undefined) return validators;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const files: Array<[string, object]> = [
    ["common.schema.json", common],
    ["scorer.schema.json", scorerSchema],
    ["benchmark-suite.schema.json", benchmarkSuite],
    ["benchmark-task.schema.json", benchmarkTask],
  ];
  for (const [file, schema] of files) ajv.addSchema({ ...schema, $id: `https://ofs.local/${file}` });
  const get = (file: string): ValidateFunction => {
    const validate = ajv.getSchema(`https://ofs.local/${file}`);
    if (validate === undefined) throw new Error(`schema ${file} did not compile`);
    return validate;
  };
  validators = {
    scorer: get("scorer.schema.json"),
    suite: get("benchmark-suite.schema.json"),
    task: get("benchmark-task.schema.json"),
  };
  return validators;
}

function describeError(error: ErrorObject): string {
  const extra = typeof error.params?.additionalProperty === "string" ? ` (${error.params.additionalProperty})` : "";
  return `${error.instancePath} ${error.message ?? "is invalid"}${extra}`.trim();
}

function schemaProblems(validate: ValidateFunction, data: unknown): string[] {
  if (validate(data)) return [];
  return [...new Set((validate.errors ?? []).map(describeError))];
}

/**
 * Split `---`-fenced YAML frontmatter from a Markdown file. `undefined` when the file does not start
 * with a `---` line or never closes it; empty frontmatter is `{}`. Throws when the YAML does not parse
 * (duplicate keys included).
 */
export function splitFrontmatter(text: string): { data: unknown; body: string } | undefined {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trimEnd() !== "---") return undefined;
  const close = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  if (close === -1) return undefined;
  const data = parse(lines.slice(1, close).join("\n")) as unknown;
  return { data: data ?? {}, body: lines.slice(close + 1).join("\n") };
}

function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}

/** A regular file; symlinks are not followed. */
function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

const SAFE_NAME = /^[\w.-]+$/;

/** `.rulesync/subagents/<name>.md` next to the spec directory. */
function workerFile(specDir: string, name: string): string {
  return join(specDir, "..", ".rulesync", "subagents", `${name}.md`);
}

function workerProblem(specDir: string, name: string): string | undefined {
  if (SAFE_NAME.test(name) && isFile(workerFile(specDir, name))) return undefined;
  return `worker ${name} has no .rulesync/subagents/${name}.md`;
}

function readText(path: string): { text: string } | { problem: string } {
  try {
    return { text: readFileSync(path, "utf8") };
  } catch (err) {
    return { problem: `unreadable: ${firstLine(err instanceof Error ? err.message : String(err))}` };
  }
}

function parseYamlFile(path: string): { data: unknown } | { problem: string } {
  const read = readText(path);
  if ("problem" in read) return read;
  try {
    return { data: parse(read.text) as unknown };
  } catch (err) {
    return { problem: `unparsable YAML: ${firstLine(err instanceof Error ? err.message : String(err))}` };
  }
}

function loadScorer(specDir: string, slug: string, rel: string, problems: string[]): Scorer | undefined {
  const add = (message: string): void => void problems.push(`${rel}: ${message}`);
  const read = readText(join(specDir, rel));
  if ("problem" in read) {
    add(read.problem);
    return undefined;
  }
  let split: ReturnType<typeof splitFrontmatter>;
  try {
    split = splitFrontmatter(read.text);
  } catch (err) {
    add(`unparsable frontmatter: ${firstLine(err instanceof Error ? err.message : String(err))}`);
    return undefined;
  }
  if (split === undefined) {
    add("unparsable frontmatter: the file must start with a --- line and close the frontmatter with ---");
    return undefined;
  }
  const schema = schemaProblems(compile().scorer, split.data);
  if (schema.length > 0) {
    for (const problem of schema) add(problem);
    return undefined;
  }
  const data = split.data as Json;
  const before = problems.length;
  const rubric = split.body.trim();
  if (rubric === "") add("rubric (the Markdown body) is empty");
  if (data.stages !== undefined || data.scopeMode !== undefined) add("this runtime scores workers only");
  const workers = Array.isArray(data.workers) ? (data.workers as string[]) : [];
  for (const worker of workers) {
    const problem = workerProblem(specDir, worker);
    if (problem !== undefined) add(problem);
  }
  if (!isStr(data.model)) add("model is required (there is no factory.yaml to inherit from)");
  const labels = data.labels as ScorerLabel[];
  const passingScore = data.passingScore as number;
  if (new Set(labels.map((label) => label.value)).size !== labels.length) add("label values must be unique");
  if (!labels.some((label) => label.score >= passingScore)) add("no label scores at or above passingScore");
  if (!labels.some((label) => label.score < passingScore)) add("no label scores below passingScore");
  if (problems.length > before) return undefined;
  return {
    slug,
    name: data.name as string,
    description: isStr(data.description) ? data.description : "",
    workers,
    model: data.model as string,
    labels,
    passingScore,
    samplingRate: typeof data.samplingRate === "number" ? data.samplingRate : 100,
    rubric,
  };
}

const GITHUB_REF = /^github\.com:([^\s/:@]+)\/([^\s/:@]+)@([0-9a-fA-F]{40})$/;

function loadTask(specDir: string, suiteSlug: string, slug: string, problems: string[]): BenchTask | undefined {
  const rel = `benchmarks/${suiteSlug}/tasks/${slug}.yaml`;
  const add = (message: string): void => void problems.push(`${rel}: ${message}`);
  const parsed = parseYamlFile(join(specDir, rel));
  if ("problem" in parsed) {
    add(parsed.problem);
    return undefined;
  }
  const schema = schemaProblems(compile().task, parsed.data);
  if (schema.length > 0) {
    for (const problem of schema) add(problem);
    return undefined;
  }
  const data = parsed.data as Json;
  const before = problems.length;
  const refs = Array.isArray(data.startingRepoRefs) ? data.startingRepoRefs : [];
  let github: RegExpExecArray | null = null;
  if (refs.length !== 1) add("startingRepoRefs must have exactly one entry");
  else {
    github = isStr(refs[0]) ? GITHUB_REF.exec(refs[0]) : null;
    if (github === null) add('startingRepoRefs entry must be "github.com:<owner>/<repo>@<40-hex sha>"');
  }
  const extension = isObj(data["x-omp"]) ? data["x-omp"] : {};
  const { planPath, bullet, base } = extension;
  if (!isStr(planPath) || planPath === "") add("x-omp.planPath is required (a string)");
  if (typeof bullet !== "number" || !Number.isInteger(bullet) || bullet < 1) {
    add("x-omp.bullet is required (a positive integer)");
  }
  if (!isStr(base) || base === "") add("x-omp.base is required (a string)");
  if (problems.length > before || github === null) return undefined;
  return {
    slug,
    title: data.title as string,
    prompt: data.prompt as string,
    successCriteria: data.successCriteria as string,
    repo: `${github[1]}/${github[2]}`,
    sha: (github[3] as string).toLowerCase(),
    planPath: planPath as string,
    bullet: bullet as number,
    base: base as string,
  };
}

function loadConfigurations(data: Json, worker: string, add: (message: string) => void): Configuration[] {
  const configurations: Configuration[] = [];
  const seen = new Set<string>();
  for (const configuration of (data.configurations ?? []) as Json[]) {
    const name = configuration.name as string;
    if (seen.has(name)) add(`duplicate configuration name "${name}"`);
    seen.add(name);
    const workers = Array.isArray(configuration.workers) ? (configuration.workers as Json[]) : [];
    const entry = workers[0];
    if (workers.length !== 1 || entry === undefined) {
      add(`configuration ${name} needs exactly one workers entry`);
      continue;
    }
    if (worker !== "" && entry.worker !== worker) {
      add(`configuration ${name}: the workers entry must name ${worker}`);
      continue;
    }
    const harness = isObj(entry.harness) ? entry.harness : undefined;
    if (harness !== undefined && harness.type !== "omp") {
      add(`configuration ${name}: harness.type must be omp`);
      continue;
    }
    const extension = isObj(entry["x-omp"]) ? entry["x-omp"] : {};
    const model = (harness?.model ?? entry.model) as string;
    const config: WorkerConfig = { model };
    let valid = true;
    for (const key of ["thinking", "prewalkInto"] as const) {
      const value = extension[key];
      if (value === undefined) continue;
      if (isStr(value) && value !== "") config[key] = value;
      else {
        add(`configuration ${name}: x-omp.${key} must be a string`);
        valid = false;
      }
    }
    if (valid) configurations.push({ name, worker: config });
  }
  return configurations;
}

/** The suite plus the task slugs it lists, in order. */
function loadSuite(
  specDir: string,
  slug: string,
  problems: string[],
): { suite: Suite; listed: string[] } | undefined {
  const rel = `benchmarks/${slug}/suite.yaml`;
  const add = (message: string): void => void problems.push(`${rel}: ${message}`);
  const parsed = parseYamlFile(join(specDir, rel));
  if ("problem" in parsed) {
    add(parsed.problem);
    return undefined;
  }
  const schema = schemaProblems(compile().suite, parsed.data);
  if (schema.length > 0) {
    for (const problem of schema) add(problem);
    return undefined;
  }
  const data = parsed.data as Json;
  const before = problems.length;
  let worker = "";
  if (data.stage !== undefined || data.scopeMode !== undefined) add("this runtime benchmarks one worker");
  else {
    worker = data.worker as string;
    const problem = workerProblem(specDir, worker);
    if (problem !== undefined) add(problem);
  }
  const listed = ((data.tasks ?? []) as string[]).slice();
  const present = entries(join(specDir, "benchmarks", slug, "tasks"))
    .filter((e) => e.isFile() && e.name.endsWith(".yaml"))
    .map((e) => e.name.slice(0, -".yaml".length));
  for (const task of listed) {
    if (!SAFE_NAME.test(task) || !present.includes(task)) add(`task ${task} has no tasks/${task}.yaml`);
  }
  for (const task of present) if (!listed.includes(task)) add(`tasks/${task}.yaml is not listed in tasks`);
  const configurations = loadConfigurations(data, worker, add);
  const model = isObj(data.correctnessScorer) ? data.correctnessScorer.model : undefined;
  if (!isStr(model)) add("correctnessScorer.model is required");
  if (problems.length > before) return undefined;
  const suite: Suite = {
    slug,
    name: data.name as string,
    worker,
    correctnessModel: model as string,
    configurations,
    tasks: [],
  };
  return { suite, listed };
}

/**
 * Read and validate every scorer and benchmark suite under `specDir`. A missing directory, or one
 * without `scorers/` and `benchmarks/`, is an empty valid tree.
 */
export async function loadSpec(specDir: string): Promise<SpecTree> {
  const problems: string[] = [];
  const scorers: Scorer[] = [];
  const scorerPaths = new Map<string, string>();
  for (const dir of entries(join(specDir, "scorers")).filter((e) => e.isDirectory())) {
    const rel = `scorers/${dir.name}/scorer.md`;
    if (!isFile(join(specDir, rel))) continue;
    const scorer = loadScorer(specDir, dir.name, rel, problems);
    if (scorer === undefined) continue;
    const other = scorerPaths.get(scorer.name);
    if (other !== undefined) problems.push(`${rel}: name "${scorer.name}" is also used by ${other}`);
    else {
      scorerPaths.set(scorer.name, rel);
      scorers.push(scorer);
    }
  }

  const suites: Suite[] = [];
  const suitePaths = new Map<string, string>();
  for (const dir of entries(join(specDir, "benchmarks")).filter((e) => e.isDirectory())) {
    const rel = `benchmarks/${dir.name}/suite.yaml`;
    if (!isFile(join(specDir, rel))) continue;
    const loaded = loadSuite(specDir, dir.name, problems);
    const tasks = new Map<string, BenchTask>();
    for (const file of entries(join(specDir, "benchmarks", dir.name, "tasks")).filter(
      (e) => e.isFile() && e.name.endsWith(".yaml"),
    )) {
      const slug = file.name.slice(0, -".yaml".length);
      const task = loadTask(specDir, dir.name, slug, problems);
      if (task !== undefined) tasks.set(slug, task);
    }
    if (loaded === undefined) continue;
    const { suite, listed } = loaded;
    const other = suitePaths.get(suite.name);
    if (other !== undefined) {
      problems.push(`${rel}: name "${suite.name}" is also used by ${other}`);
      continue;
    }
    suitePaths.set(suite.name, rel);
    suite.tasks = listed.flatMap((slug) => {
      const task = tasks.get(slug);
      return task === undefined ? [] : [task];
    });
    suites.push(suite);
  }
  return { scorers, suites, problems };
}

const USAGE = "usage: factory spec-check [--dir <dir>]";

export const specCheckCommand: Command = async (args, ctx): Promise<Outcome> => {
  const { values } = parseCommandArgs(args, USAGE, { dir: { type: "string" } }, { min: 0, max: 0 });
  const dir = typeof values.dir === "string" ? resolveDir(ctx, values.dir) : ctx.paths.spec;
  const spec = await loadSpec(dir);
  if (spec.problems.length > 0) {
    return { code: 4, lines: spec.problems.map((problem) => `SPEC: error ${problem}`), json: spec };
  }
  const tasks = spec.suites.reduce((sum, suite) => sum + suite.tasks.length, 0);
  return {
    code: 0,
    lines: [`SPEC: ok ${spec.scorers.length} scorers, ${spec.suites.length} suites, ${tasks} tasks`],
    json: spec,
  };
};
