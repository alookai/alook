import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createDaemonRefreshHandler } from "./daemon-refresh-handler.js";
import { WebSocket } from "ws";
import { scrubAgentDriverDiagnosticText } from "@alook/agent-driver/host";
import type { DiagnosticCollectCommand, DiagnosticReportFailureCode } from "@alook/shared";
import { createDaemon } from "../daemon/create-daemon.js";
import type { AuthRejectedInfo } from "../server/ws-control-channel.js";
import {
  buildDiagnosticBundle,
  createDiagnosticHttpTransport,
  createDiagnosticReportCoordinator,
  mergeChronologicalSnapshotRows,
  projectDaemonLogRow,
  projectFsmTraceRow,
  projectStatusRow,
  readPinnedJsonFile,
  readSnapshotJsonLines,
  type DiagnosticEventRow,
  type SnapshotReadResult,
} from "../diagnostics/index.js";
import { getDriver, listRuntimeIds } from "../drivers/index.js";
import type { RuntimeInfo } from "../discovery.js";
import { createLogger, type Logger } from "../logger.js";
import { UnknownRuntimeError } from "../manager/agent-router.js";
import { createRotatingFileSink, type RotatingFileSink } from "../util/rotating-file-sink.js";
import {
  createDaemonSelfUpdateController,
  peekLastUpdateStatusMarker,
  removeLastUpdateStatusMarker,
  type DaemonUpdateStatusEvent,
} from "./daemon-self-update.js";
import {
  clearAutoUpdateCircuitBreaker,
  ManagedSlotAutoUpdateScheduler,
} from "../daemon/auto-update-scheduler.js";
import { OwnerTrustStore } from "../auth/owner-trust-store.js";
import { cleanupOwnStaleDaemonLogs, purgeDeletedMachineStorageDetailed } from "./daemon-storage-cleanup.js";
import {
  acquireLaunchLock,
  credentialFilePathByMachineId,
  daemonDirById,
  DEFAULT_BASE_DIR,
  readCredentialFile,
  removeOwnedFile,
} from "./daemon-state.js";
import { readDaemonVersion } from "../version.js";
import { resolveDaemonInstallSource, type DaemonInstallSource } from "./daemon-install-source.js";
import { createStartupReceiptWriter, type DaemonStartupBootTiming } from "./daemon-startup-receipt.js";
import { refreshPathSnapshotInBackground } from "./path-snapshot-cache.js";
import {
  classifyDaemonStartError,
  flushPendingCrashMarker,
  reportBootOrCrashFailure,
  resolveAnalyticsServerUrl,
  writePendingCrashMarker,
  type DaemonBootOrCrashCode,
} from "../telemetry/native-analytics.js";

const CAPABILITIES = ["send", "read", "mentions", "tasks", "reactions", "server", "channels", "knowledge", "attach", "friend", "profile"];
export const DAEMON_LOG_MAX_BYTES = 8 * 1024 * 1024;
const DAEMON_ERROR_MESSAGE_MAX_CHARS = 512;
const DIAGNOSTIC_MAX_LINE_BYTES = 128 * 1024;
const DIAGNOSTIC_MAX_STATUS_BYTES = 1024 * 1024;

export interface PreparedDaemon {
  machineId: string;
  ownerUserId?: string;
  machineKey: string;
  serverUrl: string;
  analyticsServerUrl?: string;
  wsUrl: string;
  baseDir: string;
  daemonDir: string;
  statusFilePath: string;
  agentCliPath: string | undefined;
  runtimeReport: RuntimeInfo[];
  healthyRuntimeIds: string[];
  hostname: string;
  platform: string;
  arch: string;
  osRelease: string;
  daemonVersion: string;
  installSource?: DaemonInstallSource;
  startupReceiptPath?: string;
  bootTiming?: DaemonStartupBootTiming;
  deviceFingerprint?: string;
  ownerToken: string;
  startedAt: string;
  nativeRebindSecret?: string;
  autoUpdate?: boolean;
}

export interface DaemonReadyReceipt {
  pid: number;
  machineId: string;
  logPath: string;
  startedAt: string;
}

