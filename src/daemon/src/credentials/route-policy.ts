import { isEmailReplyRef } from "@alook/shared/email-trigger-contract";
import type { BotCapability, ScopeTargetKind } from "./bot-policy.js";
import {
  LOCAL_CLONES_PATH,
  LOCAL_COMPUTER_PATH,
  LOCAL_MAIL_PATH,
  LOCAL_MEMORY_COMMIT_PATH,
  LOCAL_PII_PATH,
} from "./local-paths.js";

export const communityProxyRoutes = {
  channelMessages: (channelId: string) => `/api/community/channels/${channelId}/messages`,
  externalSend: "/api/community/messages/external-send",
  messageProperties: (messageId: string) => `/api/community/messages/${messageId}/properties`,
  inboxPull: "/api/community/users/me/inbox/pull",
  inboxAck: "/api/community/users/me/inbox/ack",
  inboxSnapshot: "/api/community/users/me/inbox/snapshot",
  profile: "/api/community/users/me/profile",
  avatar: "/api/community/users/me/avatar",
  marks: "/api/community/users/me/marks",
  notifications: "/api/community/users/me/notifications",
  notificationChannel: (channelId: string) => `/api/community/users/me/notifications/channel/${channelId}`,
  notificationServer: (serverId: string) => `/api/community/users/me/notifications/server/${serverId}`,
} as const;

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 20_000;
export const MODEL_DISCOVERY_WAIT_TIMEOUT_MS = 55_000;

export type LocalHandlerId =
  | "memoryCommit"
  | "piiLocal"
  | "clonesManage"
  | "clonesChat"
  | "computerLocal"
  | "mailLocal"
  | "localExternalSend"
  | "machineInfo"
  | "machineModels"
  | "machineDiscoverModels";

export type RequestTransform =
  | "piiSend"
  | "piiExternalSend"
  | "piiDocWrite"
  | "piiAttachmentUpload"
  | "piiJsonStrings"
  | "piiPageUpload";
export type ResponseTransform = "syncChannelFollow" | "ingestLocalWakes";
export type ResponseObserver = "inboxPull" | "inboxAck" | "selfUploadCache";

export interface LocalityPredicateContext {
  method: string;
  pathname: string;
  url: URL;
  params: Readonly<Record<string, string>>;
  machineId?: string;
  externalRef?: string;
  hasLocalMachineService?: boolean;
}

export type RouteLocality =
  | { kind: "denied"; status: 403 | 404 | 410; code: string; error: string }
  | { kind: "local_only"; handler: LocalHandlerId }
  | {
      kind: "local_first";
      shouldHandleLocally: (ctx: LocalityPredicateContext) => boolean;
      handler: LocalHandlerId;
      cloudTimeoutMs?: (url: URL) => number;
    }
  | { kind: "cloud_only"; timeoutMs?: (url: URL) => number };

export interface ProxyRouteSpec {
  id: string;
  methods: readonly string[] | "*";
  pattern: RegExp;
  params?: (match: RegExpExecArray) => Record<string, string>;
  /**
   * When set, raw request URL must match exactly (rejects query strings).
   * `mismatchStatus` controls whether a query-string mismatch returns 404 or 405.
   */
  exactUrl?: {
    path: string;
    allowedQueryKeys?: readonly string[];
    queryMismatchStatus: 404 | 405;
    methodMismatchStatus: 405;
  };
  requiredCapability?: BotCapability | ((method: string) => BotCapability | undefined);
  /** Defaults to `"none"` when omitted. */
  scopeTargetKind?: ScopeTargetKind | ((method: string) => ScopeTargetKind);
  auditOperation?: string | null | ((method: string) => string | null);
  propertyAuditQuery?: boolean;
  locality: RouteLocality;
  requestTransform?: RequestTransform | ((method: string) => RequestTransform | undefined);
  responseTransform?: readonly ResponseTransform[];
  responseObserver?: ResponseObserver;
}

