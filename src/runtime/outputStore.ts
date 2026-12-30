import { mkdirSync, createWriteStream, type WriteStream } from "fs";
import { mkdir, readdir, readFile, rm, stat } from "fs/promises";
import { join } from "path";
import type { OutputRef } from "../types";

const MAX_SPILL_FILE_BYTES = 10 * 1024 * 1024; // 10 MB hard cap per stream file

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

export function budgetHeadTail(
  text: string,
  maxBytes: number,
  runId: string,
  streamName: "stdout" | "stderr",
  totalBytesOverride?: number,
): { text: string; truncated: boolean; omittedBytes: number } {
  const buf = Buffer.from(text, "utf8");
  const isOverflow = totalBytesOverride !== undefined && totalBytesOverride > buf.length;
  if (!isOverflow && buf.length <= maxBytes) {
    return { text, truncated: false, omittedBytes: 0 };
  }

  const headBytes = Math.floor(maxBytes * 0.6);
  const tailBytes = Math.max(0, maxBytes - headBytes - 160);

  let headEnd = Math.min(headBytes, buf.length);
  while (headEnd > 0 && (buf[headEnd]! & 0xc0) === 0x80) headEnd--;
  let tailStart = Math.max(headEnd, buf.length - tailBytes);
  while (tailStart < buf.length && (buf[tailStart]! & 0xc0) === 0x80) tailStart++;

  const head = buf.subarray(0, headEnd).toString("utf8");
  const tail = buf.subarray(tailStart).toString("utf8");
  const omittedBytes = isOverflow
    ? Math.max(0, totalBytesOverride - headEnd - (buf.length - tailStart))
    : buf.length - headEnd - (buf.length - tailStart);

  const marker = `\n[... ${omittedBytes} bytes omitted from ${streamName}; use python_read_output(runId="${runId}", stream="${streamName}") ...]\n`;
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    omittedBytes,
  };
}

/**
 * Bounded in-memory stream collector that spills directly to disk once the
 * in-memory budget is exceeded — prevents unbounded `stdout += chunk` RAM growth.
 */
export class BoundedStreamCollector {
  private readonly headCap: number;
  private readonly tailCap: number;
  private readonly spillPath: string;
  private readonly dir: string;

  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;
  private totalLines = 0;
  private spillStream: WriteStream | null = null;
  private spilled = false;
  private spillLimitReached = false;
  private closed = false;

  constructor(dir: string, runId: string, streamName: "stdout" | "stderr", inlineBudgetBytes: number) {
    this.dir = dir;
    this.spillPath = join(dir, `${runId}.${streamName}.log`);
    this.headCap = Math.max(1024, Math.floor(inlineBudgetBytes * 0.6));
    this.tailCap = Math.max(512, Math.floor(inlineBudgetBytes * 0.4));
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  getTotalLines(): number {
    return this.totalBytes === 0 ? 0 : this.totalLines + 1;
  }

  didSpill(): boolean {
    return this.spilled;
  }

  getSpillPath(): string | undefined {
    return this.spilled ? this.spillPath : undefined;
  }

  private ensureSpillStream(): WriteStream | null {
    if (this.spillStream) return this.spillStream;
    try {
      mkdirSync(this.dir, { recursive: true });
      const ws = createWriteStream(this.spillPath, { flags: "w" });
      for (const c of this.headChunks) ws.write(c);
      for (const c of this.tailChunks) ws.write(c);
      this.spillStream = ws;
      this.spilled = true;
      return ws;
    } catch {
      return null;
    }
  }

  push(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;

    this.totalBytes += chunk.length;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 10) this.totalLines++;
    }

    // If we already spilled, stream directly to disk (up to MAX_SPILL_FILE_BYTES).
    if (this.spilled) {
      if (!this.spillLimitReached && this.spillStream) {
        if (this.totalBytes <= MAX_SPILL_FILE_BYTES) {
          this.spillStream.write(chunk);
        } else {
          this.spillLimitReached = true;
          this.spillStream.write(Buffer.from("\n[... spill file cap reached (10 MB) ...]\n", "utf8"));
        }
      }
      this.appendTail(chunk);
      return;
    }

    // Still within in-memory head+tail budget?
    if (this.headBytes + chunk.length <= this.headCap) {
      this.headChunks.push(chunk);
      this.headBytes += chunk.length;
      return;
    }

    // Fill remaining head if partial
    let remainder = chunk;
    if (this.headBytes < this.headCap) {
      const need = this.headCap - this.headBytes;
      this.headChunks.push(chunk.subarray(0, need));
      this.headBytes += need;
      remainder = chunk.subarray(need);
    }

    // If tail fits without spilling yet, buffer in tail; once exceeded, open spill file!
    if (this.tailBytes + remainder.length <= this.tailCap) {
      this.tailChunks.push(remainder);
      this.tailBytes += remainder.length;
      return;
    }

