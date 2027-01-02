import type { LaneStopInput, SpawnedProcessHandle } from "./adapter.js";
import { killProcessTree, SESSION_STOP_GRACE_MS } from "./kill-tree.js";
import { isChildProcessInstance } from "./utils.js";

/**
 * Stop a spawned process handle safely: escalate via `killProcessTree` when a
 * valid PID exists, and never call `ChildProcess.kill()` when `pid === undefined`
 * (which invokes `kill(0, sig)` on POSIX and kills the calling process group).
 */
export async function stopSpawnedProcess(
  proc: SpawnedProcessHandle,
  opts?: { graceMs?: number; signal?: LaneStopInput["signal"]; closed?: boolean },
): Promise<void> {
  if (proc.pid) {
    await killProcessTree(proc.pid, { graceMs: opts?.graceMs ?? SESSION_STOP_GRACE_MS });
    return;
  }
  const closed = opts?.closed ?? (proc.exitCode != null || proc.signalCode != null);
  if (!closed && !isChildProcessInstance(proc)) {
    proc.kill(opts?.signal ?? "SIGTERM");
  }
}
