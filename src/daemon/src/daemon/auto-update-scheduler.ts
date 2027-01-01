import * as fs from "node:fs";
import * as path from "node:path";
import { parseReleaseVersion, releaseVersionGte } from "@alook/shared";
import { LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV } from "../auth/daemon-gateway.js";
import type { AnalyticsEventOutcome } from "@alook/shared/analytics";
import type { DaemonInstallSource } from "../cli/daemon-install-source.js";
import { writePrivateJsonAtomic } from "../cli/private-json-file.js";
import {
  checkManagedSlotUpdateAvailable,
  classifyManagedSlotError,
  prepareManagedSlotUpdate,
  resolveManagedRoot,
  type ManagedSlotManifestCheckResult,
  type PreparedManagedSlotReady,
} from "../cli/managed-slot-update.js";
import type { DaemonUpdateStatusCode } from "../cli/daemon-self-update.js";
import type { Logger } from "../logger.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";

export const ALOOK_AUTO_UPDATE_ENV = "ALOOK_AUTO_UPDATE";
export const ALOOK_DAEMON_STARTUP_RECEIPT_ENV = "ALOOK_DAEMON_STARTUP_RECEIPT_PATH";
const AUTO_UPDATE_STATE_FILENAME = "auto-update-state.json";
export const AUTO_UPDATE_OP_NAME = "daemon.auto_update";
export const AUTO_UPDATE_SURFACE = "managed_slot_poller";
const AUTO_UPDATE_MAX_ATTEMPTS = 2;

export const DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS = 15 * 60_000;
export const DEFAULT_AUTO_UPDATE_POLL_INTERVAL_MS = 6 * 60 * 60_000;
export const DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS = 5 * 60_000;
export const DEFAULT_AUTO_UPDATE_BUSY_RETRY_MS = 60_000;
export const DEFAULT_AUTO_UPDATE_FAILURE_BACKOFF_MS = [
  15 * 60_000,
  60 * 60_000,
  6 * 60 * 60_000,
] as const;

const STATE_MAX_BYTES = 64 * 1024;
const JITTER_RATIO = 0.1;

type AutoUpdateIneligibleReason =
  | "disabled"
  | "ineligible_desktop"
  | "ineligible_os"
  | "ineligible_install"
  | "ineligible_foreground";

export type AutoUpdateBusyReason =
  | "busy_agent"
  | "busy_clone"
  | "busy_trigger"
  | "busy_rpc"
  | "busy_manual_update";

export type AutoUpdateEligibility =
  | { eligible: true; managedRoot: string }
  | { eligible: false; reason: AutoUpdateIneligibleReason };

export interface AutoUpdatePersistedState {
  schemaVersion: 1;
  pendingVersion?: string;
  pendingStartedAtMs?: number;
  failedVersion?: string;
  failedAttempts: number;
  blockedVersion?: string;
  lastCheckAtMs?: number;
  lastAttemptAtMs?: number;
}

export type AutoUpdateBootReconcileResult =
  | { outcome: "none"; state: AutoUpdatePersistedState }
  | { outcome: "applied"; version: string; durationMs?: number; state: AutoUpdatePersistedState }
  | {
    outcome: "rollback_detected";
    version: string;
    attempts: number;
    blocked: boolean;
    state: AutoUpdatePersistedState;
  };

