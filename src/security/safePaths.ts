import { lstatSync, realpathSync } from "fs";
import { dirname, isAbsolute, normalize, resolve, sep } from "path";

const PYTHON_EXTENSIONS = new Set([".py", ".pyi"]);

function normalizeForCompare(p: string): string {
  const n = normalize(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
}

function realpathNative(p: string): string {
  return realpathSync.native ? realpathSync.native(p) : realpathSync(p);
}

/**
 * Canonicalize a path for security containment checks.
 * - Rejects null bytes.
 * - Resolves relative paths against `baseDir`.
 * - Resolves symlinks/junctions via `realpathSync.native` on the target or nearest
 *   existing ancestor so non-existent write targets still detect junction escapes.
 * - Throws if an *existing* entry cannot be realpathed (never silently falls back
 *   to lexical path.resolve() for an existing symlink/junction).
 */
export function canonicalizePath(targetPath: string, baseDir: string): string {
  if (typeof targetPath !== "string") {
    throw new Error("Path must be a string.");
  }
  const cleaned = targetPath.trim();
  if (!cleaned) {
    throw new Error("Path cannot be empty.");
  }
  if (cleaned.includes("\0")) {
    throw new Error("Path contains an invalid null byte.");
  }

  const absolute = isAbsolute(cleaned) ? resolve(cleaned) : resolve(baseDir, cleaned);

  // If the target path itself exists (even as a dangling symlink via lstat), require realpath to succeed.
  let targetLstatExists = false;
  try {
    lstatSync(absolute);
    targetLstatExists = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw new Error(`Cannot inspect path "${cleaned}": ${(err as Error).message}`);
    }
  }

  if (targetLstatExists) {
    try {
      return normalize(realpathNative(absolute));
    } catch (err) {
      throw new Error(
        `Cannot resolve canonical path for "${cleaned}" (possible broken symlink or access denied): ${(err as Error).message}`,
      );
    }
  }

  // Target does not exist yet: walk upward to the nearest existing ancestor.
  let current = absolute;
  const tailSegments: string[] = [];

  for (let i = 0; i < 64; i++) {
    let ancestorExists = false;
    try {
      lstatSync(current);
      ancestorExists = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new Error(`Cannot inspect ancestor path "${current}": ${(err as Error).message}`);
      }
    }

    if (ancestorExists) {
      try {
        const real = realpathNative(current);
        const joined = tailSegments.length > 0 ? resolve(real, ...tailSegments.reverse()) : real;
        return normalize(joined);
      } catch (err) {
        throw new Error(
          `Cannot resolve canonical ancestor "${current}" (possible symlink escape or broken link): ${(err as Error).message}`,
        );
      }
    }

    const parent = dirname(current);
    if (parent === current) {
      // Drive root or filesystem root that doesn't exist (e.g. unmounted Windows drive Z:\)
      throw new Error(`Filesystem root "${current}" is not accessible.`);
    }
    const seg = current.slice(parent.length).replace(/^[\\/]+/, "");
    if (seg) tailSegments.push(seg);
    current = parent;
  }

  throw new Error(`Path nesting depth exceeded while canonicalizing "${cleaned}".`);
}

/**
 * Canonicalize a workspace root for comparison.
 */
function canonicalizeRoot(root: string): string | null {
  if (!root || !root.trim()) return null;
  try {
    return normalize(realpathNative(resolve(root.trim())));
  } catch {
    return null;
  }
}

export function isPathInsideRoots(
  candidatePath: string,
  baseDir: string,
  workspaceRoots: string[],
): { inside: boolean; canonicalPath: string; matchedRoot?: string } {
  const canonicalCandidate = canonicalizePath(candidatePath, baseDir);
  const candidateCmp = normalizeForCompare(canonicalCandidate);

  for (const root of workspaceRoots) {
    const canonicalRoot = canonicalizeRoot(root);
    if (!canonicalRoot) continue;
    const rootCmp = normalizeForCompare(canonicalRoot);
    if (candidateCmp === rootCmp || candidateCmp.startsWith(rootCmp + sep)) {
      return { inside: true, canonicalPath: canonicalCandidate, matchedRoot: canonicalRoot };
    }
  }

  return { inside: false, canonicalPath: canonicalCandidate };
}

export function resolveWorkspacePath(
  targetPath: string,
  baseDir: string,
  workspaceRoots: string[],
  options?: { requireExisting?: boolean; label?: string },
): string {
  const label = options?.label ?? "Path";
  const result = isPathInsideRoots(targetPath, baseDir, workspaceRoots);
  if (!result.inside) {
    throw new Error(
      `${label} "${targetPath}" resolves to "${result.canonicalPath}", which is outside allowed workspace roots.`,
    );
  }
  return result.canonicalPath;
}

