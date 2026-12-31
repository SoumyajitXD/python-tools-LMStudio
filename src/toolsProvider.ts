import { tool, type ToolsProviderController } from "@lmstudio/sdk";
import { readdir, readFile, stat } from "fs/promises";
import { join } from "path";
import { z } from "zod";
import { appendAuditLog, resolveConfiguredPath, sha256 } from "./audit";
import { configSchematics, globalConfigSchematics, loadRuntimeConfig } from "./config";
import { runBoundedProcess } from "./runtime/execRunner";
import { JobManager } from "./runtime/jobManager";
import { OutputStore } from "./runtime/outputStore";
import {
  evaluateAstPolicy,
  inspectPythonAst,
  SANDBOX_NOTICE,
} from "./security/pythonAstGate";
import {
  checkChildEntryContainment,
  checkProtectedInternalPath,
  resolveWorkspaceDirectoryPath,
  resolveWorkspacePath,
} from "./security/safePaths";
import type { RuntimeConfig } from "./types";
import { runCodeCheck, runTestSuite } from "./utils/pythonBugChecker";
import {
  atomicWriteFile,
  editFileByLines,
  editFileByReplace,
} from "./utils/pythonFileEditor";
import {
  installPackages,
  listPackages,
  uninstallPackages,
} from "./utils/pythonPackageInstaller";
import {
  createWorkspaceVenv,
  isPytestAvailable,
  isRuffAvailable,
  isUvAvailable,
  listAvailableInterpreters,
  resolveActiveInterpreter,
  switchInterpreter,
} from "./utils/pythonResolver";

export interface PluginRuntime {
  dispose: () => Promise<void>;
  disposeSync: () => void;
}

const NO_WORKSPACE_ROOT_ERROR =
  "No workspace root is configured. Set a working directory in LM Studio or add at least one directory to 'workspaceRoots' in plugin settings.";

function getBaseWorkspaceDir(ctl: ToolsProviderController): string | undefined {
  try {
    const wd = ctl.getWorkingDirectory();
    if (wd && wd.trim().length > 0) return wd.trim();
  } catch {
    // No working directory provided by host.
  }
  return undefined;
}

function readConfig(ctl: ToolsProviderController): { config: RuntimeConfig; baseDir?: string } {
  const wd = getBaseWorkspaceDir(ctl);
  const pluginConfig = ctl.getPluginConfig(configSchematics);
  const globalConfig = ctl.getGlobalPluginConfig(globalConfigSchematics);
  const config = loadRuntimeConfig({
    pluginConfig,
    globalConfig,
    workingDirectory: wd,
  });
  const baseDir = wd ?? config.workspaceRoots[0];
  return { config, baseDir };
}

function checkDisabled(config: RuntimeConfig, toolName: string): { ok: false; status: "block"; error: string } | null {
  if (config.effectiveExecutionMode === "disabled") {
    return {
      ok: false,
      status: "block",
      error: `Tool '${toolName}' is blocked because executionMode is 'disabled'. Only 'python_diagnostics' is available in disabled mode.`,
    };
  }
  return null;
}

function checkWorkspaceConfigured(
  config: RuntimeConfig,
  baseDir: string | undefined,
): { ok: false; error: string } | null {
  if (!baseDir || config.workspaceRoots.length === 0) {
    return { ok: false, error: NO_WORKSPACE_ROOT_ERROR };
  }
  return null;
}

