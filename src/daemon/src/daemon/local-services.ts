import type { DaemonInstallSource } from "../cli/daemon-install-source.js";
import type { ImConnectorManager } from "../im/im-connector-manager.js";
import type { LocalCommitResult } from "../memory/proxy.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { ExternalSendResponse } from "../server/contract.js";
import type {
  LocalWakeBoundaryCounters,
  LocalWakeIngressOutcome,
} from "../server/ws-control-channel.js";
import type { ChannelFollowMutation } from "./channel-follow-watchdog.js";
import type { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import type { MachineE2eeKeyPair } from "../clones/e2ee.js";
import type { PeerKeyPinStore } from "../clones/e2ee-trust.js";
import type { TunnelOutbox } from "../clones/tunnel-durability.js";
import type { LocalMachineService } from "./local-machine-service.js";
import type { LocalSelfUploadCache, CachedSelfUploadAttachment } from "./local-self-upload-cache.js";
import type { WorkThreadManager } from "../work-threads/index.js";

export interface LocalMemoryService {
  commit: (
    identity: { agentId: string; launchId: string },
    input: { log: string; reset: boolean },
  ) => LocalCommitResult;
  onResetError?: (agentId: string, error: unknown) => void;
}

export interface LocalChannelFollowService {
  applyMutation: (input: ChannelFollowMutation) => void;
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
} from "../server/ws-control-channel.js";

export interface DaemonLocalServices {
  machineId?: string;
  machineApiKey?: string;
  hostFingerprint?: string;
  ownerUserId?: string;
  installSource?: DaemonInstallSource;
  machine: LocalMachineService;
  pii: PiiProxy;
  im: LocalImService;
  imConnectorManager?: ImConnectorManager;
  follow: LocalChannelFollowService;
  memory: LocalMemoryService;
  clones?: LocalCloneRuntime;
  selfUploads: LocalSelfUploadCache;
  ackBeacons?: InboxAckBeaconStore;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  tunnelOutbox?: TunnelOutbox;
  wakeIngress: (frame: unknown) => Promise<LocalWakeIngressOutcome>;
  getWakeCounters?: () => LocalWakeBoundaryCounters;
  recordLocalWakeError?: () => void;
  getWorkThreads?: () => WorkThreadManager | null;
}