    // Budget exceeded: spill existing head+tail to disk first, then write remainder.
    const ws = this.ensureSpillStream();
    if (ws) {
      ws.write(remainder);
    }
    this.appendTail(remainder);
  }

  private appendTail(chunk: Buffer): void {
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > this.tailCap && this.tailChunks.length > 0) {
      const excess = this.tailBytes - this.tailCap;
      const first = this.tailChunks[0]!;
      if (first.length <= excess) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }
  }

  async finalize(runId: string, streamName: "stdout" | "stderr"): Promise<{
    text: string;
    truncated: boolean;
    totalBytes: number;
    totalLines: number;
    spillPath?: string;
  }> {
    this.closed = true;
    if (this.spillStream) {
      await new Promise<void>((resolve) => {
        const ws = this.spillStream!;
        ws.end(() => resolve());
      });
      this.spillStream = null;
    }

    const headBuf = Buffer.concat(this.headChunks);
    const tailBuf = Buffer.concat(this.tailChunks);

    if (!this.spilled) {
      const full = Buffer.concat([headBuf, tailBuf]).toString("utf8");
      return {
        text: full,
        truncated: false,
        totalBytes: this.totalBytes,
        totalLines: this.totalBytes === 0 ? 0 : countLines(full),
      };
    }

    // Ensure valid UTF-8 boundaries when rendering head+tail inline.
    let headEnd = headBuf.length;
    while (headEnd > 0 && (headBuf[headEnd - 1]! & 0xc0) === 0x80) headEnd--;
    let tailStart = 0;
    while (tailStart < tailBuf.length && (tailBuf[tailStart]! & 0xc0) === 0x80) tailStart++;

    const headText = headBuf.subarray(0, headEnd).toString("utf8");
    const tailText = tailBuf.subarray(tailStart).toString("utf8");
    const omittedBytes = Math.max(0, this.totalBytes - headEnd - (tailBuf.length - tailStart));
    const marker = `\n[... ${omittedBytes} bytes omitted from ${streamName}; use python_read_output(runId="${runId}", stream="${streamName}") ...]\n`;

    return {
      text: `${headText}${marker}${tailText}`,
      truncated: true,
      totalBytes: this.totalBytes,
      totalLines: this.getTotalLines(),
      spillPath: this.spillPath,
    };
  }
}

export class OutputStore {
  private readonly dir: string;
  private readonly maxRuns: number;
  private readonly maxTotalBytes: number;

  constructor(dir: string, maxRuns = 50, maxTotalBytes = 20 * 1024 * 1024) {
    this.dir = dir;
    this.maxRuns = maxRuns;
    this.maxTotalBytes = maxTotalBytes;
  }

  getDirectory(): string {
    return this.dir;
  }

  createCollector(runId: string, streamName: "stdout" | "stderr", inlineBudgetBytes: number): BoundedStreamCollector {
    return new BoundedStreamCollector(this.dir, runId, streamName, inlineBudgetBytes);
  }

  buildOutputRef(
    runId: string,
    stdout: { totalBytes: number; totalLines: number; spillPath?: string },
    stderr: { totalBytes: number; totalLines: number; spillPath?: string },
  ): OutputRef | undefined {
    if (!stdout.spillPath && !stderr.spillPath) return undefined;
    return {
      runId,
      stdoutPath: stdout.spillPath,
      stderrPath: stderr.spillPath,
      stdoutBytes: stdout.totalBytes,
      stderrBytes: stderr.totalBytes,
      stdoutLines: stdout.totalLines,
      stderrLines: stderr.totalLines,
    };
  }

  async readSlice(options: {
    runId: string;
    stream: "stdout" | "stderr" | "both";
    startLine?: number;
    maxLines?: number;
    grep?: string;
  }): Promise<{
    ok: boolean;
    content?: string;
    totalLines?: number;
    returnedLines?: number;
    matchedLines?: number;
    error?: string;
  }> {
    const safeRunId = options.runId.replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeRunId) {
      return { ok: false, error: "Invalid runId." };
    }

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

    const loadStream = async (name: "stdout" | "stderr"): Promise<string | null> => {
      try {
        return await readFile(join(this.dir, `${safeRunId}.${name}.log`), "utf8");
      } catch {
        return null;
      }
    };

    let combined = "";
    if (options.stream === "stdout") {
      const data = await loadStream("stdout");
      if (data === null) return { ok: false, error: `No spilled stdout found for runId "${safeRunId}".` };
      combined = data;
    } else if (options.stream === "stderr") {
      const data = await loadStream("stderr");
      if (data === null) return { ok: false, error: `No spilled stderr found for runId "${safeRunId}".` };
      combined = data;
    } else {
      const [o, e] = await Promise.all([loadStream("stdout"), loadStream("stderr")]);
      if (o === null && e === null) {
        return { ok: false, error: `No spilled output found for runId "${safeRunId}".` };
      }
      if (o !== null) combined += o;
      if (e !== null) combined += `${combined ? "\n--- STDERR ---\n" : ""}${e}`;
    }

    const allLines = combined.split(/\r?\n/);
    const filtered = regex ? allLines.filter((line) => regex!.test(line)) : allLines;
    const slice = filtered.slice(startLine - 1, startLine - 1 + maxLines);

    return {
      ok: true,
      content: slice.join("\n"),
      totalLines: allLines.length,
      matchedLines: regex ? filtered.length : undefined,
      returnedLines: slice.length,
    };
  }

  async prune(): Promise<void> {
    try {
      const names = await readdir(this.dir);
      const runs = new Map<string, { mtimeMs: number; size: number; files: string[] }>();

      for (const name of names) {
        const match = name.match(/^([a-zA-Z0-9_-]+)\.(stdout|stderr)\.log$/);
        if (!match) continue;
        const runId = match[1]!;
        const fullPath = join(this.dir, name);
        const info = await stat(fullPath);
        const existing = runs.get(runId) ?? { mtimeMs: 0, size: 0, files: [] };
        existing.mtimeMs = Math.max(existing.mtimeMs, info.mtimeMs);
        existing.size += info.size;
        existing.files.push(fullPath);
        runs.set(runId, existing);
      }

      const sorted = [...runs.entries()].sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
      let keptRuns = 0;
      let totalBytes = 0;

      for (const [, entry] of sorted) {
        keptRuns++;
        totalBytes += entry.size;
        if (keptRuns > this.maxRuns || totalBytes > this.maxTotalBytes) {
          for (const file of entry.files) {
            await rm(file, { force: true });
          }
        }
      }
    } catch {
      // Ignore pruning errors.
    }
  }
}
