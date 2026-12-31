import * as fs from "node:fs";
import * as path from "node:path";
import type { ChildProcess } from "node:child_process";
import { pidfilePathById, readPidFile, removeOwnedFile } from "./daemon-state.js";
import { runPreparedDaemon, type DaemonReadyReceipt, type PreparedDaemon } from "./daemon-runner.js";

const START_RECEIPT_TIMEOUT_MS = 15_000;

function sendIpcBestEffort(ipc: typeof process, message: unknown, disconnectAfter = false): Promise<void> {
  const send = ipc.send;
  if (!ipc.connected || typeof send !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (disconnectAfter) {
        try { ipc.disconnect?.(); } catch { /* parent notification is best effort */ }
      }
      resolve();
    };
    const timer = setTimeout(finish, 250);
    timer.unref?.();
    try {
      send.call(ipc, message, () => finish());
    } catch {
      finish();
    }
  });
}

export function sendPrepared(child: ChildProcess, prepared: PreparedDaemon): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.send) {
      reject(new Error("daemon child has no IPC channel"));
      return;
    }
    child.send({ type: "daemon:prepared", prepared }, (error) => error ? reject(error) : resolve());
  });
}

export function waitForReceipt(
  child: ChildProcess,
  prepared: PreparedDaemon,
  onAccepted?: (childPid: number) => void,
): Promise<DaemonReadyReceipt> {
  return new Promise((resolve, reject) => {
    const onTimeout = (): void => {
      settle(new Error(`daemon start timed out; inspect ${path.join(prepared.daemonDir, "daemon.log")}`));
    };
    const configuredTestTimeout = process.env.NODE_ENV === "test"
      ? Number(process.env.ALOOK_DAEMON_TEST_RECEIPT_TIMEOUT_MS)
      : NaN;
    const testReceiptTimeoutMs = Number.isFinite(configuredTestTimeout) && configuredTestTimeout > 0
      ? configuredTestTimeout
      : undefined;
    let hasAccepted = false;
    let childReportedBootFailure = false;
    let timeout = setTimeout(onTimeout, START_RECEIPT_TIMEOUT_MS);
    const settle = (error?: Error, receipt?: DaemonReadyReceipt): void => {
      clearTimeout(timeout);
      child.removeAllListeners("message");
      child.removeAllListeners("exit");
      child.removeAllListeners("error");
      if (error) reject(error);
      else resolve(receipt!);
    };
    child.on("message", (message: unknown) => {
      const accepted = message as { type?: string; pid?: number; machineId?: string };
      if (accepted.type === "daemon:accepted") {
        if (accepted.pid !== child.pid || accepted.machineId !== prepared.machineId) {
          settle(new Error("daemon child returned an invalid prepared acknowledgment"));
          return;
        }
        onAccepted?.(child.pid!);
        if (!hasAccepted) {
          hasAccepted = true;
          if (testReceiptTimeoutMs !== undefined) {
            clearTimeout(timeout);
            timeout = setTimeout(onTimeout, testReceiptTimeoutMs);
          }
        }
        return;
      }
      if (accepted.type === "daemon:init_failed") {
        if (accepted.pid === child.pid && accepted.machineId === prepared.machineId) {
          childReportedBootFailure = true;
        }
        return;
      }
      const receipt = message as DaemonReadyReceipt;
      if (
        receipt?.pid !== child.pid
        || receipt.machineId !== prepared.machineId
        || receipt.startedAt !== prepared.startedAt
      ) {
        settle(new Error("daemon child returned an invalid start receipt"));
        return;
      }
      settle(undefined, receipt);
    });
    child.once("exit", (code, signal) => {
      const detail = `daemon child exited before ready (${signal ?? code}); inspect `;
      const err = new Error(`${detail}${path.join(prepared.daemonDir, "daemon.log")}`);
      if (childReportedBootFailure) Object.assign(err, { childReportedBootFailure: true });
      settle(err);
    });
    child.once("error", (error) => settle(error));
  });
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
          void sendIpcBestEffort(ipc, { type: "daemon:accepted", pid: ipc.pid, machineId: prepared.machineId });
        },
        onInitFailed: () => sendIpcBestEffort(
          ipc,
          { type: "daemon:init_failed", pid: ipc.pid, machineId: prepared.machineId },
          true,
        ),
        onReady: (receipt) => {
          if (process.env.NODE_ENV === "test" && process.env.ALOOK_DAEMON_TEST_SKIP_READY === "1") return;
          void sendIpcBestEffort(ipc, receipt, true);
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