interface AutoUpdateClock {
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface ManagedSlotAutoUpdateSchedulerOptions {
  enabled: boolean;
  daemonDir: string;
  runningVersion: string;
  installSource: DaemonInstallSource;
  platform?: NodeJS.Platform;
  foreground?: boolean;
  nativeRebindSecret?: string;
  startupReceiptPath?: string;
  env?: NodeJS.ProcessEnv;
  getBusyReason: () => AutoUpdateBusyReason | null;
  applyPreparedSlot: (
    prepared: PreparedManagedSlotReady,
    onFinished: (result: { ok: boolean; code?: DaemonUpdateStatusCode }) => void,
  ) => boolean | Promise<boolean>;
  checkManifest?: (opts: {
    managedRoot: string;
    runningVersion: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    signal?: AbortSignal;
  }) => Promise<ManagedSlotManifestCheckResult>;
  prepareSlot?: (opts: {
    managedRoot: string;
    runningVersion: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    signal?: AbortSignal;
  }) => Promise<{ status: "not_newer"; managedRoot: string } | PreparedManagedSlotReady>;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  flushTelemetry?: () => void | Promise<void>;
  logger?: Logger;
  clock?: AutoUpdateClock;
  initialDelayMs?: number;
  pollIntervalMs?: number;
  idleDwellMs?: number;
  busyRetryMs?: number;
  failureBackoffMs?: readonly number[];
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv | undefined, targetName: string): string | undefined {
  if (!env) return undefined;
  const targetUpper = targetName.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === targetUpper && typeof value === "string") return value;
  }
  return undefined;
}

export function parseAutoUpdateEnv(env: NodeJS.ProcessEnv | undefined = process.env): boolean | undefined {
  const raw = readEnvCaseInsensitive(env, ALOOK_AUTO_UPDATE_ENV)?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return undefined;
}

export function isDesktopManagedDaemon(opts: {
  nativeRebindSecret?: string;
  startupReceiptPath?: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (opts.nativeRebindSecret?.trim()) return true;
  if (opts.startupReceiptPath?.trim()) return true;
  if (readEnvCaseInsensitive(opts.env, LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV)?.trim()) return true;
  if (readEnvCaseInsensitive(opts.env, ALOOK_DAEMON_STARTUP_RECEIPT_ENV)?.trim()) return true;
  return false;
}

export function resolveAutoUpdateOptIn(opts: {
  explicit?: boolean;
  env?: NodeJS.ProcessEnv;
  persisted?: boolean;
}): boolean {
  if (typeof opts.explicit === "boolean") return opts.explicit;
  const fromEnv = parseAutoUpdateEnv(opts.env);
  if (typeof fromEnv === "boolean") return fromEnv;
  return opts.persisted === true;
}

export function resolvePersistedAutoUpdate(opts: {
  explicit?: boolean;
  env?: NodeJS.ProcessEnv;
  persisted?: boolean;
  desktopManaged: boolean;
}): true | undefined {
  if (opts.desktopManaged) return undefined;
  return resolveAutoUpdateOptIn(opts) ? true : undefined;
}

export function evaluateAutoUpdateEligibility(opts: {
  enabled: boolean;
  platform?: NodeJS.Platform;
  installSource: DaemonInstallSource;
  nativeRebindSecret?: string;
  startupReceiptPath?: string;
  foreground?: boolean;
  env?: NodeJS.ProcessEnv;
}): AutoUpdateEligibility {
  if (!opts.enabled) return { eligible: false, reason: "disabled" };
  if (isDesktopManagedDaemon(opts)) return { eligible: false, reason: "ineligible_desktop" };
  if ((opts.platform ?? process.platform) !== "linux") return { eligible: false, reason: "ineligible_os" };
  if (opts.installSource !== "managed-slot") return { eligible: false, reason: "ineligible_install" };
  if (opts.foreground) return { eligible: false, reason: "ineligible_foreground" };
  const managedRoot = resolveManagedRoot(opts.env ?? process.env);
  if (!managedRoot || !fs.existsSync(path.join(managedRoot, "current.json"))) {
    return { eligible: false, reason: "ineligible_install" };
  }
  return { eligible: true, managedRoot };
}

export function autoUpdateStatePath(daemonDir: string): string {
  return path.join(daemonDir, AUTO_UPDATE_STATE_FILENAME);
}

function emptyAutoUpdateState(): AutoUpdatePersistedState {
  return { schemaVersion: 1, failedAttempts: 0 };
}

function parseOptionalVersion(value: unknown): string | undefined {
  return typeof value === "string" && parseReleaseVersion(value) ? value : undefined;
}

function parseOptionalTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function readAutoUpdateState(daemonDir: string): AutoUpdatePersistedState {
  const filePath = autoUpdateStatePath(daemonDir);
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > STATE_MAX_BYTES) return emptyAutoUpdateState();
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || raw.schemaVersion !== 1) return emptyAutoUpdateState();
    const pendingVersion = parseOptionalVersion(raw.pendingVersion);
    const pendingStartedAtMs = pendingVersion ? parseOptionalTimestamp(raw.pendingStartedAtMs) : undefined;
    const failedVersion = parseOptionalVersion(raw.failedVersion);
    const failedAttempts = typeof raw.failedAttempts === "number"
      && Number.isSafeInteger(raw.failedAttempts)
      && raw.failedAttempts >= 0
      ? raw.failedAttempts
      : 0;
    const blockedVersion = parseOptionalVersion(raw.blockedVersion);
    const lastCheckAtMs = parseOptionalTimestamp(raw.lastCheckAtMs);
    const lastAttemptAtMs = parseOptionalTimestamp(raw.lastAttemptAtMs);
    return {
      schemaVersion: 1,
      ...(pendingVersion ? { pendingVersion } : {}),
      ...(pendingStartedAtMs !== undefined ? { pendingStartedAtMs } : {}),
      ...(failedVersion ? { failedVersion } : {}),
      failedAttempts,
      ...(blockedVersion ? { blockedVersion } : {}),
      ...(lastCheckAtMs !== undefined ? { lastCheckAtMs } : {}),
      ...(lastAttemptAtMs !== undefined ? { lastAttemptAtMs } : {}),
    };
  } catch {
    return emptyAutoUpdateState();
  }
}