export interface RunPreparedDaemonOptions {
  foreground: boolean;
  onAccepted?: () => void;
  onInitFailed?: () => Promise<void> | void;
  onReady?: (receipt: DaemonReadyReceipt) => void;
  releaseOwnership: () => void;
}

export function logDaemonStartup(log: Logger, prepared: PreparedDaemon): void {
  log.info("daemon startup", {
    machineId: prepared.machineId,
    version: prepared.daemonVersion,
    healthyRuntimeIds: prepared.runtimeReport
      .filter((runtime) => runtime.status === "healthy")
      .map((runtime) => runtime.id),
    unhealthyRuntimeIds: prepared.runtimeReport
      .filter((runtime) => runtime.status !== "healthy")
      .map((runtime) => runtime.id),
  });
}

function protocolOf(value: string): string {
  try {
    return new URL(value).protocol.replace(/:$/, "");
  } catch {
    return "unknown";
  }
}

export function logDaemonUp(log: Logger, proxyUrl: string, controlUrl: string): void {
  log.info("daemon up", {
    proxyProtocol: protocolOf(proxyUrl),
    controlProtocol: protocolOf(controlUrl),
  });
}

function scrubDaemonErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return scrubAgentDriverDiagnosticText(raw)
    .replace(/\b(?:cmk|cmt)_[A-Za-z0-9_-]+\b/g, "[redacted-token]")
    .slice(0, DAEMON_ERROR_MESSAGE_MAX_CHARS);
}

export function safeDaemonError(error: unknown): { errorClass: string; error: string; causes?: string[] } {
  const errorClass = error instanceof Error ? error.name : typeof error;
  const scrubbed = scrubDaemonErrorMessage(error);
  if (error instanceof AggregateError && Array.isArray(error.errors) && error.errors.length > 0) {
    const causes = error.errors.slice(0, 3).map((inner) => {
      const innerClass = inner instanceof Error ? inner.name : typeof inner;
      const innerMsg = scrubDaemonErrorMessage(inner).slice(0, 160);
      return `${innerClass}: ${innerMsg}`;
    });
    const suffix = ` [${causes.join("; ")}]`;
    return {
      errorClass,
      error: `${scrubbed}${suffix}`.slice(0, DAEMON_ERROR_MESSAGE_MAX_CHARS),
      causes,
    };
  }
  return { errorClass, error: scrubbed };
}

