import type { DaemonInstallSource } from "../cli/daemon-install-source.js";
import type { ImConnectorManager } from "../im/im-connector-manager.js";
import type { LocalCommitResult } from "../memory/proxy.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { ExternalSendResponse, DaemonImTriggerConfig } from "../server/contract.js";
import type {
  LocalWakeBoundaryCounters,
  LocalWakeIngressOutcome,
} from "../server/ws-control-channel.js";
import type { ChannelFollowMutation } from "./channel-follow-watchdog.js";
import type { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import type { MachineE2eeKeyPair } from "../clones/e2ee.js";
import type { PeerKeyPinStore } from "../clones/e2ee-trust.js";
import type { LocalMachineService } from "./local-machine-service.js";
import type { LocalSelfUploadCache, CachedSelfUploadAttachment } from "./local-self-upload-cache.js";
import type { LocalTriggerManager } from "../triggers/manager.js";
import type { BotWriteFence } from "./daemon-bot-sync.js";
import type { RuntimeReprobeResult } from "./runtime-self-heal.js";
import type { OwnerBotProfilePin } from "../auth/owner-trust-store.js";
import type { BotPairCodeResult } from "../auth/owner-bot-cert-renew.js";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import type { TransferProtectedDirs } from "../credentials/remote-transfer.js";

interface LocalMemoryService {
  commit: (
    identity: { agentId: string; launchId: string },
    input: { log: string; reset: boolean },
  ) => LocalCommitResult;
  onResetError?: (agentId: string, error: unknown) => void;
}

export interface LocalChannelFollowService {
  applyMutation: (input: ChannelFollowMutation) => void;
}

interface LocalImService {
  sendExternalReply: (
    input: {
      agentId: string;
      externalRef: string;
      text: string;
      attachments?: CachedSelfUploadAttachment[];
    },
    opts?: { isWriteAlive?: () => boolean },
  ) => Promise<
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
  localTriggers?: LocalTriggerManager;
  botWriteFence?: BotWriteFence;
  selfUploads: LocalSelfUploadCache;
  ackBeacons?: InboxAckBeaconStore;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  ownerIngress?: DaemonGateway;
  protectedTransferDirs?: TransferProtectedDirs;
  onOwnerTrustChanged?: (change?: { readyChanged?: boolean; trustRootChanged?: boolean }) => void;
  getOwnerTrustSeeds?: () => {
    seedBotIds: string[];
    seedBotProfiles?: Record<string, OwnerBotProfilePin>;
    seedImTriggers: DaemonImTriggerConfig[];
  };
  completeRemoteBotPair?: (code: string) => Promise<BotPairCodeResult>;
  wakeIngress: (frame: unknown) => Promise<LocalWakeIngressOutcome>;
  reprobeRuntimes?: () => Promise<RuntimeReprobeResult>;
  getWakeCounters?: () => LocalWakeBoundaryCounters;
  recordLocalWakeError?: () => void;
}