export function writeAutoUpdateState(daemonDir: string, state: AutoUpdatePersistedState): void {
  writePrivateJsonAtomic(autoUpdateStatePath(daemonDir), state);
}

export function isAutoUpdateVersionBlocked(
  state: AutoUpdatePersistedState,
  candidateVersion: string,
): boolean {
  if (!state.blockedVersion) return false;
  return releaseVersionGte(state.blockedVersion, candidateVersion);
}

export function reconcileAutoUpdateStateOnBoot(
  daemonDir: string,
  runningVersion: string,
  nowMs = Date.now(),
): AutoUpdateBootReconcileResult {
  const state = readAutoUpdateState(daemonDir);
  if (!state.pendingVersion) return { outcome: "none", state };
  const target = state.pendingVersion;
  if (parseReleaseVersion(runningVersion) && releaseVersionGte(runningVersion, target)) {
    const durationMs = state.pendingStartedAtMs !== undefined
      ? Math.max(0, nowMs - state.pendingStartedAtMs)
      : undefined;
    const next: AutoUpdatePersistedState = {
      schemaVersion: 1,
      failedAttempts: 0,
      ...(state.lastCheckAtMs !== undefined ? { lastCheckAtMs: state.lastCheckAtMs } : {}),
      ...(state.lastAttemptAtMs !== undefined ? { lastAttemptAtMs: state.lastAttemptAtMs } : {}),
    };
    writeAutoUpdateState(daemonDir, next);
    return { outcome: "applied", version: target, ...(durationMs !== undefined ? { durationMs } : {}), state: next };
  }
  const attempts = state.failedVersion === target ? state.failedAttempts + 1 : 1;
  const blocked = attempts >= AUTO_UPDATE_MAX_ATTEMPTS;
  const next: AutoUpdatePersistedState = {
    schemaVersion: 1,
    failedVersion: target,
    failedAttempts: attempts,
    ...(blocked ? { blockedVersion: target } : state.blockedVersion ? { blockedVersion: state.blockedVersion } : {}),
    ...(state.lastCheckAtMs !== undefined ? { lastCheckAtMs: state.lastCheckAtMs } : {}),
    ...(state.lastAttemptAtMs !== undefined ? { lastAttemptAtMs: state.lastAttemptAtMs } : {}),
  };
  writeAutoUpdateState(daemonDir, next);
  return { outcome: "rollback_detected", version: target, attempts, blocked, state: next };
}

