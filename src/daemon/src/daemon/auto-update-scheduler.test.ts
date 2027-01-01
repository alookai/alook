import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import {
  ALOOK_AUTO_UPDATE_ENV,
  ALOOK_DAEMON_STARTUP_RECEIPT_ENV,
  AUTO_UPDATE_OP_NAME,
  AUTO_UPDATE_SURFACE,
  autoUpdateStatePath,
  clearAutoUpdateCircuitBreaker,
  DEFAULT_AUTO_UPDATE_BUSY_RETRY_MS,
  DEFAULT_AUTO_UPDATE_FAILURE_BACKOFF_MS,
  DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS,
  DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS,
  DEFAULT_AUTO_UPDATE_POLL_INTERVAL_MS,
  evaluateAutoUpdateEligibility,
  isAutoUpdateVersionBlocked,
  isDesktopManagedDaemon,
  ManagedSlotAutoUpdateScheduler,
  parseAutoUpdateEnv,
  readAutoUpdateState,
  reconcileAutoUpdateStateOnBoot,
  recordAutoUpdateAttemptFailure,
  resolveAutoUpdateOptIn,
  resolvePersistedAutoUpdate,
  writeAutoUpdateState,
  type AutoUpdateBusyReason,
} from "./auto-update-scheduler.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { PreparedManagedSlotReady } from "../cli/managed-slot-update.js";
import type { DaemonUpdateStatusCode } from "../cli/daemon-self-update.js";

class FakeClock {
  nowMs = 1_770_000_000_000;
  private nextId = 1;
  readonly scheduled: Array<{ id: number; fireAt: number; delayMs: number; fn: () => void }> = [];

  readonly clock = {
    now: () => this.nowMs,
    random: () => 0.5,
    setTimer: (fn: () => void, ms: number) => {
      const id = this.nextId++;
      this.scheduled.push({ id, fireAt: this.nowMs + ms, delayMs: ms, fn });
      return id;
    },
    clearTimer: (handle: unknown) => {
      const idx = this.scheduled.findIndex((t) => t.id === handle);
      if (idx !== -1) this.scheduled.splice(idx, 1);
    },
  };

  advance(ms: number): void {
    this.nowMs += ms;
  }

  fireNext(): number | null {
    if (this.scheduled.length === 0) return null;
    this.scheduled.sort((a, b) => a.fireAt - b.fireAt);
    const next = this.scheduled.shift()!;
    this.nowMs = Math.max(this.nowMs, next.fireAt);
    next.fn();
    return next.delayMs;
  }
}

