import { createConfigSchematics } from "@lmstudio/sdk";
import type { ExecutionMode, PythonPathMode, RuntimeConfig } from "./types";

const EXECUTION_MODES: readonly ExecutionMode[] = [
  "disabled",
  "read-only",
  "default",
  "supervised",
  "turbo",
] as const;

export const globalConfigSchematics = createConfigSchematics()
  .field(
    "pythonPathMode",
    "select",
    {
      displayName: "Python Interpreter Selection Mode",
      hint: "Auto prefers an active workspace .venv, then configured interpreter, then py -0p / PATH.",
      options: [
        { value: "auto", displayName: "Auto-detect Python / .venv" },
        { value: "manual", displayName: "Manual executable path" },
      ],
    },
    "auto",
  )
  .field(
    "manualPythonPath",
    "string",
    {
      displayName: "Manual Python Executable Path",
      hint: "Full path to python.exe. Used only when Interpreter Selection Mode is Manual.",
      placeholder: "C:\\Users\\you\\project\\.venv\\Scripts\\python.exe",
      dependencies: [
        {
          key: "pythonPathMode",
          condition: { type: "equals", value: "manual" },
        },
      ],
    },
    "",
  )
  .build();

export const configSchematics = createConfigSchematics()
  .field(
    "executionMode",
    "select",
    {
      displayName: "Execution Mode",
      hint: "Human-controlled policy mode. AI models cannot escalate this setting. NOTE: AST inspection is guardrails, NOT an OS sandbox.",
      options: [
        { value: "disabled", displayName: "Disabled (diagnostics/config only)" },
        { value: "read-only", displayName: "Read-Only (strict AST allowlist)" },
        { value: "default", displayName: "Default (Workspace-Safe dev)" },
        { value: "supervised", displayName: "Supervised (returns approval_required for risky AST)" },
        { value: "turbo", displayName: "Turbo / YOLO (Requires opt-in toggle below)" },
      ],
    },
    "default",
  )
  .field(
    "confirmUnsafeTurboMode",
    "boolean",
    {
      displayName: "Confirm Unsafe Turbo Mode (Required for Turbo)",
      warning:
        "NOT AN OS SANDBOX: Allows unrestricted Python execution and non-PEP-508 pip specs under your Windows user account.",
      hint: "Both Execution Mode = 'turbo' AND this toggle must be ON to enable unrestricted execution.",
      dependencies: [
        {
          key: "executionMode",
          condition: { type: "equals", value: "turbo" },
        },
      ],
    },
    false,
  )
  .field(
    "disableCatastrophicTripwires",
    "boolean",
    {
      displayName: "Disable Catastrophic Safety Tripwires (Turbo Only)",
      warning:
        "Allows catastrophic patterns targeting Windows system directories, disk formatting, or root deletion. Keep OFF.",
      dependencies: [
        {
          key: "executionMode",
          condition: { type: "equals", value: "turbo" },
        },
        {
          key: "confirmUnsafeTurboMode",
          condition: { type: "equals", value: true },
        },
      ],
    },
    false,
  )
  .field(
    "workspaceRoots",
    "stringArray",
    {
      displayName: "Allowed Workspace Roots",
      hint: "Additional directories allowed for workspace-scoped file and script tools. The LM Studio working directory is automatically included.",
      maxNumItems: 20,
      allowEmptyStrings: false,
    },
    [],
  )
  .field(
    "allowNetworkInSupervised",
    "boolean",
    {
      displayName: "Allow Network Imports in Supervised Mode",
      hint: "Allows socket/http/urllib/requests/httpx/aiohttp imports without returning approval_required in Supervised mode.",
      dependencies: [
        {
          key: "executionMode",
          condition: { type: "equals", value: "supervised" },
        },
      ],
    },
    false,
  )
  .field(
    "allowGlobalPipMutation",
    "boolean",
    {
      displayName: "Allow Global System Python Package Mutation",
      warning:
        "OFF by default. Prevents accidental installs/uninstalls outside a virtual environment (.venv / conda).",
      hint: "When OFF, python_env install_packages/uninstall_packages require an active virtualenv.",
    },
    false,
  )
  .field(
    "defaultTimeoutSeconds",
    "numeric",
    {
      displayName: "Default Execution Timeout (seconds)",
      int: true,
      min: 1,
      max: 300,
    },
    30,
  )
  .field(
    "maxTimeoutSeconds",
    "numeric",
    {
      displayName: "Max Execution Timeout (seconds)",
      int: true,
      min: 5,
      max: 600,
    },
    300,
  )
  .field(
    "inlineOutputMaxBytes",
    "numeric",
    {
      displayName: "Inline Output Budget (bytes)",
      hint: "Max stdout+stderr returned directly in tool responses (head+tail split). Larger outputs spill to disk for python_read_output.",
      int: true,
      min: 2048,
      max: 262144,
    },
    12288,
  )
  .field(
    "auditLogPath",
    "string",
    {
      displayName: "Audit Log Path",
      hint: "Relative to workspace root or absolute path for the secret-redacted JSONL audit log.",
      placeholder: ".python-tools-audit.jsonl",
    },
    ".python-tools-audit.jsonl",
  )
  .field(
    "outputStoreDirectory",
    "string",
    {
      displayName: "Spilled Output Directory",
      hint: "Directory for large command outputs paginated by python_read_output.",
      placeholder: ".python-tools-outputs",
    },
    ".python-tools-outputs",
  )
  .build();