export function recordAutoUpdateAttemptFailure(
  daemonDir: string,
  targetVersion: string,
  nowMs = Date.now(),
): { attempts: number; blocked: boolean; state: AutoUpdatePersistedState } {
  const state = readAutoUpdateState(daemonDir);
  const attempts = state.failedVersion === targetVersion ? state.failedAttempts + 1 : 1;
  const blocked = attempts >= AUTO_UPDATE_MAX_ATTEMPTS;
  const next: AutoUpdatePersistedState = {
    schemaVersion: 1,
    failedVersion: targetVersion,
    failedAttempts: attempts,
    ...(blocked
      ? { blockedVersion: targetVersion }
      : state.blockedVersion
        ? { blockedVersion: state.blockedVersion }
        : {}),
    ...(state.lastCheckAtMs !== undefined ? { lastCheckAtMs: state.lastCheckAtMs } : {}),
    lastAttemptAtMs: nowMs,
  };
  writeAutoUpdateState(daemonDir, next);
  return { attempts, blocked, state: next };
}

export function clearAutoUpdateCircuitBreaker(daemonDir: string): void {
  if (!fs.existsSync(autoUpdateStatePath(daemonDir))) return;
  const state = readAutoUpdateState(daemonDir);
  const next: AutoUpdatePersistedState = {
    schemaVersion: 1,
    failedAttempts: 0,
    ...(state.lastCheckAtMs !== undefined ? { lastCheckAtMs: state.lastCheckAtMs } : {}),
    ...(state.lastAttemptAtMs !== undefined ? { lastAttemptAtMs: state.lastAttemptAtMs } : {}),
  };
  writeAutoUpdateState(daemonDir, next);
}

function classifyAutoUpdateError(error: unknown): { outcome: AnalyticsEventOutcome; errorCode: string } {
  const slotCode = classifyManagedSlotError(error);
  if (slotCode) {
    return {
      outcome: slotCode === "slot_lock_timeout" ? "timeout" : "error",
      errorCode: slotCode,
    };
  }
  const errObj = error as { name?: string; code?: string; message?: string } | null;
  if (errObj?.name === "TimeoutError" || errObj?.code === "ETIMEDOUT") {
    return { outcome: "timeout", errorCode: "timeout" };
  }
  const msg = (errObj?.message ?? "").toLowerCase();
  if (msg.includes("manifest") || msg.includes("current.json")) {
    return { outcome: "error", errorCode: "manifest_invalid" };
  }
  return { outcome: "error", errorCode: "network_error" };
}

function applyJitter(baseMs: number, random: () => number): number {
  const clamped = Math.max(1, baseMs);
  const factor = 1 + (random() * 2 - 1) * JITTER_RATIO;
  return Math.max(1, Math.round(clamped * factor));
}

export class ManagedSlotAutoUpdateScheduler {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly initialDelayMs: number;
  private readonly pollIntervalMs: number;
  private readonly idleDwellMs: number;
  private readonly busyRetryMs: number;
  private readonly failureBackoffMs: readonly number[];
  private started = false;
  private stopped = false;
  private inFlight = false;
  private timer: unknown = null;
  private activeAbort: AbortController | null = null;
  private consecutiveFailures = 0;
  private lastActivityAtMs = 0;
  private stagedCandidate: PreparedManagedSlotReady | null = null;
  private cachedManifestCheck: {
    check: Extract<ManagedSlotManifestCheckResult, { status: "available" }>;
    checkedAtMs: number;
  } | null = null;

