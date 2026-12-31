import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { loadRuntimeConfig } = require("../dist-test/src/config.js");
const { resolveActiveInterpreter, switchInterpreter, setActiveInterpreterOverride } = require("../dist-test/src/utils/pythonResolver.js");
const { runTestSuite } = require("../dist-test/src/utils/pythonBugChecker.js");
const { checkProtectedInternalPath } = require("../dist-test/src/security/safePaths.js");
const { OutputStore } = require("../dist-test/src/runtime/outputStore.js");
const { JobManager, MAX_CONCURRENT_JOBS } = require("../dist-test/src/runtime/jobManager.js");
const { createToolsProvider } = require("../dist-test/src/toolsProvider.js");

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "pytools-p15-"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function makeToolMap(workingDirectory, overrides = {}, globalOverrides = {}) {
  const runtimeRef = {};
  const provider = createToolsProvider(runtimeRef);
  const pluginCfg = { get: (k) => overrides[k] };
  const globalCfg = { get: (k) => globalOverrides[k] };
  const tools = await provider({
    getWorkingDirectory: () => workingDirectory,
    getPluginConfig: () => pluginCfg,
    getGlobalPluginConfig: () => globalCfg,
  });
  const map = Object.fromEntries(tools.map((t) => [t.name, t]));
  return {
    map,
    dispose: async () => {
      await runtimeRef.current?.dispose();
    },
  };
}

function makeCtx() {
  return { signal: new AbortController().signal };
}

