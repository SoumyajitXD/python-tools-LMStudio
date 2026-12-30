export type ExecutionMode = "disabled" | "read-only" | "default" | "supervised" | "turbo";

export type PythonPathMode = "auto" | "manual";

export type JobStatus = "running" | "completed" | "failed" | "timed_out" | "killed";

export interface RuntimeConfig {
  executionMode: ExecutionMode;
  effectiveExecutionMode: ExecutionMode;
  turboDowngraded: boolean;
  confirmUnsafeTurboMode: boolean;
  disableCatastrophicTripwires: boolean;
  workspaceRoots: string[];
  allowNetworkInSupervised: boolean;
  allowGlobalPipMutation: boolean;
  pythonPathMode: PythonPathMode;
  manualPythonPath: string;
  defaultTimeoutSeconds: number;
  maxTimeoutSeconds: number;
  inlineOutputMaxBytes: number;
  spillRetentionMaxRuns: number;
  spillRetentionMaxBytes: number;
  auditLogPath: string;
  auditLogMaxBytes: number;
  outputStoreDirectory: string;
  configSources: Record<string, "lm-studio-ui" | "env-fallback" | "default">;
}

export interface OutputRef {
  runId: string;
  stdoutPath?: string;
  stderrPath?: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutLines: number;
  stderrLines: number;
}

export interface JobSummary {
  jobId: string;
  runId?: string;
  commandPreview: string;
  cwd: string;
  pid: number | null;
  status: JobStatus;
  startedAt: number;
  endedAt?: number;
  exitCode: number | null;
  stdoutBytes: number;
  stderrBytes: number;
  spilledStdoutPath?: string;
  spilledStderrPath?: string;
}

export type AstRiskCategory =
  | "process_exec"
  | "dynamic_exec"
  | "native_ffi"
  | "fs_delete"
  | "fs_write"
  | "network"
  | "catastrophic"
  | "parse_error";

export type AstRiskSeverity = "low" | "medium" | "high" | "critical";

export interface AstFinding {
  category: AstRiskCategory;
  severity: AstRiskSeverity;
  symbol: string;
  line: number;
  reason: string;
}

export interface AstInspectionResult {
  ok: boolean;
  interpreter: string;
  findings: AstFinding[];
  imports: string[];
  error?: string;
  errorType?: string;
  timedOut?: boolean;
}

export type PolicyAction = "allow" | "block" | "approval_required";

export interface AstPolicyDecision {
  action: PolicyAction;
  effectiveMode: ExecutionMode;
  turboDowngraded: boolean;
  summary: string;
  findings: AstFinding[];
  blockingFindings: AstFinding[];
  inspectionError?: string;
  sandboxNotice: string;
}

export interface InterpreterInfo {
  executable: string;
  version: string;
  source: "manual" | "config" | "venv" | "py-launcher" | "conda" | "uv" | "path";
  isVenv: boolean;
  isWorkspaceVenv: boolean;
  venvRoot?: string;
  isDefault?: boolean;
}
