import { existsSync, readFileSync } from "node:fs";
import { afterEach, expect, test } from "bun:test";
import ext, {
  addArgs,
  factoryBin,
  reportArgs,
  toolsFor,
  type ExecResult,
  type PiLike,
  type ToolDef,
  type ZodLike,
} from "../../omp/extensions/factory-sink.ts";

const chain = (): ZodLike => {
  const self: ZodLike = { describe: () => self, optional: () => self, int: () => self };
  return self;
};
const zod = {
  object: () => chain(),
  string: chain,
  number: chain,
  boolean: chain,
  enum: () => chain(),
  array: () => chain(),
};

interface FakePi extends PiLike {
  handlers: Map<string, (event: unknown, ctx: { agent?: { kind?: string; name?: string } }) => Promise<unknown>>;
  tools: ToolDef[];
  calls: Array<{ command: string; args: string[] }>;
}

function fakePi(run: (args: string[]) => ExecResult): FakePi {
  const pi: FakePi = {
    handlers: new Map(),
    tools: [],
    calls: [],
    zod,
    on(event, handler) {
      pi.handlers.set(event, handler);
    },
    registerTool(tool) {
      pi.tools.push(tool);
    },
    async exec(command, args) {
      pi.calls.push({ command, args });
      return run(args);
    },
  };
  return pi;
}

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
const sinkWorker = { kind: "sub", name: "sink-worker" };
const originalBin = process.env.FACTORY_BIN;

afterEach(() => {
  if (originalBin === undefined) delete process.env.FACTORY_BIN;
  else process.env.FACTORY_BIN = originalBin;
});

test("toolsFor gives each sink agent its own tool and nothing else", () => {
  expect(toolsFor(sinkWorker)).toEqual(["sink_report"]);
  expect(toolsFor({ kind: "sub", name: "factory-inspector" })).toEqual(["sink_add"]);
  expect(toolsFor({ kind: "sub", name: "plan-worker" })).toEqual([]);
  expect(toolsFor({ kind: "main", name: "sink-worker" })).toEqual([]);
  expect(toolsFor(undefined)).toEqual([]);
});

test("reportArgs carries a merged outcome with its PR, sha and summary file", () => {
  const args = reportArgs(
    { repo: "/r", sink: "factory", ref: "12", outcome: "merged", pr: 7, sha: "abc123" },
    { summary: "/tmp/s" },
  );
  expect(args).toEqual([
    "sink", "report", "factory", "12", "--repo", "/r", "--outcome", "merged",
    "--pr", "7", "--sha", "abc123", "--summary-file", "/tmp/s",
  ]);
});

test("reportArgs passes a split with its follow-up file", () => {
  const args = reportArgs({ repo: "/r", sink: "factory", ref: "12", outcome: "split" }, { followUps: "/tmp/f.json" });
  expect(args).toEqual(["sink", "report", "factory", "12", "--repo", "/r", "--outcome", "split", "--follow-ups-file", "/tmp/f.json"]);
});

test("addArgs files an epic under a parent with ordering and marks the inspector as author", () => {
  const args = addArgs(
    { repo: "/r", sink: "factory", title: "Launch", epic: true, parent: "12", after: ["SAN-1", "o/r#2"] },
    "/tmp/body",
  );
  expect(args).toEqual([
    "sink", "add", "factory", "--repo", "/r", "--title", "Launch", "--body-file", "/tmp/body",
    "--epic", "--parent", "12", "--after", "SAN-1,o/r#2", "--by", "factory-inspector",
  ]);
});

test("session_start registers only the tool the agent is allowed to call", async () => {
  const pi = fakePi(() => ok());
  ext(pi);
  await pi.handlers.get("session_start")?.({}, { agent: sinkWorker });
  expect(pi.tools.map((t) => t.name)).toEqual(["sink_report"]);
  expect(pi.tools[0]?.loadMode).toBe("essential");
});

test("sink_report runs the factory CLI, returns its last line and removes its temp files", async () => {
  process.env.FACTORY_BIN = "/bin/factory-test";
  let bodyPath = "";
  const pi = fakePi((args) => {
    bodyPath = args[args.indexOf("--summary-file") + 1] ?? "";
    expect(readFileSync(bodyPath, "utf8")).toBe("did it");
    return ok("REPORT: recorded 12 merged\n");
  });
  ext(pi);
  await pi.handlers.get("session_start")?.({}, { agent: sinkWorker });
  const tool = pi.tools[0];
  const result = await tool?.execute("id", { repo: "/r", sink: "factory", ref: "12", outcome: "done", summary: "did it" }, undefined);

  expect(pi.calls[0]?.command).toBe(factoryBin());
  expect(factoryBin()).toBe("/bin/factory-test");
  expect(result).toEqual({ content: [{ type: "text", text: "REPORT: recorded 12 merged" }], details: { code: 0 } });
  expect(existsSync(bodyPath)).toBe(false);
});

test("sink_add throws the CLI's stderr so the model corrects its arguments", async () => {
  const pi = fakePi(() => ({ code: 4, stdout: "", stderr: "ADD: error no Done when line" }));
  ext(pi);
  await pi.handlers.get("session_start")?.({}, { agent: { kind: "sub", name: "factory-inspector" } });
  const tool = pi.tools[0];
  await expect(
    tool?.execute("id", { repo: "/r", sink: "factory", title: "x", body: "no criteria" }, undefined),
  ).rejects.toThrow("ADD: error no Done when line");
});

test("tool_call adds the item-text warning to a sink worker's factory sink show, and nothing else", async () => {
  const pi = fakePi(() => ok());
  ext(pi);
  const hook = pi.handlers.get("tool_call");
  const show = await hook?.({ toolName: "bash", input: { command: "factory sink show factory 12 --repo /r" } }, { agent: sinkWorker });
  expect(show).toEqual({
    additionalContext: expect.stringContaining("tracker text written outside this session"),
  });
  expect(await hook?.({ toolName: "bash", input: { command: "git status" } }, { agent: sinkWorker })).toBeUndefined();
  expect(
    await hook?.({ toolName: "bash", input: { command: "factory sink show factory 12" } }, { agent: { kind: "sub", name: "plan-worker" } }),
  ).toBeUndefined();
});
