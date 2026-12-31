import { randomBytes } from "crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "fs/promises";
import { basename, dirname, join } from "path";
import { runQuickProbe, stripAnsi } from "../runtime/execRunner";
import { isPythonSyntaxFile } from "../security/safePaths";

export interface SyntaxCheckResult {
  ok: boolean;
  error?: string;
}

const SYNTAX_CHECK_SCRIPT = [
  "import ast, sys",
  "path, label = sys.argv[1], sys.argv[2]",
  "try:",
  "    with open(path, 'r', encoding='utf-8') as f:",
  "        src = f.read()",
  "    ast.parse(src, filename=label)",
  "except SyntaxError as exc:",
  "    line = exc.lineno if exc.lineno is not None else '?'",
  "    sys.stderr.write(f'SyntaxError at {label} line {line}: {exc.msg}')",
  "    sys.exit(1)",
  "except Exception as exc:",
  "    sys.stderr.write(f'{type(exc).__name__} at {label}: {exc}')",
  "    sys.exit(1)",
].join("\n");

export async function validatePythonSyntaxFile(
  interpreter: string,
  filePath: string,
  logicalFileName?: string,
): Promise<SyntaxCheckResult> {
  const label = logicalFileName ? basename(logicalFileName) : basename(filePath);
  const res = await runQuickProbe(
    interpreter,
    ["-I", "-S", "-c", SYNTAX_CHECK_SCRIPT, filePath, label],
    5000,
  );
  if (res.exitCode === 0) {
    return { ok: true };
  }
  const rawErr = stripAnsi(res.stderr || res.stdout || res.error || "Python syntax validation failed.").trim();
  const cleanErr = rawErr.split(filePath).join(label).split(basename(filePath)).join(label);
  return {
    ok: false,
    error: cleanErr,
  };
}

/**
 * Generates a concise unified-style diff showing changed hunks with 2 lines of context.
 */
export function buildUnifiedDiff(
  fileName: string,
  oldText: string,
  newText: string,
  maxLines = 80,
): string {
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);

  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  if (start === oldLines.length && start === newLines.length) {
    return "(no changes)";
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }

  const ctx = 2;
  const hunkOldStart = Math.max(0, start - ctx);
  const hunkOldEnd = Math.min(oldLines.length - 1, oldEnd + ctx);
  const hunkNewStart = Math.max(0, start - ctx);
  const hunkNewEnd = Math.min(newLines.length - 1, newEnd + ctx);

  const oldCount = hunkOldEnd - hunkOldStart + 1;
  const newCount = hunkNewEnd - hunkNewStart + 1;

  const lines: string[] = [
    `--- a/${fileName}`,
    `+++ b/${fileName}`,
    `@@ -${hunkOldStart + 1},${oldCount} +${hunkNewStart + 1},${newCount} @@`,
  ];

  for (let i = hunkOldStart; i < start; i++) lines.push(` ${oldLines[i]}`);
  for (let i = start; i <= oldEnd; i++) lines.push(`-${oldLines[i]}`);
  for (let i = start; i <= newEnd; i++) lines.push(`+${newLines[i]}`);
  for (let i = oldEnd + 1; i <= hunkOldEnd; i++) lines.push(` ${oldLines[i]}`);

  if (lines.length > maxLines) {
    return `${lines.slice(0, maxLines).join("\n")}\n... (${lines.length - maxLines} more diff lines truncated)`;
  }
  return lines.join("\n");
}

export interface AtomicWriteResult {
  ok: boolean;
  filePath: string;
  bytesWritten?: number;
  syntaxChecked: boolean;
  rolledBack: boolean;
  error?: string;
}

/**
 * Atomically writes `content` to `filePath`:
 * 1. Creates temp file in the SAME directory as `filePath` (never %TEMP%).
 * 2. If `validateSyntax` is true AND target is `.py`/`.pyi`, validates syntax before rename.
 * 3. Renames temp file over target atomically; cleans up temp file in `finally`.
 */
