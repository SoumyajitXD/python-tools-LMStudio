import { spawn } from "child_process";
import type {
  AstFinding,
  AstInspectionResult,
  AstPolicyDecision,
  AstRiskCategory,
  ExecutionMode,
  RuntimeConfig,
} from "../types";

export const SANDBOX_NOTICE =
  "SECURITY NOTICE: Python AST inspection provides static guardrails only — it is NOT an OS sandbox. Transitive local imports, C-extensions, and dynamic runtime state execute outside single-file AST visibility.";

const AST_INSPECT_TIMEOUT_MS = 3000;

/**
 * Isolated Python AST analyzer script executed with `python -I -S`.
 * Reads Python source from stdin and outputs JSON findings to stdout.
 */
const AST_ANALYZER_SCRIPT = `
import ast, json, re, sys

MAX_SOURCE_BYTES = 1024 * 1024
PROCESS_MODULES = {"subprocess", "pty", "commands", "popen2"}
OS_PROCESS_ATTRS = {
    "system", "popen", "popen2", "popen3", "popen4",
    "execl", "execle", "execlp", "execlpe", "execv", "execve", "execvp", "execvpe",
    "spawnl", "spawnle", "spawnlp", "spawnlpe", "spawnv", "spawnve", "spawnvp", "spawnvpe",
    "posix_spawn", "posix_spawnp", "fork", "forkpty", "kill", "killpg",
}
DYNAMIC_MODULES = {"importlib"}
DYNAMIC_BUILTINS = {"eval", "exec", "compile", "__import__"}
NATIVE_FFI_MODULES = {"ctypes", "cffi"}
NETWORK_MODULES = {
    "socket", "http", "urllib", "requests", "httpx", "aiohttp",
    "ftplib", "smtplib", "telnetlib", "paramiko", "websocket", "websockets",
    "ssl", "xmlrpc",
}
OS_DELETE_ATTRS = {"remove", "unlink", "rmdir", "removedirs"}
OS_WRITE_ATTRS = {
    "rename", "renames", "replace", "mkdir", "makedirs",
    "chmod", "chown", "truncate", "link", "symlink", "utime",
}
SHUTIL_DELETE_ATTRS = {"rmtree"}
SHUTIL_WRITE_ATTRS = {"copy", "copy2", "copyfile", "copytree", "move", "make_archive", "unpack_archive"}
PATHLIB_DELETE_ATTRS = {"unlink", "rmdir"}
PATHLIB_WRITE_ATTRS = {"write_text", "write_bytes", "mkdir", "rename", "replace", "touch", "symlink_to", "hardlink_to"}
OPEN_WRITE_FLAGS = set("wxa+")

CATASTROPHIC_PATTERNS = [
    (re.compile(r"(?:^|[\\\\/\\s\\'\\\"])c:\\\\windows(?:[\\\\/\\s\\'\\\"]|$)", re.I), "References C:\\\\Windows"),
    (re.compile(r"(?:^|[\\\\/\\s\\'\\\"])system32(?:[\\\\/\\s\\'\\\"]|$)", re.I), "References System32"),
    (re.compile(r"\\bformat\\s+[a-z]:", re.I), "Disk format command pattern"),
    (re.compile(r"\\bdiskpart\\b", re.I), "DiskPart invocation pattern"),
    (re.compile(r"\\bbcdedit\\b", re.I), "Boot config modification pattern"),
    (re.compile(r"\\breg\\s+delete\\b", re.I), "Registry delete pattern"),
    (re.compile(r"rm\\s+-rf\\s+/(?:\\s|$)", re.I), "Recursive root delete pattern"),
]

def emit(obj):
    sys.stdout.write(json.dumps(obj))

def main():
    raw = sys.stdin.buffer.read(MAX_SOURCE_BYTES + 1)
    if len(raw) > MAX_SOURCE_BYTES:
        emit({"ok": False, "errorType": "SizeLimit", "error": "Source exceeds 1 MB AST inspection limit.", "findings": [], "imports": []})
        return
    try:
        source = raw.decode("utf-8", errors="strict")
    except Exception as exc:
        emit({"ok": False, "errorType": type(exc).__name__, "error": f"UTF-8 decode failed: {exc}", "findings": [], "imports": []})
        return

    try:
        tree = ast.parse(source, filename="<input>", mode="exec")
    except SyntaxError as exc:
        emit({"ok": False, "errorType": "SyntaxError", "error": f"SyntaxError at line {exc.lineno}: {exc.msg}", "findings": [], "imports": []})
        return
    except RecursionError as exc:
        emit({"ok": False, "errorType": "RecursionError", "error": f"AST recursion limit exceeded: {exc}", "findings": [], "imports": []})
        return
    except Exception as exc:
        emit({"ok": False, "errorType": type(exc).__name__, "error": str(exc), "findings": [], "imports": []})
        return

    findings = []
    imports = set()
    module_aliases = {}   # alias -> full module name
    symbol_aliases = {}   # alias -> "module.attr"

    def add(category, severity, symbol, line, reason):
        findings.append({
            "category": category,
            "severity": severity,
            "symbol": symbol,
            "line": int(line or 0),
            "reason": reason,
        })

    def top_mod(name):
        return name.split(".")[0] if name else ""

    def resolve_call_name(func):
        if isinstance(func, ast.Name):
            if func.id in symbol_aliases:
                return symbol_aliases[func.id]
            return func.id
        if isinstance(func, ast.Attribute):
            parts = [func.attr]
            cur = func.value
            while isinstance(cur, ast.Attribute):
                parts.append(cur.attr)
                cur = cur.value
            if isinstance(cur, ast.Name):
                root = module_aliases.get(cur.id, cur.id)
                parts.append(root)
                return ".".join(reversed(parts))
            return f"<expr>.{func.attr}"
        return None

    class Visitor(ast.NodeVisitor):
        def visit_Import(self, node):
            for alias in node.names:
                name = alias.name
                asname = alias.asname or alias.name.split(".")[0]
                if alias.asname:
                    module_aliases[alias.asname] = name
                else:
                    module_aliases[name.split(".")[0]] = name.split(".")[0]
                imports.add(name)
                tm = top_mod(name)
                if tm in PROCESS_MODULES:
                    add("process_exec", "high", f"import {name}", node.lineno, f"Imports process execution module '{name}'.")
                elif tm in DYNAMIC_MODULES:
                    add("dynamic_exec", "high", f"import {name}", node.lineno, f"Imports dynamic loader module '{name}'.")
                elif tm in NATIVE_FFI_MODULES:
                    add("native_ffi", "high", f"import {name}", node.lineno, f"Imports native FFI module '{name}'.")
                elif tm in NETWORK_MODULES:
                    add("network", "medium", f"import {name}", node.lineno, f"Imports network module '{name}'.")
            self.generic_visit(node)

        def visit_ImportFrom(self, node):
            mod = node.module or ""
            tm = top_mod(mod)
            if mod:
                imports.add(mod)
            for alias in node.names:
                asname = alias.asname or alias.name
                full = f"{mod}.{alias.name}" if mod else alias.name
                symbol_aliases[asname] = full
                if tm in PROCESS_MODULES:
                    add("process_exec", "high", f"from {mod} import {alias.name}", node.lineno, f"Imports from process execution module '{mod}'.")
                elif tm in DYNAMIC_MODULES:
                    add("dynamic_exec", "high", f"from {mod} import {alias.name}", node.lineno, f"Imports from dynamic loader module '{mod}'.")
                elif tm in NATIVE_FFI_MODULES:
                    add("native_ffi", "high", f"from {mod} import {alias.name}", node.lineno, f"Imports from native FFI module '{mod}'.")
                elif tm in NETWORK_MODULES:
                    add("network", "medium", f"from {mod} import {alias.name}", node.lineno, f"Imports from network module '{mod}'.")
                elif tm == "os" and alias.name in OS_PROCESS_ATTRS:
                    add("process_exec", "high", full, node.lineno, f"Imports OS process execution helper '{full}'.")
                elif tm == "os" and alias.name in OS_DELETE_ATTRS:
                    add("fs_delete", "high", full, node.lineno, f"Imports filesystem delete helper '{full}'.")
                elif tm == "os" and alias.name in OS_WRITE_ATTRS:
                    add("fs_write", "medium", full, node.lineno, f"Imports filesystem mutation helper '{full}'.")
                elif tm == "shutil" and alias.name in SHUTIL_DELETE_ATTRS:
                    add("fs_delete", "high", full, node.lineno, f"Imports recursive delete helper '{full}'.")
                elif tm == "shutil" and alias.name in SHUTIL_WRITE_ATTRS:
                    add("fs_write", "medium", full, node.lineno, f"Imports filesystem mutation helper '{full}'.")
            self.generic_visit(node)

        def visit_Call(self, node):
            resolved = resolve_call_name(node.func)
            if resolved:
                # Builtins / dynamic exec
                if resolved in DYNAMIC_BUILTINS or resolved in ("builtins.eval", "builtins.exec", "builtins.compile", "builtins.__import__"):
                    add("dynamic_exec", "high", resolved, node.lineno, f"Calls dynamic execution builtin '{resolved}'.")
                elif resolved == "importlib.import_module" or resolved.startswith("importlib."):
                    add("dynamic_exec", "high", resolved, node.lineno, f"Calls dynamic importer '{resolved}'.")
                # Process execution
                elif resolved.startswith("subprocess.") or resolved.startswith("pty.") or resolved.startswith("commands."):
                    add("process_exec", "high", resolved, node.lineno, f"Calls process execution API '{resolved}'.")
                elif resolved.startswith("os.") and resolved.split(".")[-1] in OS_PROCESS_ATTRS:
                    add("process_exec", "high", resolved, node.lineno, f"Calls OS process execution API '{resolved}'.")
                # Native FFI
                elif resolved.startswith("ctypes.") or resolved.startswith("cffi."):
                    add("native_ffi", "high", resolved, node.lineno, f"Calls native FFI API '{resolved}'.")
                # Network
                elif top_mod(resolved) in NETWORK_MODULES:
                    add("network", "medium", resolved, node.lineno, f"Calls network API '{resolved}'.")
                # Filesystem delete
                elif resolved.startswith("os.") and resolved.split(".")[-1] in OS_DELETE_ATTRS:
                    add("fs_delete", "high", resolved, node.lineno, f"Calls filesystem delete API '{resolved}'.")
                elif resolved.startswith("shutil.") and resolved.split(".")[-1] in SHUTIL_DELETE_ATTRS:
                    add("fs_delete", "high", resolved, node.lineno, f"Calls recursive delete API '{resolved}'.")
                # Filesystem write
                elif resolved.startswith("os.") and resolved.split(".")[-1] in OS_WRITE_ATTRS:
                    add("fs_write", "medium", resolved, node.lineno, f"Calls filesystem mutation API '{resolved}'.")
                elif resolved.startswith("shutil.") and resolved.split(".")[-1] in SHUTIL_WRITE_ATTRS:
                    add("fs_write", "medium", resolved, node.lineno, f"Calls filesystem mutation API '{resolved}'.")
                # open() / io.open() / Path.open()
                elif resolved in ("open", "io.open", "builtins.open") or resolved.endswith(".open"):
                    mode_node = None
                    if len(node.args) >= 2:
                        mode_node = node.args[1]
                    else:
                        for kw in node.keywords:
                            if kw.arg == "mode":
                                mode_node = kw.value
                                break
                    if mode_node is None:
                        pass  # default is read-only 'r'
                    elif isinstance(mode_node, ast.Constant) and isinstance(mode_node.value, str):
                        if any(ch in OPEN_WRITE_FLAGS for ch in mode_node.value):
                            add("fs_write", "medium", resolved, node.lineno, f"Opens file with write mode '{mode_node.value}'.")
                    else:
                        add("fs_write", "medium", resolved, node.lineno, "Opens file with dynamic non-literal mode (fail-closed as write).")
                # pathlib destructive / write methods on arbitrary receiver
                elif isinstance(node.func, ast.Attribute):
                    attr = node.func.attr
                    if attr in PATHLIB_DELETE_ATTRS:
                        add("fs_delete", "high", resolved, node.lineno, f"Calls potential pathlib delete method '.{attr}()'.")
                    elif attr in PATHLIB_WRITE_ATTRS:
                        add("fs_write", "medium", resolved, node.lineno, f"Calls potential pathlib write method '.{attr}()'.")
            self.generic_visit(node)

        def visit_Constant(self, node):
            if isinstance(node.value, str) and node.value:
                for pat, label in CATASTROPHIC_PATTERNS:
                    if pat.search(node.value):
                        add("catastrophic", "critical", "string_literal", node.lineno, f"Catastrophic pattern detected: {label}.")
            self.generic_visit(node)

    try:
        Visitor().visit(tree)
    except RecursionError as exc:
        emit({"ok": False, "errorType": "RecursionError", "error": f"Visitor recursion limit exceeded: {exc}", "findings": [], "imports": []})
        return

    # Deduplicate exact findings
    seen = set()
    dedup = []
    for f in findings:
        key = (f["category"], f["symbol"], f["line"])
        if key not in seen:
            seen.add(key)
            dedup.append(f)

    emit({"ok": True, "findings": dedup, "imports": sorted(imports)})

main()
`;