export function createToolsProvider(runtimeRef: { current?: PluginRuntime }) {
  return async (ctl: ToolsProviderController) => {
    let currentOutputDir: string | undefined;
    let outputStore: OutputStore | undefined;

    const getOutputStore = (): OutputStore => {
      const { config, baseDir } = readConfig(ctl);
      if (!baseDir) {
        throw new Error(NO_WORKSPACE_ROOT_ERROR);
      }
      const nextDir = resolveConfiguredPath(config.outputStoreDirectory, baseDir);
      if (!outputStore || nextDir !== currentOutputDir) {
        currentOutputDir = nextDir;
        outputStore = new OutputStore(
          nextDir,
          config.spillRetentionMaxRuns,
          config.spillRetentionMaxBytes,
        );
      }
      return outputStore;
    };

    const jobManager = new JobManager({ getOutputStore });

    runtimeRef.current = {
      dispose: async () => {
        await jobManager.dispose();
      },
      disposeSync: () => {
        jobManager.disposeSync();
      },
    };

    const audit = (config: RuntimeConfig, baseDir: string | undefined, entry: Record<string, unknown>) => {
      if (!baseDir) return Promise.resolve();
      const logPath = resolveConfiguredPath(config.auditLogPath, baseDir);
      return appendAuditLog(logPath, entry, config.auditLogMaxBytes);
    };

    return [
      // 1. python_exec
      tool({
        name: "python_exec",
        description:
          "Execute inline Python code OR a workspace Python script file with AST policy gating, hard timeouts, UTF-8 Windows env, output spilling, and optional background job mode.",
        parameters: {
          code: z.string().optional().describe("Inline Python code to execute (mutually exclusive with filePath)."),
          filePath: z.string().optional().describe("Workspace Python script path to execute."),
          args: z.array(z.string()).optional().describe("Optional CLI arguments passed to the script."),
          cwd: z.string().optional().describe("Optional working directory inside allowed workspace roots."),
          timeoutSeconds: z.number().int().min(1).max(600).optional().describe("Execution timeout in seconds."),
          background: z.boolean().optional().describe("If true, launch as a managed background job."),
          yieldMs: z.number().int().min(0).max(10000).optional().describe("Wait up to yieldMs for a background job to finish early."),
          stdin: z.string().optional().describe("Optional text written to stdin."),
        },
        implementation: async (params, ctx) => {
          const { config, baseDir } = readConfig(ctl);
          const disabled = checkDisabled(config, "python_exec");
          if (disabled) return disabled;
          const noRoot = checkWorkspaceConfigured(config, baseDir);
          if (noRoot) return noRoot;
          const safeBaseDir = baseDir!;

          const hasCode = typeof params.code === "string" && params.code.length > 0;
          const hasFile = typeof params.filePath === "string" && params.filePath.trim().length > 0;
          if (hasCode === hasFile) {
            return { ok: false, error: "Provide exactly one of 'code' or 'filePath'." };
          }

          let cwd: string;
          try {
            cwd = resolveWorkspaceDirectoryPath(params.cwd, safeBaseDir, config.workspaceRoots);
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }

          let interpreter;
          try {
            interpreter = await resolveActiveInterpreter(config);
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }

          let sourceToInspect = "";
          let targetFile: string | undefined;
          if (hasFile) {
            try {
              targetFile = resolveWorkspacePath(params.filePath!, safeBaseDir, config.workspaceRoots, {
                label: "Script file",
              });
              sourceToInspect = await readFile(targetFile, "utf8");
            } catch (err) {
              return { ok: false, error: (err as Error).message };
            }
          } else {
            sourceToInspect = params.code!;
          }

          const astRes = await inspectPythonAst(interpreter.executable, sourceToInspect);
          const policy = evaluateAstPolicy(astRes, config);

          if (policy.action !== "allow") {
            await audit(config, safeBaseDir, {
              tool: "python_exec",
              action: policy.action,
              mode: policy.effectiveMode,
              codeSha256: sha256(sourceToInspect),
              filePath: targetFile,
              findings: policy.blockingFindings.map((f) => `${f.category}:${f.symbol}@${f.line}`),
            });
            return {
              ok: false,
              status: policy.action,
              effectiveMode: policy.effectiveMode,
              turboDowngraded: policy.turboDowngraded,
              error: policy.summary,
              findings: policy.blockingFindings,
              sandboxNotice: SANDBOX_NOTICE,
            };
          }

          const timeoutSeconds = Math.min(
            params.timeoutSeconds ?? config.defaultTimeoutSeconds,
            config.maxTimeoutSeconds,
          );
          const execArgs = targetFile
            ? [targetFile, ...(params.args ?? [])]
            : ["-c", sourceToInspect, ...(params.args ?? [])];

          if (params.background) {
            let started;
            try {
              started = await jobManager.startJob({
                interpreter: interpreter.executable,
                args: execArgs,
                commandPreview: targetFile ?? sourceToInspect,
                cwd,
                timeoutSeconds,
                stdin: params.stdin,
                yieldMs: params.yieldMs,
              });
            } catch (err) {
              return { ok: false, error: (err as Error).message };
            }
            await audit(config, safeBaseDir, {
              tool: "python_exec",
              action: "background_start",
              mode: policy.effectiveMode,
              jobId: started.job.jobId,
              pid: started.job.pid,
              codeSha256: sha256(sourceToInspect),
              filePath: targetFile,
            });
            return {
              ok: true,
              background: true,
              finishedEarly: started.finishedEarly,
              job: started.job,
              stdout: started.stdout,
              stderr: started.stderr,
              interpreter: interpreter.executable,
              effectiveMode: policy.effectiveMode,
            };
          }

          const res = await runBoundedProcess({
            command: interpreter.executable,
            args: execArgs,
            cwd,
            stdin: params.stdin,
            timeoutMs: timeoutSeconds * 1000,
            signal: ctx.signal,
            outputStore: getOutputStore(),
            inlineOutputMaxBytes: config.inlineOutputMaxBytes,
          });

          await audit(config, baseDir, {
            tool: "python_exec",
            action: "exec",
            mode: policy.effectiveMode,
            runId: res.runId,
            exitCode: res.exitCode,
            durationMs: res.durationMs,
            timedOut: res.timedOut,
            aborted: res.aborted,
            truncated: res.truncated,
            codeSha256: sha256(sourceToInspect),
            filePath: targetFile,
          });

          return {
            ok: res.exitCode === 0 && !res.timedOut && !res.aborted && !res.spawnError,
            runId: res.runId,
            exitCode: res.exitCode,
            durationMs: res.durationMs,
            timedOut: res.timedOut,
            aborted: res.aborted,
            truncated: res.truncated,
            stdout: res.stdout,
            stderr: res.stderr,
            outputRef: res.outputRef,
            interpreter: interpreter.executable,
            effectiveMode: policy.effectiveMode,
            error: res.spawnError,
          };
        },
      }),

      // 2. python_job
      tool({
        name: "python_job",
        description: "Manage background Python jobs started by python_exec(background=true): list, status, write_stdin, or kill.",
        parameters: {
          action: z.enum(["list", "status", "write_stdin", "kill"]).describe("Job management action."),
          jobId: z.string().optional().describe("Target jobId (required for status, write_stdin, kill)."),
          input: z.string().optional().describe("Text to send to stdin (for write_stdin)."),
          closeStdin: z.boolean().optional().describe("Close stdin after writing (for write_stdin)."),
        },
        implementation: async (params) => {
          const { config } = readConfig(ctl);
          const disabled = checkDisabled(config, "python_job");
          if (disabled) return disabled;

          if (params.action === "list") {
            return { ok: true, jobs: jobManager.listJobs() };
          }
          if (!params.jobId) {
            return { ok: false, error: `'jobId' is required for action '${params.action}'.` };
          }
          if (params.action === "status") {
            return jobManager.getJobStatus(params.jobId);
          }
          if (params.action === "write_stdin") {
            if (config.effectiveExecutionMode === "read-only") {
              return { ok: false, status: "block", error: "Writing to job stdin is blocked in 'read-only' mode." };
            }
            if (params.input === undefined) {
              return { ok: false, error: "'input' is required for action 'write_stdin'." };
            }
            return jobManager.writeStdin(params.jobId, params.input, params.closeStdin ?? false);
          }
          return jobManager.killJob(params.jobId);
        },
      }),

      // 3. python_read_output
      tool({
        name: "python_read_output",
        description: "Paginate or regex-grep spilled stdout/stderr logs or background job output by runId or jobId.",
        parameters: {
          runId: z.string().optional().describe("Run ID returned when python_exec output was truncated/spilled."),
          jobId: z.string().optional().describe("Background job ID returned by python_exec(background=true)."),
          stream: z.enum(["stdout", "stderr", "both"]).optional().describe("Stream to inspect (default: both)."),
          startLine: z.number().int().min(1).optional().describe("1-indexed start line (default: 1)."),
          maxLines: z.number().int().min(1).max(500).optional().describe("Max lines to return (default: 120)."),
          grep: z.string().optional().describe("Optional case-insensitive regex filter."),
        },
        implementation: async (params) => {
          const { config, baseDir } = readConfig(ctl);
          const disabled = checkDisabled(config, "python_read_output");
          if (disabled) return disabled;

          const id = params.jobId ?? params.runId;
          if (!id) {
            return { ok: false, error: "Provide 'runId' or 'jobId'." };
          }
          const stream = params.stream ?? "both";
          if (params.jobId || jobManager.findJob(id)) {
            return jobManager.readJobOutputSlice(id, {
              stream,
              startLine: params.startLine,
              maxLines: params.maxLines,
              grep: params.grep,
            });
          }
          const noRoot = checkWorkspaceConfigured(config, baseDir);
          if (noRoot) return noRoot;
          return getOutputStore().readSlice({
            runId: id,
            stream,
            startLine: params.startLine,
            maxLines: params.maxLines,
            grep: params.grep,
          });
        },
      }),

      // 4. python_read_file
      tool({
        name: "python_read_file",
        description: "Read a workspace file safely with canonical symlink-escape rejection and optional line range slicing.",
        parameters: {
          filePath: z.string().describe("Path to read inside allowed workspace roots."),
          startLine: z.number().int().min(1).optional().describe("1-indexed first line to return."),
          endLine: z.number().int().min(1).optional().describe("1-indexed last line to return (inclusive)."),
          includeLineNumbers: z.boolean().optional().describe("Prefix each returned line with its line number."),
        },
        implementation: async (params) => {
          const { config, baseDir } = readConfig(ctl);
          const disabled = checkDisabled(config, "python_read_file");
          if (disabled) return disabled;
          const noRoot = checkWorkspaceConfigured(config, baseDir);
          if (noRoot) return noRoot;

          let resolved: string;
          try {
            resolved = resolveWorkspacePath(params.filePath, baseDir!, config.workspaceRoots, { label: "File" });
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }
          try {
            const info = await stat(resolved);
            if (!info.isFile()) {
              return { ok: false, error: `"${params.filePath}" is not a regular file.` };
            }
            const raw = await readFile(resolved, "utf8");
            const lines = raw.split(/\r?\n/);
            const start = Math.max(1, params.startLine ?? 1);
            const end = Math.min(lines.length, params.endLine ?? lines.length);
            if (start > lines.length && lines.length > 0) {
              return { ok: false, error: `startLine ${start} exceeds file length (${lines.length} lines).` };
            }
            const slice = lines.slice(start - 1, end);
            const content = params.includeLineNumbers
              ? slice.map((line, i) => `${start + i}: ${line}`).join("\n")
              : slice.join("\n");
            return {
              ok: true,
              filePath: resolved,
              totalLines: lines.length,
              startLine: start,
              endLine: end,
              content,
            };
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }
        },
      }),

      // 5. python_save_file
      tool({
        name: "python_save_file",
        description: "Atomically create or overwrite a workspace file (same-dir temp + rename). Optional pre-commit syntax check applies to .py/.pyi files only.",
        parameters: {
          filePath: z.string().describe("Target file path inside allowed workspace roots."),
          content: z.string().describe("Full UTF-8 text content to write."),
          validateSyntax: z.boolean().optional().describe("Pre-commit syntax validation for .py/.pyi files (default: true)."),
        },
        implementation: async (params) => {
          const { config, baseDir } = readConfig(ctl);
          const disabled = checkDisabled(config, "python_save_file");
          if (disabled) return disabled;
          if (config.effectiveExecutionMode === "read-only") {
            return { ok: false, status: "block", error: "File writes are blocked in 'read-only' mode." };
          }
          const noRoot = checkWorkspaceConfigured(config, baseDir);
          if (noRoot) return noRoot;
          const safeBaseDir = baseDir!;

          let resolved: string;
          try {
            resolved = resolveWorkspacePath(params.filePath, safeBaseDir, config.workspaceRoots, { label: "File" });
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }
          const protectedCheck = checkProtectedInternalPath(resolved, safeBaseDir, {
            auditLogPath: config.auditLogPath,
            outputStoreDirectory: config.outputStoreDirectory,
          });
          if (protectedCheck.protected) {
            return { ok: false, status: "block", error: protectedCheck.reason };
          }

          let interpreter: string | undefined;
          if (params.validateSyntax !== false) {
            try {
              interpreter = (await resolveActiveInterpreter(config)).executable;
            } catch {
              // If no interpreter is available, skip syntax check cleanly.
            }
          }

          const res = await atomicWriteFile(resolved, params.content, {
            interpreter,
            validateSyntax: params.validateSyntax !== false,
          });
          await audit(config, baseDir, {
            tool: "python_save_file",
            filePath: resolved,
            ok: res.ok,
            bytesWritten: res.bytesWritten,
            rolledBack: res.rolledBack,
          });
          return res;
        },
      }),

      // 6. python_edit_file
      tool({
        name: "python_edit_file",
        description: "Atomically edit a workspace file using mode='replace' (find/replace) or mode='lines' (replace/insert/delete by line range), with .py/.pyi syntax rollback and concise unified diff output. Note: 'find' is only valid for mode='replace' and is rejected in mode='lines'.",
        parameters: {
          filePath: z.string().describe("Target file path inside allowed workspace roots."),
          mode: z.enum(["replace", "lines"]).describe("Edit mode: 'replace' or 'lines'."),
          find: z.string().optional().describe("Text to find (required for mode='replace'; rejected for mode='lines')."),
          replace: z.string().optional().describe("Replacement text (for mode='replace' or mode='lines')."),
          replaceAll: z.boolean().optional().describe("Replace all occurrences (mode='replace')."),
          operation: z.enum(["replace", "insert", "delete"]).optional().describe("Line edit operation (mode='lines', default: replace)."),
          startLine: z.number().int().min(1).optional().describe("1-indexed start line (required for mode='lines')."),
          endLine: z.number().int().min(1).optional().describe("1-indexed end line (optional for mode='lines')."),
          validateSyntax: z.boolean().optional().describe("Pre-commit syntax check for .py/.pyi files (default: true)."),
        },
        implementation: async (params) => {
          const { config, baseDir } = readConfig(ctl);
          const disabled = checkDisabled(config, "python_edit_file");
          if (disabled) return disabled;
          if (config.effectiveExecutionMode === "read-only") {
            return { ok: false, status: "block", error: "File edits are blocked in 'read-only' mode." };
          }
          const noRoot = checkWorkspaceConfigured(config, baseDir);
          if (noRoot) return noRoot;
          const safeBaseDir = baseDir!;

          let resolved: string;
          try {
            resolved = resolveWorkspacePath(params.filePath, safeBaseDir, config.workspaceRoots, { label: "File" });
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }
          const protectedCheck = checkProtectedInternalPath(resolved, safeBaseDir, {
            auditLogPath: config.auditLogPath,
            outputStoreDirectory: config.outputStoreDirectory,
          });
          if (protectedCheck.protected) {
            return { ok: false, status: "block", error: protectedCheck.reason };
          }

          let interpreter: string | undefined;
          if (params.validateSyntax !== false) {
            try {
              interpreter = (await resolveActiveInterpreter(config)).executable;
            } catch {
              // skip if unavailable
            }
          }

          const res =
            params.mode === "replace"
              ? await editFileByReplace(resolved, params.find ?? "", params.replace ?? "", {
                  replaceAll: params.replaceAll,
                  interpreter,
                  validateSyntax: params.validateSyntax !== false,
                })
              : params.find !== undefined
                ? {
                    ok: false,
                    filePath: resolved,
                    mode: "lines" as const,
                    syntaxChecked: false,
                    rolledBack: false,
                    error: "'find' is only valid for mode='replace' and cannot be used with mode='lines'. Use mode='replace' for find/replace, or omit 'find' for line-range edits.",
                  }
                : params.startLine === undefined
                  ? {
                      ok: false,
                      filePath: resolved,
                      mode: "lines" as const,
                      syntaxChecked: false,
                      rolledBack: false,
                      error: "'startLine' is required for mode='lines'.",
                    }
                  : await editFileByLines(
                      resolved,
                      params.operation ?? "replace",
                      params.startLine,
                      params.endLine,
                      params.replace,
                      { interpreter, validateSyntax: params.validateSyntax !== false },
                    );

          await audit(config, baseDir, {
            tool: "python_edit_file",
            filePath: resolved,
            mode: params.mode,
            ok: res.ok,
            rolledBack: res.rolledBack,
          });
          return res;
        },
      }),

      // 7. python_list_dir
      tool({
        name: "python_list_dir",
        description: "List directory entries inside allowed workspace roots. Symlink/junction targets escaping workspace roots are rejected via canonical realpath checks.",
        parameters: {
          dirPath: z.string().optional().describe("Directory path inside workspace roots (defaults to working directory)."),
        },
        implementation: async (params) => {
          const { config, baseDir } = readConfig(ctl);
          const disabled = checkDisabled(config, "python_list_dir");
          if (disabled) return disabled;
          const noRoot = checkWorkspaceConfigured(config, baseDir);
          if (noRoot) return noRoot;

          let resolvedDir: string;
          try {
            resolvedDir = resolveWorkspaceDirectoryPath(params.dirPath, baseDir!, config.workspaceRoots);
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }

          try {
            const names = await readdir(resolvedDir);
            const entries: Array<{ name: string; type: "file" | "directory" | "other"; isSymlink: boolean }> = [];
            const rejectedEntries: Array<{ name: string; reason: string }> = [];

            for (const name of names) {
              const full = join(resolvedDir, name);
              const check = checkChildEntryContainment(full, config.workspaceRoots);
              if (!check.allowed) {
                rejectedEntries.push({ name, reason: check.reason ?? "outside workspace roots" });
                continue;
              }
              entries.push({
                name,
                type: check.isDirectory ? "directory" : check.isFile ? "file" : "other",
                isSymlink: check.isSymlink,
              });
            }

            return {
              ok: true,
              directory: resolvedDir,
              entries,
              rejectedEntries: rejectedEntries.length > 0 ? rejectedEntries : undefined,
            };
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }
        },
      }),

      // 8. python_check
      tool({
        name: "python_check",
        description: "Analyze inline Python code or a workspace file (AST + py_compile + ruff if available), OR run pytest/unittest with mode='test'. runSmokeTest defaults to false and is AST-policy gated.",
        parameters: {
          mode: z.enum(["check", "test"]).optional().describe("Mode: 'check' (default) for static analysis or 'test' to run pytest/unittest."),
          code: z.string().optional().describe("Inline Python code (mode='check')."),
          filePath: z.string().optional().describe("Workspace file or test target path."),
          runSmokeTest: z.boolean().optional().describe("Explicitly execute snippet after AST gate (default: false)."),
          timeoutSeconds: z.number().int().min(1).max(300).optional().describe("Timeout in seconds."),
        },
        implementation: async (params, ctx) => {
          const { config, baseDir } = readConfig(ctl);
          const disabled = checkDisabled(config, "python_check");
          if (disabled) return disabled;
          const noRoot = checkWorkspaceConfigured(config, baseDir);
          if (noRoot) return noRoot;
          const safeBaseDir = baseDir!;

          let interpreter;
          try {
            interpreter = await resolveActiveInterpreter(config);
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }

          let targetPath: string | undefined;
          if (params.filePath) {
            try {
              targetPath = resolveWorkspacePath(params.filePath, safeBaseDir, config.workspaceRoots, {
                label: "Target path",
              });
            } catch (err) {
              return { ok: false, error: (err as Error).message };
            }
          }

          if (params.mode === "test") {
            const testRes = await runTestSuite({
              interpreter: interpreter.executable,
              config,
              targetPath,
              cwd: safeBaseDir,
              timeoutSeconds: params.timeoutSeconds,
              signal: ctx.signal,
              outputStore: getOutputStore(),
            });
            await audit(config, safeBaseDir, {
              tool: "python_check",
              action: "test",
              status: testRes.status ?? (testRes.ok ? "allow" : "block"),
              mode: config.effectiveExecutionMode,
              targetPath,
              scannedFiles: testRes.scannedFiles,
              ok: testRes.ok,
            });
            return testRes;
          }

          if (!params.code && !targetPath) {
            return { ok: false, error: "Provide 'code' or 'filePath' for mode='check'." };
          }

          return runCodeCheck({
            interpreter: interpreter.executable,
            config,
            code: params.code,
            filePath: targetPath,
            cwd: safeBaseDir,
            runSmokeTest: params.runSmokeTest === true,
            timeoutSeconds: params.timeoutSeconds,
            signal: ctx.signal,
            outputStore: getOutputStore(),
          });
        },
      }),

      // 9. python_env
      tool({
        name: "python_env",
        description: "Inspect or manage Python interpreters, workspace .venv, and packages (prefers uv pip with fallback to python -m pip). Blocks global system Python package mutation by default.",
        parameters: {
          action: z.enum([
            "status",
            "list_interpreters",
            "switch",
            "create_venv",
            "install_packages",
            "uninstall_packages",
            "list_packages",
          ]).describe("Environment action."),
          target: z.string().optional().describe("Interpreter version/path/'workspace-venv'/'reset' for action='switch'."),
          venvName: z.string().optional().describe("Virtualenv folder name for action='create_venv' (default: '.venv')."),
          packages: z.array(z.string()).optional().describe("Strict PEP 508 package specs for install/uninstall."),
          upgrade: z.boolean().optional().describe("Upgrade flag for install_packages."),
        },
        implementation: async (params, ctx) => {
          const { config, baseDir } = readConfig(ctl);
          const disabled = checkDisabled(config, "python_env");
          if (disabled) return disabled;

          if (params.action === "list_interpreters") {
            const interpreters = await listAvailableInterpreters(config);
            return { ok: true, interpreters };
          }

          if (params.action === "switch") {
            return switchInterpreter(params.target ?? "", config);
          }

          if (params.action === "create_venv") {
            if (config.effectiveExecutionMode === "read-only") {
              return { ok: false, status: "block", error: "Creating a virtualenv is blocked in 'read-only' mode." };
            }
            const noRoot = checkWorkspaceConfigured(config, baseDir);
            if (noRoot) return noRoot;
            const base = await resolveActiveInterpreter(config);
            return createWorkspaceVenv(baseDir!, base.executable, params.venvName ?? ".venv");
          }

          let active;
          try {
            active = await resolveActiveInterpreter(config);
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }

          if (params.action === "status") {
            const [uv, ruff, pytest] = await Promise.all([
              isUvAvailable(),
              isRuffAvailable(),
              isPytestAvailable(active.executable),
            ]);
            return {
              ok: true,
              activeInterpreter: active,
              pythonPathMode: config.pythonPathMode,
              tools: { uv, ruff, pytest },
              allowGlobalPipMutation: config.allowGlobalPipMutation,
              workspaceRoots: config.workspaceRoots,
              workspaceConfigured: config.workspaceRoots.length > 0,
            };
          }

          const noRoot = checkWorkspaceConfigured(config, baseDir);
          if (noRoot) return noRoot;
          const safeBaseDir = baseDir!;

          if (params.action === "list_packages") {
            return listPackages(active, config, { signal: ctx.signal, cwd: safeBaseDir });
          }

          if (params.action === "install_packages") {
            const res = await installPackages(params.packages ?? [], active, config, {
              upgrade: params.upgrade,
              signal: ctx.signal,
              cwd: safeBaseDir,
            });
            await audit(config, safeBaseDir, {
              tool: "python_env",
              action: "install_packages",
              ok: res.ok,
              backend: res.backend,
              packages: params.packages,
              rejected: res.rejectedSpecs?.map((r) => r.spec),
            });
            return res;
          }

          const res = await uninstallPackages(params.packages ?? [], active, config, {
            signal: ctx.signal,
            cwd: safeBaseDir,
          });
          await audit(config, safeBaseDir, {
            tool: "python_env",
            action: "uninstall_packages",
            ok: res.ok,
            backend: res.backend,
            packages: params.packages,
            rejected: res.rejectedSpecs?.map((r) => r.spec),
          });
          return res;
        },
      }),

      // 10. python_diagnostics
      tool({
        name: "python_diagnostics",
        description: "Return active config, policy mode, workspace roots, active Python/.venv, and runtime/AST self-check. Optional inspectCode runs a dry-run AST policy check without executing.",
        parameters: {
          inspectCode: z.string().optional().describe("Optional Python code to dry-run inspect with the AST policy gate (never executes)."),
        },
        implementation: async (params) => {
          const { config, baseDir } = readConfig(ctl);
          let activeInterpreter = null;
          let interpreterError: string | undefined;
          try {
            activeInterpreter = await resolveActiveInterpreter(config);
          } catch (err) {
            interpreterError = (err as Error).message;
          }

          let astSelfCheck: { ok: boolean; error?: string } = { ok: false, error: "No interpreter available." };
          let dryRunInspection: unknown;
          if (activeInterpreter) {
            const selfAst = await inspectPythonAst(activeInterpreter.executable, "x = 1 + 2\nprint(x)");
            astSelfCheck = { ok: selfAst.ok, error: selfAst.error };
            if (params.inspectCode !== undefined) {
              const insp = await inspectPythonAst(activeInterpreter.executable, params.inspectCode);
              const { sandboxNotice: _omitted, ...dryRunWithoutNotice } = evaluateAstPolicy(insp, config);
              dryRunInspection = dryRunWithoutNotice;
            }
          }

          return {
            ok: Boolean(activeInterpreter) && astSelfCheck.ok,
            version: "2.0.0",
            executionMode: config.executionMode,
            effectiveExecutionMode: config.effectiveExecutionMode,
            turboDowngraded: config.turboDowngraded,
            allowGlobalPipMutation: config.allowGlobalPipMutation,
            workspaceRoots: config.workspaceRoots,
            workspaceConfigured: config.workspaceRoots.length > 0,
            workspaceWarning: config.workspaceRoots.length === 0 ? NO_WORKSPACE_ROOT_ERROR : undefined,
            baseWorkingDirectory: baseDir ?? null,
            pythonPathMode: config.pythonPathMode,
            activeInterpreter,
            interpreterError,
            astSelfCheck,
            dryRunInspection,
            activeJobs: jobManager.listJobs().filter((j) => j.status === "running").length,
            sandboxNotice: SANDBOX_NOTICE,
            configSources: config.configSources,
          };
        },
      }),
    ];
  };
}