export function resolveWorkspaceDirectoryPath(
  targetPath: string | undefined,
  baseDir: string,
  workspaceRoots: string[],
): string {
  const effectiveTarget = targetPath && targetPath.trim() ? targetPath.trim() : baseDir;
  const resolved = resolveWorkspacePath(effectiveTarget, baseDir, workspaceRoots, {
    label: "Directory",
  });
  let info;
  try {
    info = lstatSync(resolved);
  } catch (err) {
    throw new Error(`Directory "${effectiveTarget}" does not exist or is inaccessible: ${(err as Error).message}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Path "${effectiveTarget}" is not a directory.`);
  }
  return resolved;
}

export function isPythonSyntaxFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  for (const ext of PYTHON_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

/**
 * Validate a child directory entry with lstat + realpath to reject symlink/junction escapes.
 */
export function checkChildEntryContainment(
  entryFullPath: string,
  workspaceRoots: string[],
): { allowed: boolean; isSymlink: boolean; isDirectory: boolean; isFile: boolean; canonicalPath?: string; reason?: string } {
  let lst;
  try {
    lst = lstatSync(entryFullPath);
  } catch (err) {
    return {
      allowed: false,
      isSymlink: false,
      isDirectory: false,
      isFile: false,
      reason: `lstat failed: ${(err as Error).message}`,
    };
  }

  const isSymlink = lst.isSymbolicLink();
  let real: string;
  try {
    real = normalize(realpathNative(entryFullPath));
  } catch (err) {
    return {
      allowed: false,
      isSymlink,
      isDirectory: lst.isDirectory(),
      isFile: lst.isFile(),
      reason: isSymlink ? "broken symlink" : `realpath failed: ${(err as Error).message}`,
    };
  }

  const realCmp = normalizeForCompare(real);
  let inside = false;
  for (const root of workspaceRoots) {
    const canonicalRoot = canonicalizeRoot(root);
    if (!canonicalRoot) continue;
    const rootCmp = normalizeForCompare(canonicalRoot);
    if (realCmp === rootCmp || realCmp.startsWith(rootCmp + sep)) {
      inside = true;
      break;
    }
  }

  if (!inside) {
    return {
      allowed: false,
      isSymlink,
      isDirectory: lst.isDirectory(),
      isFile: lst.isFile(),
      canonicalPath: real,
      reason: "symlink/junction target escapes workspace roots",
    };
  }

  return {
    allowed: true,
    isSymlink,
    isDirectory: lst.isDirectory(),
    isFile: lst.isFile(),
    canonicalPath: real,
  };
}

/**
 * Check whether a canonical workspace path targets protected plugin or Git internals
 * that LLM file-write/edit tools must never modify:
 * - `.git` / `.git/**`
 * - `.python-tools-audit.jsonl` (and `.1` rotation) + configured `auditLogPath`
 * - `.python-tools-outputs/**` + configured `outputStoreDirectory`
 */
export function checkProtectedInternalPath(
  canonicalPath: string,
  baseDir: string,
  options?: { auditLogPath?: string; outputStoreDirectory?: string },
): { protected: boolean; reason?: string } {
  const normCandidate = normalizeForCompare(canonicalPath);
  const segments = normCandidate.split(/[\\/]+/).filter(Boolean);
  if (segments.includes(".git")) {
    return {
      protected: true,
      reason: `Refusing to modify protected Git metadata path "${canonicalPath}".`,
    };
  }

  const protectedFiles = new Set<string>();
  const protectedDirs = new Set<string>();

  const addProtectedFile = (raw: string | undefined) => {
    if (!raw || !raw.trim()) return;
    try {
      const abs = isAbsolute(raw.trim()) ? resolve(raw.trim()) : resolve(baseDir, raw.trim());
      protectedFiles.add(normalizeForCompare(abs));
      protectedFiles.add(normalizeForCompare(`${abs}.1`));
    } catch {
      // ignore invalid config string
    }
  };

  const addProtectedDir = (raw: string | undefined) => {
    if (!raw || !raw.trim()) return;
    try {
      const abs = isAbsolute(raw.trim()) ? resolve(raw.trim()) : resolve(baseDir, raw.trim());
      protectedDirs.add(normalizeForCompare(abs));
    } catch {
      // ignore invalid config string
    }
  };

  addProtectedFile(".python-tools-audit.jsonl");
  addProtectedFile(options?.auditLogPath);
  addProtectedDir(".python-tools-outputs");
  addProtectedDir(options?.outputStoreDirectory);

  if (protectedFiles.has(normCandidate)) {
    return {
      protected: true,
      reason: `Refusing to modify protected audit log path "${canonicalPath}".`,
    };
  }

  for (const dir of protectedDirs) {
    if (normCandidate === dir || normCandidate.startsWith(dir + sep)) {
      return {
        protected: true,
        reason: `Refusing to modify protected output store path "${canonicalPath}".`,
      };
    }
  }

  return { protected: false };
}
