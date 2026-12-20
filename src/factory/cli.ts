#!/usr/bin/env bun
import { adoptCommand } from "./adopt.ts";
import { benchCommand } from "./bench.ts";
import { briefCommand } from "./brief.ts";
import { type Command, type Ctx, defaultCtx, Fail } from "./ctx.ts";
import { doctorCommand } from "./doctor.ts";
import { fuelCommand } from "./fuel.ts";
import { gcCommand } from "./gc.ts";
import { sinkCommand } from "./sink-cli.ts";
import { mainHealthCommand, prLandCommand } from "./land.ts";
import { notifyCommand } from "./notify.ts";
import { planLintCommand, planPickCommand, planStateCommand } from "./plan.ts";
import { planImportCommand } from "./plan-import.ts";
import { riskCommand } from "./risk.ts";
import { scoreCommand } from "./score.ts";
import { scorecardCommand } from "./scorecard.ts";
import { specCheckCommand } from "./spec.ts";
import { statusCommand } from "./status.ts";

const COMMANDS: Record<string, Command> = {
  "plan-lint": planLintCommand,
  "plan-state": planStateCommand,
  "plan-import": planImportCommand,
  sink: sinkCommand,
  "plan-pick": planPickCommand,
  "pr-land": prLandCommand,
  "main-health": mainHealthCommand,
  fuel: fuelCommand,
  notify: notifyCommand,
  risk: riskCommand,
  status: statusCommand,
  doctor: doctorCommand,
  gc: gcCommand,
  scorecard: scorecardCommand,
  brief: briefCommand,
  adopt: adoptCommand,
  "spec-check": specCheckCommand,
  score: scoreCommand,
  bench: benchCommand,
};

const USAGE = `usage: factory <${Object.keys(COMMANDS).join("|")}> [--json] [args]`;

async function main(argv: string[], ctx: Ctx): Promise<number> {
  const [name, ...rest] = argv;
  const command = name === undefined ? undefined : COMMANDS[name];
  if (!command) {
    console.error(USAGE);
    return 2;
  }
  const json = rest.includes("--json");
  const args = rest.filter((a) => a !== "--json");
  try {
    const outcome = await command(args, ctx);
    if (json) console.log(JSON.stringify(outcome.json));
    else if (outcome.lines.length > 0) console.log(outcome.lines.join("\n"));
    return outcome.code;
  } catch (err) {
    const code = err instanceof Fail ? err.code : 1;
    const message = err instanceof Error ? err.message : String(err);
    if (json) console.log(JSON.stringify({ error: message, code }));
    else console.error(message);
    return code;
  }
}

process.exit(await main(process.argv.slice(2), defaultCtx()));