describe("auto-update eligibility and circuit breaker", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-auto-update-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses ALOOK_AUTO_UPDATE env and resolves explicit > env > persisted > false precedence", () => {
    expect(parseAutoUpdateEnv({})).toBeUndefined();
    expect(parseAutoUpdateEnv({ [ALOOK_AUTO_UPDATE_ENV]: "1" })).toBe(true);
    expect(parseAutoUpdateEnv({ alook_auto_update: "TRUE" })).toBe(true);
    expect(parseAutoUpdateEnv({ [ALOOK_AUTO_UPDATE_ENV]: "0" })).toBe(false);
    expect(parseAutoUpdateEnv({ [ALOOK_AUTO_UPDATE_ENV]: "false" })).toBe(false);
    expect(parseAutoUpdateEnv({ [ALOOK_AUTO_UPDATE_ENV]: "maybe" })).toBeUndefined();

    expect(resolveAutoUpdateOptIn({})).toBe(false);
    expect(resolveAutoUpdateOptIn({ persisted: true })).toBe(true);
    expect(resolveAutoUpdateOptIn({ env: { [ALOOK_AUTO_UPDATE_ENV]: "0" }, persisted: true })).toBe(false);
    expect(resolveAutoUpdateOptIn({ explicit: true, env: { [ALOOK_AUTO_UPDATE_ENV]: "0" } })).toBe(true);
    expect(resolveAutoUpdateOptIn({ explicit: false, env: { [ALOOK_AUTO_UPDATE_ENV]: "1" } })).toBe(false);

    expect(resolvePersistedAutoUpdate({ explicit: true, desktopManaged: true })).toBeUndefined();
    expect(resolvePersistedAutoUpdate({ explicit: true, desktopManaged: false })).toBe(true);
    expect(resolvePersistedAutoUpdate({ explicit: false, persisted: true, desktopManaged: false })).toBeUndefined();
  });

  it("enforces all 6 fail-closed gates including unconditional Desktop immunity", () => {
    fs.writeFileSync(path.join(tmpDir, "current.json"), "{}");
    const baseEnv = { ALOOK_MANAGED_ROOT: tmpDir };
    expect(evaluateAutoUpdateEligibility({
      enabled: false, platform: "linux", installSource: "managed-slot", env: baseEnv,
    })).toEqual({ eligible: false, reason: "disabled" });

    expect(isDesktopManagedDaemon({ nativeRebindSecret: "sec" })).toBe(true);
    expect(isDesktopManagedDaemon({ startupReceiptPath: "/tmp/r.json" })).toBe(true);
    expect(isDesktopManagedDaemon({ env: { ALOOK_DESKTOP_NATIVE_REBIND_SECRET: "sec" } })).toBe(true);
    expect(isDesktopManagedDaemon({ env: { [ALOOK_DAEMON_STARTUP_RECEIPT_ENV]: "/tmp/r.json" } })).toBe(true);
    expect(evaluateAutoUpdateEligibility({
      enabled: true, platform: "linux", installSource: "managed-slot",
      nativeRebindSecret: "desktop-secret", env: baseEnv,
    })).toEqual({ eligible: false, reason: "ineligible_desktop" });
    expect(evaluateAutoUpdateEligibility({
      enabled: true, platform: "linux", installSource: "managed-slot",
      startupReceiptPath: "/tmp/receipt.json", env: baseEnv,
    })).toEqual({ eligible: false, reason: "ineligible_desktop" });

    expect(evaluateAutoUpdateEligibility({
      enabled: true, platform: "darwin", installSource: "managed-slot", env: baseEnv,
    })).toEqual({ eligible: false, reason: "ineligible_os" });
    expect(evaluateAutoUpdateEligibility({
      enabled: true, platform: "win32", installSource: "managed-slot", env: baseEnv,
    })).toEqual({ eligible: false, reason: "ineligible_os" });

    expect(evaluateAutoUpdateEligibility({
      enabled: true, platform: "linux", installSource: "npm", env: baseEnv,
    })).toEqual({ eligible: false, reason: "ineligible_install" });
    expect(evaluateAutoUpdateEligibility({
      enabled: true, platform: "linux", installSource: "managed-slot",
      env: { ALOOK_MANAGED_ROOT: path.join(tmpDir, "no-current-pointer") },
    })).toEqual({ eligible: false, reason: "ineligible_install" });

    expect(evaluateAutoUpdateEligibility({
      enabled: true, platform: "linux", installSource: "managed-slot", foreground: true, env: baseEnv,
    })).toEqual({ eligible: false, reason: "ineligible_foreground" });

    expect(evaluateAutoUpdateEligibility({
      enabled: true, platform: "linux", installSource: "managed-slot", foreground: false, env: baseEnv,
    })).toEqual({ eligible: true, managedRoot: tmpDir });
  });

  it("persists private 0600 state, detects rollbacks, blocks after 2 failures, and unblocks on newer or manual", () => {
    writeAutoUpdateState(tmpDir, {
      schemaVersion: 1,
      pendingVersion: "1.2.0",
      pendingStartedAtMs: 1_000,
      failedAttempts: 0,
    });
    const stateFile = autoUpdateStatePath(tmpDir);
    if (process.platform !== "win32") {
      expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
    }

    // First rollback back to 1.1.0 -> attempts = 1, not yet blocked.
    const first = reconcileAutoUpdateStateOnBoot(tmpDir, "1.1.0", 2_000);
    expect(first).toMatchObject({ outcome: "rollback_detected", version: "1.2.0", attempts: 1, blocked: false });
    expect(isAutoUpdateVersionBlocked(first.state, "1.2.0")).toBe(false);

    // Second attempt for 1.2.0 rolls back -> attempts = 2, version 1.2.0 blocked.
    writeAutoUpdateState(tmpDir, { ...first.state, pendingVersion: "1.2.0", pendingStartedAtMs: 3_000 });
    const second = reconcileAutoUpdateStateOnBoot(tmpDir, "1.1.0", 4_000);
    expect(second).toMatchObject({ outcome: "rollback_detected", version: "1.2.0", attempts: 2, blocked: true });
    expect(isAutoUpdateVersionBlocked(second.state, "1.2.0")).toBe(true);
    expect(isAutoUpdateVersionBlocked(second.state, "1.1.9")).toBe(true);
    expect(isAutoUpdateVersionBlocked(second.state, "1.2.1")).toBe(false);

    // Manual update clears circuit breaker (and is a safe no-op when state file is absent).
    clearAutoUpdateCircuitBreaker(path.join(tmpDir, "missing-subdir"));
    clearAutoUpdateCircuitBreaker(tmpDir);
    expect(isAutoUpdateVersionBlocked(readAutoUpdateState(tmpDir), "1.2.0")).toBe(false);

    // Successful boot on pending version clears pending and records applied duration.
    writeAutoUpdateState(tmpDir, {
      schemaVersion: 1,
      pendingVersion: "1.2.1",
      pendingStartedAtMs: 5_000,
      failedAttempts: 0,
    });
    const applied = reconcileAutoUpdateStateOnBoot(tmpDir, "1.2.1", 8_500);
    expect(applied).toMatchObject({ outcome: "applied", version: "1.2.1", durationMs: 3_500 });
    expect(readAutoUpdateState(tmpDir).pendingVersion).toBeUndefined();

    // Symlink / malformed / wrong-schema state fails safe to empty state.
    fs.writeFileSync(stateFile, JSON.stringify({ schemaVersion: 2, failedAttempts: 9 }));
    expect(readAutoUpdateState(tmpDir)).toEqual({ schemaVersion: 1, failedAttempts: 0 });
    fs.writeFileSync(stateFile, "{bad json");
    expect(readAutoUpdateState(tmpDir)).toEqual({ schemaVersion: 1, failedAttempts: 0 });
    expect(reconcileAutoUpdateStateOnBoot(tmpDir, "1.1.0")).toMatchObject({ outcome: "none" });
    expect(recordAutoUpdateAttemptFailure(tmpDir, "1.3.0").attempts).toBe(1);
    if (process.platform !== "win32") {
      const target = path.join(tmpDir, "other.json");
      fs.writeFileSync(target, JSON.stringify({ schemaVersion: 1, blockedVersion: "9.9.9", failedAttempts: 2 }));
      fs.unlinkSync(stateFile);
      fs.symlinkSync(target, stateFile);
      expect(readAutoUpdateState(tmpDir)).toEqual({ schemaVersion: 1, failedAttempts: 0 });
    }
  });
});

