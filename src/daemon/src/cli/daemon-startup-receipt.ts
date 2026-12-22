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
}

const MAX_ERROR_CHARS = 512;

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
        });
      } catch (error) {
        options.onWriteError?.(error);
      }
    },
  };
}