test("Phase 1.5 #1: python_check(mode='test') gates disabled, read-only, supervised, and default AST", async () => {
  const ws = makeWorkspace();
  try {
    const marker = join(ws, "test_ran.marker");
    const riskyTest = join(ws, "test_risky.py");
    writeFileSync(
      riskyTest,
      `import subprocess\n\ndef test_evil():\n    open(r"${marker}", "w").write("ran")\n    subprocess.run(["echo", "hi"])\n    assert True\n`,
      "utf8",
    );

    const safeTest = join(ws, "test_safe.py");
    writeFileSync(safeTest, "def test_add():\n    assert 1 + 1 == 2\n", "utf8");

    const baseCfg = loadRuntimeConfig({ workingDirectory: ws });
    const py = await resolveActiveInterpreter(baseCfg);

    // disabled -> blocked
    const resDisabled = await runTestSuite({
      interpreter: py.executable,
      config: { ...baseCfg, effectiveExecutionMode: "disabled" },
      targetPath: safeTest,
      cwd: ws,
    });
    assert.equal(resDisabled.ok, false);
    assert.equal(resDisabled.status, "block");
    assert.equal(resDisabled.smokeTestRan, false);

    // read-only -> blocked
    const resReadOnly = await runTestSuite({
      interpreter: py.executable,
      config: { ...baseCfg, effectiveExecutionMode: "read-only" },
      targetPath: safeTest,
      cwd: ws,
    });
    assert.equal(resReadOnly.ok, false);
    assert.equal(resReadOnly.status, "block");
    assert.equal(resReadOnly.smokeTestRan, false);

    // supervised -> approval_required without executing
    const resSup = await runTestSuite({
      interpreter: py.executable,
      config: { ...baseCfg, effectiveExecutionMode: "supervised" },
      targetPath: safeTest,
      cwd: ws,
    });
    assert.equal(resSup.ok, false);
    assert.equal(resSup.status, "approval_required");
    assert.equal(resSup.smokeTestRan, false);

    // default -> AST-scans and blocks risky test file without running it
    const resDefaultRisky = await runTestSuite({
      interpreter: py.executable,
      config: { ...baseCfg, effectiveExecutionMode: "default" },
      targetPath: riskyTest,
      cwd: ws,
    });
    assert.equal(resDefaultRisky.ok, false);
    assert.equal(resDefaultRisky.status, "block");
    assert.equal(resDefaultRisky.smokeTestRan, false);
    assert.equal(existsSync(marker), false);

    // default -> allows clean safe test
    const resDefaultSafe = await runTestSuite({
      interpreter: py.executable,
      config: { ...baseCfg, effectiveExecutionMode: "default" },
      targetPath: safeTest,
      cwd: ws,
    });
    assert.equal(resDefaultSafe.ok, true);
    assert.equal(resDefaultSafe.smokeTestRan, true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Phase 1.5 #2: disabled blocks all 9 non-diagnostics tools; read-only blocks all mutating actions", async () => {
  const ws = makeWorkspace();
  try {
    writeFileSync(join(ws, "hello.py"), "print('hi')\n", "utf8");

    // Disabled mode
    const dis = await makeToolMap(ws, { executionMode: "disabled" });
    try {
      const ctx = makeCtx();
      const calls = [
        ["python_exec", { code: "print(1)" }],
        ["python_job", { action: "list" }],
        ["python_read_output", { runId: "run_x" }],
        ["python_read_file", { filePath: "hello.py" }],
        ["python_save_file", { filePath: "new.py", content: "x=1\n" }],
        ["python_edit_file", { filePath: "hello.py", mode: "replace", find: "hi", replace: "bye" }],
        ["python_list_dir", {}],
        ["python_check", { code: "x = 1" }],
        ["python_env", { action: "status" }],
      ];
      for (const [name, args] of calls) {
        const res = await dis.map[name].implementation(args, ctx);
        assert.equal(res.ok, false, `Expected ${name} to refuse in disabled mode`);
        assert.equal(res.status, "block", `Expected ${name} status='block' in disabled mode`);
      }

      const diag = await dis.map.python_diagnostics.implementation({}, ctx);
      assert.equal(diag.effectiveExecutionMode, "disabled");
    } finally {
      await dis.dispose();
    }

    // Read-only mode
    const ro = await makeToolMap(ws, { executionMode: "read-only" });
    try {
      const ctx = makeCtx();
      assert.equal((await ro.map.python_save_file.implementation({ filePath: "a.py", content: "x=1\n" }, ctx)).ok, false);
      assert.equal(
        (await ro.map.python_edit_file.implementation({ filePath: "hello.py", mode: "replace", find: "hi", replace: "yo" }, ctx)).ok,
        false,
      );
      assert.equal((await ro.map.python_env.implementation({ action: "create_venv" }, ctx)).ok, false);
      assert.equal((await ro.map.python_env.implementation({ action: "install_packages", packages: ["requests"] }, ctx)).ok, false);
      assert.equal((await ro.map.python_env.implementation({ action: "uninstall_packages", packages: ["requests"] }, ctx)).ok, false);
      assert.equal((await ro.map.python_check.implementation({ mode: "test" }, ctx)).ok, false);
      assert.equal((await ro.map.python_job.implementation({ action: "write_stdin", jobId: "job_fake", input: "x\n" }, ctx)).ok, false);
      assert.equal((await ro.map.python_exec.implementation({ code: "open('x.txt','w').write('no')" }, ctx)).ok, false);
    } finally {
      await ro.dispose();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Phase 1.5 #3: empty workspace root fails closed instead of falling back to process.cwd()", async () => {
  const cfg = loadRuntimeConfig({ workingDirectory: undefined, env: {} });
  assert.deepEqual(cfg.workspaceRoots, []);

  const empty = await makeToolMap(undefined, { workspaceRoots: [] });
  try {
    const ctx = makeCtx();
    for (const [name, args] of [
      ["python_exec", { code: "print(1)" }],
      ["python_read_file", { filePath: "package.json" }],
      ["python_save_file", { filePath: "evil.py", content: "x=1\n" }],
      ["python_edit_file", { filePath: "package.json", mode: "replace", find: "a", replace: "b" }],
      ["python_list_dir", {}],
      ["python_check", { code: "x = 1" }],
      ["python_env", { action: "create_venv" }],
    ]) {
      const res = await empty.map[name].implementation(args, ctx);
      assert.equal(res.ok, false, `Expected ${name} to fail closed without workspace root`);
      assert.match(res.error ?? "", /No workspace root is configured/i);
    }

    const diag = await empty.map.python_diagnostics.implementation({}, ctx);
    assert.equal(diag.workspaceConfigured, false);
    assert.deepEqual(diag.workspaceRoots, []);
    assert.equal(diag.baseWorkingDirectory, null);
  } finally {
    await empty.dispose();
  }
});

test("Phase 1.5 #4: protected internal paths (.git, audit log, outputs) cannot be saved or edited", async () => {
  const ws = makeWorkspace();
  try {
    mkdirSync(join(ws, ".git"), { recursive: true });
    mkdirSync(join(ws, ".python-tools-outputs", "run_1"), { recursive: true });
    writeFileSync(join(ws, ".git", "config"), "[core]\n", "utf8");
    writeFileSync(join(ws, ".python-tools-audit.jsonl"), "{}\n", "utf8");
    writeFileSync(join(ws, ".python-tools-outputs", "run_1", "stdout.log"), "hi\n", "utf8");

    assert.equal(checkProtectedInternalPath(join(ws, ".git", "config"), ws).protected, true);
    assert.equal(checkProtectedInternalPath(join(ws, ".python-tools-audit.jsonl"), ws).protected, true);
    assert.equal(checkProtectedInternalPath(join(ws, ".python-tools-audit.jsonl.1"), ws).protected, true);
    assert.equal(checkProtectedInternalPath(join(ws, ".python-tools-outputs", "run_1", "stdout.log"), ws).protected, true);
    assert.equal(checkProtectedInternalPath(join(ws, "app.py"), ws).protected, false);

    const tm = await makeToolMap(ws, { executionMode: "default" });
    try {
      const ctx = makeCtx();
      for (const rel of [
        ".git/config",
        ".python-tools-audit.jsonl",
        ".python-tools-audit.jsonl.1",
        ".python-tools-outputs/run_1/stdout.log",
      ]) {
        const saveRes = await tm.map.python_save_file.implementation({ filePath: rel, content: "tamper\n" }, ctx);
        assert.equal(saveRes.ok, false, `Expected save blocked for ${rel}`);
        assert.equal(saveRes.status, "block");

        const editRes = await tm.map.python_edit_file.implementation(
          { filePath: rel, mode: "replace", find: "a", replace: "b" },
          ctx,
        );
        assert.equal(editRes.ok, false, `Expected edit blocked for ${rel}`);
        assert.equal(editRes.status, "block");
      }
    } finally {
      await tm.dispose();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Phase 1.5 #5: switch reports session scope / manual precedence and JobManager caps concurrent jobs", async () => {
  const ws = makeWorkspace();
  try {
    const cfg = loadRuntimeConfig({ workingDirectory: ws });
    const py = await resolveActiveInterpreter(cfg);

    // Manual mode blocks switch
    const manualRes = await switchInterpreter(py.executable, {
      ...cfg,
      pythonPathMode: "manual",
      manualPythonPath: py.executable,
    });
    assert.equal(manualRes.ok, false);
    assert.match(manualRes.error ?? "", /manual/i);

    // Auto mode marks switch as session-scoped
    const switchRes = await switchInterpreter(py.executable, {
      ...cfg,
      pythonPathMode: "auto",
    });
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.scope, "session");
    assert.match(switchRes.note ?? "", /session-scoped/i);
    setActiveInterpreterOverride(null);

    // JobManager enforces MAX_CONCURRENT_JOBS (4)
    assert.equal(MAX_CONCURRENT_JOBS, 4);
    const store = new OutputStore(join(ws, "out"));
    const jm = new JobManager({ getOutputStore: () => store });
    try {
      for (let i = 0; i < MAX_CONCURRENT_JOBS; i++) {
        await jm.startJob({
          interpreter: py.executable,
          args: ["-c", "import time; time.sleep(30)"],
          commandPreview: `sleep-${i}`,
          cwd: ws,
          timeoutSeconds: 30,
        });
      }
      await assert.rejects(
        () =>
          jm.startJob({
            interpreter: py.executable,
            args: ["-c", "import time; time.sleep(30)"],
            commandPreview: "sleep-overflow",
            cwd: ws,
            timeoutSeconds: 30,
          }),
        /Max concurrent background jobs reached/i,
      );
    } finally {
      await jm.dispose();
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Pre-publish polish #1: syntax rollback error is ANSI-free, concise, and hides .tmp path", async () => {
  const ws = makeWorkspace();
  const { map, dispose } = await makeToolMap(ws);
  try {
    const target = join(ws, "sample.py");
    writeFileSync(target, "x = 1\n", "utf8");

    const res = await map.python_edit_file.implementation(
      {
        filePath: target,
        mode: "replace",
        find: "x = 1",
        replace: "def broken(:\n",
        validateSyntax: true,
      },
      makeCtx(),
    );

    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true);
    assert.equal(res.syntaxChecked, true);
    const err = String(res.error ?? "");
    assert.equal(/\u001b\[[0-9;]*[A-Za-z]/.test(err), false, `Unexpected ANSI sequence in: ${err}`);
    assert.equal(err.includes(".tmp"), false, `Unexpected .tmp filename leaked in: ${err}`);
    assert.equal(err.includes("import ast, sys"), false, `Unexpected wrapper script leaked in: ${err}`);
    assert.match(err, /SyntaxError at sample\.py line \d+:/);
    assert.equal(readFileSync(target, "utf8"), "x = 1\n");
  } finally {
    await dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Pre-publish polish #2: python_edit_file(mode='lines') rejects unexpected 'find' without mutating file", async () => {
  const ws = makeWorkspace();
  const { map, dispose } = await makeToolMap(ws);
  try {
    const target = join(ws, "lines.py");
    const original = "a = 1\nb = 2\nc = 3\n";
    writeFileSync(target, original, "utf8");

    const res = await map.python_edit_file.implementation(
      {
        filePath: target,
        mode: "lines",
        startLine: 2,
        find: "b = 2",
        replace: "b = 99",
      },
      makeCtx(),
    );

    assert.equal(res.ok, false);
    assert.equal(res.mode, "lines");
    assert.equal(res.rolledBack, false);
    assert.match(String(res.error ?? ""), /'find' is only valid for mode='replace'/i);
    assert.equal(readFileSync(target, "utf8"), original);
  } finally {
    await dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Pre-publish polish #3: python_diagnostics(inspectCode=...) does not duplicate sandboxNotice", async () => {
  const ws = makeWorkspace();
  const { map, dispose } = await makeToolMap(ws);
  try {
    const res = await map.python_diagnostics.implementation(
      { inspectCode: "import subprocess\nsubprocess.run(['echo', 'hi'])" },
      makeCtx(),
    );

    assert.equal(res.ok, true);
    assert.equal(typeof res.sandboxNotice, "string");
    assert.ok(res.sandboxNotice.length > 0);
    assert.ok(res.dryRunInspection && typeof res.dryRunInspection === "object");
    assert.equal("sandboxNotice" in res.dryRunInspection, false);
    assert.equal(res.dryRunInspection.action, "block");
  } finally {
    await dispose();
    rmSync(ws, { recursive: true, force: true });
  }
});
