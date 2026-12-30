import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { randomBytes } from "crypto";
import type { JobStatus, JobSummary } from "../types";
import { buildPythonChildEnv } from "./execRunner";
import type { OutputStore } from "./outputStore";
import { killProcessTree, killProcessTreeSync } from "./processTreeKiller";

const MAX_JOB_BUFFER_BYTES = 512 * 1024; // 512 KB per stream in memory (8 GB RAM safeguard)
const MAX_RETAINED_FINISHED_JOBS = 20;
export const MAX_CONCURRENT_JOBS = 4;

interface InternalJob {
  jobId: string;
  runId: string;
  commandPreview: string;
  cwd: string;
  child: ChildProcessWithoutNullStreams;
  pid: number | null;
  status: JobStatus;
  startedAt: number;
  endedAt?: number;
  exitCode: number | null;
  stdoutChunks: Buffer[];
  stdoutBytes: number;
  stderrChunks: Buffer[];
  stderrBytes: number;
  stdoutTotalBytes: number;
  stderrTotalBytes: number;
  timer?: NodeJS.Timeout;
  donePromise: Promise<void>;
}

function appendCappedBuffer(chunks: Buffer[], current: number, data: Buffer): number {
  if (current >= MAX_JOB_BUFFER_BYTES) return current;
  const remaining = MAX_JOB_BUFFER_BYTES - current;
  const slice = data.length <= remaining ? data : data.subarray(0, remaining);
  chunks.push(slice);
  return current + slice.length;
}

export class JobManager {
  private readonly jobs = new Map<string, InternalJob>();
  private readonly getOutputStore: () => OutputStore;
  private readonly maxConcurrentJobs: number;

  constructor(options: { getOutputStore: () => OutputStore; maxConcurrentJobs?: number }) {
    this.getOutputStore = options.getOutputStore;
    this.maxConcurrentJobs = Math.max(1, options.maxConcurrentJobs ?? MAX_CONCURRENT_JOBS);
  }

  private toSummary(job: InternalJob): JobSummary {
    return {
      jobId: job.jobId,
      runId: job.runId,
      commandPreview: job.commandPreview,
      cwd: job.cwd,
      pid: job.pid,
      status: job.status,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      exitCode: job.exitCode,
      stdoutBytes: job.stdoutTotalBytes,
      stderrBytes: job.stderrTotalBytes,
    };
  }

  listJobs(): JobSummary[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((j) => this.toSummary(j));
  }

  findJob(id: string): InternalJob | undefined {
    const direct = this.jobs.get(id);
    if (direct) return direct;
    for (const job of this.jobs.values()) {
      if (job.runId === id) return job;
    }
    return undefined;
  }

  private pruneOldJobs(): void {
    const finished = [...this.jobs.values()]
      .filter((j) => j.status !== "running")
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    for (let i = MAX_RETAINED_FINISHED_JOBS; i < finished.length; i++) {
      this.jobs.delete(finished[i]!.jobId);
    }
  }

