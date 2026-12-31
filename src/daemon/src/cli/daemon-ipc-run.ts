import * as fs from "node:fs";
import { pidfilePathById, readPidFile, removeOwnedFile } from "./daemon-state.js";
import { runPreparedDaemon, type PreparedDaemon } from "./daemon-runner.js";

function sendIpcBestEffort(ipc: typeof process, message: unknown, disconnectAfter = false): void {
  if (!ipc.connected || typeof ipc.send !== "function") return;
  const disconnect = (): void => {
    if (!disconnectAfter) return;
    try { ipc.disconnect?.(); } catch { /* parent notification is best effort */ }
  };
  try {
    ipc.send(message, () => disconnect());
  } catch {
    disconnect();
  }
}

export async function daemonRunFromIpc(ipc: typeof process = process): Promise<never> {
  if (typeof ipc.send !== "function") throw new Error("daemon run requires parent IPC");
  if (!ipc.connected) throw new Error("daemon parent disconnected before prepared payload");
  return await new Promise<never>((_resolve, reject) => {
    let received = false;
    ipc.once("disconnect", () => {
      if (!received) reject(new Error("daemon parent disconnected before prepared payload"));
    });
    ipc.once("message", (message: unknown) => {
      received = true;
      const payload = message as { type?: string; prepared?: PreparedDaemon };
      const prepared = payload.prepared;
      payload.prepared = undefined;
      if (payload.type !== "daemon:prepared" || !prepared) {
        reject(new Error("invalid daemon prepared payload"));
        return;
      }
      const finalPidfile = pidfilePathById(prepared.baseDir, prepared.machineId);
      const owner = readPidFile(finalPidfile);
      if (
        owner?.pid !== ipc.pid
        || owner.machineId !== prepared.machineId
        || owner.ownerToken !== prepared.ownerToken
      ) {
        reject(new Error("daemon ownership validation failed"));
        return;
      }
      void runPreparedDaemon(prepared, {
        foreground: false,
        onAccepted: () => {
          sendIpcBestEffort(ipc, { type: "daemon:accepted", pid: ipc.pid, machineId: prepared.machineId });
        },
        onReady: (receipt) => {
          if (process.env.NODE_ENV === "test" && process.env.ALOOK_DAEMON_TEST_SKIP_READY === "1") return;
          sendIpcBestEffort(ipc, receipt, true);
        },
        releaseOwnership: () => {
          const marker = process.env.ALOOK_DAEMON_TEST_RELEASE_MARKER;
          if (process.env.NODE_ENV === "test" && marker) fs.appendFileSync(marker, `${ipc.pid}\n`, { mode: 0o600 });
          removeOwnedFile(finalPidfile, ipc.pid, prepared.ownerToken);
        },
      }).catch(reject);
    });
  });
}
