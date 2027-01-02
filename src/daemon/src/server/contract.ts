
export type {
  AgentId,
  Server,
  ChannelRef,
  MessageContent,
  Message,
  AgentAttachmentRef,
  AgentAttachmentUploadResult,
  AgentAttachmentDownloadResult,
  AttachmentUploadRequest,
  AttachmentDownloadRequest,
  UpdateProfileRequest,
  UpdateProfileResult,
  NotificationSettingCliLevel,
  NotificationSettingResult,
  Cursor,
  Page,
  InboxSnapshot,
  InboxPullRequest,
  InboxPullResponse,
  AckRequest,
  AckResponse,
  AckFailure,
  SendRequest,
  SendResponse,
  MessageMarkListResponse,
  ReadRequest,
  ResolveRequest,
  ListChannelsRequest,
  ListChannelsResult,
  ChannelListItem,
  ChannelGroup,
  ChannelMemberResult,
  LeaveChannelResult,
  ChannelRenameResult,
  CategoryCreateResult,
  ChannelCreateResult,
  CreateCategoryRequest,
  CreateChannelRequest,
  LeaveServerResult,
  ServerMember,
  ServerMemberListResult,
  ServerApi,
  FriendRequestResult,
  FriendRemoveResult,
  FriendCard,
  UnreadNotice,
  HostCommand,
  HostReadyRuntime,
  HostReady,
  SessionErrorFrame,
  HostControlChannel,
  AgentSessionReport,
  HostAgentActivity,
  HostBotAuditEventFrame,
  HostRuntimeModelsFrame,
  MachineUpdateStatusFrame,
  WebSocketLike,
  WebSocketFactory,
  ImCommand,
  ImStatusFrame,
  ExternalSendResponse,
  DaemonImTriggerConfig,
  DaemonImDeliveryReport,
  E2eeEnvelope,
  MachineTunnelReqFrame,
  MachineTunnelResFrame,
  MachineAccountsResultFrame,
  OwnerSecurityBlockFrame,
} from "@alook/shared/community-cli-contract";

export {
  RUNTIME_MODEL_DISCOVERY_CAPABILITY,
  RUNTIME_UPDATE_CAPABILITY,
  LOCAL_CLONES_MAX_TEXT_BYTES,
  REMOTE_TUNNEL_MAX_BYTES,
  REMOTE_TUNNEL_TIMEOUT_MS,
  REMOTE_TRANSFER_MAX_BYTES,
  REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES,
  REMOTE_TRANSFER_MAX_CIPHER_BYTES,
  REMOTE_TRANSFER_ID_RE,
  E2EE_PUBKEY_RE,
  E2EE_IV_RE,
  E2EE_TAG_RE,
  E2EE_CT_RE,
  isSamePhysicalHost,
  sameHostForbiddenBody,
} from "@alook/shared/community-cli-contract";

export {
  isLocalRef,
  isLocalClonesRef,
  isLocalBeaconSyntax,
  isValidLocalMachineId,
  parseLocalClonesTarget,
} from "@alook/shared/community-local-clones-ref";
import { isDmRef, isImmediateUnreadNotice, parseRef, type UnreadNotice } from "@alook/shared/community-cli-contract";

export function isImmediateWakeNotice(
  notice: Pick<UnreadNotice, "channel" | "direct" | "taskAutoUnblocked"> | undefined,
): boolean {
  return isImmediateUnreadNotice(notice) || Boolean(notice?.taskAutoUnblocked);
}

export function isExplicitDirectWakeNotice(
  notice: Pick<UnreadNotice, "channel" | "direct" | "taskAutoUnblocked"> | undefined,
): boolean {
  if (!notice) return false;
  if (notice.direct === true || Boolean(notice.taskAutoUnblocked)) return true;
  return isDmRef(notice.channel);
}

export function mergeUnreadNotice(prev: UnreadNotice, next: UnreadNotice): UnreadNotice {
  const keepTaskHint = prev.taskAutoUnblocked !== undefined && next.taskAutoUnblocked === undefined;
  if (keepTaskHint) {
    const keepDirect = isImmediateUnreadNotice(prev) || isImmediateUnreadNotice(next);
    return { ...prev, ...(keepDirect ? { direct: true } : {}) };
  }
  const keepDirect =
    (isImmediateUnreadNotice(prev) && !isImmediateUnreadNotice(next))
    || (isExplicitDirectWakeNotice(prev) && !isExplicitDirectWakeNotice(next));
  return keepDirect ? { ...next, direct: true } : next;
}

export {
  CONTROL_HEARTBEAT_CAPABILITY,
  MACHINE_STOP_CAPABILITY,
  DM_SERVER,
  GROUP_SERVER,
  LOCAL_SERVER,
  LOCAL_CLONES_REF,
  parseRef,
  parseFullMessageRef,
  formatRef,
  formatCanonicalMessageRef,
  parseSeq,
  formatSeq,
  HostCommandSchema,
} from "@alook/shared/community-cli-contract";

const UNSAFE_REF_CHARS_RE = /[\x00-\x1f\x7f\s]/;

export function sanitizeTaskAutoUnblocked(
  channel: unknown,
  raw: unknown,
): { targetRef: string; hint: NonNullable<UnreadNotice["taskAutoUnblocked"]> } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const u = raw as Record<string, unknown>;
  if (typeof u.taskSeq !== "number" || !Number.isSafeInteger(u.taskSeq) || u.taskSeq <= 0) return null;
  if (typeof u.remainingBlocked !== "boolean") return null;
  if (u.inParentChannel !== undefined && typeof u.inParentChannel !== "boolean") return null;
  if (typeof channel !== "string") return null;
  const base = u.inParentChannel ? channel.replace(/\/#\d+$/, "") : channel;
  if (!base || base.length > 200 || UNSAFE_REF_CHARS_RE.test(base)) return null;
  try {
    parseRef(base);
  } catch {
    return null;
  }
  return {
    targetRef: `${base}#${u.taskSeq}`,
    hint: {
      taskSeq: u.taskSeq,
      remainingBlocked: u.remainingBlocked,
      ...(u.inParentChannel ? { inParentChannel: true } : {}),
    },
  };
}

export function sanitizePinnedUnreadNotice(notice: UnreadNotice): UnreadNotice {
  const hasChannelName = notice.channelName !== undefined;
  const hasHint = notice.taskAutoUnblocked !== undefined;
  if (!hasChannelName && !hasHint) return notice;
  const clean = hasHint ? sanitizeTaskAutoUnblocked(notice.channel, notice.taskAutoUnblocked) : null;
  return {
    ...notice,
    ...(hasChannelName ? { channelName: "Owner DM thread" } : {}),
    ...(hasHint ? { taskAutoUnblocked: clean?.hint } : {}),
  };
}
