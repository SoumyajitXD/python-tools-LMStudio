import { readdir, readFile, stat } from "fs/promises";
import { basename, join } from "path";
import { runBoundedProcess } from "../runtime/execRunner";
import type { OutputStore } from "../runtime/outputStore";
import { evaluateAstPolicy, inspectPythonAst, SANDBOX_NOTICE } from "../security/pythonAstGate";
import type { AstPolicyDecision, RuntimeConfig } from "../types";
import { isPytestAvailable, isRuffAvailable } from "./pythonResolver";

const IGNORED_TEST_DIRS = new Set([
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  "node_modules",
  ".python-tools-outputs",
  ".pytest_cache",
]);
const MAX_TEST_FILES_TO_SCAN = 40;

async function collectTestFilesToScan(targetPath: string | undefined, cwd: string): Promise<string[]> {
  const root = targetPath ?? cwd;
  try {
    const info = await stat(root);
    if (info.isFile()) {
      return [root];
    }
  } catch {
    return [];
  }

  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (found.length >= MAX_TEST_FILES_TO_SCAN) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_TEST_FILES_TO_SCAN) return;
      if (entry.isDirectory()) {
        if (!IGNORED_TEST_DIRS.has(entry.name)) {
          await walk(join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const name = entry.name.toLowerCase();
      if (
        name === "conftest.py" ||
        (name.endsWith(".py") && (name.startsWith("test") || name.endsWith("_test.py")))
      ) {
        found.push(join(dir, entry.name));
      }
    }
  };

  await walk(root);
  return found;
}

export interface CheckResult {
  ok: boolean;
  mode: "check" | "test";
  status?: "allow" | "block" | "approval_required";
  syntaxOk?: boolean;
  syntaxError?: string;
  ruffUsed?: boolean;
  ruffOutput?: string;
  astFindingsCount?: number;
  astFindings?: Array<{ category: string; severity: string; symbol: string; line: number; reason: string }>;
  smokeTestRan: boolean;
  smokeTestOutput?: string;
  smokeTestExitCode?: number | null;
  policyDecision?: AstPolicyDecision;
  sandboxNotice?: string;
  testRunner?: "pytest" | "unittest";
  testExitCode?: number | null;
  testOutput?: string;
  scannedFiles?: number;
  truncated?: boolean;
  runId?: string;
  error?: string;
}

