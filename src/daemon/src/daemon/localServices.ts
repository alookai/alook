import type { LocalCommitResult } from "../memory/proxy.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { ExternalSendResponse } from "../server/contract.js";
import type {
  LocalWakeBoundaryCounters,
  LocalWakeIngressOutcome,
} from "../server/wsControlChannel.js";
import type { ChannelFollowMutation } from "./channelFollowWatchdog.js";
import type { LocalMachineService } from "./localMachineService.js";
import type { LocalSelfUploadCache, CachedSelfUploadAttachment } from "./localSelfUploadCache.js";

export interface LocalMemoryService {
  commit: (
    identity: { agentId: string; launchId: string },
    input: { log: string; reset: boolean },
  ) => LocalCommitResult;
  onResetError?: (agentId: string, error: unknown) => void;
}

export interface LocalChannelFollowService {
  applyMutation: (input: ChannelFollowMutation) => void;
  onMessageSent?: (input: {
    agentId: string;
    channel?: string;
    channelId?: string;
  }) => void;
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

export type {
  LocalWakeBoundaryCounters as LocalWakeCounters,
  LocalWakeIngressOutcome as LocalWakeIngressResult,
} from "../server/wsControlChannel.js";

export interface DaemonLocalServices {
  machineId?: string;
  machine: LocalMachineService;
  pii: PiiProxy;
  im: LocalImService;
  follow: LocalChannelFollowService;
  memory: LocalMemoryService;
  selfUploads: LocalSelfUploadCache;
  waitInFlightAcks?: (agentId: string) => Promise<void> | void;
  wakeIngress: (frame: unknown) => Promise<LocalWakeIngressOutcome>;
  getWakeCounters?: () => LocalWakeBoundaryCounters;
  recordLocalWakeError?: () => void;
}