export function inspectPythonAst(
  interpreter: string,
  code: string,
  timeoutMs = AST_INSPECT_TIMEOUT_MS,
): Promise<AstInspectionResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let finished = false;
    let timedOut = false;
    const maxBuf = 256 * 1024;

    const child = spawn(interpreter, ["-I", "-S", "-c", AST_ANALYZER_SCRIPT], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        PYTHON_COLORS: "0",
        NO_COLOR: "1",
      },
    });

    const finish = (result: AstInspectionResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({
        ok: false,
        interpreter,
        findings: [
          {
            category: "parse_error",
            severity: "high",
            symbol: "ast_timeout",
            line: 0,
            reason: `AST inspection timed out after ${timeoutMs}ms (fail-closed).`,
          },
        ],
        imports: [],
        error: `AST inspection timed out after ${timeoutMs}ms.`,
        errorType: "TimeoutError",
        timedOut: true,
      });
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBuf) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBuf) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        interpreter,
        findings: [
          {
            category: "parse_error",
            severity: "high",
            symbol: "ast_spawn_error",
            line: 0,
            reason: `Failed to spawn Python AST inspector: ${err.message}`,
          },
        ],
        imports: [],
        error: err.message,
        errorType: "SpawnError",
      });
    });

    child.on("close", (exitCode) => {
      if (timedOut) return;
      if (exitCode !== 0 || !stdout.trim()) {
        const msg = stderr.trim() || `AST inspector exited with code ${exitCode}.`;
        finish({
          ok: false,
          interpreter,
          findings: [
            {
              category: "parse_error",
              severity: "high",
              symbol: "ast_exit_error",
              line: 0,
              reason: msg,
            },
          ],
          imports: [],
          error: msg,
          errorType: "InspectorExitError",
        });
        return;
      }

      try {
        const parsed = JSON.parse(stdout) as {
          ok: boolean;
          findings?: AstFinding[];
          imports?: string[];
          error?: string;
          errorType?: string;
        };
        if (!parsed.ok) {
          finish({
            ok: false,
            interpreter,
            findings: [
              {
                category: "parse_error",
                severity: "high",
                symbol: parsed.errorType ?? "parse_error",
                line: 0,
                reason: parsed.error ?? "AST inspection failed (fail-closed).",
              },
            ],
            imports: parsed.imports ?? [],
            error: parsed.error ?? "AST inspection failed.",
            errorType: parsed.errorType,
          });
          return;
        }
        finish({
          ok: true,
          interpreter,
          findings: parsed.findings ?? [],
          imports: parsed.imports ?? [],
        });
      } catch (err) {
        finish({
          ok: false,
          interpreter,
          findings: [
            {
              category: "parse_error",
              severity: "high",
              symbol: "ast_json_error",
              line: 0,
              reason: `Malformed JSON from AST inspector: ${(err as Error).message}`,
            },
          ],
          imports: [],
          error: (err as Error).message,
          errorType: "JSONError",
        });
      }
    });

    try {
      child.stdin.write(code, "utf8");
      child.stdin.end();
    } catch {
      // Child may have exited early; close handler will report.
    }
  });
}

