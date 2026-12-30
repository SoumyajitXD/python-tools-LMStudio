# python-tools (v2.0.0)

LM Studio plugin providing a lean, 10-tool local Python runtime with real Python AST policy gating, bounded execution, async background jobs, spill-to-disk output pagination, canonical symlink-safe workspace containment, atomic file editing, and virtual environment isolation.

> **Security Notice (Truthful Boundary):**  
> Python AST inspection provides static **guardrails**, NOT an OS sandbox. Transitive local imports, C-extensions, and dynamic runtime state execute outside single-file AST visibility. When `executionMode = "supervised"`, risky operations return a structured `approval_required` response without executing because `@lmstudio/sdk 1.5.0` does not expose mid-tool-call interactive approval prompts.

## Breaking Changes in v2.0.0
- Consolidated the legacy 15-tool surface into **10 compact tools** (no legacy aliases).
- Removed `list_tools`, `run_python_interactive`, `run_python_file_interactive`, and `src/utils/pythonInteractiveRunner.ts`.
- `python_check` now defaults `runSmokeTest` to `false` and gates explicit smoke tests through the AST policy engine.
- `python_env` blocks global system Python package mutation by default (`allowGlobalPipMutation: false`) and enforces strict PEP 508 validation outside confirmed `turbo` mode.

## Tools (10)
1. `python_exec` — Run inline `code` OR workspace `filePath` (`args`, `cwd`, `timeoutSeconds`, `background`, `yieldMs`, `stdin`).
2. `python_job` — Manage background jobs (`list`, `status`, `write_stdin`, `kill`).
3. `python_read_output` — Paginate or regex-grep spilled/job stdout & stderr by `runId` or `jobId`.
4. `python_read_file` — Workspace-confined, symlink-safe file read with optional line range and line numbers.
5. `python_save_file` — Atomic write/create (same-directory temp + rename) with optional `.py`/`.pyi` syntax validation.
6. `python_edit_file` — Unified atomic editor (`mode: "replace"` or `mode: "lines"`) with `.py`/`.pyi` syntax rollback and concise unified diff output.
7. `python_list_dir` — Workspace-confined directory listing rejecting symlink/junction escapes via canonical `realpath`.
8. `python_check` — Static analysis (`py_compile`, `ruff` if present, AST inspection) or `mode: "test"` (`pytest`/`unittest` summary).
9. `python_env` — `status`, `list_interpreters`, `switch`, `create_venv`, `install_packages`, `uninstall_packages`, `list_packages`.
10. `python_diagnostics` — Active config, policy mode, workspace roots, active Python/`.venv`, AST self-check, and optional dry-run `inspectCode`.

## Policy Modes
- `disabled` — Blocks **all** tools except `python_diagnostics`.
- `read-only` — Strict AST allowlist; blocks file writes/edits, `create_venv`, `install_packages`/`uninstall_packages`, `python_check(mode="test")`, `python_job(action="write_stdin")`, and mutating AST operations.
- `default` — Workspace-safe dev mode; allows compute and basic writes while blocking process exec, dynamic exec, native FFI, fs deletes, network imports, and catastrophic patterns. `python_check(mode="test")` AST-scans discovered test files before running `pytest`/`unittest`.
- `supervised` — Returns structured `approval_required` responses listing exact AST findings for risky operations (and before running `python_check(mode="test")`) without executing.
- `turbo` — Requires double opt-in (`executionMode: "turbo"` **and** `confirmUnsafeTurboMode: true`); otherwise silently downgraded to `default`. Catastrophic tripwires remain active unless `disableCatastrophicTripwires: true`.

## Operational Safeguards
- **Workspace Fail-Closed:** If neither LM Studio's working directory nor `workspaceRoots` is configured, all workspace/execution tools fail closed instead of falling back to the plugin installation directory. `python_diagnostics` remains available to report the missing root.
- **Protected Internal Paths:** `python_save_file` and `python_edit_file` refuse to modify `.git/**`, `.python-tools-audit.jsonl` (and `.1` / configured `auditLogPath`), or `.python-tools-outputs/**` (and configured `outputStoreDirectory`).
- **Interpreter Switching:** `python_env(action="switch")` is **session-scoped** (in-memory only; resets on plugin reload) and is refused when Global `pythonPathMode` is set to `"manual"` with a `manualPythonPath`.
- **Concurrent Background Jobs Cap:** `python_exec(background=true)` enforces a hard limit of 4 concurrent running jobs to protect memory-constrained hosts.

## Development & Offline Verification
```bash
npm run typecheck
npm run build
npm test
```

## Ignored Runtime Artifacts
`.python-tools-audit.jsonl`, `.python-tools-outputs/`, `.venv/`, and `dist-test/` are excluded in `.gitignore` and `.npmignore`.
