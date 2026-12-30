import { execFile, execFileSync } from "child_process";

/**
 * Terminate a process and its entire descendant tree synchronously.
 * Intended for Node's `process.on("exit")` handler where async awaits cannot finish.
 */
export function killProcessTreeSync(pid: number | undefined): { ok: boolean; method: string } {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return { ok: false, method: "invalid-pid" };
  }

  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 2000,
        stdio: "ignore",
      });
      return { ok: true, method: "taskkill-sync" };
    } catch {
      try {
        process.kill(pid, "SIGKILL");
        return { ok: true, method: "process-kill-sync-fallback" };
      } catch {
        return { ok: false, method: "taskkill-and-kill-sync-failed" };
      }
    }
  }

  try {
    process.kill(-pid, "SIGKILL");
    return { ok: true, method: "pgid-sigkill-sync" };
  } catch {
    try {
      process.kill(pid, "SIGKILL");
      return { ok: true, method: "pid-sigkill-sync" };
    } catch {
      return { ok: false, method: "already-exited" };
    }
  }
}

/**
 * Terminate a process and its entire descendant tree asynchronously.
 * On Windows uses `taskkill /PID <pid> /T /F` with `process.kill(pid, "SIGKILL")` fallback.
 */
export function killProcessTree(pid: number | undefined): Promise<{ ok: boolean; method: string }> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve({ ok: false, method: "invalid-pid" });
  }

  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 8000 },
        (err) => {
          if (!err) {
            resolve({ ok: true, method: "taskkill" });
            return;
          }
          try {
            process.kill(pid, "SIGKILL");
            resolve({ ok: true, method: "process-kill-fallback" });
          } catch {
            resolve({ ok: false, method: "taskkill-and-kill-failed" });
          }
        },
      );
    });
  }

  try {
    process.kill(-pid, "SIGKILL");
    return Promise.resolve({ ok: true, method: "pgid-sigkill" });
  } catch {
    try {
      process.kill(pid, "SIGKILL");
      return Promise.resolve({ ok: true, method: "pid-sigkill" });
    } catch {
      return Promise.resolve({ ok: false, method: "already-exited" });
    }
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}