export async function runCodeCheck(options: {
  interpreter: string;
  config: RuntimeConfig;
  code?: string;
  filePath?: string;
  cwd: string;
  runSmokeTest?: boolean;
  timeoutSeconds?: number;
  signal?: AbortSignal;
  outputStore?: OutputStore;
}): Promise<CheckResult> {
  const runSmokeTest = options.runSmokeTest === true; // MUST default to false!
  let source = options.code ?? "";
  if (options.filePath) {
    try {
      source = await readFile(options.filePath, "utf8");
    } catch (err) {
      return { ok: false, mode: "check", smokeTestRan: false, error: `Failed to read "${options.filePath}": ${(err as Error).message}` };
    }
  }

  // 1. AST Inspection (syntax + security findings)
  const astRes = await inspectPythonAst(options.interpreter, source);
  const syntaxOk = astRes.ok || astRes.errorType !== "SyntaxError";
  const syntaxError = !astRes.ok ? astRes.error : undefined;

  // 2. Optional Ruff check if installed (file mode or stdin)
  let ruffUsed = false;
  let ruffOutput: string | undefined;
  if (syntaxOk && (await isRuffAvailable())) {
    ruffUsed = true;
    const ruffArgs = options.filePath
      ? ["check", "--no-fix", "--output-format", "concise", options.filePath]
      : ["check", "--no-fix", "--output-format", "concise", "--stdin-filename", "snippet.py", "-"];
    const rRes = await runBoundedProcess({
      command: "ruff",
      args: ruffArgs,
      cwd: options.cwd,
      stdin: options.filePath ? undefined : source,
      timeoutMs: 15_000,
      signal: options.signal,
      inlineOutputMaxBytes: 8192,
    });
    const combined = `${rRes.stdout}${rRes.stderr ? `\n${rRes.stderr}` : ""}`.trim();
    if (combined) ruffOutput = combined;
  }

  // 3. Optional py_compile check on files
  let pyCompileError: string | undefined;
  if (syntaxOk && options.filePath) {
    const cRes = await runBoundedProcess({
      command: options.interpreter,
      args: ["-I", "-m", "py_compile", options.filePath],
      cwd: options.cwd,
      timeoutMs: 10_000,
      signal: options.signal,
      inlineOutputMaxBytes: 4096,
    });
    if (cRes.exitCode !== 0) {
      pyCompileError = (cRes.stderr || cRes.stdout).trim();
    }
  }

  const effectiveSyntaxOk = syntaxOk && !pyCompileError;
  const effectiveSyntaxError = syntaxError ?? pyCompileError;

  // 4. Optional smoke test (ONLY when explicitly requested AND passes AST policy gate!)
  let smokeTestRan = false;
  let smokeTestOutput: string | undefined;
  let smokeTestExitCode: number | null | undefined;
  let policyDecision: AstPolicyDecision | undefined;
  let runId: string | undefined;
  let truncated = false;

  if (runSmokeTest && effectiveSyntaxOk) {
    policyDecision = evaluateAstPolicy(astRes, options.config);
    if (policyDecision.action !== "allow") {
      return {
        ok: false,
        mode: "check",
        syntaxOk: effectiveSyntaxOk,
        ruffUsed,
        ruffOutput,
        astFindingsCount: astRes.findings.length,
        astFindings: astRes.findings,
        smokeTestRan: false,
        policyDecision,
        error: `Smoke test blocked by AST policy (${policyDecision.action}): ${policyDecision.summary}`,
      };
    }

    const timeoutMs = Math.min(options.timeoutSeconds ?? options.config.defaultTimeoutSeconds, options.config.maxTimeoutSeconds) * 1000;
    const args = options.filePath ? [options.filePath] : ["-c", source];
    const execRes = await runBoundedProcess({
      command: options.interpreter,
      args,
      cwd: options.cwd,
      timeoutMs,
      signal: options.signal,
      outputStore: options.outputStore,
      inlineOutputMaxBytes: options.config.inlineOutputMaxBytes,
    });
    smokeTestRan = true;
    smokeTestExitCode = execRes.exitCode;
    smokeTestOutput = `${execRes.stdout}${execRes.stderr ? `\n--- STDERR ---\n${execRes.stderr}` : ""}`.trim();
    truncated = execRes.truncated;
    runId = execRes.runId;
  }

  return {
    ok: effectiveSyntaxOk && (!smokeTestRan || smokeTestExitCode === 0),
    mode: "check",
    syntaxOk: effectiveSyntaxOk,
    syntaxError: effectiveSyntaxError,
    ruffUsed,
    ruffOutput,
    astFindingsCount: astRes.findings.length,
    astFindings: astRes.findings,
    smokeTestRan,
    smokeTestOutput,
    smokeTestExitCode,
    policyDecision,
    truncated,
    runId,
  };
}

