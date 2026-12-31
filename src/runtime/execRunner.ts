import { spawn } from "child_process";
import { randomBytes } from "crypto";
import type { OutputRef } from "../types";
import type { OutputStore } from "./outputStore";
import { killProcessTree } from "./processTreeKiller";

export interface ExecRunnerOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  outputStore?: OutputStore;
  inlineOutputMaxBytes?: number;
  runId?: string;
}

export interface ExecRunnerResult {
  runId: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  outputRef?: OutputRef;
  spawnError?: string;
}

export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

export function buildPythonChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONUNBUFFERED: "1",
    PYTHON_COLORS: "0",
    NO_COLOR: "1",
  };
}

export async function runBoundedProcess(options: ExecRunnerOptions): Promise<ExecRunnerResult> {
  const runId = options.runId ?? `run_${randomBytes(4).toString("hex")}`;
  const inlineBudget = options.inlineOutputMaxBytes ?? 12288;
  const stdoutBudget = Math.max(1024, Math.floor(inlineBudget * 0.7));
  const stderrBudget = Math.max(1024, inlineBudget - stdoutBudget);
  const startMs = Date.now();

  const useSpill = Boolean(options.outputStore);
  const outCollector = useSpill ? options.outputStore!.createCollector(runId, "stdout", stdoutBudget) : null;
  const errCollector = useSpill ? options.outputStore!.createCollector(runId, "stderr", stderrBudget) : null;

  const fallbackOutChunks: Buffer[] = [];
  const fallbackErrChunks: Buffer[] = [];
  let fallbackOutBytes = 0;
  let fallbackErrBytes = 0;
  let fallbackTruncated = false;

  if (options.signal?.aborted) {
    return {
      runId,
      exitCode: null,
      stdout: "",
      stderr: "Execution aborted before start.",
      durationMs: 0,
      timedOut: false,
      aborted: true,
      truncated: false,
    };
  }

  return new Promise<ExecRunnerResult>((resolve) => {
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let spawnError: string | undefined;

    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: buildPythonChildEnv(options.env ?? process.env),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const finalize = async (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener("abort", onAbort);
      }

      let stdoutText: string;
      let stderrText: string;
      let truncated = fallbackTruncated;
      let outputRef: OutputRef | undefined;

      if (outCollector && errCollector && options.outputStore) {
        const [outRes, errRes] = await Promise.all([
          outCollector.finalize(runId, "stdout"),
          errCollector.finalize(runId, "stderr"),
        ]);
        stdoutText = outRes.text;
        stderrText = errRes.text;
        truncated = outRes.truncated || errRes.truncated;
        outputRef = options.outputStore.buildOutputRef(runId, outRes, errRes);
        if (truncated) {
          void options.outputStore.prune();
        }
      } else {
        stdoutText = Buffer.concat(fallbackOutChunks).toString("utf8");
        stderrText = Buffer.concat(fallbackErrChunks).toString("utf8");
      }

      resolve({
        runId,
        exitCode,
        stdout: stdoutText,
        stderr: stderrText,
        durationMs: Date.now() - startMs,
        timedOut,
        aborted,
        truncated,
        outputRef,
        spawnError,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child.pid ?? undefined);
    }, Math.max(250, options.timeoutMs));

    const onAbort = () => {
      aborted = true;
      void killProcessTree(child.pid ?? undefined);
    };
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      if (outCollector) {
        outCollector.push(chunk);
      } else if (fallbackOutBytes < inlineBudget) {
        const rem = inlineBudget - fallbackOutBytes;
        const slice = chunk.length <= rem ? chunk : chunk.subarray(0, rem);
        fallbackOutChunks.push(slice);
        fallbackOutBytes += slice.length;
        if (chunk.length > rem) fallbackTruncated = true;
      } else {
        fallbackTruncated = true;
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (errCollector) {
        errCollector.push(chunk);
      } else if (fallbackErrBytes < inlineBudget) {
        const rem = inlineBudget - fallbackErrBytes;
        const slice = chunk.length <= rem ? chunk : chunk.subarray(0, rem);
        fallbackErrChunks.push(slice);
        fallbackErrBytes += slice.length;
        if (chunk.length > rem) fallbackTruncated = true;
      } else {
        fallbackTruncated = true;
      }
    });

    child.on("error", (err) => {
      spawnError = err.message;
      void finalize(null);
    });

    child.on("close", (code) => {
      void finalize(code);
    });

    if (options.stdin !== undefined) {
      try {
        child.stdin.write(options.stdin, "utf8");
      } catch {
        // Ignore write errors if child exited quickly.
      }
    }
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
  });
}

/**
 * Simple helper for short internal probe commands (e.g. `py -0p`, `python --version`)
 * with tight byte cap and Windows UTF-8 env.
 */
export async function runQuickProbe(
  command: string,
  args: string[],
  timeoutMs = 5000,
  cwd?: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string }> {
  const res = await runBoundedProcess({
    command,
    args,
    cwd,
    timeoutMs,
    inlineOutputMaxBytes: 64 * 1024,
  });
  return {
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    timedOut: res.timedOut,
    error: res.spawnError,
  };
}
