import { runBoundedProcess } from "../runtime/execRunner";
import { validatePackageSpecs } from "../security/pythonAstGate";
import type { InterpreterInfo, RuntimeConfig } from "../types";
import { isUvAvailable } from "./pythonResolver";

export interface PackageOperationResult {
  ok: boolean;
  action: "install_packages" | "uninstall_packages" | "list_packages";
  backend?: "uv" | "pip";
  interpreter: string;
  isVenv: boolean;
  packages?: string[];
  output?: string;
  error?: string;
  rejectedSpecs?: Array<{ spec: string; reason: string }>;
}

function checkMutationAllowed(
  interpreter: InterpreterInfo,
  config: RuntimeConfig,
  action: "install_packages" | "uninstall_packages",
): PackageOperationResult | null {
  if (config.effectiveExecutionMode === "disabled" || config.effectiveExecutionMode === "read-only") {
    return {
      ok: false,
      action,
      interpreter: interpreter.executable,
      isVenv: interpreter.isVenv,
      error: `Package mutation is blocked in '${config.effectiveExecutionMode}' mode.`,
    };
  }

  if (!interpreter.isVenv && !config.allowGlobalPipMutation) {
    return {
      ok: false,
      action,
      interpreter: interpreter.executable,
      isVenv: false,
      error:
        "Blocked: refusing to mutate global system Python packages. Create/activate a workspace .venv (python_env action='create_venv') or enable allowGlobalPipMutation in plugin config.",
    };
  }

  return null;
}

export async function installPackages(
  specs: string[],
  interpreter: InterpreterInfo,
  config: RuntimeConfig,
  options?: { upgrade?: boolean; signal?: AbortSignal; cwd?: string },
): Promise<PackageOperationResult> {
  const blocked = checkMutationAllowed(interpreter, config, "install_packages");
  if (blocked) return blocked;

  const validation = validatePackageSpecs(specs, config.effectiveExecutionMode);
  if (!validation.ok) {
    return {
      ok: false,
      action: "install_packages",
      interpreter: interpreter.executable,
      isVenv: interpreter.isVenv,
      rejectedSpecs: validation.rejected,
      error:
        validation.rejected.length > 0
          ? `Rejected invalid/unsafe package specifier(s): ${validation.rejected.map((r) => `${r.spec} (${r.reason})`).join("; ")}`
          : "No package specifiers provided.",
    };
  }

  const useUv = await isUvAvailable();
  const cmd = useUv ? "uv" : interpreter.executable;
  const args = useUv
    ? ["pip", "install", "--python", interpreter.executable, ...(options?.upgrade ? ["--upgrade"] : []), ...validation.normalized]
    : ["-m", "pip", "install", "--disable-pip-version-check", ...(options?.upgrade ? ["--upgrade"] : []), ...validation.normalized];

  const res = await runBoundedProcess({
    command: cmd,
    args,
    cwd: options?.cwd,
    timeoutMs: Math.min(config.maxTimeoutSeconds, 180) * 1000,
    signal: options?.signal,
    inlineOutputMaxBytes: config.inlineOutputMaxBytes,
  });

  const combined = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ""}`.trim();
  return {
    ok: res.exitCode === 0 && !res.timedOut && !res.aborted,
    action: "install_packages",
    backend: useUv ? "uv" : "pip",
    interpreter: interpreter.executable,
    isVenv: interpreter.isVenv,
    packages: validation.normalized,
    output: combined,
    error: res.exitCode === 0 ? undefined : res.spawnError ?? (res.timedOut ? "Package install timed out." : `Exit code ${res.exitCode}`),
  };
}

export async function uninstallPackages(
  specs: string[],
  interpreter: InterpreterInfo,
  config: RuntimeConfig,
  options?: { signal?: AbortSignal; cwd?: string },
): Promise<PackageOperationResult> {
  const blocked = checkMutationAllowed(interpreter, config, "uninstall_packages");
  if (blocked) return blocked;

  const validation = validatePackageSpecs(specs, config.effectiveExecutionMode);
  if (!validation.ok) {
    return {
      ok: false,
      action: "uninstall_packages",
      interpreter: interpreter.executable,
      isVenv: interpreter.isVenv,
      rejectedSpecs: validation.rejected,
      error:
        validation.rejected.length > 0
          ? `Rejected invalid/unsafe package specifier(s): ${validation.rejected.map((r) => `${r.spec} (${r.reason})`).join("; ")}`
          : "No package specifiers provided.",
    };
  }

  const useUv = await isUvAvailable();
  const cmd = useUv ? "uv" : interpreter.executable;
  const args = useUv
    ? ["pip", "uninstall", "--python", interpreter.executable, ...validation.normalized]
    : ["-m", "pip", "uninstall", "-y", "--disable-pip-version-check", ...validation.normalized];

  const res = await runBoundedProcess({
    command: cmd,
    args,
    cwd: options?.cwd,
    timeoutMs: Math.min(config.maxTimeoutSeconds, 120) * 1000,
    signal: options?.signal,
    inlineOutputMaxBytes: config.inlineOutputMaxBytes,
  });

  const combined = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ""}`.trim();
  return {
    ok: res.exitCode === 0 && !res.timedOut && !res.aborted,
    action: "uninstall_packages",
    backend: useUv ? "uv" : "pip",
    interpreter: interpreter.executable,
    isVenv: interpreter.isVenv,
    packages: validation.normalized,
    output: combined,
    error: res.exitCode === 0 ? undefined : res.spawnError ?? (res.timedOut ? "Package uninstall timed out." : `Exit code ${res.exitCode}`),
  };
}

export async function listPackages(
  interpreter: InterpreterInfo,
  config: RuntimeConfig,
  options?: { signal?: AbortSignal; cwd?: string },
): Promise<PackageOperationResult> {
  const useUv = await isUvAvailable();
  const cmd = useUv ? "uv" : interpreter.executable;
  const args = useUv
    ? ["pip", "list", "--python", interpreter.executable, "--format=json"]
    : ["-m", "pip", "list", "--format=json", "--disable-pip-version-check"];

  const res = await runBoundedProcess({
    command: cmd,
    args,
    cwd: options?.cwd,
    timeoutMs: 30_000,
    signal: options?.signal,
    inlineOutputMaxBytes: config.inlineOutputMaxBytes,
  });

  const combined = `${res.stdout}${res.stderr ? `\n${res.stderr}` : ""}`.trim();
  return {
    ok: res.exitCode === 0 && !res.timedOut && !res.aborted,
    action: "list_packages",
    backend: useUv ? "uv" : "pip",
    interpreter: interpreter.executable,
    isVenv: interpreter.isVenv,
    output: combined,
    error: res.exitCode === 0 ? undefined : res.spawnError ?? `Exit code ${res.exitCode}`,
  };
}
