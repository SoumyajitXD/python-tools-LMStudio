import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  resolveWorkspacePath,
  resolveWorkspaceDirectoryPath,
  checkChildEntryContainment,
} = require("../dist-test/src/security/safePaths.js");
const { loadRuntimeConfig, resolveEffectiveExecutionMode } = require("../dist-test/src/config.js");
const { redactSecrets } = require("../dist-test/src/audit.js");
const { OutputStore } = require("../dist-test/src/runtime/outputStore.js");

function makeSandbox() {
  const base = mkdtempSync(join(tmpdir(), "pytools-unit-"));
  const ws = join(base, "workspace");
  const outside = join(base, "outside");
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(ws, "inside.py"), "print('ok')\n", "utf8");
  writeFileSync(join(outside, "secret.py"), "print('escape')\n", "utf8");
  return { base, ws, outside };
}

test("safePaths rejects .. traversal and outside drive/path escapes", () => {
  const { base, ws, outside } = makeSandbox();
  try {
    const inside = resolveWorkspacePath("inside.py", ws, [ws]);
    assert.ok(inside.toLowerCase().endsWith("inside.py"));

    assert.throws(() => resolveWorkspacePath("..\\outside\\secret.py", ws, [ws]), /outside allowed workspace roots/i);
    assert.throws(() => resolveWorkspacePath(join(outside, "secret.py"), ws, [ws]), /outside allowed workspace roots/i);
    assert.throws(() => resolveWorkspaceDirectoryPath("..\\outside", ws, [ws]), /outside allowed workspace roots/i);
    assert.throws(() => resolveWorkspacePath("inside.py\0.txt", ws, [ws]), /null byte/i);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("safePaths rejects symlink/junction escapes for files, cwd, and list_dir children", () => {
  const { base, ws, outside } = makeSandbox();
  try {
    const linkDir = join(ws, "escape_link");
    symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");

    assert.throws(
      () => resolveWorkspacePath(join(linkDir, "secret.py"), ws, [ws]),
      /outside allowed workspace roots/i,
    );
    assert.throws(
      () => resolveWorkspaceDirectoryPath(linkDir, ws, [ws]),
      /outside allowed workspace roots/i,
    );
    const childCheck = checkChildEntryContainment(linkDir, [ws]);
    assert.equal(childCheck.allowed, false);
    assert.match(childCheck.reason ?? "", /escapes workspace roots/i);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("config downgrades turbo mode to default without confirmUnsafeTurboMode", () => {
  const downgraded = resolveEffectiveExecutionMode("turbo", false);
  assert.equal(downgraded.effectiveMode, "default");
  assert.equal(downgraded.turboDowngraded, true);

  const confirmed = resolveEffectiveExecutionMode("turbo", true);
  assert.equal(confirmed.effectiveMode, "turbo");
  assert.equal(confirmed.turboDowngraded, false);

  const cfg = loadRuntimeConfig({
    env: { PYTHON_TOOLS_EXECUTION_MODE: "turbo" },
    workingDirectory: process.cwd(),
  });
  assert.equal(cfg.effectiveExecutionMode, "default");
  assert.equal(cfg.turboDowngraded, true);
  assert.equal(cfg.allowGlobalPipMutation, false);
});

test("audit redactSecrets scrubs tokens, keys, and passwords", () => {
  const raw = "api_key=sk-1234567890abcdefg password=supersecret Bearer abc.def.ghi";
  const out = redactSecrets(raw);
  assert.ok(!out.includes("sk-1234567890abcdefg"));
  assert.ok(!out.includes("supersecret"));
  assert.ok(!out.includes("abc.def.ghi"));
  assert.match(out, /\[REDACTED\]/);
});

test("OutputStore spills excess output to disk and supports pagination + grep", async () => {
  const { base } = makeSandbox();
  try {
    const store = new OutputStore(join(base, "outputs"));
    const collector = store.createCollector("run_test1", "stdout", 2048);
    const lines = [];
    for (let i = 1; i <= 200; i++) {
      lines.push(i === 120 ? `LINE_${i}: NEEDLE_TOKEN` : `LINE_${i}: ${"x".repeat(40)}`);
    }
    collector.push(Buffer.from(lines.join("\n"), "utf8"));
    const fin = await collector.finalize("run_test1", "stdout");
    assert.equal(fin.truncated, true);
    assert.ok(fin.spillPath);

    const page = await store.readSlice({ runId: "run_test1", stream: "stdout", startLine: 10, maxLines: 5 });
    assert.equal(page.ok, true);
    assert.equal(page.returnedLines, 5);
    assert.match(page.content ?? "", /LINE_10:/);

    const grep = await store.readSlice({ runId: "run_test1", stream: "stdout", grep: "NEEDLE_TOKEN" });
    assert.equal(grep.ok, true);
    assert.equal(grep.matchedLines, 1);
    assert.match(grep.content ?? "", /LINE_120: NEEDLE_TOKEN/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