type ConfigSource = "lm-studio-ui" | "env-fallback" | "default";

interface ReadablePluginConfig {
  get(key: string): unknown;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(num)));
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(lower)) return true;
  if (["0", "false", "no", "off"].includes(lower)) return false;
  return undefined;
}

function normalizeExecutionMode(value: unknown): ExecutionMode | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  if ((EXECUTION_MODES as readonly string[]).includes(trimmed)) {
    return trimmed as ExecutionMode;
  }
  return undefined;
}

function normalizePathMode(value: unknown): PythonPathMode | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "auto" || trimmed === "manual") return trimmed;
  return undefined;
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
}

export function resolveEffectiveExecutionMode(
  requestedMode: ExecutionMode,
  confirmUnsafeTurboMode: boolean,
): { effectiveMode: ExecutionMode; turboDowngraded: boolean } {
  if (requestedMode === "turbo" && !confirmUnsafeTurboMode) {
    return { effectiveMode: "default", turboDowngraded: true };
  }
  return { effectiveMode: requestedMode, turboDowngraded: false };
}

export function loadRuntimeConfig(options: {
  pluginConfig?: ReadablePluginConfig;
  globalConfig?: ReadablePluginConfig;
  env?: NodeJS.ProcessEnv;
  workingDirectory?: string;
} = {}): RuntimeConfig {
  const env = options.env ?? process.env;
  const sources: Record<string, ConfigSource> = {};

  const readField = <T>(
    key: string,
    cfg: ReadablePluginConfig | undefined,
    envKey: string | undefined,
    fallback: T,
    parser: (raw: unknown) => T | undefined,
  ): T => {
    if (cfg) {
      try {
        const uiVal = parser(cfg.get(key));
        if (uiVal !== undefined) {
          sources[key] = "lm-studio-ui";
          return uiVal;
        }
      } catch {
        // Ignore missing field on mock/older configs
      }
    }
    if (envKey && env[envKey] !== undefined && env[envKey] !== "") {
      const envVal = parser(env[envKey]);
      if (envVal !== undefined) {
        sources[key] = "env-fallback";
        return envVal;
      }
    }
    sources[key] = "default";
    return fallback;
  };

  const executionMode = readField<ExecutionMode>(
    "executionMode",
    options.pluginConfig,
    "PYTHON_TOOLS_EXECUTION_MODE",
    "default",
    normalizeExecutionMode,
  );
  const confirmUnsafeTurboMode = readField<boolean>(
    "confirmUnsafeTurboMode",
    options.pluginConfig,
    "PYTHON_TOOLS_CONFIRM_UNSAFE_TURBO",
    false,
    (v) => (typeof v === "boolean" ? v : typeof v === "string" ? parseBoolEnv(v) : undefined),
  );
  const disableCatastrophicTripwires = readField<boolean>(
    "disableCatastrophicTripwires",
    options.pluginConfig,
    undefined,
    false,
    (v) => (typeof v === "boolean" ? v : undefined),
  );
  const configuredRoots = readField<string[]>(
    "workspaceRoots",
    options.pluginConfig,
    "PYTHON_TOOLS_WORKSPACE_ROOTS",
    [],
    (v) => {
      if (Array.isArray(v)) return normalizeStringArray(v);
      if (typeof v === "string" && v.trim().length > 0) {
        return v
          .split(";")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
      }
      return undefined;
    },
  );
  const allowNetworkInSupervised = readField<boolean>(
    "allowNetworkInSupervised",
    options.pluginConfig,
    undefined,
    false,
    (v) => (typeof v === "boolean" ? v : undefined),
  );
  const allowGlobalPipMutation = readField<boolean>(
    "allowGlobalPipMutation",
    options.pluginConfig,
    "PYTHON_TOOLS_ALLOW_GLOBAL_PIP",
    false,
    (v) => (typeof v === "boolean" ? v : typeof v === "string" ? parseBoolEnv(v) : undefined),
  );
  const pythonPathMode = readField<PythonPathMode>(
    "pythonPathMode",
    options.globalConfig,
    "PYTHON_TOOLS_PATH_MODE",
    "auto",
    normalizePathMode,
  );
  const manualPythonPath = readField<string>(
    "manualPythonPath",
    options.globalConfig,
    "PYTHON_TOOLS_MANUAL_PATH",
    "",
    (v) => (typeof v === "string" ? v.trim() : undefined),
  );
  const defaultTimeoutSeconds = readField<number>(
    "defaultTimeoutSeconds",
    options.pluginConfig,
    "PYTHON_TOOLS_DEFAULT_TIMEOUT_SECONDS",
    30,
    (v) => clampInt(v, 30, 1, 300),
  );
  const maxTimeoutSeconds = readField<number>(
    "maxTimeoutSeconds",
    options.pluginConfig,
    "PYTHON_TOOLS_MAX_TIMEOUT_SECONDS",
    300,
    (v) => clampInt(v, 300, 5, 600),
  );
  const inlineOutputMaxBytes = readField<number>(
    "inlineOutputMaxBytes",
    options.pluginConfig,
    "PYTHON_TOOLS_INLINE_OUTPUT_MAX_BYTES",
    12288,
    (v) => clampInt(v, 12288, 2048, 262144),
  );
  const auditLogPath = readField<string>(
    "auditLogPath",
    options.pluginConfig,
    "PYTHON_TOOLS_AUDIT_LOG",
    ".python-tools-audit.jsonl",
    (v) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined),
  );
  const outputStoreDirectory = readField<string>(
    "outputStoreDirectory",
    options.pluginConfig,
    "PYTHON_TOOLS_OUTPUT_STORE_DIR",
    ".python-tools-outputs",
    (v) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined),
  );

  const { effectiveMode, turboDowngraded } = resolveEffectiveExecutionMode(
    executionMode,
    confirmUnsafeTurboMode,
  );

  const workspaceRoots: string[] = [];
  if (options.workingDirectory && options.workingDirectory.trim().length > 0) {
    workspaceRoots.push(options.workingDirectory.trim());
  }
  for (const r of configuredRoots) {
    if (!workspaceRoots.some((existing) => existing.toLowerCase() === r.toLowerCase())) {
      workspaceRoots.push(r);
    }
  }

  return {
    executionMode,
    effectiveExecutionMode: effectiveMode,
    turboDowngraded,
    confirmUnsafeTurboMode,
    disableCatastrophicTripwires: effectiveMode === "turbo" ? disableCatastrophicTripwires : false,
    workspaceRoots,
    allowNetworkInSupervised,
    allowGlobalPipMutation,
    pythonPathMode,
    manualPythonPath,
    defaultTimeoutSeconds: Math.min(defaultTimeoutSeconds, maxTimeoutSeconds),
    maxTimeoutSeconds,
    inlineOutputMaxBytes,
    spillRetentionMaxRuns: 50,
    spillRetentionMaxBytes: 20 * 1024 * 1024,
    auditLogPath,
    auditLogMaxBytes: 5 * 1024 * 1024,
    outputStoreDirectory,
    configSources: sources,
  };
}
