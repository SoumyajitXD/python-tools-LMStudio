import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { loadRuntimeConfig } = require("../dist-test/src/config.js");
const { resolveActiveInterpreter } = require("../dist-test/src/utils/pythonResolver.js");
const { runCodeCheck } = require("../dist-test/src/utils/pythonBugChecker.js");
const { runBoundedProcess } = require("../dist-test/src/runtime/execRunner.js");
const { OutputStore } = require("../dist-test/src/runtime/outputStore.js");
const { JobManager } = require("../dist-test/src/runtime/jobManager.js");
const { installPackages } = require("../dist-test/src/utils/pythonPackageInstaller.js");
const { editFileByReplace, editFileByLines } = require("../dist-test/src/utils/pythonFileEditor.js");
const { createToolsProvider } = require("../dist-test/src/toolsProvider.js");

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "pytools-int-"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function getPython(ws) {
  const cfg = loadRuntimeConfig({ workingDirectory: ws });
  return resolveActiveInterpreter(cfg);
}

test("python_check defaults runSmokeTest to false and gates explicit smoke tests via AST", async () => {
  const ws = makeWorkspace();
  try {
    const cfg = loadRuntimeConfig({ workingDirectory: ws });
    const py = await getPython(ws);
    const marker = join(ws, "should_not_exist.txt");
    const code = `with open(r"${marker}", "w") as f:\n    f.write("ran")\n`;

    const checkDefault = await runCodeCheck({
      interpreter: py.executable,
      config: cfg,
      code,
      cwd: ws,
    });
    assert.equal(checkDefault.ok, true);
    assert.equal(checkDefault.smokeTestRan, false);
    assert.equal(existsSync(marker), false);

    // Explicit smoke test with blocked AST (subprocess)
    const blockedSmoke = await runCodeCheck({
      interpreter: py.executable,
      config: cfg,
      code: "import subprocess\nsubprocess.run(['echo', 'x'])",
      cwd: ws,
      runSmokeTest: true,
    });
    assert.equal(blockedSmoke.ok, false);
    assert.equal(blockedSmoke.smokeTestRan, false);
    assert.equal(blockedSmoke.policyDecision?.action, "block");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("execRunner enforces hard timeout, kills child process tree, and spills large output", async () => {
  const ws = makeWorkspace();
  try {
    const py = await getPython(ws);
    const store = new OutputStore(join(ws, "out"));

    const timeoutRes = await runBoundedProcess({
      command: py.executable,
      args: [
        "-c",
        "import subprocess, sys, time; p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)']); print('started', flush=True); time.sleep(30)",
      ],
      cwd: ws,
      timeoutMs: 800,
      outputStore: store,
    });
    assert.equal(timeoutRes.timedOut, true);
    assert.match(timeoutRes.stdout, /started/);

    const spillRes = await runBoundedProcess({
      command: py.executable,
      args: ["-c", "for i in range(400): print(f'ROW_{i:04d} ' + 'A'*40)"],
      cwd: ws,
      timeoutMs: 10_000,
      outputStore: store,
      inlineOutputMaxBytes: 2048,
    });
    assert.equal(spillRes.exitCode, 0);
    assert.equal(spillRes.truncated, true);
    assert.ok(spillRes.outputRef?.stdoutPath);

    const slice = await store.readSlice({
      runId: spillRes.runId,
      stream: "stdout",
      grep: "ROW_0350",
    });
    assert.equal(slice.ok, true);
    assert.match(slice.content ?? "", /ROW_0350/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("JobManager supports start, write_stdin, read, status, and kill", async () => {
  const ws = makeWorkspace();
  try {
    const py = await getPython(ws);
    const store = new OutputStore(join(ws, "jobs"));
    const jm = new JobManager({ getOutputStore: () => store });

    const started = await jm.startJob({
      interpreter: py.executable,
      args: ["-u", "-c", "line = input()\nprint('ECHO:' + line, flush=True)"],
      commandPreview: "echo stdin",
      cwd: ws,
      timeoutSeconds: 10,
      yieldMs: 150,
    });
    assert.equal(started.job.status, "running");

    const wrote = jm.writeStdin(started.job.jobId, "hello-job\n", true);
    assert.equal(wrote.ok, true);

    await new Promise((r) => setTimeout(r, 350));
    const read = jm.readJobOutputSlice(started.job.jobId, { stream: "stdout" });
    assert.equal(read.ok, true);
    assert.match(read.content ?? "", /ECHO:hello-job/);

    const status = jm.getJobStatus(started.job.jobId);
    assert.equal(status.ok, true);
    assert.equal(status.job?.status, "completed");

    // Start a long-running job and kill it
    const sleeper = await jm.startJob({
      interpreter: py.executable,
      args: ["-c", "import time; time.sleep(30)"],
      commandPreview: "sleep",
      cwd: ws,
      timeoutSeconds: 30,
    });
    const killed = await jm.killJob(sleeper.job.jobId);
    assert.equal(killed.ok, true);
    assert.equal(killed.job?.status, "killed");

    await jm.dispose();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("installPackages blocks global system Python mutation by default", async () => {
  const ws = makeWorkspace();
  try {
    const cfg = loadRuntimeConfig({ workingDirectory: ws });
    const fakeSystemPy = {
      executable: "C:\\Python314\\python.exe",
      version: "3.14.0",
      source: "path",
      isVenv: false,
      isWorkspaceVenv: false,
    };
    const res = await installPackages(["requests"], fakeSystemPy, cfg, { cwd: ws });
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /global system Python/i);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("atomic editor rolls back on .py syntax error and returns unified diff on valid edit", async () => {
  const ws = makeWorkspace();
  try {
    const py = await getPython(ws);
    const file = join(ws, "sample.py");
    const initial = "def greet(name):\n    return f'hello {name}'\n";
    writeFileSync(file, initial, "utf8");

    const badEdit = await editFileByReplace(file, "return f'hello {name}'", "return (broken syntax", {
      interpreter: py.executable,
      validateSyntax: true,
    });
    assert.equal(badEdit.ok, false);
    assert.equal(badEdit.rolledBack, true);
    assert.equal(readFileSync(file, "utf8"), initial);
    // Ensure no leftover .tmp files in directory
    const leftovers = readdirSync(ws).filter((n) => n.endsWith(".tmp"));
    assert.equal(leftovers.length, 0);

    const goodEdit = await editFileByLines(file, "replace", 2, 2, "    return f'hi {name}!'", {
      interpreter: py.executable,
      validateSyntax: true,
    });
    assert.equal(goodEdit.ok, true);
    assert.match(goodEdit.diff ?? "", /--- a\/sample\.py/);
    assert.match(goodEdit.diff ?? "", /\+    return f'hi \{name\}!'/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("toolsProvider registers the exact lean 10-tool surface", async () => {
  const ws = makeWorkspace();
  try {
    const runtimeRef = {};
    const provider = createToolsProvider(runtimeRef);
    const mockCfg = { get: () => undefined };
    const tools = await provider({
      getWorkingDirectory: () => ws,
      getPluginConfig: () => mockCfg,
      getGlobalPluginConfig: () => mockCfg,
    });
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "python_check",
      "python_diagnostics",
      "python_edit_file",
      "python_env",
      "python_exec",
      "python_job",
      "python_list_dir",
      "python_read_file",
      "python_read_output",
      "python_save_file",
    ]);
    await runtimeRef.current?.dispose();
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
