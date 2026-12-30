import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  inspectPythonAst,
  evaluateAstPolicy,
  validatePackageSpecs,
} = require("../dist-test/src/security/pythonAstGate.js");
const { loadRuntimeConfig } = require("../dist-test/src/config.js");
const { resolveActiveInterpreter } = require("../dist-test/src/utils/pythonResolver.js");

async function getPython() {
  const cfg = loadRuntimeConfig({ workingDirectory: process.cwd() });
  return (await resolveActiveInterpreter(cfg)).executable;
}

test("AST inspector classifies process_exec, alias obfuscation, dynamic_exec, ctypes, fs, and network", async () => {
  const py = await getPython();

  const samples = [
    ["import subprocess as sp\nsp.run(['echo', 'hi'])", "process_exec"],
    ["from os import system as run_cmd\nrun_cmd('dir')", "process_exec"],
    ["eval('1+1')", "dynamic_exec"],
    ["import importlib\nimportlib.import_module('os')", "dynamic_exec"],
    ["import ctypes\nctypes.CDLL('msvcrt')", "native_ffi"],
    ["import os\nos.remove('foo.txt')", "fs_delete"],
    ["import shutil\nshutil.rmtree('dir')", "fs_delete"],
    ["from pathlib import Path\nPath('a.txt').unlink()", "fs_delete"],
    ["with open('out.txt', 'w') as f:\n    f.write('x')", "fs_write"],
    ["mode = 'w'\nopen('out.txt', mode)", "fs_write"],
    ["import requests\nrequests.get('https://example.com')", "network"],
    ["p = r'C:\\Windows\\System32\\cmd.exe'", "catastrophic"],
  ];

  for (const [code, expectedCategory] of samples) {
    const res = await inspectPythonAst(py, code);
    assert.equal(res.ok, true, `AST failed for ${code}: ${res.error}`);
    assert.ok(
      res.findings.some((f) => f.category === expectedCategory),
      `Expected category '${expectedCategory}' for:\n${code}\nGot: ${JSON.stringify(res.findings)}`,
    );
  }
});

test("AST policy enforces all 5 modes accurately including supervised approval_required", async () => {
  const py = await getPython();
  const safeRes = await inspectPythonAst(py, "x = 2 + 2\nprint(x)");
  const writeRes = await inspectPythonAst(py, "open('a.txt', 'w').write('hi')");
  const procRes = await inspectPythonAst(py, "import subprocess\nsubprocess.run(['dir'])");
  const catRes = await inspectPythonAst(py, "x = 'format c:'");

  // disabled
  assert.equal(
    evaluateAstPolicy(safeRes, {
      effectiveExecutionMode: "disabled",
      turboDowngraded: false,
      disableCatastrophicTripwires: false,
      allowNetworkInSupervised: false,
    }).action,
    "block",
  );

  // read-only
  assert.equal(
    evaluateAstPolicy(safeRes, {
      effectiveExecutionMode: "read-only",
      turboDowngraded: false,
      disableCatastrophicTripwires: false,
      allowNetworkInSupervised: false,
    }).action,
    "allow",
  );
  assert.equal(
    evaluateAstPolicy(writeRes, {
      effectiveExecutionMode: "read-only",
      turboDowngraded: false,
      disableCatastrophicTripwires: false,
      allowNetworkInSupervised: false,
    }).action,
    "block",
  );

  // default
  assert.equal(
    evaluateAstPolicy(writeRes, {
      effectiveExecutionMode: "default",
      turboDowngraded: false,
      disableCatastrophicTripwires: false,
      allowNetworkInSupervised: false,
    }).action,
    "allow",
  );
  assert.equal(
    evaluateAstPolicy(procRes, {
      effectiveExecutionMode: "default",
      turboDowngraded: false,
      disableCatastrophicTripwires: false,
      allowNetworkInSupervised: false,
    }).action,
    "block",
  );

  // supervised -> returns approval_required without executing
  const sup = evaluateAstPolicy(procRes, {
    effectiveExecutionMode: "supervised",
    turboDowngraded: false,
    disableCatastrophicTripwires: false,
    allowNetworkInSupervised: false,
  });
  assert.equal(sup.action, "approval_required");
  assert.ok(sup.blockingFindings.length > 0);

  // turbo -> allows procRes, still blocks catastrophic unless disabled
  assert.equal(
    evaluateAstPolicy(procRes, {
      effectiveExecutionMode: "turbo",
      turboDowngraded: false,
      disableCatastrophicTripwires: false,
      allowNetworkInSupervised: false,
    }).action,
    "allow",
  );
  assert.equal(
    evaluateAstPolicy(catRes, {
      effectiveExecutionMode: "turbo",
      turboDowngraded: false,
      disableCatastrophicTripwires: false,
      allowNetworkInSupervised: false,
    }).action,
    "block",
  );
  assert.equal(
    evaluateAstPolicy(catRes, {
      effectiveExecutionMode: "turbo",
      turboDowngraded: false,
      disableCatastrophicTripwires: true,
      allowNetworkInSupervised: false,
    }).action,
    "allow",
  );
});

test("AST inspector fails closed on SyntaxError and deep RecursionError", async () => {
  const py = await getPython();

  const syntaxErr = await inspectPythonAst(py, "def broken(:");
  assert.equal(syntaxErr.ok, false);
  assert.equal(syntaxErr.errorType, "SyntaxError");
  assert.equal(
    evaluateAstPolicy(syntaxErr, {
      effectiveExecutionMode: "default",
      turboDowngraded: false,
      disableCatastrophicTripwires: false,
      allowNetworkInSupervised: false,
    }).action,
    "block",
  );

  const deepNested = "(".repeat(2500) + "1" + ")".repeat(2500);
  const recErr = await inspectPythonAst(py, deepNested);
  assert.equal(recErr.ok, false);
  assert.equal(
    evaluateAstPolicy(recErr, {
      effectiveExecutionMode: "default",
      turboDowngraded: false,
      disableCatastrophicTripwires: false,
      allowNetworkInSupervised: false,
    }).action,
    "block",
  );
});

test("PEP 508 validator blocks URLs, VCS, local paths, direct refs, and pip flags", () => {
  const good = validatePackageSpecs(["requests", "pydantic>=2.0,<3.0", "uvicorn[standard]==0.30.0"], "default");
  assert.equal(good.ok, true);
  assert.equal(good.normalized.length, 3);

  const badSpecs = [
    "https://example.com/pkg.whl",
    "git+https://github.com/org/repo.git",
    "pkg @ https://example.com/pkg.zip",
    "./local_pkg",
    "C:\\temp\\pkg",
    "-r requirements.txt",
    "-e .",
    "--index-url https://evil.example/simple",
    "--extra-index-url https://evil.example/simple",
  ];
  for (const spec of badSpecs) {
    const res = validatePackageSpecs([spec], "default");
    assert.equal(res.ok, false, `Expected '${spec}' to be rejected`);
    assert.equal(res.rejected.length, 1);
  }
});
