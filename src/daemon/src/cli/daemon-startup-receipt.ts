import { BUILTIN_BACKEND_IDS } from "@alook/agent-driver";
import { ALOOK_TOKEN_REDACTION_RE } from "../util/security.js";
import type { DaemonInstallSource } from "./daemon-install-source.js";
import { writePrivateJsonAtomic } from "./private-json-file.js";

export const STARTUP_RECEIPT_SCHEMA_VERSION = 1 as const;

export type DaemonStartupReceiptPhase =
  | "accepted"
  | "runner_ready"
  | "bridge_up"
  | "cloud_online"
  | "failed";

export type DaemonStartupBootPathSource = "cache" | "reg" | "powershell" | "skipped";

export interface DaemonStartupBootTiming {
  pathRefreshMs: number;
  pathSource: DaemonStartupBootPathSource;
  discoveryTotalMs: number;
  healthyCount: number;
  slowestProbeId: string;
  slowestProbeMs: number;
}

export interface DaemonStartupReceiptBridgeInfo {
  endpoint: string;
  protocolVersion: number;
  ownerUserId: string | null;
  installSource: DaemonInstallSource;
}

export interface DaemonStartupReceiptError {
  errorClass: string;
  error: string;
}

export interface DaemonStartupReceipt {
  schemaVersion: typeof STARTUP_RECEIPT_SCHEMA_VERSION;
  phase: DaemonStartupReceiptPhase;
  machineId: string;
  ownerUserId?: string;
  pid: number;
  startedAt: string;
  updatedAt: string;
  installSource: DaemonInstallSource;
  daemonVersion: string;
  logPath?: string;
  bridge?: DaemonStartupReceiptBridgeInfo;
  error?: DaemonStartupReceiptError;
  bootTiming?: DaemonStartupBootTiming;
}

const MAX_ERROR_CHARS = 512;
const MAX_TIMING_MS = 86_400_000;
const MAX_HEALTHY_COUNT = 128;
const ALLOWED_PATH_SOURCES = new Set<string>(["cache", "reg", "powershell", "skipped"]);
const ALLOWED_PROBE_IDS = new Set<string>(["none", ...BUILTIN_BACKEND_IDS]);

function clampTimingInt(value: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(max, Math.round(value));
}

export function sanitizeReceiptBootTiming(bootTiming: DaemonStartupBootTiming): DaemonStartupBootTiming {
  const pathSource: DaemonStartupBootPathSource = ALLOWED_PATH_SOURCES.has(bootTiming.pathSource)
    ? bootTiming.pathSource
    : "skipped";
  const slowestProbeId = typeof bootTiming.slowestProbeId === "string" && ALLOWED_PROBE_IDS.has(bootTiming.slowestProbeId)
    ? bootTiming.slowestProbeId
    : "none";
  return {
    pathRefreshMs: clampTimingInt(bootTiming.pathRefreshMs, MAX_TIMING_MS),
    pathSource,
    discoveryTotalMs: clampTimingInt(bootTiming.discoveryTotalMs, MAX_TIMING_MS),
    healthyCount: clampTimingInt(bootTiming.healthyCount, MAX_HEALTHY_COUNT),
    slowestProbeId,
    slowestProbeMs: clampTimingInt(bootTiming.slowestProbeMs, MAX_TIMING_MS),
  };
}

function sanitizeReceiptError(error: DaemonStartupReceiptError): DaemonStartupReceiptError {
  return {
    errorClass: error.errorClass.slice(0, 64),
    error: error.error.replace(ALOOK_TOKEN_REDACTION_RE, "[redacted-token]").slice(0, MAX_ERROR_CHARS),
  };
}

export function writeDaemonStartupReceipt(receiptPath: string, receipt: DaemonStartupReceipt): void {
  const trimmedPath = receiptPath.trim();
  if (!trimmedPath) {
    throw new Error("startup receipt path must be non-empty");
  }
  const sanitized: DaemonStartupReceipt = {
    schemaVersion: STARTUP_RECEIPT_SCHEMA_VERSION,
    phase: receipt.phase,
    machineId: receipt.machineId,
    ...(receipt.ownerUserId ? { ownerUserId: receipt.ownerUserId } : {}),
    pid: receipt.pid,
    startedAt: receipt.startedAt,
    updatedAt: receipt.updatedAt,
    installSource: receipt.installSource,
    daemonVersion: receipt.daemonVersion,
    ...(receipt.logPath ? { logPath: receipt.logPath } : {}),
    ...(receipt.bridge ? { bridge: receipt.bridge } : {}),
    ...(receipt.error ? { error: sanitizeReceiptError(receipt.error) } : {}),
    ...(receipt.bootTiming ? { bootTiming: sanitizeReceiptBootTiming(receipt.bootTiming) } : {}),
  };
  writePrivateJsonAtomic(trimmedPath, sanitized);
}

export interface StartupReceiptWriterOptions {
  receiptPath?: string;
  machineId: string;
  ownerUserId?: string;
  pid: number;
  startedAt: string;
  installSource: DaemonInstallSource;
  daemonVersion: string;
  bootTiming?: DaemonStartupBootTiming;
  now?: () => string;
  onWriteError?: (error: unknown) => void;
}

export interface StartupReceiptWriter {
  writePhase(
    phase: DaemonStartupReceiptPhase,
    extra?: {
      logPath?: string;
      bridge?: DaemonStartupReceiptBridgeInfo;
      error?: DaemonStartupReceiptError;
    },
  ): void;
}

export function createStartupReceiptWriter(options: StartupReceiptWriterOptions): StartupReceiptWriter {
  const receiptPath = options.receiptPath?.trim();
  const now = options.now ?? (() => new Date().toISOString());
  const sanitizedBootTiming = options.bootTiming ? sanitizeReceiptBootTiming(options.bootTiming) : undefined;
  let latestLogPath: string | undefined;
  let latestBridge: DaemonStartupReceiptBridgeInfo | undefined;

  return {
    writePhase(phase, extra) {
      if (!receiptPath) return;
      if (extra?.logPath) latestLogPath = extra.logPath;
      if (extra?.bridge) latestBridge = extra.bridge;
      try {
        writeDaemonStartupReceipt(receiptPath, {
          schemaVersion: STARTUP_RECEIPT_SCHEMA_VERSION,
          phase,
          machineId: options.machineId,
          ...(options.ownerUserId ? { ownerUserId: options.ownerUserId } : {}),
          pid: options.pid,
          startedAt: options.startedAt,
          updatedAt: now(),
          installSource: options.installSource,
          daemonVersion: options.daemonVersion,
          ...(latestLogPath ? { logPath: latestLogPath } : {}),
          ...(latestBridge ? { bridge: latestBridge } : {}),
          ...(extra?.error ? { error: extra.error } : {}),
          ...(sanitizedBootTiming ? { bootTiming: sanitizedBootTiming } : {}),
        });
      } catch (error) {
        options.onWriteError?.(error);
      }
    },
  };
}