function hasCategory(findings: AstFinding[], cats: AstRiskCategory[]): AstFinding[] {
  const set = new Set(cats);
  return findings.filter((f) => set.has(f.category));
}

export function evaluateAstPolicy(
  inspection: AstInspectionResult,
  config: Pick<
    RuntimeConfig,
    "effectiveExecutionMode" | "turboDowngraded" | "disableCatastrophicTripwires" | "allowNetworkInSupervised"
  >,
): AstPolicyDecision {
  const mode: ExecutionMode = config.effectiveExecutionMode;

  if (mode === "disabled") {
    return {
      action: "block",
      effectiveMode: mode,
      turboDowngraded: config.turboDowngraded,
      summary: "Execution is disabled by plugin configuration (executionMode = 'disabled').",
      findings: inspection.findings,
      blockingFindings: inspection.findings,
      inspectionError: inspection.error,
      sandboxNotice: SANDBOX_NOTICE,
    };
  }

  // Fail closed on AST inspection error unless turbo mode explicitly disables tripwires.
  if (!inspection.ok) {
    if (mode === "turbo" && config.disableCatastrophicTripwires) {
      return {
        action: "allow",
        effectiveMode: mode,
        turboDowngraded: config.turboDowngraded,
        summary: `AST inspection failed (${inspection.error}), bypassed under turbo with disableCatastrophicTripwires=true.`,
        findings: inspection.findings,
        blockingFindings: [],
        inspectionError: inspection.error,
        sandboxNotice: SANDBOX_NOTICE,
      };
    }
    return {
      action: "block",
      effectiveMode: mode,
      turboDowngraded: config.turboDowngraded,
      summary: `Blocked (fail-closed): AST inspection failed — ${inspection.error ?? "unknown error"}`,
      findings: inspection.findings,
      blockingFindings: inspection.findings,
      inspectionError: inspection.error,
      sandboxNotice: SANDBOX_NOTICE,
    };
  }

  const catastrophic = hasCategory(inspection.findings, ["catastrophic"]);
  if (catastrophic.length > 0 && !(mode === "turbo" && config.disableCatastrophicTripwires)) {
    return {
      action: "block",
      effectiveMode: mode,
      turboDowngraded: config.turboDowngraded,
      summary: `Blocked by catastrophic safety tripwire (${catastrophic.length} finding(s)).`,
      findings: inspection.findings,
      blockingFindings: catastrophic,
      sandboxNotice: SANDBOX_NOTICE,
    };
  }

  if (mode === "turbo") {
    return {
      action: "allow",
      effectiveMode: mode,
      turboDowngraded: config.turboDowngraded,
      summary: "Allowed under confirmed turbo mode.",
      findings: inspection.findings,
      blockingFindings: [],
      sandboxNotice: SANDBOX_NOTICE,
    };
  }

  if (mode === "read-only") {
    const blocking = hasCategory(inspection.findings, [
      "process_exec",
      "dynamic_exec",
      "native_ffi",
      "fs_delete",
      "fs_write",
      "network",
      "catastrophic",
      "parse_error",
    ]);
    if (blocking.length > 0) {
      return {
        action: "block",
        effectiveMode: mode,
        turboDowngraded: config.turboDowngraded,
        summary: `Blocked in read-only mode (${blocking.length} restricted finding(s)).`,
        findings: inspection.findings,
        blockingFindings: blocking,
        sandboxNotice: SANDBOX_NOTICE,
      };
    }
    return {
      action: "allow",
      effectiveMode: mode,
      turboDowngraded: config.turboDowngraded,
      summary: "Allowed in read-only mode (no restricted AST operations detected).",
      findings: inspection.findings,
      blockingFindings: [],
      sandboxNotice: SANDBOX_NOTICE,
    };
  }

  if (mode === "default") {
    const blocking = hasCategory(inspection.findings, [
      "process_exec",
      "dynamic_exec",
      "native_ffi",
      "fs_delete",
      "network",
      "catastrophic",
      "parse_error",
    ]);
    if (blocking.length > 0) {
      return {
        action: "block",
        effectiveMode: mode,
        turboDowngraded: config.turboDowngraded,
        summary: `Blocked in default mode (${blocking.length} restricted finding(s): ${[...new Set(blocking.map((b) => b.category))].join(", ")}). Switch to supervised or confirmed turbo mode if intentional.`,
        findings: inspection.findings,
        blockingFindings: blocking,
        sandboxNotice: SANDBOX_NOTICE,
      };
    }
    return {
      action: "allow",
      effectiveMode: mode,
      turboDowngraded: config.turboDowngraded,
      summary: "Allowed in default mode.",
      findings: inspection.findings,
      blockingFindings: [],
      sandboxNotice: SANDBOX_NOTICE,
    };
  }

  // supervised mode: returns approval_required for risky operations since SDK 1.5.0 lacks mid-tool prompts.
  const reviewCats: AstRiskCategory[] = ["process_exec", "dynamic_exec", "native_ffi", "fs_delete"];
  if (!config.allowNetworkInSupervised) {
    reviewCats.push("network");
  }
  const needingApproval = hasCategory(inspection.findings, reviewCats);
  if (needingApproval.length > 0) {
    return {
      action: "approval_required",
      effectiveMode: mode,
      turboDowngraded: config.turboDowngraded,
      summary: `Approval required in supervised mode (${needingApproval.length} finding(s): ${[...new Set(needingApproval.map((b) => b.category))].join(", ")}). Execution was NOT performed because LM Studio SDK 1.5.0 has no mid-tool-call prompt.`,
      findings: inspection.findings,
      blockingFindings: needingApproval,
      sandboxNotice: SANDBOX_NOTICE,
    };
  }

  return {
    action: "allow",
    effectiveMode: mode,
    turboDowngraded: config.turboDowngraded,
    summary: "Allowed in supervised mode.",
    findings: inspection.findings,
    blockingFindings: [],
    sandboxNotice: SANDBOX_NOTICE,
  };
}