  async startJob(options: {
    interpreter: string;
    args: string[];
    commandPreview: string;
    cwd: string;
    timeoutSeconds: number;
    stdin?: string;
    yieldMs?: number;
    runId?: string;
  }): Promise<{
    job: JobSummary;
    stdout: string;
    stderr: string;
    finishedEarly: boolean;
  }> {
    const runningCount = [...this.jobs.values()].filter((j) => j.status === "running").length;
    if (runningCount >= this.maxConcurrentJobs) {
      throw new Error(
        `Max concurrent background jobs reached (${runningCount}/${this.maxConcurrentJobs}). ` +
          `Wait for an active job to finish or kill one with python_job(action='kill') first.`,
      );
    }

    const jobId = `job_${randomBytes(4).toString("hex")}`;
    const runId = options.runId ?? jobId;

    const child = spawn(options.interpreter, options.args, {
      cwd: options.cwd,
      env: buildPythonChildEnv(process.env),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    const job: InternalJob = {
      jobId,
      runId,
      commandPreview: options.commandPreview.replace(/\s+/g, " ").trim().slice(0, 120),
      cwd: options.cwd,
      child,
      pid: child.pid ?? null,
      status: "running",
      startedAt: Date.now(),
      exitCode: null,
      stdoutChunks: [],
      stdoutBytes: 0,
      stderrChunks: [],
      stderrBytes: 0,
      stdoutTotalBytes: 0,
      stderrTotalBytes: 0,
      donePromise,
    };

    child.stdout.on("data", (chunk: Buffer) => {
      job.stdoutTotalBytes += chunk.length;
      job.stdoutBytes = appendCappedBuffer(job.stdoutChunks, job.stdoutBytes, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      job.stderrTotalBytes += chunk.length;
      job.stderrBytes = appendCappedBuffer(job.stderrChunks, job.stderrBytes, chunk);
    });

    const finalize = (status: JobStatus, code: number | null) => {
      if (job.status !== "running") return;
      if (job.timer) clearTimeout(job.timer);
      job.status = status;
      job.endedAt = Date.now();
      job.exitCode = code;
      this.pruneOldJobs();
      resolveDone();
    };

    child.on("close", (code) => {
      finalize(code === 0 ? "completed" : "failed", code);
    });
    child.on("error", () => {
      finalize("failed", 1);
    });

    if (options.stdin !== undefined) {
      try {
        child.stdin.write(options.stdin, "utf8");
      } catch {
        // ignore
      }
    }

    const timeoutMs = Math.max(1000, options.timeoutSeconds * 1000);
    job.timer = setTimeout(() => {
      if (job.status === "running") {
        void killProcessTree(job.pid ?? undefined);
        finalize("timed_out", null);
      }
    }, timeoutMs);

    this.jobs.set(jobId, job);

    let finishedEarly = false;
    if (options.yieldMs && options.yieldMs > 0) {
      const waitMs = Math.min(options.yieldMs, timeoutMs);
      await Promise.race([
        donePromise.then(() => {
          finishedEarly = true;
        }),
        new Promise<void>((r) => setTimeout(r, waitMs)),
      ]);
    }

    // Touch output store so callers know where spilled outputs live.
    void this.getOutputStore();

    return {
      job: this.toSummary(job),
      stdout: Buffer.concat(job.stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(job.stderrChunks).toString("utf8"),
      finishedEarly,
    };
  }

  getJobStatus(jobId: string): { ok: boolean; job?: JobSummary; error?: string } {
    const job = this.findJob(jobId);
    if (!job) return { ok: false, error: `Job "${jobId}" not found.` };
    return { ok: true, job: this.toSummary(job) };
  }

  readJobOutputSlice(
    id: string,
    options: {
      stream: "stdout" | "stderr" | "both";
      startLine?: number;
      maxLines?: number;
      grep?: string;
    },
  ): {
    ok: boolean;
    content?: string;
    totalLines?: number;
    returnedLines?: number;
    matchedLines?: number;
    jobId?: string;
    jobStatus?: JobStatus;
    error?: string;
  } {
    const job = this.findJob(id);
    if (!job) return { ok: false, error: `No job found for "${id}".` };

    const startLine = Math.max(1, options.startLine ?? 1);
    const maxLines = Math.max(1, Math.min(500, options.maxLines ?? 120));

    let regex: RegExp | undefined;
    if (options.grep) {
      try {
        regex = new RegExp(options.grep, "i");
      } catch (err) {
        return { ok: false, error: `Invalid grep regex: ${(err as Error).message}` };
      }
    }

    const stdout = Buffer.concat(job.stdoutChunks).toString("utf8");
    const stderr = Buffer.concat(job.stderrChunks).toString("utf8");
    let combined = "";
    if (options.stream === "stdout") {
      combined = stdout;
    } else if (options.stream === "stderr") {
      combined = stderr;
    } else {
      combined = stdout + (stderr ? `${stdout ? "\n--- STDERR ---\n" : ""}${stderr}` : "");
    }

    const allLines = combined ? combined.split(/\r?\n/) : [];
    const filtered = regex ? allLines.filter((line) => regex!.test(line)) : allLines;
    const slice = filtered.slice(startLine - 1, startLine - 1 + maxLines);

    return {
      ok: true,
      content: slice.join("\n"),
      totalLines: allLines.length,
      matchedLines: regex ? filtered.length : undefined,
      returnedLines: slice.length,
      jobId: job.jobId,
      jobStatus: job.status,
    };
  }

  writeStdin(jobId: string, input: string, closeStdin = false): { ok: boolean; error?: string } {
    const job = this.findJob(jobId);
    if (!job) return { ok: false, error: `Job "${jobId}" not found.` };
    if (job.status !== "running") {
      return { ok: false, error: `Job "${jobId}" is not running (status: ${job.status}).` };
    }
    try {
      job.child.stdin.write(input, "utf8");
      if (closeStdin) {
        job.child.stdin.end();
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async killJob(jobId: string): Promise<{ ok: boolean; job?: JobSummary; error?: string }> {
    const job = this.findJob(jobId);
    if (!job) return { ok: false, error: `Job "${jobId}" not found.` };
    if (job.status === "running") {
      if (job.timer) clearTimeout(job.timer);
      job.status = "killed";
      job.endedAt = Date.now();
      await killProcessTree(job.pid ?? undefined);
      this.pruneOldJobs();
    }
    return { ok: true, job: this.toSummary(job) };
  }

  async dispose(): Promise<void> {
    const running = [...this.jobs.values()].filter((j) => j.status === "running");
    await Promise.all(running.map((j) => this.killJob(j.jobId)));
  }

  disposeSync(): void {
    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        if (job.timer) clearTimeout(job.timer);
        job.status = "killed";
        job.endedAt = Date.now();
        if (job.pid) {
          killProcessTreeSync(job.pid);
        } else {
          try {
            job.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
  }
}