export interface MatchedProxyRoute {
  spec: ProxyRouteSpec;
  params: Record<string, string>;
  requiredCapability: BotCapability | undefined;
  scopeTargetKind: ScopeTargetKind;
  auditOperation: string | null;
  requestTransform?: RequestTransform;
  propertyMetadata?: { propertyType: "emoji" | "tag" | "mark" };
  methodMismatchStatus?: 405;
  queryMismatchStatus?: 404 | 405;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const SELF_MACHINE_SENTINEL = "self";

function isSelfMachine(ctx: LocalityPredicateContext): boolean {
  if (ctx.params.id === SELF_MACHINE_SENTINEL) return true;
  return Boolean(ctx.hasLocalMachineService && ctx.machineId && ctx.params.id === ctx.machineId);
}

function localMailRoute(
  id: string,
  method: "GET" | "POST",
  suffix: string,
  extra?: Partial<Pick<ProxyRouteSpec, "params" | "auditOperation">>,
): ProxyRouteSpec {
  return {
    id,
    methods: [method],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_MAIL_PATH)}${suffix}$`),
    requiredCapability: "external:comms",
    auditOperation: extra?.auditOperation ?? null,
    ...(extra?.params ? { params: extra.params } : {}),
    locality: { kind: "local_only", handler: "mailLocal" },
  };
}

export const PROXY_ROUTE_TABLE: readonly ProxyRouteSpec[] = [
  // ── Local-only daemon routes (`/__alook/local/*`) ──────────────────────
  {
    id: "local.memoryCommit",
    methods: ["POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_MEMORY_COMMIT_PATH)}$`),
    exactUrl: { path: LOCAL_MEMORY_COMMIT_PATH, queryMismatchStatus: 405, methodMismatchStatus: 405 },
    requiredCapability: "memory:write",
    auditOperation: null,
    locality: { kind: "local_only", handler: "memoryCommit" },
  },
  {
    id: "local.pii",
    methods: ["GET", "POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_PII_PATH)}$`),
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "local_only", handler: "piiLocal" },
  },
  {
    id: "local.computer",
    methods: ["POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_COMPUTER_PATH)}$`),
    exactUrl: { path: LOCAL_COMPUTER_PATH, allowedQueryKeys: ["machine"], queryMismatchStatus: 405, methodMismatchStatus: 405 },
    requiredCapability: "computer:exec",
    auditOperation: null,
    locality: { kind: "local_only", handler: "computerLocal" },
  },
  {
    id: "local.clones.messages",
    methods: ["GET", "POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/messages$`),
    requiredCapability: (method) => (method === "POST" ? "chat:write" : "chat:read"),
    scopeTargetKind: (method) => (method === "POST" ? "local_clones_body" : "none"),
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesChat" },
  },
  {
    id: "local.clones.members",
    methods: ["GET"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/members$`),
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesChat" },
  },
  {
    id: "local.clones.list",
    methods: ["GET"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}$`),
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesManage" },
  },
  {
    id: "local.clones.create",
    methods: ["POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}$`),
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesManage" },
  },
  {
    id: "local.clones.deleted",
    methods: ["GET"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/deleted$`),
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesManage" },
  },
  {
    id: "local.clones.recover",
    methods: ["POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/([^/]+)/recover$`),
    params: (match) => ({ handle: decodeSegment(match[1]!) }),
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesManage" },
  },
  {
    id: "local.clones.delete",
    methods: ["DELETE"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/([^/]+)$`),
    params: (match) => ({ handle: decodeSegment(match[1]!) }),
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesManage" },
  },
  localMailRoute("local.mail.accounts", "GET", "/accounts"),
  localMailRoute("local.mail.messages", "GET", "/messages"),
  localMailRoute("local.mail.message", "GET", "/messages/([^/]+)", { params: (m) => ({ mailRef: decodeSegment(m[1]!) }) }),
  localMailRoute("local.mail.drafts", "POST", "/drafts", { auditOperation: "send" }),
  localMailRoute("local.mail.send", "POST", "/send", { auditOperation: "send" }),
  {
    id: "local.deniedFallback",
    methods: "*",
    pattern: /^\/__alook\/local(?:\/|$)/,
    auditOperation: null,
    locality: { kind: "denied", status: 404, code: "not_found", error: "unknown local route" },
  },

  // ── Explicitly denied `/api/community/*` routes ────────────────────────
  {
    id: "denied.nap",
    methods: "*",
    pattern: /^\/api\/community\/bots\/me\/nap(?:\/|$)/,
    auditOperation: null,
    locality: {
      kind: "denied",
      status: 410,
      code: "command_removed",
      error: "nap was removed; use local commit to record a memory review",
    },
  },
  {
    id: "denied.botPii",
    methods: "*",
    pattern: /^\/api\/community\/bots\/[^/]+\/pii\/?$/,
    auditOperation: null,
    locality: {
      kind: "denied",
      status: 403,
      code: "forbidden",
      error: "PII management requires a human owner session",
    },
  },

  // ── Machines: self-machine `local_first`, owner list `cloud_only`, rest 403
  {
    id: "machines.list",
    methods: ["GET"],
    pattern: /^\/api\/community\/machines$/,
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "machines.info",
    methods: ["GET"],
    pattern: /^\/api\/community\/machines\/([^/]+)$/,
    params: (match) => ({ id: decodeSegment(match[1]!) }),
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: {
      kind: "local_first",
      shouldHandleLocally: isSelfMachine,
      handler: "machineInfo",
    },
  },
  {
    id: "machines.models",
    methods: ["GET"],
    pattern: /^\/api\/community\/machines\/([^/]+)\/models$/,
    params: (match) => ({ id: decodeSegment(match[1]!) }),
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: {
      kind: "local_first",
      shouldHandleLocally: isSelfMachine,
      handler: "machineModels",
    },
  },
  {
    id: "machines.discoverModels",
    methods: ["POST"],
    pattern: /^\/api\/community\/machines\/([^/]+)\/discover-models$/,
    params: (match) => ({ id: decodeSegment(match[1]!) }),
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: {
      kind: "local_first",
      shouldHandleLocally: isSelfMachine,
      handler: "machineDiscoverModels",
      cloudTimeoutMs: (url) => (url.searchParams.get("wait") === "1" ? MODEL_DISCOVERY_WAIT_TIMEOUT_MS : DEFAULT_UPSTREAM_TIMEOUT_MS),
    },
  },
  {
    id: "machines.denied",
    methods: "*",
    pattern: /^\/api\/community\/machines(?:\/|$)/,
    auditOperation: null,
    locality: {
      kind: "denied",
      status: 403,
      code: "forbidden",
      error: "Machine management is not available to bots",
    },
  },

  // ── External IM send (`local_first` for `ext_wx_*` / email, `cloud_only` otherwise)
  {
    id: "messages.externalSend",
    methods: ["POST"],
    pattern: /^\/api\/community\/messages\/external-send$/,
    requiredCapability: "external:comms",
    auditOperation: "send",
    requestTransform: "piiExternalSend",
    locality: {
      kind: "local_first",
      shouldHandleLocally: (ctx) =>
        Boolean(
          ctx.externalRef
          && (ctx.externalRef.startsWith("ext_wx_") || isEmailReplyRef(ctx.externalRef)),
        ),
      handler: "localExternalSend",
    },
  },

  // ── Channel messages & attachments (strictly `cloud_only`) ─────────────
  {
    id: "channels.messages.seq",
    methods: ["GET"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/messages\/seq\/[^/]+$/,
    requiredCapability: "chat:read",
    auditOperation: "resolve",
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.messages.send",
    methods: ["POST"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/messages\/?$/,
    params: (match) => ({ channelId: decodeSegment(match[1]!) }),
    requiredCapability: "chat:write",
    scopeTargetKind: "send_body_and_path",
    auditOperation: "send",
    requestTransform: "piiSend",
    responseTransform: ["ingestLocalWakes"],
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.messages.read",
    methods: ["GET"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/messages\/?$/,
    requiredCapability: "chat:read",
    auditOperation: "read",
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.attachments.download",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/attachments\/([^/]+)\/?$/,
    params: (match) => ({ channelId: decodeSegment(match[1]!), attachmentId: decodeSegment(match[2]!) }),
    requiredCapability: "chat:read",
    auditOperation: "attachmentDownload",
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.attachments.upload",
    methods: ["POST"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/attachments\/?$/,
    params: (match) => ({ channelId: decodeSegment(match[1]!) }),
    requiredCapability: "chat:write",
    scopeTargetKind: "upload_target_or_unscoped",
    auditOperation: "attachmentUpload",
    requestTransform: "piiAttachmentUpload",
    responseObserver: "selfUploadCache",
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.members",
    methods: ["GET", "DELETE"],
    pattern: /^\/api\/community\/channels\/[^/]+\/members(?:\/self)?$/,
    requiredCapability: (method) => (method === "GET" ? "chat:read" : "bot:self_admin"),
    auditOperation: (method) => (method === "GET" ? "channelMember" : null),
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.participants.self",
    methods: ["DELETE"],
    pattern: /^\/api\/community\/channels\/[^/]+\/participants\/self$/,
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.rename",
    methods: ["PATCH"],
    pattern: /^\/api\/community\/channels\/resolve$/,
    requiredCapability: "chat:write",
    scopeTargetKind: "query_ref",
    auditOperation: null,
    locality: { kind: "cloud_only" },
    requestTransform: "piiJsonStrings",
  },

  // ── Messages (properties, reactions, hydrate) ──────────────────────────
  {
    id: "messages.properties",
    methods: ["GET", "PUT", "DELETE"],
    pattern: /^\/api\/community\/messages\/([^/]+)\/properties$/,
    params: (match) => ({ messageId: decodeSegment(match[1]!) }),
    requiredCapability: (method) => (method === "GET" ? "chat:read" : "chat:write"),
    scopeTargetKind: (method) => (method === "GET" ? "none" : "body_channel_ref"),
    auditOperation: (method) => (
      method === "GET" ? "messagePropertyList"
        : method === "PUT" ? "messagePropertySet"
        : method === "DELETE" ? "messagePropertyRemove"
        : null
    ),
    propertyAuditQuery: true,
    requestTransform: (method) => (method === "PUT" ? "piiJsonStrings" : undefined),
    responseTransform: ["syncChannelFollow"],
    locality: { kind: "cloud_only" },
  },
  {
    id: "messages.resolve",
    methods: ["GET"],
    pattern: /^\/api\/community\/messages\/[^/]+$/,
    requiredCapability: "chat:read",
    auditOperation: "resolve",
    locality: { kind: "cloud_only" },
  },

  // ── Users (inbox, marks, profile, avatar, notifications) ───────────────
  {
    id: "users.inbox.pull",
    methods: ["POST"],
    pattern: /^\/api\/community\/users\/me\/inbox\/pull$/,
    requiredCapability: "chat:read",
    auditOperation: "inboxPull",
    responseObserver: "inboxPull",
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.inbox.ack",
    methods: ["POST"],
    pattern: /^\/api\/community\/users\/me\/inbox\/ack$/,
    requiredCapability: "chat:write",
    scopeTargetKind: "ack_cursors_body",
    auditOperation: null,
    responseObserver: "inboxAck",
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.inbox.snapshot",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/users\/me\/inbox\/snapshot$/,
    requiredCapability: "chat:read",
    auditOperation: "inboxSnapshot",
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.marks",
    methods: ["GET"],
    pattern: /^\/api\/community\/users\/me\/marks$/,
    requiredCapability: "chat:read",
    auditOperation: "markList",
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.profile",
    methods: ["GET", "PATCH"],
    pattern: /^\/api\/community\/users\/me\/profile$/,
    requiredCapability: (method) => (method === "GET" ? "chat:read" : "bot:self_admin"),
    auditOperation: (method) => (method === "PATCH" ? "profileBioUpdate" : null),
    requestTransform: (method) => (method === "PATCH" ? "piiJsonStrings" : undefined),
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.avatar",
    methods: ["POST"],
    pattern: /^\/api\/community\/users\/me\/avatar$/,
    requiredCapability: "bot:self_admin",
    auditOperation: "profileAvatarUpdate",
    requestTransform: "piiAttachmentUpload",
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.notifications.list",
    methods: ["GET"],
    pattern: /^\/api\/community\/users\/me\/notifications$/,
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.notifications.channel",
    methods: ["PUT", "DELETE"],
    pattern: /^\/api\/community\/users\/me\/notifications\/channel\/resolve$/,
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.notifications.server",
    methods: ["PUT", "DELETE"],
    pattern: /^\/api\/community\/users\/me\/notifications\/server\/resolve$/,
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },

  // ── Servers & invites ──────────────────────────────────────────────────
  {
    id: "servers.channels.all",
    methods: ["GET"],
    pattern: /^\/api\/community\/servers\/channels$/,
    requiredCapability: "chat:read",
    auditOperation: "listChannels",
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.channels.one",
    methods: ["GET"],
    pattern: /^\/api\/community\/servers\/[^/]+\/channels$/,
    requiredCapability: "chat:read",
    auditOperation: "listChannels",
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.members",
    methods: ["GET"],
    pattern: /^\/api\/community\/servers\/[^/]+\/members$/,
    requiredCapability: "chat:read",
    auditOperation: "listMembers",
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.leave",
    methods: ["POST"],
    pattern: /^\/api\/community\/servers\/[^/]+\/leave$/,
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.list",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/servers$/,
    requiredCapability: (method) => (method === "GET" ? "chat:read" : "bot:self_admin"),
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "invites.join",
    methods: ["POST"],
    pattern: /^\/api\/community\/invites\/[^/]+\/join$/,
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },

  // ── Friends ────────────────────────────────────────────────────────────
  {
    id: "friends.list",
    methods: ["GET"],
    pattern: /^\/api\/community\/friends\/(accepted|pending)$/,
    requiredCapability: "chat:read",
    auditOperation: "listFriends",
    locality: { kind: "cloud_only" },
  },
  {
    id: "friends.blocked",
    methods: ["GET"],
    pattern: /^\/api\/community\/friends\/blocked$/,
    requiredCapability: "bot:self_admin",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "friends.request",
    methods: ["POST"],
    pattern: /^\/api\/community\/friends\/request$/,
    requiredCapability: "bot:self_admin",
    auditOperation: "friendRequest",
    locality: { kind: "cloud_only" },
  },
  {
    id: "friends.remove",
    methods: ["DELETE"],
    pattern: /^\/api\/community\/friends\/[^/]+$/,
    requiredCapability: "bot:self_admin",
    auditOperation: "friendRemove",
    locality: { kind: "cloud_only" },
  },

  // ── Bots, platform feedback, schedule, pages ───────────────────────────
  {
    id: "bots.list",
    methods: ["GET"],
    pattern: /^\/api\/community\/bots$/,
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.creationRequests",
    methods: ["POST"],
    pattern: /^\/api\/community\/bots\/creation-requests$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.setupRequests",
    methods: ["POST"],
    pattern: /^\/api\/community\/servers\/setup-requests$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.me.webhooks.list",
    methods: ["GET"],
    pattern: /^\/api\/community\/bots\/me\/webhooks$/,
    requiredCapability: "bot:self_admin",
    auditOperation: "triggerList",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.me.webhooks.deliveries",
    methods: ["GET"],
    pattern: /^\/api\/community\/bots\/me\/webhooks\/[^/]+\/deliveries$/,
    requiredCapability: "bot:self_admin",
    auditOperation: "triggerDeliveries",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.me.webhooks.test",
    methods: ["POST"],
    pattern: /^\/api\/community\/bots\/me\/webhooks\/[^/]+\/test$/,
    requiredCapability: "bot:self_admin",
    auditOperation: "triggerTest",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.me.webhooks.imQr",
    methods: ["GET"],
    pattern: /^\/api\/community\/bots\/me\/webhooks\/[^/]+\/im-qr$/,
    requiredCapability: "bot:self_admin",
    auditOperation: "triggerQrStatus",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.triggerRequests",
    methods: ["POST"],
    pattern: /^\/api\/community\/bots\/trigger-requests$/,
    requiredCapability: "bot:self_admin",
    auditOperation: "triggerRequest",
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "platform.feedback",
    methods: ["POST"],
    pattern: /^\/api\/community\/platform\/feedback$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "schedule.events.collection",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/schedule\/events$/,
    requiredCapability: (method) => (method === "GET" ? "chat:read" : "schedule:write"),
    scopeTargetKind: (method) => (method === "POST" ? "body_source_msg_ref" : "none"),
    auditOperation: (method) => (method === "GET" ? "scheduleList" : method === "POST" ? "scheduleCreate" : null),
    requestTransform: (method) => (method === "POST" ? "piiJsonStrings" : undefined),
    locality: { kind: "cloud_only" },
  },
  {
    id: "schedule.events.item",
    methods: ["GET", "PATCH", "DELETE"],
    pattern: /^\/api\/community\/schedule\/events\/([^/]+)$/,
    params: (match) => ({ eventId: decodeSegment(match[1]!) }),
    requiredCapability: (method) => (method === "GET" ? "chat:read" : "schedule:write"),
    scopeTargetKind: (method) => (method === "GET" ? "none" : "schedule_item_guard"),
    auditOperation: (method) => (
      method === "GET" ? "scheduleGet"
        : method === "PATCH" ? "scheduleUpdate"
        : method === "DELETE" ? "scheduleDelete"
        : null
    ),
    requestTransform: (method) => (method === "PATCH" ? "piiJsonStrings" : undefined),
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.doc.read",
    methods: ["GET"],
    pattern: /^\/api\/community\/pages\/[^/]+\/doc$/,
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.doc.write",
    methods: ["PUT"],
    pattern: /^\/api\/community\/pages\/[^/]+\/doc$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    locality: { kind: "cloud_only" },
    requestTransform: "piiDocWrite",
  },
  {
    id: "pages.state.read",
    methods: ["GET"],
    pattern: /^\/api\/community\/pages\/[^/]+\/state$/,
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.state.write",
    methods: ["PUT"],
    pattern: /^\/api\/community\/pages\/[^/]+\/state$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.cover",
    methods: ["PUT"],
    pattern: /^\/api\/community\/pages\/[^/]+\/cover$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    requestTransform: "piiAttachmentUpload",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.assets.upload",
    methods: ["POST"],
    pattern: /^\/api\/community\/pages\/[^/]+\/assets$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    requestTransform: "piiAttachmentUpload",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.assets.read",
    methods: ["GET"],
    pattern: /^\/api\/community\/pages\/[^/]+\/assets\/[^/]+$/,
    requiredCapability: "chat:read",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.operations",
    methods: ["POST"],
    pattern: /^\/api\/community\/pages\/[^/]+\/operations$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.update",
    methods: ["PUT"],
    pattern: /^\/api\/community\/pages\/[^/]+$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    requestTransform: "piiPageUpload",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.delete",
    methods: ["DELETE"],
    pattern: /^\/api\/community\/pages\/[^/]+$/,
    requiredCapability: "artifact:write",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.collection",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/pages$/,
    requiredCapability: (method) => (method === "GET" ? "chat:read" : "artifact:write"),
    auditOperation: null,
    requestTransform: (method) => (method === "POST" ? "piiPageUpload" : undefined),
    locality: { kind: "cloud_only" },
  },

  // ── Fail-closed `/api` fallback ────────────────────────────────────────
  {
    id: "api.deniedFallback",
    methods: "*",
    pattern: /^\/api(?:\/|$)/,
    auditOperation: null,
    locality: { kind: "denied", status: 404, code: "not_found", error: "unknown API route" },
  },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripQuery(pathname: string): string {
  return pathname.split("?")[0] ?? pathname;
}

function resolveCapabilityField(spec: ProxyRouteSpec, method: string): BotCapability | undefined {
  return typeof spec.requiredCapability === "function"
    ? spec.requiredCapability(method)
    : spec.requiredCapability;
}

function resolveScopeTargetKind(spec: ProxyRouteSpec, method: string): ScopeTargetKind {
  if (spec.scopeTargetKind === undefined) return "none";
  return typeof spec.scopeTargetKind === "function"
    ? spec.scopeTargetKind(method)
    : spec.scopeTargetKind;
}

function resolveAuditField(spec: ProxyRouteSpec, method: string): string | null {
  if (spec.auditOperation === undefined || spec.auditOperation === null) return null;
  return typeof spec.auditOperation === "function" ? spec.auditOperation(method) : spec.auditOperation;
}

function extractPropertyMetadata(
  spec: ProxyRouteSpec,
  method: string,
  requestUrl: string,
): { propertyType: "emoji" | "tag" | "mark" } | undefined {
  if (!spec.propertyAuditQuery || (method !== "PUT" && method !== "DELETE")) return undefined;
  const type = new URL(requestUrl, "http://placeholder").searchParams.get("type");
  return type === "emoji" || type === "tag" || type === "mark" ? { propertyType: type } : undefined;
}

export function matchProxyRoute(
  method: string,
  pathname: string,
  requestUrl = pathname,
): MatchedProxyRoute | null {
  const canonicalPath = stripQuery(pathname);
  for (const spec of PROXY_ROUTE_TABLE) {
    const match = spec.pattern.exec(canonicalPath);
    if (!match) continue;
    if (spec.exactUrl) {
      let queryAllowed = requestUrl === spec.exactUrl.path;
      if (!queryAllowed && spec.exactUrl.allowedQueryKeys && requestUrl.startsWith(`${spec.exactUrl.path}?`)) {
        const params = new URL(requestUrl, "http://placeholder").searchParams;
        queryAllowed = [...params.keys()].every((key) => spec.exactUrl!.allowedQueryKeys!.includes(key));
      }
      if (!queryAllowed) {
        return {
          spec,
          params: {},
          requiredCapability: resolveCapabilityField(spec, method),
          scopeTargetKind: resolveScopeTargetKind(spec, method),
          auditOperation: null,
          queryMismatchStatus: spec.exactUrl.queryMismatchStatus,
        };
      }
      if (spec.methods !== "*" && !spec.methods.includes(method)) {
        return {
          spec,
          params: {},
          requiredCapability: resolveCapabilityField(spec, method),
          scopeTargetKind: resolveScopeTargetKind(spec, method),
          auditOperation: null,
          methodMismatchStatus: spec.exactUrl.methodMismatchStatus,
        };
      }
    } else if (spec.methods !== "*" && !spec.methods.includes(method)) {
      continue;
    }
    const propertyMetadata = extractPropertyMetadata(spec, method, requestUrl);
    const requestTransform =
      typeof spec.requestTransform === "function"
        ? spec.requestTransform(method)
        : spec.requestTransform;
    return {
      spec,
      params: spec.params ? spec.params(match) : {},
      requiredCapability: resolveCapabilityField(spec, method),
      scopeTargetKind: resolveScopeTargetKind(spec, method),
      auditOperation: resolveAuditField(spec, method),
      ...(requestTransform ? { requestTransform } : {}),
      ...(propertyMetadata ? { propertyMetadata } : {}),
    };
  }
  return null;
}

export function resolveProxyCapability(method: string, pathname: string): BotCapability | undefined {
  const matched = matchProxyRoute(method, pathname, pathname);
  if (!matched || matched.methodMismatchStatus || matched.queryMismatchStatus) return undefined;
  if (matched.spec.locality.kind === "denied" && matched.spec.requiredCapability === undefined) return undefined;
  return matched.requiredCapability;
}

export function resolveProxyAuditOperation(pathname: string, method?: string): string | null {
  const matched = matchProxyRoute(method ?? "GET", pathname, pathname);
  if (!matched || matched.methodMismatchStatus || matched.queryMismatchStatus) return null;
  return matched.auditOperation;
}

export function resolveProxyRoute(pathname: string, method?: string, requestUrl = pathname) {
  const matched = matchProxyRoute(method ?? "GET", pathname, requestUrl);
  return {
    matched,
    capability:
      matched && !matched.methodMismatchStatus && !matched.queryMismatchStatus
        ? matched.requiredCapability
        : undefined,
    auditOperation:
      matched && !matched.methodMismatchStatus && !matched.queryMismatchStatus
        ? matched.auditOperation
        : null,
    propertyMetadata: matched?.propertyMetadata,
  };
}
