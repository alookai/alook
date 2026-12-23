import type { ChannelFollowMutation } from "../daemon/channel-follow-watchdog.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import type { ImConnectorManager } from "../im/im-connector-manager.js";
import type { LocalCommitResult } from "../memory/proxy.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { ExternalSendResponse, Message, RemoteLocalClonesMainBotIdentity } from "../server/contract.js";
import type { OutboxDeliveryResult, TunnelOutboxEntry } from "../clones/tunnel-durability.js";
import type { Capability, InternalRegistration } from "./credential-broker.js";
import type { InboxAckBeaconStore } from "./inbox-ack-beacon-store.js";
import type { InboxPullObservationFailure } from "./proxy-inbox-observer.js";
import type { ComputerDriverFactory } from "./proxy-local-computer.js";
import type { EmailRateLimitOptions, SendOwnerApprovalCardFn } from "./proxy-local-mail.js";
import type {
  LocalExternalSendAttachment,
  UpstreamFetchInit,
  UpstreamFetchResponse,
} from "./proxy-attachment-transport.js";
import type { PullSendAlignmentGuardOptions } from "./pull-send-alignment-guard.js";
import { resolveProxyCapability } from "./route-policy.js";

export type CapabilityResolver = (method: string, pathname: string) => Capability | undefined;

export const DEFAULT_CAPABILITY_RESOLVER: CapabilityResolver = resolveProxyCapability;

export interface CredentialProxyOptions {
  /** Shared daemon domain services (preferred over individual legacy callbacks). */
  localServices?: Partial<DaemonLocalServices>;
  onMemoryCommit?: (identity: { agentId: string; launchId: string }, input: { log: string; reset: boolean }) => LocalCommitResult;
  onMemoryCommitResetError?: (agentId: string, error: unknown) => void;
  pii?: PiiProxy;
  host?: string;
  port?: number;
  capabilityResolver?: CapabilityResolver;
  onInboxPullStart?: (agentId: string) => unknown;
  onInboxPullResponse?: (
    agentId: string,
    messages: Message[],
    observationToken?: unknown,
  ) => void;
  onInboxPullSettled?: (
    agentId: string,
    observationToken: unknown,
    meta: { hasMore: boolean; emptyPull: boolean; drained: boolean },
  ) => void;
  onInboxPullObservationError?: (failure: InboxPullObservationFailure) => void;
  onProxyRequest?: (
    agentId: string,
    method: string,
    pathname: string,
    metadata?: { propertyType: "emoji" | "tag" | "mark" },
    operation?: string | null,
  ) => void;
  onChannelFollowMutation?: (input: ChannelFollowMutation) => void;
  onWorkThreadAttachmentUploaded?: (channelId: string, attachmentId: string) => void;
  onWorkThreadAttachmentsConsumed?: (channelId: string, attachmentIds: readonly string[]) => void;
  onLocalExternalSend?: (input: {
    agentId: string;
    externalRef: string;
    text: string;
    attachments?: LocalExternalSendAttachment[];
  }) => Promise<
    | { ok: true; response: ExternalSendResponse }
    | { ok: false; status: number; error: string }
  >;
  upstreamTimeoutMs?: number;
  upstreamKeepAliveTimeoutMs?: number;
  beforeForwardRequest?: (agentId: string, method: string, pathname: string) => Promise<void> | void;
  pullSendAlignment?: PullSendAlignmentGuardOptions;
  ackBeacons?: InboxAckBeaconStore;
  resolveOwnerHandle?: (agentId: string) => string | undefined;
  resolveMainBot?: (agentId: string) => RemoteLocalClonesMainBotIdentity | undefined;
  piiErrorAlertCooldownMs?: number;
  computerDriverFactory?: ComputerDriverFactory;
  imConnectorManager?: ImConnectorManager;
  emailRateLimit?: EmailRateLimitOptions;
  sendOwnerApprovalCard?: SendOwnerApprovalCardFn;
}

export interface RunningProxy {
  url: string;
  port: number;
  fetchUpstream(pathname: string, init: UpstreamFetchInit): Promise<UpstreamFetchResponse>;
  deliverOutboxRpc(entry: TunnelOutboxEntry, reg: InternalRegistration): Promise<OutboxDeliveryResult>;
  close(): Promise<void>;
}