describe("ManagedSlotAutoUpdateScheduler", () => {
  let tmpDir: string;
  let managedRoot: string;
  let slotEntry: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-sched-"));
    managedRoot = path.join(tmpDir, "managed");
    slotEntry = path.join(managedRoot, "slots", "1.2.0", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(slotEntry), { recursive: true });
    fs.writeFileSync(path.join(managedRoot, "current.json"), "{}");
    fs.writeFileSync(slotEntry, "// ready slot\n");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makePrepared(version = "1.2.0"): PreparedManagedSlotReady {
    return {
      status: "ready",
      nextVersion: version,
      nextEntryPath: slotEntry,
      minSecurityVersion: "1.0.0",
      manifestTimestamp: 1_770_000_000,
      publishedAt: "2027-01-01T00:00:00.000Z",
      managedRoot,
    };
  }

  function assertValidTelemetry(events: DaemonOpEvent[]): void {
    for (const ev of events) {
      expect(ev.name).toBe(AUTO_UPDATE_OP_NAME);
      expect(ev.surface).toBe(AUTO_UPDATE_SURFACE);
      expect(parseAnalyticsEvent(ev)).not.toBeNull();
      const serialized = JSON.stringify(ev);
      expect(serialized).not.toContain("1.2.0");
      expect(serialized).not.toContain(tmpDir);
    }
  }

  it("stays silent when disabled and emits one ineligible event when opted in on unsupported platform", () => {
    const clock = new FakeClock();
    const events: DaemonOpEvent[] = [];
    const disabled = new ManagedSlotAutoUpdateScheduler({
      enabled: false, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => null, applyPreparedSlot: () => true,
      onOpTelemetry: (e) => events.push(e), clock: clock.clock,
    });
    expect(disabled.start()).toEqual({ eligible: false, reason: "disabled" });
    expect(events).toEqual([]);
    expect(clock.scheduled).toHaveLength(0);

    const mac = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "darwin", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => null, applyPreparedSlot: () => true,
      onOpTelemetry: (e) => events.push(e), clock: clock.clock,
    });
    expect(mac.start()).toEqual({ eligible: false, reason: "ineligible_os" });
    expect(events).toEqual([expect.objectContaining({ target: "ineligible_os", outcome: "ok" })]);
    expect(clock.scheduled).toHaveLength(0);
    assertValidTelemetry(events);
  });

  it("reconciles boot state, skips download on up-to-date manifest, and skips blocked versions", async () => {
    const clock = new FakeClock();
    const events: DaemonOpEvent[] = [];
    writeAutoUpdateState(tmpDir, {
      schemaVersion: 1, pendingVersion: "1.1.0", pendingStartedAtMs: clock.nowMs - 4_000, failedAttempts: 0,
    });
    const checkManifest = vi.fn()
      .mockResolvedValueOnce({ status: "not_newer" as const, managedRoot })
      .mockResolvedValueOnce({
        status: "available" as const,
        nextVersion: "1.2.0",
        minSecurityVersion: "1.0.0",
        manifestTimestamp: 1_770_000_000,
        publishedAt: "2027-01-01T00:00:00.000Z",
        managedRoot,
      });
    const prepareSlot = vi.fn();
    const applyPreparedSlot = vi.fn(() => true);

    const sched = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => null, checkManifest, prepareSlot, applyPreparedSlot,
      onOpTelemetry: (e) => events.push(e), clock: clock.clock,
    });
    expect(sched.start()).toEqual({ eligible: true, managedRoot });
    expect(events[0]).toMatchObject({ target: "applied", outcome: "ok", durationMs: 4_000 });
    expect(clock.scheduled[0]?.delayMs).toBe(DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS);

    clock.advance(DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS);
    await sched.runOnce();
    expect(prepareSlot).not.toHaveBeenCalled();
    expect(applyPreparedSlot).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ target: "up_to_date", outcome: "ok" });
    expect(clock.scheduled[0]?.delayMs).toBe(DEFAULT_AUTO_UPDATE_POLL_INTERVAL_MS);

    // Block version 1.2.0 via 2 recorded failures and confirm zero download.
    recordAutoUpdateAttemptFailure(tmpDir, "1.2.0", clock.nowMs);
    recordAutoUpdateAttemptFailure(tmpDir, "1.2.0", clock.nowMs);
    await sched.runOnce();
    expect(prepareSlot).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ target: "version_blocked", outcome: "ok" });
    assertValidTelemetry(events);
  });

  it("defers on every live busy reason and enforces 5m continuous idle dwell", async () => {
    const clock = new FakeClock();
    const events: DaemonOpEvent[] = [];
    let busy: AutoUpdateBusyReason | null = "busy_agent";
    const checkManifest = vi.fn(async () => ({
      status: "available" as const,
      nextVersion: "1.2.0",
      minSecurityVersion: "1.0.0",
      manifestTimestamp: 1_770_000_000,
      publishedAt: "2027-01-01T00:00:00.000Z",
      managedRoot,
    }));
    const prepareSlot = vi.fn(async () => makePrepared());
    const applyPreparedSlot = vi.fn(() => true);
    const sched = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => busy, checkManifest, prepareSlot, applyPreparedSlot,
      onOpTelemetry: (e) => events.push(e), clock: clock.clock,
    });
    sched.start();
    clock.advance(DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS);

    for (const reason of [
      "busy_agent", "busy_clone", "busy_trigger", "busy_rpc", "busy_manual_update",
    ] as const) {
      busy = reason;
      await sched.runOnce();
      expect(events.at(-1)).toMatchObject({ target: reason, outcome: "ok" });
      expect(clock.scheduled[0]?.delayMs).toBe(DEFAULT_AUTO_UPDATE_BUSY_RETRY_MS);
    }
    expect(prepareSlot).not.toHaveBeenCalled();

    // Daemon becomes idle, but recent activity means 5m dwell not yet elapsed.
    busy = null;
    sched.observeActivity();
    clock.advance(60_000);
    await sched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "dwell_pending", outcome: "ok" });
    expect(clock.scheduled[0]?.delayMs).toBe(DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS - 60_000);
    expect(prepareSlot).not.toHaveBeenCalled();
    // Cached manifest result prevents 60s poll storm across all busy + dwell retries!
    expect(checkManifest).toHaveBeenCalledTimes(1);
    assertValidTelemetry(events);
  });

  it("caches manifest across busy/dwell retries for pollIntervalMs and enforces 5m dwell after long runs", async () => {
    const clock = new FakeClock();
    const events: DaemonOpEvent[] = [];
    let busy: AutoUpdateBusyReason | null = "busy_agent";
    const checkManifest = vi.fn(async () => ({
      status: "available" as const,
      nextVersion: "1.2.0",
      minSecurityVersion: "1.0.0",
      manifestTimestamp: 1_770_000_000,
      publishedAt: "2027-01-01T00:00:00.000Z",
      managedRoot,
    }));
    const prepareSlot = vi.fn(async () => makePrepared());
    const applyPreparedSlot = vi.fn(() => true);

    const sched = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => busy, checkManifest, prepareSlot, applyPreparedSlot,
      onOpTelemetry: (e) => events.push(e), clock: clock.clock,
    });
    sched.start();

    // Simulate a 14-minute turn that finishes 5 seconds before the initial 15m poll.
    clock.advance(14 * 60_000);
    busy = null;
    sched.observeActivity();
    clock.advance(5_000);
    await sched.runOnce();
    expect(checkManifest).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({ target: "dwell_pending", outcome: "ok" });
    expect(clock.scheduled[0]?.delayMs).toBe(DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS - 5_000);
    expect(prepareSlot).not.toHaveBeenCalled();

    // Repeated busy retries (10 x 60s) reuse the cached manifest with zero extra polls.
    busy = "busy_agent";
    for (let i = 0; i < 10; i += 1) {
      clock.advance(DEFAULT_AUTO_UPDATE_BUSY_RETRY_MS);
      await sched.runOnce();
    }
    expect(checkManifest).toHaveBeenCalledTimes(1);

    // After pollIntervalMs (6h) elapses, the next retry re-polls the manifest once.
    clock.advance(DEFAULT_AUTO_UPDATE_POLL_INTERVAL_MS);
    await sched.runOnce();
    expect(checkManifest).toHaveBeenCalledTimes(2);

    // Explicit clearManifestCache() (e.g. manual update) forces an immediate re-poll on next tick.
    sched.clearManifestCache();
    await sched.runOnce();
    expect(checkManifest).toHaveBeenCalledTimes(3);
    assertValidTelemetry(events);
  });

  it("re-verifies idle after Phase 1 staging, caches slot, and flushes telemetry before apply", async () => {
    const clock = new FakeClock();
    const events: DaemonOpEvent[] = [];
    const order: string[] = [];
    let busy: AutoUpdateBusyReason | null = null;
    const checkManifest = vi.fn(async () => ({
      status: "available" as const,
      nextVersion: "1.2.0",
      minSecurityVersion: "1.0.0",
      manifestTimestamp: 1_770_000_000,
      publishedAt: "2027-01-01T00:00:00.000Z",
      managedRoot,
    }));
    const prepareSlot = vi.fn(async () => {
      // Simulate work arriving while Phase 1 downloads/stages the slot!
      busy = "busy_clone";
      return makePrepared();
    });
    const flushTelemetry = vi.fn(() => { order.push("flush"); });
    const applyPreparedSlot = vi.fn(() => {
      order.push("apply");
      return true;
    });

    const sched = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => busy, checkManifest, prepareSlot, applyPreparedSlot,
      flushTelemetry, onOpTelemetry: (e) => events.push(e), clock: clock.clock,
    });
    sched.start();
    clock.advance(DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS);

    // First run: stages slot, then aborts apply because clone became busy mid-stage.
    await sched.runOnce();
    expect(prepareSlot).toHaveBeenCalledTimes(1);
    expect(applyPreparedSlot).not.toHaveBeenCalled();
    expect(events.map((e) => e.target)).toEqual(["staged", "busy_before_apply"]);
    expect(readAutoUpdateState(tmpDir).pendingVersion).toBeUndefined();

    // Clone finishes and 5m dwell elapses -> reuses cached staged slot without re-staging!
    busy = null;
    clock.advance(DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS);
    await sched.runOnce();
    expect(prepareSlot).toHaveBeenCalledTimes(1);
    expect(applyPreparedSlot).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["flush", "apply"]);
    expect(readAutoUpdateState(tmpDir).pendingVersion).toBe("1.2.0");
    expect(events.at(-1)).toMatchObject({ target: "apply_started", outcome: "ok" });
    assertValidTelemetry(events);
  });

  it("handles concurrent manual update, replace failure circuit-breaker, failure backoff, and stop()", async () => {
    const clock = new FakeClock();
    const events: DaemonOpEvent[] = [];
    const checkManifest = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("timed out"), { name: "TimeoutError" }))
      .mockRejectedValueOnce(Object.assign(new Error("downgrade"), { code: "downgrade_rejected" }))
      .mockResolvedValue({
        status: "available" as const,
        nextVersion: "1.2.0",
        minSecurityVersion: "1.0.0",
        manifestTimestamp: 1_770_000_000,
        publishedAt: "2027-01-01T00:00:00.000Z",
        managedRoot,
      });
    const prepareSlot = vi.fn(async () => makePrepared());
    let finishCallback: ((res: { ok: boolean; code?: DaemonUpdateStatusCode }) => void) | null = null;
    const applyPreparedSlot = vi.fn((
      _prepared: PreparedManagedSlotReady,
      onFinished: (res: { ok: boolean; code?: DaemonUpdateStatusCode }) => void,
    ) => {
      finishCallback = onFinished;
      return true;
    });

    const sched = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => null, checkManifest, prepareSlot, applyPreparedSlot,
      onOpTelemetry: (e) => events.push(e), clock: clock.clock,
    });
    sched.start();
    clock.advance(DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS);

    // 1st manifest error -> timeout + 15m backoff; 2nd -> downgrade_rejected + 1h backoff.
    await sched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "manifest_check", outcome: "timeout", errorCode: "timeout" });
    expect(clock.scheduled[0]?.delayMs).toBe(DEFAULT_AUTO_UPDATE_FAILURE_BACKOFF_MS[0]);

    await sched.runOnce();
    expect(events.at(-1)).toMatchObject({
      target: "manifest_check", outcome: "error", errorCode: "downgrade_rejected",
    });
    expect(clock.scheduled[0]?.delayMs).toBe(DEFAULT_AUTO_UPDATE_FAILURE_BACKOFF_MS[1]);

    // Concurrent manual update (applyPreparedSlot returns false) reverts pendingVersion cleanly.
    applyPreparedSlot.mockReturnValueOnce(false);
    await sched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "busy_manual_update", outcome: "ok" });
    expect(readAutoUpdateState(tmpDir).pendingVersion).toBeUndefined();
    expect(readAutoUpdateState(tmpDir).failedAttempts).toBe(0);

    // In-process replace failure #1 and #2 -> blocks version 1.2.0.
    await sched.runOnce();
    finishCallback!({ ok: false, code: "helper_timeout" });
    expect(events.at(-1)).toMatchObject({ target: "apply_replace", outcome: "timeout", errorCode: "helper_timeout" });
    expect(readAutoUpdateState(tmpDir).failedAttempts).toBe(1);

    await sched.runOnce();
    finishCallback!({ ok: false, code: "replacement_failed" });
    expect(readAutoUpdateState(tmpDir).blockedVersion).toBe("1.2.0");

    // Next check skips blocked 1.2.0 cleanly.
    await sched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "version_blocked", outcome: "ok" });

    sched.stop();
    expect(clock.scheduled).toHaveLength(0);
    assertValidTelemetry(events);
  });

  it("reconciles boot rollback, handles timer fire, stage/apply errors, and in-flight stop()", async () => {
    const clock = new FakeClock();
    const events: DaemonOpEvent[] = [];
    writeAutoUpdateState(tmpDir, {
      schemaVersion: 1, pendingVersion: "1.2.0", pendingStartedAtMs: clock.nowMs - 1_000, failedAttempts: 0,
    });
    const checkManifest = vi.fn()
      .mockRejectedValueOnce(new Error("invalid daemon release manifest"))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValue({
        status: "available" as const,
        nextVersion: "1.2.0",
        minSecurityVersion: "1.0.0",
        manifestTimestamp: 1_770_000_000,
        publishedAt: "2027-01-01T00:00:00.000Z",
        managedRoot,
      });
    const prepareSlot = vi.fn()
      .mockResolvedValueOnce({ status: "not_newer" as const, managedRoot })
      .mockRejectedValueOnce(Object.assign(new Error("health fail"), { code: "slot_health_failed" }))
      .mockResolvedValue(makePrepared());
    const applyPreparedSlot = vi.fn(() => {
      throw new Error("spawn failed");
    });

    const sched = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => null, checkManifest, prepareSlot, applyPreparedSlot,
      onOpTelemetry: (e) => events.push(e), clock: clock.clock,
    });
    expect(sched.start()).toEqual({ eligible: true, managedRoot });
    // Second start() is idempotent.
    expect(sched.start()).toEqual({ eligible: true, managedRoot });
    expect(events[0]).toMatchObject({ target: "rollback", outcome: "error", errorCode: "rollback_detected" });

    // Fire scheduled timer -> manifest_invalid error.
    clock.fireNext();
    await vi.waitFor(() => expect(events.at(-1)?.errorCode).toBe("manifest_invalid"));

    // Next run -> generic network_error.
    await sched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "manifest_check", outcome: "error", errorCode: "network_error" });

    // Next run -> prepareSlot returns not_newer.
    clock.advance(DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS);
    await sched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "up_to_date", outcome: "ok" });

    // Next run -> prepareSlot throws slot_health_failed.
    await sched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "stage_slot", outcome: "error", errorCode: "slot_health_failed" });

    // Next run -> applyPreparedSlot throws synchronously -> records failure and emits replace_failed.
    await sched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "apply_replace", outcome: "error", errorCode: "replace_failed" });
    expect(readAutoUpdateState(tmpDir).blockedVersion).toBe("1.2.0");

    // In-flight manifest abort on stop() + default Node timer coverage.
    let aborted = false;
    const inflightSched = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => null,
      checkManifest: ({ signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      }),
      applyPreparedSlot: () => true,
      onOpTelemetry: (e) => events.push(e),
    });
    inflightSched.start();
    const runPromise = inflightSched.runOnce();
    inflightSched.stop();
    await runPromise;
    expect(aborted).toBe(true);

    // State write failure during boot reconcile and before apply emits state_write_failed cleanly.
    const fileNotDir = path.join(tmpDir, "not-a-dir");
    fs.writeFileSync(fileNotDir, "block");
    const unwriteableSched = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: fileNotDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => null,
      checkManifest: async () => ({
        status: "available" as const,
        nextVersion: "1.2.0",
        minSecurityVersion: "1.0.0",
        manifestTimestamp: 1_770_000_000,
        publishedAt: "2027-01-01T00:00:00.000Z",
        managedRoot,
      }),
      prepareSlot: async () => makePrepared(),
      applyPreparedSlot: () => true,
      onOpTelemetry: (e) => events.push(e),
      clock: clock.clock,
    });
    unwriteableSched.start();
    clock.advance(DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS);
    await unwriteableSched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "apply_replace", outcome: "error", errorCode: "state_write_failed" });

    // Runtime ineligibility when current.json disappears before runOnce.
    fs.unlinkSync(path.join(managedRoot, "current.json"));
    const lostRootSched = new ManagedSlotAutoUpdateScheduler({
      enabled: true, daemonDir: tmpDir, runningVersion: "1.1.0", installSource: "managed-slot",
      platform: "linux", env: { ALOOK_MANAGED_ROOT: managedRoot },
      getBusyReason: () => null, applyPreparedSlot: () => true,
      onOpTelemetry: (e) => events.push(e), clock: clock.clock,
    });
    await lostRootSched.runOnce();
    expect(events.at(-1)).toMatchObject({ target: "ineligible_install", outcome: "ok" });
    assertValidTelemetry(events);
  });
});