function diagnosticTimestamp(source: "daemon_log" | "fsm_trace", value: Record<string, unknown>): number | null {
  if (source === "fsm_trace") {
    return typeof value.nowMs === "number" && Number.isSafeInteger(value.nowMs) ? value.nowMs : null;
  }
  if (typeof value.time !== "string") return null;
  const parsed = Date.parse(value.time);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function diagnosticRows(args: {
  source: Pick<RotatingFileSink, "openSnapshot"> | null;
  sourceName: "daemon_log" | "fsm_trace";
  fromMs: number;
}): Promise<SnapshotReadResult> {
  if (!args.source) return { rows: [], warnings: ["source_unavailable"], droppedRows: 0 };
  return readSnapshotJsonLines({
    source: args.source,
    sourceName: args.sourceName,
    fromMs: args.fromMs,
    maxLineBytes: DIAGNOSTIC_MAX_LINE_BYTES,
    timestampOf: (value) => diagnosticTimestamp(args.sourceName, value),
  });
}

async function buildRunnerDiagnosticBundle(args: {
  command: DiagnosticCollectCommand;
  outputPath: string;
  machineId: string;
  daemonLogSource: Pick<RotatingFileSink, "openSnapshot">;
  fsmTraceSource: Pick<RotatingFileSink, "openSnapshot"> | null;
  statusFilePath: string | undefined;
  now: () => number;
}) {
  const [daemon, fsm, statusRead] = await Promise.all([
    diagnosticRows({ source: args.daemonLogSource, sourceName: "daemon_log", fromMs: args.command.fromMs }),
    diagnosticRows({ source: args.fsmTraceSource, sourceName: "fsm_trace", fromMs: args.command.fromMs }),
    args.statusFilePath
      ? readPinnedJsonFile({ path: args.statusFilePath, maxBytes: DIAGNOSTIC_MAX_STATUS_BYTES })
      : Promise.resolve({ value: null, warnings: ["source_unavailable"] as const }),
  ]);
  const warnings: string[] = [...daemon.warnings, ...fsm.warnings, ...statusRead.warnings];
  if (daemon.warnings.includes("source_unavailable")) warnings.push("daemon_log_missing");
  if (fsm.warnings.includes("source_unavailable")) warnings.push("fsm_trace_missing");
  const status = projectStatusRow(statusRead.value, args.command.agentId);
  if (!status) warnings.push("status_missing");

  const droppedRows = {
    daemon_log: daemon.droppedRows,
    fsm: fsm.droppedRows,
    status: statusRead.value !== null && !status ? 1 : 0,
  };
  const events: DiagnosticEventRow[] = [];
  for (const row of mergeChronologicalSnapshotRows([daemon.rows, fsm.rows])) {
    const projected = row.source === "daemon_log"
      ? projectDaemonLogRow(row.value, args.command.agentId)
      : projectFsmTraceRow(row.value, args.command.agentId);
    if (!projected || (projected.recordType !== "daemon_log" && projected.recordType !== "fsm")) {
      droppedRows[row.source === "daemon_log" ? "daemon_log" : "fsm"] += 1;
      continue;
    }
    events.push({
      ...projected,
      recordType: projected.recordType,
      timeMs: row.timeMs,
    });
  }

  return buildDiagnosticBundle({
    outputPath: args.outputPath,
    header: {
      recordType: "bundle_header",
      schemaVersion: 1,
      reportId: args.command.reportId,
      agentId: args.command.agentId,
      machineId: args.machineId,
      capturedAt: args.now(),
      fromMs: args.command.fromMs,
      deadlineAt: args.command.deadlineAt,
    },
    status,
    events,
    sourceWarnings: warnings,
    sourceDroppedRows: droppedRows,
  });
}

export function createDaemonProcessLogger(
  daemonDir: string,
  foreground: boolean,
): { logger: Logger; logPath: string; sink: RotatingFileSink } {
  fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(daemonDir, 0o700);
  const logPath = path.join(daemonDir, "daemon.log");
  let warnedOversize = false;
  const sink: RotatingFileSink = createRotatingFileSink(logPath, DAEMON_LOG_MAX_BYTES, {
    mode: 0o600,
    hardMaxBytes: true,
    onError: ({ operation }) => {
      if ((operation !== "oversize" && operation !== "oversize_generation") || warnedOversize) return;
      warnedOversize = true;
      sink.write(JSON.stringify({
        time: new Date().toISOString(),
        header: "@alook/daemon",
        level: "warn",
        message: operation === "oversize"
          ? "daemon log record dropped: oversize"
          : "oversize daemon log generation removed",
        fields: {},
      }));
    },
  });
  if (!sink.secure()) throw new Error("failed to secure daemon log generations");
  const quiet = () => {};
  const logger = createLogger({
    header: "@alook/daemon",
    out: foreground ? (line) => process.stdout.write(line + "\n") : quiet,
    err: foreground ? (line) => process.stderr.write(line + "\n") : quiet,
    record: (record) => sink.write(JSON.stringify(record)),
  });
  return { logger, logPath, sink };
}

export type AuthRejectedPostStopOutcome =
  | "purged_deleted" | "purged_deleted_partial_fail" | "kept_auth_401_credentials"
  | "skipped_rotated_or_mismatched" | "skipped_live_or_unknown" | "skipped_lock_busy"
  | "skipped_pinned_trust_preserved" | "noop";

function briefSyncPause(ms: number): void {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

export function handleAuthRejectedPostStop(args: {
  baseDir: string; machineId: string; machineKey: string; ownerUserId?: string;
  installSource: DaemonInstallSource; pid: number; info?: AuthRejectedInfo;
  maxLockAttempts?: number; lockRetryDelayMs?: number; log?: Pick<Logger, "warn">;
}): AuthRejectedPostStopOutcome {
  const reason = args.info?.reason;
  if (reason !== "machine_deleted" && reason !== "auth_401_verified") return "noop";
  const lockOwnerToken = crypto.randomBytes(24).toString("base64url");
  const maxAttempts = Math.max(1, Math.min(8, args.maxLockAttempts ?? 4));
  const retryDelayMs = Math.max(0, Math.min(100, args.lockRetryDelayMs ?? 25));
  let launchLockPath: string | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try { launchLockPath = acquireLaunchLock(args.baseDir, args.machineId, lockOwnerToken); break; }
    catch { if (attempt + 1 < maxAttempts && retryDelayMs > 0) briefSyncPause(retryDelayMs); }
  }
  if (!launchLockPath) {
    args.log?.warn("auth_rejected post-stop skipped because launch lock was busy", { machineId: args.machineId, reason, attempts: maxAttempts });
    return "skipped_lock_busy";
  }
  let shouldRmdirMachineDir = false;
  try {
    const onDisk = readCredentialFile(credentialFilePathByMachineId(args.baseDir, args.machineId));
    if (!onDisk || onDisk.machineId !== args.machineId || onDisk.credential !== args.machineKey
      || (onDisk.ownerUserId?.trim() || undefined) !== (args.ownerUserId?.trim() || undefined)) {
      return "skipped_rotated_or_mismatched";
    }
    if (reason === "machine_deleted") {
      // P0-5: Unsigned AUTH_REJECTED(machine_deleted) MUST NOT wipe pinned owner trust, journal, or bot workspaces.
      const trustStore = new OwnerTrustStore({
        daemonDir: daemonDirById(args.baseDir, args.machineId),
        machineId: args.machineId,
      });
      if (trustStore.isPinned()) {
        args.log?.warn("auth_rejected(machine_deleted) preserved pinned owner trust & workspaces on disk", {
          machineId: args.machineId,
        });
        return "skipped_pinned_trust_preserved";
      }
      const purgeResult = purgeDeletedMachineStorageDetailed({
        baseDir: args.baseDir, machineId: args.machineId, deletedBotIds: args.info?.deletedBotIds,
        preserveLaunchLock: true, log: args.log,
      });
      if (purgeResult.status === "skipped_live_or_unknown") {
        args.log?.warn("deleted machine purge skipped due to live or unknown process", { machineId: args.machineId });
        return "skipped_live_or_unknown";
      }
      shouldRmdirMachineDir = true;
      return purgeResult.status === "partial_fail" ? "purged_deleted_partial_fail" : "purged_deleted";
    }
    args.log?.warn("auth_401_verified post-stop kept credentials intact (rotation-safe)", {
      machineId: args.machineId, installSource: args.installSource, pid: args.pid,
    });
    return "kept_auth_401_credentials";
  } finally {
    removeOwnedFile(launchLockPath, process.pid, lockOwnerToken);
    if (shouldRmdirMachineDir) {
      try { fs.rmdirSync(daemonDirById(args.baseDir, args.machineId)); } catch {}
    }
  }
}

export async function reportDaemonBootFailure(
  opts: { baseDir?: string; serverUrl?: string; analyticsServerUrl?: string; wsUrl?: string; machineKey: string },
  error: unknown,
): Promise<boolean> {
  const targetUrl = opts.analyticsServerUrl !== undefined
    ? opts.analyticsServerUrl.trim()
    : resolveAnalyticsServerUrl({ serverUrl: opts.serverUrl, wsUrl: opts.wsUrl });
  if (!targetUrl || (!opts.machineKey.startsWith("cmt_") && !opts.machineKey.startsWith("cmk_"))) return false;
  const baseDir = opts.baseDir || process.env.ALOOK_DATA_DIR || DEFAULT_BASE_DIR;
  const { stage, errorCode } = classifyDaemonStartError(error);
  return reportBootOrCrashFailure({
    baseDir,
    serverUrl: targetUrl,
    appVersion: readDaemonVersion(),
    name: "daemon.boot",
    stage,
    errorCode,
    timeoutMs: 1_000,
  });
}

export async function runPreparedDaemon(
  prepared: PreparedDaemon,
  opts: RunPreparedDaemonOptions,
): Promise<never> {
  const analyticsServerUrl = prepared.analyticsServerUrl ?? prepared.serverUrl;
  const installSource = resolveDaemonInstallSource({ explicit: prepared.installSource });
  const startupReceipt = createStartupReceiptWriter({
    receiptPath: prepared.startupReceiptPath,
    machineId: prepared.machineId,
    ownerUserId: prepared.ownerUserId,
    pid: process.pid,
    startedAt: prepared.startedAt,
    installSource,
    daemonVersion: prepared.daemonVersion,
    ...(prepared.bootTiming ? { bootTiming: prepared.bootTiming } : {}),
  });

  let processLogger: ReturnType<typeof createDaemonProcessLogger>;
  try {
    processLogger = createDaemonProcessLogger(prepared.daemonDir, opts.foreground);
  } catch (error) {
    const safeErr = safeDaemonError(error);
    startupReceipt.writePhase("failed", { error: { errorClass: safeErr.errorClass, error: safeErr.error } });
    opts.releaseOwnership();
    throw error;
  }
  const { logger: log, logPath, sink: daemonLogSource } = processLogger;
  let shuttingDown = false;
  const shutdownAbort = new AbortController();
  let daemon: Awaited<ReturnType<typeof createDaemon>> | null = null;
  const diagnosticLifecycle: {
    coordinator: ReturnType<typeof createDiagnosticReportCoordinator> | null;
  } = { coordinator: null };
  const diagnosticTransport = createDiagnosticHttpTransport({
    serverUrl: prepared.serverUrl,
    machineKey: prepared.machineKey,
  });
  const keepAlive = setInterval(() => {}, 24 * 60 * 60 * 1000);

  const reportDiagnosticFailure = async (failure: {
    reportId: string;
    failureCode: DiagnosticReportFailureCode;
  }): Promise<void> => {
    await diagnosticTransport.fail(failure.reportId, failure.failureCode);
  };

  const handleDiagnosticCommand = async (command: DiagnosticCollectCommand): Promise<void> => {
    try {
      if (!diagnosticLifecycle.coordinator) {
        await reportDiagnosticFailure({
          reportId: command.reportId,
          failureCode: "diagnostics_unavailable",
        });
        return;
      }
      await diagnosticLifecycle.coordinator.collect(command);
    } catch (error) {
      const failureCode: DiagnosticReportFailureCode =
        error !== null
          && typeof error === "object"
          && "code" in error
          && error.code === "bundle_too_large"
          ? "bundle_too_large"
          : "collection_failed";
      await reportDiagnosticFailure({ reportId: command.reportId, failureCode });
    }
  };

  const testShutdownDelay = async (): Promise<void> => {
    if (process.env.NODE_ENV !== "test") return;
    const delayMs = Number(process.env.ALOOK_DAEMON_TEST_SHUTDOWN_DELAY_MS);
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const marker = process.env.ALOOK_DAEMON_TEST_SHUTDOWN_MARKER;
    if (marker) fs.writeFileSync(marker, String(process.pid), { mode: 0o600 });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  };

  let autoUpdateScheduler: ManagedSlotAutoUpdateScheduler | null = null;
  let unsubscribeActivity: (() => void) | null = null;
  const stopDaemon = async (): Promise<void> => {
    autoUpdateScheduler?.stop();
    unsubscribeActivity?.();
    unsubscribeActivity = null;
    if (process.env.NODE_ENV === "test" && process.env.ALOOK_DAEMON_TEST_STOP_REJECT === "1") {
      throw new Error("test teardown failed cmk_B0_FATAL_SECRET");
    }
    try {
      await diagnosticLifecycle.coordinator?.shutdown();
    } finally {
      await daemon?.stop();
    }
  };

  type DaemonShutdownKind = "stop" | "replace" | "crash" | "self_sleep" | "auth_rejected";

  const shutdown = async (
    exitCode: number,
    options: { kind: DaemonShutdownKind; authRejected?: AuthRejectedInfo; crashCode?: DaemonBootOrCrashCode },
  ): Promise<never> => {
    if (shuttingDown) return await new Promise<never>(() => {});
    shuttingDown = true;
    shutdownAbort.abort();
    clearInterval(keepAlive);
    log.info("shutting down…", { kind: options.kind });
    let actualExitCode = exitCode;
    try {
      await testShutdownDelay();
      await stopDaemon();
    } catch (error) {
      actualExitCode ||= 1;
      log.error("daemon teardown failed", safeDaemonError(error));
    } finally {
      try {
        opts.releaseOwnership();
      } catch (error) {
        actualExitCode ||= 1;
        log.error("daemon ownership release failed", safeDaemonError(error));
      } finally {
        if (options.kind === "auth_rejected" && options.authRejected) {
          if (options.authRejected.reason === "machine_deleted") {
            daemonLogSource.close();
          }
          try {
            const outcome = handleAuthRejectedPostStop({
              baseDir: prepared.baseDir, machineId: prepared.machineId, machineKey: prepared.machineKey,
              ownerUserId: prepared.ownerUserId, installSource, pid: process.pid, info: options.authRejected, log,
            });
            if (outcome === "skipped_lock_busy" || outcome === "purged_deleted_partial_fail" || outcome === "skipped_live_or_unknown") {
              log.warn("auth_rejected post-stop completed with degraded outcome", { machineId: prepared.machineId, outcome });
            }
          } catch (error) {
            log.warn("auth_rejected post-stop handler failed", safeDaemonError(error));
          }
        }
        if (options.kind === "crash" && options.crashCode) {
          await reportBootOrCrashFailure({
            baseDir: prepared.baseDir,
            serverUrl: analyticsServerUrl,
            appVersion: prepared.daemonVersion,
            name: "daemon.crash",
            stage: "runtime",
            errorCode: options.crashCode,
            timeoutMs: 1_500,
          });
        }
        daemonLogSource.close();
        process.exit(actualExitCode);
      }
    }
  };

  process.once("uncaughtException", (error) => {
    log.error("uncaught exception", safeDaemonError(error));
    if (!shuttingDown && analyticsServerUrl) {
      writePendingCrashMarker(prepared.baseDir, {
        name: "daemon.crash", stage: "runtime", errorCode: "uncaught_exception",
      });
    }
    void shutdown(1, { kind: "crash", crashCode: "uncaught_exception" });
  });
  process.once("unhandledRejection", (reason) => {
    log.error("unhandled rejection", safeDaemonError(reason));
    if (!shuttingDown && analyticsServerUrl) {
      writePendingCrashMarker(prepared.baseDir, {
        name: "daemon.crash", stage: "runtime", errorCode: "unhandled_rejection",
      });
    }
    void shutdown(1, { kind: "crash", crashCode: "unhandled_rejection" });
  });
  process.once("SIGINT", () => { void shutdown(0, { kind: "stop" }); });
  process.once("SIGTERM", () => { void shutdown(0, { kind: "stop" }); });
  startupReceipt.writePhase("accepted", { logPath });
  opts.onAccepted?.();

  const reportUpdateStatus = (status: DaemonUpdateStatusEvent): boolean =>
    Boolean(daemon?.reportMachineUpdateStatus({ type: "machine_update_status", ...status }));
  const selfUpdateController = createDaemonSelfUpdateController({
    machineId: prepared.machineId,
    baseDir: prepared.baseDir,
    pid: process.pid,
    startedAt: prepared.startedAt,
    ownerToken: prepared.ownerToken,
    installSource,
    daemonVersion: prepared.daemonVersion,
    ...(prepared.nativeRebindSecret ? { nativeRebindSecret: prepared.nativeRebindSecret } : {}),
  }, {
    logger: log,
    stopSignal: shutdownAbort.signal,
    onStatus: (status) => { reportUpdateStatus(status); },
  });

  try {
    logDaemonStartup(log, prepared);
    const handleSelfUpdate = (): void => {
      try { clearAutoUpdateCircuitBreaker(prepared.daemonDir); } catch {}
      autoUpdateScheduler?.clearManifestCache();
      selfUpdateController.triggerManual();
    };
    daemon = await createDaemon({
      machineId: prepared.machineId,
      ...(prepared.ownerUserId ? { ownerUserId: prepared.ownerUserId } : {}),
      ...(prepared.nativeRebindSecret ? { nativeRebindSecret: prepared.nativeRebindSecret } : {}),
      installSource,
      daemonDir: prepared.daemonDir,
      daemonDataDir: prepared.baseDir,
      accountsDir: path.join(process.env.ALOOK_HOME || path.join(os.homedir(), ".alook"), "accounts"),
      machineKey: prepared.machineKey,
      serverUrl: prepared.serverUrl,
      analyticsServerUrl,
      serverWsUrl: prepared.wsUrl,
      webSocketFactory: (url, headers) => new WebSocket(url, { headers, handshakeTimeout: 30_000 }),
      runtimeReport: prepared.runtimeReport,
      driverFor: (_agentId, runtimeConfig) => {
        const requested = runtimeConfig?.runtime;
        const known: string[] = listRuntimeIds();
        if (!requested || !known.includes(requested)) {
          throw new UnknownRuntimeError(requested, prepared.healthyRuntimeIds);
        }
        return getDriver(requested as Parameters<typeof getDriver>[0]);
      },
      capabilities: CAPABILITIES,
      agentCliPath: prepared.agentCliPath,
      workingDirectoryBase: prepared.baseDir,
      fsmTraceDir: prepared.daemonDir,
      statusFilePath: prepared.statusFilePath,
      hostname: prepared.hostname,
      platform: prepared.platform,
      arch: prepared.arch,
      osRelease: prepared.osRelease,
      daemonVersion: prepared.daemonVersion,
      deviceFingerprint: prepared.deviceFingerprint,
      useProxyUpstreamPool: true,
      warmExplicitModels: true,
      logger: log,
      handleSelfUpdate,

      handleRefresh: createDaemonRefreshHandler({
        machineId: prepared.machineId, baseDir: prepared.baseDir, pid: process.pid,
        startedAt: prepared.startedAt, ownerToken: prepared.ownerToken,
        installSource: prepared.installSource,
        ...(prepared.nativeRebindSecret ? { nativeRebindSecret: prepared.nativeRebindSecret } : {}),
      }),
      onStopRequested: () => {
        void shutdown(0, { kind: "stop" });
      },
      handleDiagnosticCommand,
      reportDiagnosticFailure,
      onDiagnosticSources: ({ fsmTraceSource, statusFilePath }) => {
        if (diagnosticLifecycle.coordinator) return;
        diagnosticLifecycle.coordinator = createDiagnosticReportCoordinator({
          machineDir: prepared.daemonDir,
          buildBundle: ({ command, outputPath }) => buildRunnerDiagnosticBundle({
            command,
            outputPath,
            machineId: prepared.machineId,
            daemonLogSource,
            fsmTraceSource,
            statusFilePath,
            now: Date.now,
          }),
          transport: diagnosticTransport,
          now: Date.now,
          sleep: (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
          scheduleRetry: (delayMs, task) => {
            const timer = setTimeout(() => {
              void task().catch((error) => {
                log.warn("diagnostic retry failed", safeDaemonError(error));
              });
            }, delayMs);
            timer.unref?.();
            return () => clearTimeout(timer);
          },
          retry: { maxAttemptsPerRound: 3, baseDelayMs: 250, maxDelayMs: 30_000 },
          logger: {
            warn: (message, fields) => log.warn(message, fields),
          },
        });
      },
      onAuthRejected: (info) => {
        if (info?.reason === "machine_deleted") {
          log.info("machine deleted by server — verifying local credentials before cleanup");
          void shutdown(1, { kind: "auth_rejected", authRejected: info });
          return;
        }
        if (info?.reason === "auth_401_verified") {
          log.warn("persistent auth 401 verified — keeping credentials intact (rotation-safe)");
          void shutdown(1, { kind: "auth_rejected", authRejected: info });
          return;
        }
        log.error("machine key rejected by server — is it correct / has it expired?");
        void shutdown(1, { kind: "auth_rejected" });
      },
      onSelfSleep: () => {
        log.info("daemon self-sleep threshold reached");
        void shutdown(0, { kind: "self_sleep" });
      },
    });
  } catch (error) {
    clearInterval(keepAlive);
    await diagnosticLifecycle.coordinator?.shutdown().catch(() => {});
    const safeErr = safeDaemonError(error);
    startupReceipt.writePhase("failed", { error: { errorClass: safeErr.errorClass, error: safeErr.error } });
    await reportBootOrCrashFailure({
      baseDir: prepared.baseDir,
      serverUrl: analyticsServerUrl,
      appVersion: prepared.daemonVersion,
      name: "daemon.boot",
      stage: "runner",
      errorCode: "init_failed",
    });
    log.error("daemon runner initialization failed", safeErr);
    opts.releaseOwnership();
    await opts.onInitFailed?.();
    throw error;
  }

  startupReceipt.writePhase("runner_ready", { logPath });
  if (daemon.localBridge) {
    startupReceipt.writePhase("bridge_up", { logPath, bridge: daemon.localBridge });
  }

  if (diagnosticLifecycle.coordinator) {
    void diagnosticLifecycle.coordinator.recover().catch((error: unknown) => {
      log.warn("diagnostic recovery failed", safeDaemonError(error));
    });
  }

  logDaemonUp(log, daemon.proxyUrl, prepared.wsUrl);
  const scheduler = new ManagedSlotAutoUpdateScheduler({
    enabled: prepared.autoUpdate === true,
    daemonDir: prepared.daemonDir,
    runningVersion: prepared.daemonVersion,
    installSource,
    platform: process.platform,
    foreground: opts.foreground,
    ...(prepared.nativeRebindSecret ? { nativeRebindSecret: prepared.nativeRebindSecret } : {}),
    ...(prepared.startupReceiptPath ? { startupReceiptPath: prepared.startupReceiptPath } : {}),
    env: process.env,
    getBusyReason: () => {
      if (selfUpdateController.isInFlight()) return "busy_manual_update";
      return daemon?.getAutoUpdateBusyReason() ?? null;
    },
    applyPreparedSlot: (ready, onFinished) =>
      selfUpdateController.applyPreparedManagedSlot(ready, onFinished),
    onOpTelemetry: (event) => daemon?.recordOpTelemetry(event),
    flushTelemetry: () => daemon?.flushOpTelemetry(),
    logger: log.child("auto-update"),
  });
  autoUpdateScheduler = scheduler;
  unsubscribeActivity = daemon.onOperationalActivity?.(() => scheduler.observeActivity()) ?? null;
  scheduler.start();
  setImmediate(() => {
    try { cleanupOwnStaleDaemonLogs({ baseDir: prepared.baseDir, machineId: prepared.machineId }); } catch {}
    void flushPendingCrashMarker({
      baseDir: prepared.baseDir,
      serverUrl: analyticsServerUrl,
      appVersion: prepared.daemonVersion,
    });
    if (process.env.NODE_ENV !== "test") {
      void refreshPathSnapshotInBackground({
        baseDir: prepared.baseDir,
        targetEnv: process.env,
        platform: process.platform,
      });
    }
  });
  let reportedLastUpdateStatus = false;
  let wroteCloudOnlineReceipt = false;
  daemon.onOpen(() => {
    log.info("control plane OPEN");
    if (!wroteCloudOnlineReceipt) {
      wroteCloudOnlineReceipt = true;
      startupReceipt.writePhase("cloud_online", { logPath });
    }
    if (reportedLastUpdateStatus) return;
    const lastStatus = peekLastUpdateStatusMarker(prepared.baseDir, prepared.machineId, {
      currentVersion: prepared.daemonVersion,
    });
    if (!lastStatus) return;
    if (reportUpdateStatus(lastStatus)) {
      reportedLastUpdateStatus = true;
      removeLastUpdateStatusMarker(prepared.baseDir, prepared.machineId);
    }
  });
  opts.onReady?.({
    pid: process.pid,
    machineId: prepared.machineId,
    logPath,
    startedAt: prepared.startedAt,
  });
  if (process.env.NODE_ENV === "test" && process.env.ALOOK_DAEMON_TEST_FATAL_AFTER_READY === "1") {
    setTimeout(() => {
      void Promise.reject(new Error("test fatal cmk_B0_FATAL_SECRET"));
    }, 250);
  }
  return await new Promise<never>(() => {});
}