/**
 * Strict PEP 508 package specifier validator (name + optional extras + optional version specifiers).
 * Rejects URLs, VCS refs (git+, hg+, ...), direct `@` refs, local paths, and pip flags (-r, -e, --index-url, ...).
 */
const STRICT_PEP508_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9._,-]+\])?(?:(?:===|==|~=|!=|<=|>=|<|>)[A-Za-z0-9.*+!-]+(?:,(?:===|==|~=|!=|<=|>=|<|>)[A-Za-z0-9.*+!-]+)*)?$/;

export function validatePep508PackageSpec(raw: string): { ok: boolean; normalized?: string; reason?: string } {
  const spec = raw.trim();
  if (!spec) {
    return { ok: false, reason: "Package specifier cannot be empty." };
  }
  if (spec.startsWith("-")) {
    return { ok: false, reason: `Pip option/flag "${spec}" is not allowed.` };
  }
  if (spec.includes("://") || /^(?:git|hg|svn|bzr)\+/i.test(spec)) {
    return { ok: false, reason: `URL or VCS specifier "${spec}" is blocked outside confirmed turbo mode.` };
  }
  if (spec.includes("@")) {
    return { ok: false, reason: `Direct reference "@" in "${spec}" is blocked outside confirmed turbo mode.` };
  }
  if (
    spec.includes("/") ||
    spec.includes("\\") ||
    spec.startsWith(".") ||
    /^[A-Za-z]:/.test(spec)
  ) {
    return { ok: false, reason: `Local path specifier "${spec}" is blocked outside confirmed turbo mode.` };
  }
  if (/\s/.test(spec) || /[;&|`$(){}]/.test(spec)) {
    return { ok: false, reason: `Package specifier "${spec}" contains disallowed whitespace or shell characters.` };
  }
  if (!STRICT_PEP508_RE.test(spec)) {
    return {
      ok: false,
      reason: `Package specifier "${spec}" does not match strict PEP 508 name[extras]version syntax.`,
    };
  }
  return { ok: true, normalized: spec };
}

export function validatePackageSpecs(
  specs: string[],
  effectiveMode: ExecutionMode,
): { ok: boolean; normalized: string[]; rejected: Array<{ spec: string; reason: string }> } {
  const normalized: string[] = [];
  const rejected: Array<{ spec: string; reason: string }> = [];

  for (const raw of specs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (effectiveMode === "turbo") {
      normalized.push(trimmed);
      continue;
    }
    const check = validatePep508PackageSpec(trimmed);
    if (check.ok && check.normalized) {
      normalized.push(check.normalized);
    } else {
      rejected.push({ spec: trimmed, reason: check.reason ?? "Invalid package specifier." });
    }
  }

  return { ok: rejected.length === 0 && normalized.length > 0, normalized, rejected };
}
