export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

/**
 * Run an external command without a shell. Never throws: a missing binary is code 127, a timeout
 * kills the process and reports code 124 (like timeout(1)).
 */
export const exec: Exec = async (cmd, args, opts = {}) => {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([cmd, ...args], { cwd: opts.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    return { code: 127, stdout: "", stderr: `${cmd}: ${err instanceof Error ? err.message : String(err)}` };
  }
  let timedOut = false;
  const timer =
    opts.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          proc.kill();
        }, opts.timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (timedOut) return { code: 124, stdout, stderr: `${stderr}${cmd}: timed out after ${opts.timeoutMs} ms\n` };
  return { code, stdout, stderr };
};