export async function runTestSuite(options: {
  interpreter: string;
  config: RuntimeConfig;
  targetPath?: string;
  cwd: string;
  timeoutSeconds?: number;
  signal?: AbortSignal;
  outputStore?: OutputStore;
}): Promise<CheckResult> {
  if (options.config.effectiveExecutionMode === "disabled" || options.config.effectiveExecutionMode === "read-only") {
    return {
      ok: false,
      mode: "test",
      status: "block",
      smokeTestRan: false,
      error: `Running tests is blocked in '${options.config.effectiveExecutionMode}' mode.`,
    };
  }

  const testFiles = await collectTestFilesToScan(options.targetPath, options.cwd);
  const aggregatedFindings: Array<{ category: string; severity: string; symbol: string; line: number; reason: string }> = [];
  let blockingDecision: AstPolicyDecision | undefined;

  for (const file of testFiles) {
    let source = "";
    try {
      source = await readFile(file, "utf8");
    } catch (err) {
      return {
        ok: false,
        mode: "test",
        status: "block",
        smokeTestRan: false,
        error: `Failed to read test file "${file}" for AST policy scan: ${(err as Error).message}`,
      };
    }

    const astRes = await inspectPythonAst(options.interpreter, source);
    const decision = evaluateAstPolicy(astRes, options.config);
    for (const f of astRes.findings) {
      aggregatedFindings.push({
        category: f.category,
        severity: f.severity,
        symbol: `${basename(file)}:${f.symbol}`,
        line: f.line,
        reason: f.reason,
      });
    }
    if (decision.action !== "allow") {
      blockingDecision = decision;
      break;
    }
  }

  // In supervised mode, always require explicit approval before executing pytest/unittest
  // because test discovery runs arbitrary workspace Python code.
  if (options.config.effectiveExecutionMode === "supervised") {
    const decision: AstPolicyDecision = blockingDecision ?? {
      action: "approval_required",
      effectiveMode: "supervised",
      turboDowngraded: options.config.turboDowngraded,
      findings: [],
      blockingFindings: [],
      summary: `Approval required before running tests in 'supervised' mode (${testFiles.length} test file(s) scanned).`,
      sandboxNotice: SANDBOX_NOTICE,
    };
    return {
      ok: false,
      mode: "test",
      status: "approval_required",
      smokeTestRan: false,
      scannedFiles: testFiles.length,
      astFindingsCount: aggregatedFindings.length,
      astFindings: aggregatedFindings,
      policyDecision: decision,
      sandboxNotice: SANDBOX_NOTICE,
      error: decision.summary,
    };
  }

  if (blockingDecision && blockingDecision.action !== "allow") {
    return {
      ok: false,
      mode: "test",
      status: blockingDecision.action,
      smokeTestRan: false,
      scannedFiles: testFiles.length,
      astFindingsCount: aggregatedFindings.length,
      astFindings: aggregatedFindings,
      policyDecision: blockingDecision,
      sandboxNotice: SANDBOX_NOTICE,
      error: `Test execution blocked by AST policy (${blockingDecision.action}): ${blockingDecision.summary}`,
    };
  }

  const usePytest = await isPytestAvailable(options.interpreter);
  const runner: "pytest" | "unittest" = usePytest ? "pytest" : "unittest";
  const args = usePytest
    ? ["-m", "pytest", "-q", "--tb=short", ...(options.targetPath ? [options.targetPath] : [])]
    : ["-m", "unittest", "discover", ...(options.targetPath ? ["-s", options.targetPath] : [])];

  const timeoutMs = Math.min(options.timeoutSeconds ?? options.config.defaultTimeoutSeconds, options.config.maxTimeoutSeconds) * 1000;
  const res = await runBoundedProcess({
    command: options.interpreter,
    args,
    cwd: options.cwd,
    timeoutMs,
    signal: options.signal,
    outputStore: options.outputStore,
    inlineOutputMaxBytes: options.config.inlineOutputMaxBytes,
  });

  const combined = `${res.stdout}${res.stderr ? `\n--- STDERR ---\n${res.stderr}` : ""}`.trim();
  return {
    ok: res.exitCode === 0 && !res.timedOut && !res.aborted,
    mode: "test",
    smokeTestRan: true,
    scannedFiles: testFiles.length,
    testRunner: runner,
    testExitCode: res.exitCode,
    testOutput: combined,
    truncated: res.truncated,
    runId: res.runId,
    error: res.exitCode === 0 ? undefined : res.timedOut ? "Test run timed out." : res.spawnError,
  };
}
