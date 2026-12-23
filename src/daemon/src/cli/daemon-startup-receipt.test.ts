import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createStartupReceiptWriter,
  STARTUP_RECEIPT_SCHEMA_VERSION,
  writeDaemonStartupReceipt,
} from "./daemon-startup-receipt.js";

const dirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-receipt-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("daemon-startup-receipt", () => {
  it("writes versioned 0600 atomic startup receipt milestones monotonically", () => {
    const dir = mkTmp();
    const receiptPath = path.join(dir, "daemons", "cm_1", "startup-receipt.json");
    let step = 0;
    const writer = createStartupReceiptWriter({
      receiptPath,
      machineId: "cm_1",
      ownerUserId: "u_alice",
      pid: 4242,
      startedAt: "2026-12-23T00:00:00.000Z",
      installSource: "managed-slot",
      daemonVersion: "0.1.113",
      now: () => `2026-12-23T00:00:0${++step}.000Z`,
    });

    writer.writePhase("accepted", { logPath: "/tmp/daemon.log" });
    const accepted = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(accepted).toEqual({
      schemaVersion: STARTUP_RECEIPT_SCHEMA_VERSION,
      phase: "accepted",
      machineId: "cm_1",
      ownerUserId: "u_alice",
      pid: 4242,
      startedAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:01.000Z",
      installSource: "managed-slot",
      daemonVersion: "0.1.113",
      logPath: "/tmp/daemon.log",
    });
    if (process.platform !== "win32") {
      expect(fs.lstatSync(receiptPath).mode & 0o777).toBe(0o600);
    }

    writer.writePhase("runner_ready");
    writer.writePhase("bridge_up", {
      bridge: {
        endpoint: "/tmp/local-bridge.sock",
        protocolVersion: 1,
        ownerUserId: "u_alice",
        installSource: "managed-slot",
      },
    });
    writer.writePhase("cloud_online");

    const finalReceipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(finalReceipt).toEqual({
      schemaVersion: 1,
      phase: "cloud_online",
      machineId: "cm_1",
      ownerUserId: "u_alice",
      pid: 4242,
      startedAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:04.000Z",
      installSource: "managed-slot",
      daemonVersion: "0.1.113",
      logPath: "/tmp/daemon.log",
      bridge: {
        endpoint: "/tmp/local-bridge.sock",
        protocolVersion: 1,
        ownerUserId: "u_alice",
        installSource: "managed-slot",
      },
    });
  });

  it("redacts cmk_/cmt_ tokens from failed receipt errors", () => {
    const dir = mkTmp();
    const receiptPath = path.join(dir, "failed-receipt.json");
    writeDaemonStartupReceipt(receiptPath, {
      schemaVersion: 1,
      phase: "failed",
      machineId: "cm_1",
      pid: 123,
      startedAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:01.000Z",
      installSource: "npm",
      daemonVersion: "0.1.113",
      error: {
        errorClass: "Error",
        error: "failed with cmk_secret1 cmt_secret2",
      },
    });

    const parsed = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(parsed.error).toEqual({
      errorClass: "Error",
      error: "failed with [redacted-token] [redacted-token]",
    });
  });

  it("writes sanitized numeric/enum bootTiming into startup receipts and strips paths or PII", () => {
    const dir = mkTmp();
    const receiptPath = path.join(dir, "daemons", "cm_bt", "startup-receipt.json");
    const writer = createStartupReceiptWriter({
      receiptPath,
      machineId: "cm_bt",
      ownerUserId: "u_alice",
      pid: 4242,
      startedAt: "2026-12-23T00:00:00.000Z",
      installSource: "managed-slot",
      daemonVersion: "0.1.114",
      now: () => "2026-12-23T00:00:01.000Z",
      bootTiming: {
        pathRefreshMs: 38.4,
        pathSource: "reg",
        discoveryTotalMs: 520.9,
        healthyCount: 2,
        slowestProbeId: "claude",
        slowestProbeMs: 490,
      },
    });

    writer.writePhase("bridge_up", {
      bridge: {
        endpoint: "/tmp/local-bridge.sock",
        protocolVersion: 1,
        ownerUserId: "u_alice",
        installSource: "managed-slot",
      },
    });

    const parsed = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(parsed.bootTiming).toEqual({
      pathRefreshMs: 38,
      pathSource: "reg",
      discoveryTotalMs: 521,
      healthyCount: 2,
      slowestProbeId: "claude",
      slowestProbeMs: 490,
    });

    // Poisoned path/token strings and negative numbers are sanitized to safe allowlisted defaults.
    const poisonedPath = path.join(dir, "poisoned-receipt.json");
    writeDaemonStartupReceipt(poisonedPath, {
      schemaVersion: 1,
      phase: "bridge_up",
      machineId: "cm_bt",
      pid: 4242,
      startedAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:01.000Z",
      installSource: "managed-slot",
      daemonVersion: "0.1.114",
      bootTiming: {
        pathRefreshMs: -12,
        pathSource: "C:\\Users\\alice\\bin" as never,
        discoveryTotalMs: Number.NaN,
        healthyCount: 999,
        slowestProbeId: "/Users/alice/cmk_secret",
        slowestProbeMs: -5,
        ...({ extraSecret: "alice@example.com" } as Record<string, unknown>),
      },
    });
    const raw = fs.readFileSync(poisonedPath, "utf8");
    const poisoned = JSON.parse(raw);
    expect(poisoned.bootTiming).toEqual({
      pathRefreshMs: 0,
      pathSource: "skipped",
      discoveryTotalMs: 0,
      healthyCount: 128,
      slowestProbeId: "none",
      slowestProbeMs: 0,
    });
    expect(raw).not.toContain("alice");
    expect(raw).not.toContain("cmk_secret");
    expect(raw).not.toContain("C:\\");
  });
});