  constructor(private readonly opts: ManagedSlotAutoUpdateSchedulerOptions) {
    this.now = opts.clock?.now ?? Date.now;
    this.random = opts.clock?.random ?? Math.random;
    this.setTimer = opts.clock?.setTimer ?? ((fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      return handle;
    });
    this.clearTimer = opts.clock?.clearTimer ?? ((handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });
    this.initialDelayMs = opts.initialDelayMs ?? DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_AUTO_UPDATE_POLL_INTERVAL_MS;
    this.idleDwellMs = opts.idleDwellMs ?? DEFAULT_AUTO_UPDATE_IDLE_DWELL_MS;
    this.busyRetryMs = opts.busyRetryMs ?? DEFAULT_AUTO_UPDATE_BUSY_RETRY_MS;
    this.failureBackoffMs = opts.failureBackoffMs ?? DEFAULT_AUTO_UPDATE_FAILURE_BACKOFF_MS;
  }

  private emit(
    target: string,
    outcome: AnalyticsEventOutcome,
    extra: { errorCode?: string; durationMs?: number } = {},
  ): void {
    try {
      this.opts.onOpTelemetry?.({
        kind: "operation",
        name: AUTO_UPDATE_OP_NAME,
        surface: AUTO_UPDATE_SURFACE,
        target,
        outcome,
        ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
        ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
      });
    } catch {}
  }

