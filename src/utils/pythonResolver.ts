import { existsSync } from "fs";
import { dirname, join, resolve } from "path";
import { runQuickProbe } from "../runtime/execRunner";
import type { InterpreterInfo, RuntimeConfig } from "../types";

const cachedVersions = new Map<string, string>();
let activeOverrideExecutable: string | null = null;

export function setActiveInterpreterOverride(executable: string | null): void {
  activeOverrideExecutable = executable;
}

export function getActiveInterpreterOverride(): string | null {
  return activeOverrideExecutable;
}

function normalizePathKey(p: string): string {
  const r = resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

function detectVenvInfo(executable: string, workspaceRoots: string[]): { isVenv: boolean; isWorkspaceVenv: boolean; venvRoot?: string } {
  const exeDir = dirname(executable);
  const candidateRoot = dirname(exeDir);
  const pyvenvCfg = join(candidateRoot, "pyvenv.cfg");
  const condaMeta = join(exeDir, "conda-meta");
  const isVenv = existsSync(pyvenvCfg) || existsSync(condaMeta);
  if (!isVenv) {
    return { isVenv: false, isWorkspaceVenv: false };
  }
  const rootKey = normalizePathKey(candidateRoot);
  const isWorkspaceVenv = workspaceRoots.some((ws) => {
    const wsKey = normalizePathKey(ws);
    return rootKey === wsKey || rootKey.startsWith(wsKey + (process.platform === "win32" ? "\\" : "/"));
  });
  return { isVenv: true, isWorkspaceVenv, venvRoot: candidateRoot };
}

export function getWorkspaceVenvPython(workspaceRoot: string): string | null {
  const candidates =
    process.platform === "win32"
      ? [join(workspaceRoot, ".venv", "Scripts", "python.exe"), join(workspaceRoot, "venv", "Scripts", "python.exe")]
      : [join(workspaceRoot, ".venv", "bin", "python"), join(workspaceRoot, "venv", "bin", "python")];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export async function probePythonVersion(executable: string): Promise<string | null> {
  const key = normalizePathKey(executable);
  const cached = cachedVersions.get(key);
  if (cached) return cached;

  const res = await runQuickProbe(executable, ["--version"], 4000);
  if (res.exitCode !== 0) return null;
  const combined = `${res.stdout} ${res.stderr}`.trim();
  const match = combined.match(/Python\s+([0-9]+\.[0-9]+\.[0-9]+)/i);
  if (!match) return null;
  const version = match[1]!;
  cachedVersions.set(key, version);
  return version;
}

export async function isUvAvailable(): Promise<boolean> {
  const res = await runQuickProbe("uv", ["--version"], 3000);
  return res.exitCode === 0 && !res.error;
}

export async function isRuffAvailable(): Promise<boolean> {
  const res = await runQuickProbe("ruff", ["--version"], 3000);
  return res.exitCode === 0 && !res.error;
}

export async function isPytestAvailable(interpreter: string): Promise<boolean> {
  const res = await runQuickProbe(interpreter, ["-m", "pytest", "--version"], 4000);
  return res.exitCode === 0 && !res.error;
}

async function discoverPyLauncher(): Promise<Array<{ executable: string; version: string; isDefault: boolean }>> {
  if (process.platform !== "win32") return [];
  const res = await runQuickProbe("py", ["-0p"], 4000);
  if (res.exitCode !== 0 || !res.stdout) return [];

  const found: Array<{ executable: string; version: string; isDefault: boolean }> = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Formats: "-V:3.14 *        C:\...\python.exe" or "-3.12-64   C:\...\python.exe"
    const match = line.match(/^(-V:)?([0-9.]+(?:-\d+)?)\s*(\*)?\s+(.+)$/i);
    if (!match) continue;
    const isDefault = Boolean(match[3]);
    const exePath = match[4]!.trim();
    if (!existsSync(exePath)) continue;
    found.push({ executable: exePath, version: match[2]!, isDefault });
  }
  return found;
}

async function discoverWherePython(): Promise<string[]> {
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const arg = process.platform === "win32" ? "python" : "python3";
  const res = await runQuickProbe(cmd, [arg], 4000);
  if (res.exitCode !== 0 || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && existsSync(l) && !/WindowsApps\\python/i.test(l));
}

async function discoverCondaEnvs(): Promise<string[]> {
  const res = await runQuickProbe("conda", ["env", "list", "--json"], 5000);
  if (res.exitCode !== 0 || !res.stdout) return [];
  try {
    const parsed = JSON.parse(res.stdout) as { envs?: string[] };
    const out: string[] = [];
    for (const envDir of parsed.envs ?? []) {
      const exe = process.platform === "win32" ? join(envDir, "python.exe") : join(envDir, "bin", "python");
      if (existsSync(exe)) out.push(exe);
    }
    return out;
  } catch {
    return [];
  }
}

export async function listAvailableInterpreters(config: RuntimeConfig): Promise<InterpreterInfo[]> {
  const seen = new Set<string>();
  const results: InterpreterInfo[] = [];

  const pushCandidate = async (
    executable: string,
    source: InterpreterInfo["source"],
    isDefault = false,
    versionHint?: string,
  ) => {
    if (!executable || !existsSync(executable)) return;
    const key = normalizePathKey(executable);
    if (seen.has(key)) return;
    const version = versionHint && /^\d+\.\d+\.\d+/.test(versionHint)
      ? versionHint
      : (await probePythonVersion(executable)) ?? versionHint ?? "unknown";
    if (version === "unknown") return;
    seen.add(key);
    const venv = detectVenvInfo(executable, config.workspaceRoots);
    results.push({
      executable: resolve(executable),
      version,
      source: venv.isVenv && source === "path" ? "venv" : source,
      isVenv: venv.isVenv,
      isWorkspaceVenv: venv.isWorkspaceVenv,
      venvRoot: venv.venvRoot,
      isDefault,
    });
  };

  if (config.pythonPathMode === "manual" && config.manualPythonPath) {
    await pushCandidate(config.manualPythonPath, "manual", true);
  }
  if (activeOverrideExecutable) {
    await pushCandidate(activeOverrideExecutable, "config", false);
  }
  for (const root of config.workspaceRoots) {
    const venvPy = getWorkspaceVenvPython(root);
    if (venvPy) {
      await pushCandidate(venvPy, "venv", false);
    }
  }

  const [pyList, pathList, condaList] = await Promise.all([
    discoverPyLauncher(),
    discoverWherePython(),
    discoverCondaEnvs(),
  ]);

  for (const entry of pyList) {
    await pushCandidate(entry.executable, "py-launcher", entry.isDefault, entry.version);
  }
  for (const exe of condaList) {
    await pushCandidate(exe, "conda", false);
  }
  for (const exe of pathList) {
    await pushCandidate(exe, "path", false);
  }

  return results;
}

export async function resolveActiveInterpreter(config: RuntimeConfig): Promise<InterpreterInfo> {
  // 1. Explicit manual mode in LM Studio global config
  if (config.pythonPathMode === "manual" && config.manualPythonPath) {
    if (!existsSync(config.manualPythonPath)) {
      throw new Error(`Configured manual Python path does not exist: "${config.manualPythonPath}"`);
    }
    const ver = await probePythonVersion(config.manualPythonPath);
    if (!ver) {
      throw new Error(`Configured manual Python path is not a valid Python executable: "${config.manualPythonPath}"`);
    }
    const venv = detectVenvInfo(config.manualPythonPath, config.workspaceRoots);
    return {
      executable: resolve(config.manualPythonPath),
      version: ver,
      source: "manual",
      isVenv: venv.isVenv,
      isWorkspaceVenv: venv.isWorkspaceVenv,
      venvRoot: venv.venvRoot,
      isDefault: true,
    };
  }

  // 2. Runtime switch override (from python_env switch)
  if (activeOverrideExecutable && existsSync(activeOverrideExecutable)) {
    const ver = await probePythonVersion(activeOverrideExecutable);
    if (ver) {
      const venv = detectVenvInfo(activeOverrideExecutable, config.workspaceRoots);
      return {
        executable: resolve(activeOverrideExecutable),
        version: ver,
        source: "config",
        isVenv: venv.isVenv,
        isWorkspaceVenv: venv.isWorkspaceVenv,
        venvRoot: venv.venvRoot,
      };
    }
  }

  // 3. Workspace-local .venv (strongly preferred for isolation)
  for (const root of config.workspaceRoots) {
    const venvPy = getWorkspaceVenvPython(root);
    if (venvPy) {
      const ver = await probePythonVersion(venvPy);
      if (ver) {
        return {
          executable: resolve(venvPy),
          version: ver,
          source: "venv",
          isVenv: true,
          isWorkspaceVenv: true,
          venvRoot: dirname(dirname(venvPy)),
        };
      }
    }
  }

  // 4. First discovered interpreter from py launcher / conda / PATH
  const list = await listAvailableInterpreters(config);
  const preferred = list.find((i) => i.isDefault) ?? list[0];
  if (!preferred) {
    throw new Error("No usable Python interpreter found. Install Python 3 or configure manualPythonPath.");
  }
  return preferred;
}

export async function switchInterpreter(
  target: string,
  config: RuntimeConfig,
): Promise<{
  ok: boolean;
  interpreter?: InterpreterInfo;
  scope?: "session";
  note?: string;
  error?: string;
}> {
  const query = target.trim();
  if (!query) {
    return { ok: false, error: "Specify a Python version (e.g. '3.13'), path, or 'workspace-venv'." };
  }

  if (config.pythonPathMode === "manual" && config.manualPythonPath) {
    return {
      ok: false,
      error:
        `Cannot switch interpreter while Global 'pythonPathMode' is set to 'manual' (${config.manualPythonPath}). ` +
        `Switch 'pythonPathMode' to 'auto' in LM Studio global plugin settings or update 'manualPythonPath'.`,
    };
  }

  const sessionNote =
    "Session-scoped override only (in-memory). Resets to auto-detection when the plugin reloads; " +
    "does not modify global LM Studio config.";

  if (query.toLowerCase() === "reset" || query.toLowerCase() === "auto") {
    activeOverrideExecutable = null;
    const resolved = await resolveActiveInterpreter(config);
    return {
      ok: true,
      interpreter: resolved,
      scope: "session",
      note: "Cleared session-scoped override and reverted to auto-detection.",
    };
  }

  if (existsSync(query)) {
    const ver = await probePythonVersion(query);
    if (!ver) return { ok: false, error: `"${query}" is not a valid Python executable.` };
    activeOverrideExecutable = resolve(query);
    const venv = detectVenvInfo(query, config.workspaceRoots);
    return {
      ok: true,
      scope: "session",
      note: sessionNote,
      interpreter: {
        executable: resolve(query),
        version: ver,
        source: "config",
        isVenv: venv.isVenv,
        isWorkspaceVenv: venv.isWorkspaceVenv,
        venvRoot: venv.venvRoot,
      },
    };
  }

  const all = await listAvailableInterpreters(config);
  const matched =
    all.find((i) => i.version === query || i.version.startsWith(query)) ??
    all.find((i) => query.toLowerCase() === "workspace-venv" && i.isWorkspaceVenv) ??
    all.find((i) => i.executable.toLowerCase().includes(query.toLowerCase()));

  if (!matched) {
    return {
      ok: false,
      error: `No installed Python interpreter matched "${query}". Found: ${all.map((i) => `${i.version} (${i.executable})`).join(", ") || "none"}`,
    };
  }

  activeOverrideExecutable = matched.executable;
  return { ok: true, interpreter: matched, scope: "session", note: sessionNote };
}

export async function createWorkspaceVenv(
  workspaceRoot: string,
  baseInterpreter: string,
  venvName = ".venv",
): Promise<{ ok: boolean; venvPath?: string; pythonPath?: string; backend?: "uv" | "venv"; output: string; error?: string }> {
  const safeName = venvName.replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safeName || safeName === "." || safeName === "..") {
    return { ok: false, output: "", error: `Invalid venv directory name "${venvName}".` };
  }
  const venvPath = join(workspaceRoot, safeName);
  const useUv = await isUvAvailable();

  const res = useUv
    ? await runQuickProbe("uv", ["venv", venvPath, "--python", baseInterpreter], 60000, workspaceRoot)
    : await runQuickProbe(baseInterpreter, ["-m", "venv", venvPath], 60000, workspaceRoot);

  const output = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ""}`.trim();
  if (res.exitCode !== 0) {
    return {
      ok: false,
      backend: useUv ? "uv" : "venv",
      output,
      error: res.error ?? `Failed to create virtual environment (exit ${res.exitCode}).`,
    };
  }

  const pyExe = process.platform === "win32" ? join(venvPath, "Scripts", "python.exe") : join(venvPath, "bin", "python");
  if (!existsSync(pyExe)) {
    return {
      ok: false,
      backend: useUv ? "uv" : "venv",
      output,
      error: `Virtual environment created, but Python executable not found at "${pyExe}".`,
    };
  }

  activeOverrideExecutable = resolve(pyExe);
  return {
    ok: true,
    venvPath,
    pythonPath: resolve(pyExe),
    backend: useUv ? "uv" : "venv",
    output,
  };
}