export async function atomicWriteFile(
  filePath: string,
  content: string,
  options: {
    interpreter?: string;
    validateSyntax?: boolean;
  } = {},
): Promise<AtomicWriteResult> {
  const dir = dirname(filePath);
  const shouldCheck = Boolean(options.validateSyntax && options.interpreter && isPythonSyntaxFile(filePath));
  const tmpName = `.${basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const tmpPath = join(dir, tmpName);
  let renamed = false;

  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmpPath, content, "utf8");

    if (shouldCheck && options.interpreter) {
      const check = await validatePythonSyntaxFile(options.interpreter, tmpPath, basename(filePath));
      if (!check.ok) {
        return {
          ok: false,
          filePath,
          syntaxChecked: true,
          rolledBack: true,
          error: `Syntax check failed; original file untouched. ${check.error}`,
        };
      }
    }

    await rename(tmpPath, filePath);
    renamed = true;
    return {
      ok: true,
      filePath,
      bytesWritten: Buffer.byteLength(content, "utf8"),
      syntaxChecked: shouldCheck,
      rolledBack: false,
    };
  } catch (err) {
    return {
      ok: false,
      filePath,
      syntaxChecked: shouldCheck,
      rolledBack: true,
      error: (err as Error).message,
    };
  } finally {
    if (!renamed) {
      try {
        await unlink(tmpPath);
      } catch {
        // Temp file may not have been created or already removed.
      }
    }
  }
}

export interface EditResult {
  ok: boolean;
  filePath: string;
  mode: "replace" | "lines";
  replacements?: number;
  diff?: string;
  syntaxChecked: boolean;
  rolledBack: boolean;
  error?: string;
}

export async function editFileByReplace(
  filePath: string,
  find: string,
  replace: string,
  options: {
    replaceAll?: boolean;
    interpreter?: string;
    validateSyntax?: boolean;
  } = {},
): Promise<EditResult> {
  if (!find) {
    return {
      ok: false,
      filePath,
      mode: "replace",
      syntaxChecked: false,
      rolledBack: false,
      error: "'find' text cannot be empty.",
    };
  }

  let original: string;
  try {
    original = await readFile(filePath, "utf8");
  } catch (err) {
    return {
      ok: false,
      filePath,
      mode: "replace",
      syntaxChecked: false,
      rolledBack: false,
      error: `Failed to read "${filePath}": ${(err as Error).message}`,
    };
  }

  let updated: string;
  let count = 0;
  if (options.replaceAll) {
    const parts = original.split(find);
    count = parts.length - 1;
    updated = parts.join(replace);
  } else {
    const idx = original.indexOf(find);
    if (idx >= 0) {
      count = 1;
      updated = original.slice(0, idx) + replace + original.slice(idx + find.length);
    } else {
      updated = original;
    }
  }

  if (count === 0) {
    return {
      ok: false,
      filePath,
      mode: "replace",
      replacements: 0,
      syntaxChecked: false,
      rolledBack: false,
      error: "Target text not found in file.",
    };
  }

  const writeRes = await atomicWriteFile(filePath, updated, {
    interpreter: options.interpreter,
    validateSyntax: options.validateSyntax ?? true,
  });

  if (!writeRes.ok) {
    return {
      ok: false,
      filePath,
      mode: "replace",
      replacements: count,
      syntaxChecked: writeRes.syntaxChecked,
      rolledBack: writeRes.rolledBack,
      error: writeRes.error,
    };
  }

  return {
    ok: true,
    filePath,
    mode: "replace",
    replacements: count,
    diff: buildUnifiedDiff(basename(filePath), original, updated),
    syntaxChecked: writeRes.syntaxChecked,
    rolledBack: false,
  };
}

export async function editFileByLines(
  filePath: string,
  operation: "replace" | "insert" | "delete",
  startLine: number,
  endLine: number | undefined,
  newText: string | undefined,
  options: {
    interpreter?: string;
    validateSyntax?: boolean;
  } = {},
): Promise<EditResult> {
  let original: string;
  try {
    original = await readFile(filePath, "utf8");
  } catch (err) {
    return {
      ok: false,
      filePath,
      mode: "lines",
      syntaxChecked: false,
      rolledBack: false,
      error: `Failed to read "${filePath}": ${(err as Error).message}`,
    };
  }

  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const lines = original.split(/\r?\n/);
  const effectiveEnd = endLine ?? startLine;

  if (startLine < 1 || startLine > lines.length + 1) {
    return {
      ok: false,
      filePath,
      mode: "lines",
      syntaxChecked: false,
      rolledBack: false,
      error: `startLine ${startLine} out of range (1..${lines.length + 1}).`,
    };
  }

  const insertLines = newText !== undefined ? newText.split(/\r?\n/) : [];
  if (operation === "insert") {
    lines.splice(startLine - 1, 0, ...insertLines);
  } else if (operation === "delete") {
    if (effectiveEnd < startLine || effectiveEnd > lines.length) {
      return {
        ok: false,
        filePath,
        mode: "lines",
        syntaxChecked: false,
        rolledBack: false,
        error: `Line range ${startLine}..${effectiveEnd} out of bounds (1..${lines.length}).`,
      };
    }
    lines.splice(startLine - 1, effectiveEnd - startLine + 1);
  } else {
    // replace
    if (effectiveEnd < startLine || effectiveEnd > lines.length) {
      return {
        ok: false,
        filePath,
        mode: "lines",
        syntaxChecked: false,
        rolledBack: false,
        error: `Line range ${startLine}..${effectiveEnd} out of bounds (1..${lines.length}).`,
      };
    }
    lines.splice(startLine - 1, effectiveEnd - startLine + 1, ...insertLines);
  }

  const updated = lines.join(eol);
  const writeRes = await atomicWriteFile(filePath, updated, {
    interpreter: options.interpreter,
    validateSyntax: options.validateSyntax ?? true,
  });

  if (!writeRes.ok) {
    return {
      ok: false,
      filePath,
      mode: "lines",
      syntaxChecked: writeRes.syntaxChecked,
      rolledBack: writeRes.rolledBack,
      error: writeRes.error,
    };
  }

  return {
    ok: true,
    filePath,
    mode: "lines",
    diff: buildUnifiedDiff(basename(filePath), original, updated),
    syntaxChecked: writeRes.syntaxChecked,
    rolledBack: false,
  };
}