  private scheduleNext(delayMs: number, jitter = true): void {
    if (this.stopped) return;
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    const effectiveMs = jitter ? applyJitter(delayMs, this.random) : Math.max(1, Math.round(delayMs));
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.runOnce();
    }, effectiveMs);
  }

  private nextBackoffMs(): number {
    const idx = Math.min(Math.max(0, this.consecutiveFailures - 1), this.failureBackoffMs.length - 1);
    return this.failureBackoffMs[idx] ?? DEFAULT_AUTO_UPDATE_POLL_INTERVAL_MS;
  }

  observeActivity(): void {
    this.lastActivityAtMs = this.now();
  }

  clearManifestCache(): void {
    this.cachedManifestCheck = null;
  }

  start(): AutoUpdateEligibility {
    if (this.started || this.stopped) {
      return evaluateAutoUpdateEligibility(this.opts);
    }
    const eligibility = evaluateAutoUpdateEligibility(this.opts);
    if (!eligibility.eligible) {
      if (this.opts.enabled) {
        this.emit(eligibility.reason, "ok");
        this.opts.logger?.info("managed-slot auto-update ineligible; staying disabled", {
          reason: eligibility.reason,
        });
      }
      return eligibility;
    }
    this.started = true;
    this.lastActivityAtMs = this.now();
    try {
      const reconciled = reconcileAutoUpdateStateOnBoot(
        this.opts.daemonDir,
        this.opts.runningVersion,
        this.now(),
      );
      if (reconciled.outcome === "applied") {
        this.emit("applied", "ok", { durationMs: reconciled.durationMs });
      } else if (reconciled.outcome === "rollback_detected") {
        this.emit("rollback", "error", { errorCode: "rollback_detected" });
        this.opts.logger?.warn("managed-slot auto-update rollback detected on boot", {
          attempts: reconciled.attempts,
          blocked: reconciled.blocked,
        });
      }
    } catch {
      this.emit("state_reconcile", "error", { errorCode: "state_write_failed" });
    }
    this.scheduleNext(this.initialDelayMs);
    return eligibility;
  }

  stop(): void {
    this.stopped = true;
    this.cachedManifestCheck = null;
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
  }

  async runOnce(): Promise<void> {
    if (this.stopped || this.inFlight) return;
    const eligibility = evaluateAutoUpdateEligibility(this.opts);
    if (!eligibility.eligible) {
      this.emit(eligibility.reason, "ok");
      return;
    }
    this.inFlight = true;
    const abort = new AbortController();
    this.activeAbort = abort;
    try {
      const preBusy = this.opts.getBusyReason();
      if (preBusy !== null) this.lastActivityAtMs = this.now();

      const checkStart = this.now();
      const cached = this.cachedManifestCheck;
      const cacheFresh = cached !== null && checkStart - cached.checkedAtMs < this.pollIntervalMs;
      let check: ManagedSlotManifestCheckResult;
      if (cacheFresh) {
        check = cached.check;
      } else {
        const checkManifest = this.opts.checkManifest ?? checkManagedSlotUpdateAvailable;
        try {
          check = await checkManifest({
            managedRoot: eligibility.managedRoot,
            runningVersion: this.opts.runningVersion,
            env: this.opts.env,
            platform: this.opts.platform,
            signal: abort.signal,
          });
        } catch (err) {
          this.cachedManifestCheck = null;
          if (this.stopped || abort.signal.aborted) return;
          this.consecutiveFailures += 1;
          const classified = classifyAutoUpdateError(err);
          this.emit("manifest_check", classified.outcome, {
            errorCode: classified.errorCode,
            durationMs: Math.max(0, this.now() - checkStart),
          });
          this.scheduleNext(this.nextBackoffMs());
          return;
        }
      }
      if (this.stopped) return;

      const state = readAutoUpdateState(this.opts.daemonDir);
      const persistCheckTime = (): void => {
        try {
          writeAutoUpdateState(this.opts.daemonDir, { ...state, lastCheckAtMs: this.now() });
        } catch {}
      };

      if (check.status === "not_newer") {
        this.consecutiveFailures = 0;
        this.stagedCandidate = null;
        this.cachedManifestCheck = null;
        persistCheckTime();
        this.emit("up_to_date", "ok", { durationMs: Math.max(0, this.now() - checkStart) });
        this.scheduleNext(this.pollIntervalMs);
        return;
      }

      if (isAutoUpdateVersionBlocked(state, check.nextVersion)) {
        this.consecutiveFailures = 0;
        this.cachedManifestCheck = null;
        persistCheckTime();
        this.emit("version_blocked", "ok");
        this.scheduleNext(this.pollIntervalMs);
        return;
      }

      if (!cacheFresh) {
        this.cachedManifestCheck = { check, checkedAtMs: this.now() };
      }

      const busyBeforeStage = this.opts.getBusyReason();
      if (busyBeforeStage !== null) {
        this.lastActivityAtMs = this.now();
        this.emit(busyBeforeStage, "ok");
        this.scheduleNext(this.busyRetryMs);
        return;
      }
      const dwellRemainingBeforeStage = this.idleDwellMs - Math.max(0, this.now() - this.lastActivityAtMs);
      if (dwellRemainingBeforeStage > 0) {
        this.emit("dwell_pending", "ok");
        this.scheduleNext(dwellRemainingBeforeStage, false);
        return;
      }

      let prepared: PreparedManagedSlotReady | null =
        this.stagedCandidate
        && this.stagedCandidate.nextVersion === check.nextVersion
        && fs.existsSync(this.stagedCandidate.nextEntryPath)
          ? this.stagedCandidate
          : null;

      if (!prepared) {
        const stageStart = this.now();
        const prepareSlot = this.opts.prepareSlot ?? (async (prepareOpts) => {
          const res = await prepareManagedSlotUpdate(prepareOpts);
          if (res.status === "ready" && res.nextVersion && res.nextEntryPath
            && res.minSecurityVersion && res.manifestTimestamp !== undefined && res.publishedAt) {
            return {
              status: "ready" as const,
              nextVersion: res.nextVersion,
              nextEntryPath: res.nextEntryPath,
              minSecurityVersion: res.minSecurityVersion,
              manifestTimestamp: res.manifestTimestamp,
              publishedAt: res.publishedAt,
              managedRoot: res.managedRoot,
            };
          }
          return { status: "not_newer" as const, managedRoot: res.managedRoot };
        });
        try {
          const res = await prepareSlot({
            managedRoot: eligibility.managedRoot,
            runningVersion: this.opts.runningVersion,
            env: this.opts.env,
            platform: this.opts.platform,
            signal: abort.signal,
          });
          if (this.stopped) return;
          if (res.status === "not_newer") {
            this.consecutiveFailures = 0;
            this.stagedCandidate = null;
            this.cachedManifestCheck = null;
            this.emit("up_to_date", "ok");
            this.scheduleNext(this.pollIntervalMs);
            return;
          }
          prepared = res;
          this.stagedCandidate = res;
          this.emit("staged", "ok", { durationMs: Math.max(0, this.now() - stageStart) });
        } catch (err) {
          this.cachedManifestCheck = null;
          if (this.stopped || abort.signal.aborted) return;
          this.consecutiveFailures += 1;
          const classified = classifyAutoUpdateError(err);
          this.emit("stage_slot", classified.outcome, {
            errorCode: classified.errorCode,
            durationMs: Math.max(0, this.now() - stageStart),
          });
          this.scheduleNext(this.nextBackoffMs());
          return;
        }
      }

      if (this.stopped) return;
      const busyBeforeApply = this.opts.getBusyReason();
      const dwellRemainingBeforeApply = this.idleDwellMs - Math.max(0, this.now() - this.lastActivityAtMs);
      if (busyBeforeApply !== null || dwellRemainingBeforeApply > 0) {
        if (busyBeforeApply !== null) this.lastActivityAtMs = this.now();
        this.emit("busy_before_apply", "ok");
        this.scheduleNext(
          busyBeforeApply !== null ? this.busyRetryMs : dwellRemainingBeforeApply,
          busyBeforeApply !== null,
        );
        return;
      }

      const nowMs = this.now();
      const priorState = readAutoUpdateState(this.opts.daemonDir);
      try {
        writeAutoUpdateState(this.opts.daemonDir, {
          ...priorState,
          pendingVersion: prepared.nextVersion,
          pendingStartedAtMs: nowMs,
          lastCheckAtMs: nowMs,
          lastAttemptAtMs: nowMs,
        });
      } catch {
        this.consecutiveFailures += 1;
        this.emit("apply_replace", "error", { errorCode: "state_write_failed" });
        this.scheduleNext(this.nextBackoffMs());
        return;
      }

      this.emit("apply_started", "ok");
      try {
        await Promise.resolve(this.opts.flushTelemetry?.());
      } catch {}

      try {
        const started = await Promise.resolve(this.opts.applyPreparedSlot(prepared, (result) => {
          this.cachedManifestCheck = null;
          if (this.stopped || result.ok) return;
          try {
            recordAutoUpdateAttemptFailure(this.opts.daemonDir, prepared.nextVersion, this.now());
          } catch {}
          this.consecutiveFailures += 1;
          this.emit("apply_replace", result.code === "helper_timeout" ? "timeout" : "error", {
            errorCode: result.code ?? "replace_failed",
          });
          this.scheduleNext(this.nextBackoffMs());
        }));
        if (!started) {
          try { writeAutoUpdateState(this.opts.daemonDir, priorState); } catch {}
          if (!this.stopped) {
            this.emit("busy_manual_update", "ok");
            this.scheduleNext(this.busyRetryMs);
          }
          return;
        }
        this.cachedManifestCheck = null;
        this.consecutiveFailures = 0;
      } catch {
        this.cachedManifestCheck = null;
        try {
          recordAutoUpdateAttemptFailure(this.opts.daemonDir, prepared.nextVersion, this.now());
        } catch {}
        this.consecutiveFailures += 1;
        this.emit("apply_replace", "error", { errorCode: "replace_failed" });
        this.scheduleNext(this.nextBackoffMs());
      }
    } finally {
      if (this.activeAbort === abort) this.activeAbort = null;
      this.inFlight = false;
    }
  }
}
