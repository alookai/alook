import type { LocalCommitResult } from "../memory/proxy.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { ExternalSendResponse } from "../server/contract.js";
import type { LocalMachineService } from "./localMachineService.js";
import type { LocalSelfUploadCache, CachedSelfUploadAttachment } from "./localSelfUploadCache.js";

export interface LocalMemoryService {
  commit: (
    identity: { agentId: string; launchId: string },
    input: { log: string; reset: boolean },
  ) => LocalCommitResult;
  onResetError?: (agentId: string, error: unknown) => void;
}

export interface LocalReminderService {
  arm: (input: {
    agentId: string;
    channel: string;
    sentSeq: number;
    remindAfterMs: number;
  }) =>
    | { armed: true; dueAt: number }
    | { armed: false; reason: string }
    | Promise<{ armed: true; dueAt: number } | { armed: false; reason: string }>;
  hasActive?: (agentId: string) => boolean;
}

export interface LocalImService {
  sendExternalReply: (input: {
    agentId: string;
    externalRef: string;
    text: string;
    attachments?: CachedSelfUploadAttachment[];
  }) => Promise<
    | { ok: true; response: ExternalSendResponse }
    | { ok: false; status: number; error: string }
  >;
}

export interface LocalWakeCounters {
  localWin: number;
  wsWin: number;
  localErr: number;
}

export type LocalWakeIngressResult = "accepted" | "suppressed" | "rejected";

export interface DaemonLocalServices {
  machineId?: string;
  machine: LocalMachineService;
  pii: PiiProxy;
  im: LocalImService;
  reminders: LocalReminderService;
  memory: LocalMemoryService;
  selfUploads: LocalSelfUploadCache;
  waitInFlightAcks?: (agentId: string) => Promise<void> | void;
  wakeIngress: (frame: unknown) => Promise<LocalWakeIngressResult>;
  getWakeCounters?: () => LocalWakeCounters;
  recordLocalWakeError?: () => void;
}
