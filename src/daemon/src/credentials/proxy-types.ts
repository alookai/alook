import type { ChannelFollowMutation } from "../daemon/channel-follow-watchdog.js";
import type { ChannelReplyTarget } from "../daemon/reply-delay-reminder.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import type { ImConnectorManager } from "../im/im-connector-manager.js";
import type { LocalCommitResult } from "../memory/proxy.js";
import type { PiiLogSink, PiiProxy } from "../pii/proxy.js";
import type { ExternalSendResponse, Message } from "../server/contract.js";
import type { Capability } from "./credential-broker.js";
import type { InboxAckBeaconStore } from "./inbox-ack-beacon-store.js";
import type { InboxPullObservationFailure } from "./proxy-inbox-observer.js";
import type { ComputerDriverFactory, ComputerProxyController } from "./proxy-local-computer.js";
import type { EmailRateLimitOptions, SendOwnerApprovalCardFn } from "./proxy-local-mail.js";
import type {
  LocalExternalSendAttachment,
  UpstreamFetchInit,
  UpstreamFetchResponse,
} from "./proxy-attachment-transport.js";
import type { PullSendAlignmentGuardOptions } from "./pull-send-alignment-guard.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { resolveProxyCapability } from "./route-policy.js";

export type CapabilityResolver = (method: string, pathname: string) => Capability | undefined;

export const DEFAULT_CAPABILITY_RESOLVER: CapabilityResolver = resolveProxyCapability;

export interface CredentialProxyOptions {
  /** Shared daemon domain services (preferred over individual legacy callbacks). */
  localServices?: Partial<DaemonLocalServices>;
  onMemoryCommit?: (identity: { agentId: string; launchId: string }, input: { log: string; reset: boolean }) => LocalCommitResult;
  onMemoryCommitResetError?: (agentId: string, error: unknown) => void;
  pii?: PiiProxy;
  log?: PiiLogSink;
  host?: string;
  port?: number;
  capabilityResolver?: CapabilityResolver;
  onInboxPullStart?: (agentId: string) => unknown;
  onInboxPullResponse?: (
    agentId: string,
    messages: Message[],
    observationToken?: unknown,
    replyToSenders?: ReadonlyMap<string, string>,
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
  onOutboundMessageSent?: (agentId: string) => void;
  onChannelResponded?: (agentId: string, target: ChannelReplyTarget) => void;
  onChannelFollowMutation?: (input: ChannelFollowMutation) => void;
  onLocalExternalSend?: (
    input: {
      agentId: string;
      externalRef: string;
      text: string;
      attachments?: LocalExternalSendAttachment[];
    },
    opts?: { isWriteAlive?: () => boolean },
  ) => Promise<
    | { ok: true; response: ExternalSendResponse }
    | { ok: false; status: number; error: string }
  >;
  upstreamTimeoutMs?: number;
  upstreamKeepAliveTimeoutMs?: number;
  beforeForwardRequest?: (agentId: string, method: string, pathname: string) => Promise<void> | void;
  pullSendAlignment?: PullSendAlignmentGuardOptions;
  ackBeacons?: InboxAckBeaconStore;
  resolveOwnerHandle?: (agentId: string) => string | undefined;
  resolveBotHandle?: (agentId: string) => string | undefined;
  piiErrorAlertCooldownMs?: number;
  computerDriverFactory?: ComputerDriverFactory;
  computerController?: ComputerProxyController;
  imConnectorManager?: ImConnectorManager;
  emailRateLimit?: EmailRateLimitOptions;
  sendOwnerApprovalCard?: SendOwnerApprovalCardFn;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
}

export interface RunningProxy {
  url: string;
  port: number;
  fetchUpstream(pathname: string, init: UpstreamFetchInit): Promise<UpstreamFetchResponse>;
  close(): Promise<void>;
}
