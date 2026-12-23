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
export type ResponseTransform = "syncChannelFollow" | "annotatePii" | "ingestLocalWakes";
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
  exactUrl?: { path: string; allowedQueryKeys?: readonly string[]; queryMismatchStatus: 404 | 405; methodMismatchStatus: 405 };
  capability?: string | ((method: string) => string | undefined);
  auditOperation?: string | null | ((method: string) => string | null);
  propertyAuditQuery?: boolean;
  locality: RouteLocality;
  /** When true, local clones may invoke `GET` on this route. Default false (fail-closed). */
  cloneReadAllowed?: true;
  /** When true (or matching HTTP method), scoped Work Thread vouchers may invoke this route. Default false (fail-closed). */
  workThreadAllowed?: true | readonly string[];
  requestTransform?: RequestTransform | ((method: string) => RequestTransform | undefined);
  responseTransform?: readonly ResponseTransform[];
  responseObserver?: ResponseObserver;
}

export interface MatchedProxyRoute {
  spec: ProxyRouteSpec;
  params: Record<string, string>;
  capability: string | undefined;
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
    capability: method === "GET" ? "read" : "send",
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
    capability: "send",
    auditOperation: null,
    locality: { kind: "local_only", handler: "memoryCommit" },
  },
  {
    id: "local.pii",
    methods: ["GET", "POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_PII_PATH)}$`),
    capability: (method) => (method === "GET" ? "read" : "send"),
    auditOperation: null,
    locality: { kind: "local_only", handler: "piiLocal" },
  },
  {
    id: "local.computer",
    methods: ["POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_COMPUTER_PATH)}$`),
    exactUrl: { path: LOCAL_COMPUTER_PATH, allowedQueryKeys: ["machine"], queryMismatchStatus: 405, methodMismatchStatus: 405 },
    capability: "read",
    auditOperation: null,
    locality: { kind: "local_only", handler: "computerLocal" },
  },
  {
    id: "local.clones.messages",
    methods: ["GET", "POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/messages$`),
    capability: "read",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesChat" },
  },
  {
    id: "local.clones.members",
    methods: ["GET"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/members$`),
    capability: "read",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesChat" },
  },
  {
    id: "local.clones.list",
    methods: ["GET"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}$`),
    capability: "read",
    auditOperation: null,
    cloneReadAllowed: true,
    locality: { kind: "local_only", handler: "clonesManage" },
  },
  {
    id: "local.clones.create",
    methods: ["POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}$`),
    capability: "send",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesManage" },
  },
  {
    id: "local.clones.deleted",
    methods: ["GET"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/deleted$`),
    capability: "read",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesManage" },
  },
  {
    id: "local.clones.recover",
    methods: ["POST"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/([^/]+)/recover$`),
    params: (match) => ({ handle: decodeSegment(match[1]!) }),
    capability: "send",
    auditOperation: null,
    locality: { kind: "local_only", handler: "clonesManage" },
  },
  {
    id: "local.clones.delete",
    methods: ["DELETE"],
    pattern: new RegExp(`^${escapeRegExp(LOCAL_CLONES_PATH)}/([^/]+)$`),
    params: (match) => ({ handle: decodeSegment(match[1]!) }),
    capability: "send",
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
    capability: "read",
    auditOperation: null,
    cloneReadAllowed: true,
    workThreadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "machines.info",
    methods: ["GET"],
    pattern: /^\/api\/community\/machines\/([^/]+)$/,
    params: (match) => ({ id: decodeSegment(match[1]!) }),
    capability: "read",
    auditOperation: null,
    cloneReadAllowed: true,
    workThreadAllowed: true,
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
    capability: "read",
    auditOperation: null,
    cloneReadAllowed: true,
    workThreadAllowed: true,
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
    capability: "read",
    auditOperation: null,
    workThreadAllowed: true,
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
    capability: "read",
    auditOperation: null,
    locality: {
      kind: "denied",
      status: 403,
      code: "forbidden",
      error: "Machine management is not available to bots",
    },
  },

  // ── External IM send (`local_first` for `ext_wx_*`, `cloud_only` otherwise)
  {
    id: "messages.externalSend",
    methods: ["POST"],
    pattern: /^\/api\/community\/messages\/external-send$/,
    capability: "send",
    auditOperation: "send",
    requestTransform: "piiExternalSend",
    responseTransform: ["annotatePii"],
    locality: {
      kind: "local_first",
      shouldHandleLocally: (ctx) =>
        Boolean(
          ctx.externalRef?.startsWith("ext_wx_")
          || ctx.externalRef?.startsWith("ext_gm_"),
        ),
      handler: "localExternalSend",
    },
  },

  // ── Channel messages & attachments (strictly `cloud_only`) ─────────────
  {
    id: "channels.messages.seq",
    methods: ["GET"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/messages\/seq\/[^/]+$/,
    capability: "read",
    auditOperation: "resolve",
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.messages.send",
    methods: ["POST"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/messages\/?$/,
    params: (match) => ({ channelId: decodeSegment(match[1]!) }),
    capability: "send",
    auditOperation: "send",
    workThreadAllowed: true,
    requestTransform: "piiSend",
    responseTransform: ["annotatePii", "ingestLocalWakes"],
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.messages.read",
    methods: ["GET"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/messages\/?$/,
    capability: "read",
    auditOperation: "read",
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.attachments.download",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/attachments\/([^/]+)\/?$/,
    params: (match) => ({ channelId: decodeSegment(match[1]!), attachmentId: decodeSegment(match[2]!) }),
    capability: "attach",
    auditOperation: "attachmentDownload",
    cloneReadAllowed: true,
    workThreadAllowed: ["GET"],
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.attachments.upload",
    methods: ["POST"],
    pattern: /^\/api\/community\/channels\/([^/]+)\/attachments\/?$/,
    params: (match) => ({ channelId: decodeSegment(match[1]!) }),
    capability: "attach",
    auditOperation: "attachmentUpload",
    workThreadAllowed: true,
    requestTransform: "piiAttachmentUpload",
    responseTransform: ["annotatePii"],
    responseObserver: "selfUploadCache",
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.members",
    methods: ["GET", "DELETE"],
    pattern: /^\/api\/community\/channels\/[^/]+\/members(?:\/self)?$/,
    capability: "server",
    auditOperation: (method) => (method === "GET" ? "channelMember" : null),
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.participants.self",
    methods: ["DELETE"],
    pattern: /^\/api\/community\/channels\/[^/]+\/participants\/self$/,
    capability: "server",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "channels.rename",
    methods: ["PATCH"],
    pattern: /^\/api\/community\/channels\/resolve$/,
    capability: "send",
    auditOperation: null,
    workThreadAllowed: true,
    locality: { kind: "cloud_only" },
    requestTransform: "piiJsonStrings",
  },

  // ── Messages (properties, reactions, hydrate) ──────────────────────────
  {
    id: "messages.properties",
    methods: ["GET", "PUT", "DELETE"],
    pattern: /^\/api\/community\/messages\/[^/]+\/properties$/,
    capability: (method) => (method === "GET" ? "read" : "send"),
    auditOperation: (method) => (
      method === "GET" ? "messagePropertyList"
        : method === "PUT" ? "messagePropertySet"
        : method === "DELETE" ? "messagePropertyRemove"
        : null
    ),
    propertyAuditQuery: true,
    requestTransform: (method) => (method === "PUT" ? "piiJsonStrings" : undefined),
    responseTransform: ["syncChannelFollow"],
    cloneReadAllowed: true,
    workThreadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "messages.resolve",
    methods: ["GET"],
    pattern: /^\/api\/community\/messages\/[^/]+$/,
    capability: "read",
    auditOperation: "resolve",
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },

  // ── Users (inbox, marks, profile, avatar) ──────────────────────────────
  {
    id: "users.inbox.pull",
    methods: ["POST"],
    pattern: /^\/api\/community\/users\/me\/inbox\/pull$/,
    capability: "read",
    auditOperation: "inboxPull",
    workThreadAllowed: true,
    responseObserver: "inboxPull",
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.inbox.ack",
    methods: ["POST"],
    pattern: /^\/api\/community\/users\/me\/inbox\/ack$/,
    capability: "read",
    auditOperation: null,
    workThreadAllowed: true,
    responseObserver: "inboxAck",
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.inbox.snapshot",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/users\/me\/inbox\/snapshot$/,
    capability: "read",
    auditOperation: "inboxSnapshot",
    workThreadAllowed: ["GET"],
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.marks",
    methods: ["GET"],
    pattern: /^\/api\/community\/users\/me\/marks$/,
    capability: "read",
    auditOperation: "markList",
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.profile",
    methods: ["GET", "PATCH"],
    pattern: /^\/api\/community\/users\/me\/profile$/,
    capability: "profile",
    auditOperation: (method) => (method === "PATCH" ? "profileBioUpdate" : null),
    requestTransform: (method) => (method === "PATCH" ? "piiJsonStrings" : undefined),
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.avatar",
    methods: ["POST"],
    pattern: /^\/api\/community\/users\/me\/avatar$/,
    capability: "profile",
    auditOperation: "profileAvatarUpdate",
    requestTransform: "piiAttachmentUpload",
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.notifications.list",
    methods: ["GET"],
    pattern: /^\/api\/community\/users\/me\/notifications$/,
    capability: "read",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.notifications.channel",
    methods: ["PUT", "DELETE"],
    pattern: /^\/api\/community\/users\/me\/notifications\/channel\/resolve$/,
    capability: "profile",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "users.notifications.server",
    methods: ["PUT", "DELETE"],
    pattern: /^\/api\/community\/users\/me\/notifications\/server\/resolve$/,
    capability: "profile",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },

  // ── Servers & invites ──────────────────────────────────────────────────
  {
    id: "servers.channels.all",
    methods: ["GET"],
    pattern: /^\/api\/community\/servers\/channels$/,
    capability: "server",
    auditOperation: "listChannels",
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.channels.one",
    methods: ["GET"],
    pattern: /^\/api\/community\/servers\/[^/]+\/channels$/,
    capability: "server",
    auditOperation: "listChannels",
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.members",
    methods: ["GET"],
    pattern: /^\/api\/community\/servers\/[^/]+\/members$/,
    capability: "server",
    auditOperation: "listMembers",
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.leave",
    methods: ["POST"],
    pattern: /^\/api\/community\/servers\/[^/]+\/leave$/,
    capability: "server",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.list",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/servers$/,
    capability: "server",
    auditOperation: null,
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "invites.join",
    methods: ["POST"],
    pattern: /^\/api\/community\/invites\/[^/]+\/join$/,
    capability: "server",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },

  // ── Friends ────────────────────────────────────────────────────────────
  {
    id: "friends.list",
    methods: ["GET"],
    pattern: /^\/api\/community\/friends\/(accepted|pending)$/,
    capability: "friend",
    auditOperation: "listFriends",
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "friends.blocked",
    methods: ["GET"],
    pattern: /^\/api\/community\/friends\/blocked$/,
    capability: "friend",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "friends.request",
    methods: ["POST"],
    pattern: /^\/api\/community\/friends\/request$/,
    capability: "friend",
    auditOperation: "friendRequest",
    locality: { kind: "cloud_only" },
  },
  {
    id: "friends.remove",
    methods: ["DELETE"],
    pattern: /^\/api\/community\/friends\/[^/]+$/,
    capability: "friend",
    auditOperation: "friendRemove",
    locality: { kind: "cloud_only" },
  },

  // ── Bots, platform feedback, schedule, pages ───────────────────────────
  {
    id: "bots.list",
    methods: ["GET"],
    pattern: /^\/api\/community\/bots$/,
    capability: "read",
    auditOperation: null,
    cloneReadAllowed: true,
    workThreadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.creationRequests",
    methods: ["POST"],
    pattern: /^\/api\/community\/bots\/creation-requests$/,
    capability: "send",
    auditOperation: null,
    workThreadAllowed: true,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "servers.setupRequests",
    methods: ["POST"],
    pattern: /^\/api\/community\/servers\/setup-requests$/,
    capability: "send",
    auditOperation: null,
    workThreadAllowed: true,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.me.webhooks.list",
    methods: ["GET"],
    pattern: /^\/api\/community\/bots\/me\/webhooks$/,
    capability: "read",
    auditOperation: "triggerList",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.me.webhooks.deliveries",
    methods: ["GET"],
    pattern: /^\/api\/community\/bots\/me\/webhooks\/[^/]+\/deliveries$/,
    capability: "read",
    auditOperation: "triggerDeliveries",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.me.webhooks.test",
    methods: ["POST"],
    pattern: /^\/api\/community\/bots\/me\/webhooks\/[^/]+\/test$/,
    capability: "send",
    auditOperation: "triggerTest",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.me.webhooks.imQr",
    methods: ["GET"],
    pattern: /^\/api\/community\/bots\/me\/webhooks\/[^/]+\/im-qr$/,
    capability: "read",
    auditOperation: "triggerQrStatus",
    locality: { kind: "cloud_only" },
  },
  {
    id: "bots.triggerRequests",
    methods: ["POST"],
    pattern: /^\/api\/community\/bots\/trigger-requests$/,
    capability: "send",
    auditOperation: "triggerRequest",
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "platform.feedback",
    methods: ["POST"],
    pattern: /^\/api\/community\/platform\/feedback$/,
    capability: "send",
    auditOperation: null,
    workThreadAllowed: true,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "schedule.events.collection",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/schedule\/events$/,
    capability: (method) => (method === "GET" ? "read" : "send"),
    auditOperation: (method) => (method === "GET" ? "scheduleList" : method === "POST" ? "scheduleCreate" : null),
    requestTransform: (method) => (method === "POST" ? "piiJsonStrings" : undefined),
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "schedule.events.item",
    methods: ["GET", "PATCH", "DELETE"],
    pattern: /^\/api\/community\/schedule\/events\/[^/]+$/,
    capability: (method) => (method === "GET" ? "read" : "send"),
    auditOperation: (method) => (
      method === "GET" ? "scheduleGet"
        : method === "PATCH" ? "scheduleUpdate"
        : method === "DELETE" ? "scheduleDelete"
        : null
    ),
    requestTransform: (method) => (method === "PATCH" ? "piiJsonStrings" : undefined),
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.doc.read",
    methods: ["GET"],
    pattern: /^\/api\/community\/pages\/[^/]+\/doc$/,
    capability: "read",
    auditOperation: null,
    cloneReadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.doc.write",
    methods: ["PUT"],
    pattern: /^\/api\/community\/pages\/[^/]+\/doc$/,
    capability: "send",
    auditOperation: null,
    workThreadAllowed: true,
    locality: { kind: "cloud_only" },
    requestTransform: "piiDocWrite",
    responseTransform: ["annotatePii"],
  },
  {
    id: "pages.state.read",
    methods: ["GET"],
    pattern: /^\/api\/community\/pages\/[^/]+\/state$/,
    capability: "read",
    auditOperation: null,
    cloneReadAllowed: true,
    workThreadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.state.write",
    methods: ["PUT"],
    pattern: /^\/api\/community\/pages\/[^/]+\/state$/,
    capability: "send",
    auditOperation: null,
    workThreadAllowed: true,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.cover",
    methods: ["PUT"],
    pattern: /^\/api\/community\/pages\/[^/]+\/cover$/,
    capability: "attach",
    auditOperation: null,
    workThreadAllowed: true,
    requestTransform: "piiAttachmentUpload",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.assets.upload",
    methods: ["POST"],
    pattern: /^\/api\/community\/pages\/[^/]+\/assets$/,
    capability: "attach",
    auditOperation: null,
    requestTransform: "piiAttachmentUpload",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.assets.read",
    methods: ["GET"],
    pattern: /^\/api\/community\/pages\/[^/]+\/assets\/[^/]+$/,
    capability: "read",
    auditOperation: null,
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.operations",
    methods: ["POST"],
    pattern: /^\/api\/community\/pages\/[^/]+\/operations$/,
    capability: "send",
    auditOperation: null,
    requestTransform: "piiJsonStrings",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.update",
    methods: ["PUT"],
    pattern: /^\/api\/community\/pages\/[^/]+$/,
    capability: "attach",
    auditOperation: null,
    workThreadAllowed: true,
    requestTransform: "piiPageUpload",
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.delete",
    methods: ["DELETE"],
    pattern: /^\/api\/community\/pages\/[^/]+$/,
    capability: "send",
    auditOperation: null,
    workThreadAllowed: true,
    locality: { kind: "cloud_only" },
  },
  {
    id: "pages.collection",
    methods: ["GET", "POST"],
    pattern: /^\/api\/community\/pages$/,
    capability: (method) => (method === "GET" ? "read" : "attach"),
    auditOperation: null,
    requestTransform: (method) => (method === "POST" ? "piiPageUpload" : undefined),
    cloneReadAllowed: true,
    workThreadAllowed: true,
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

function resolveCapabilityField(spec: ProxyRouteSpec, method: string): string | undefined {
  return typeof spec.capability === "function" ? spec.capability(method) : spec.capability;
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
          capability: resolveCapabilityField(spec, method),
          auditOperation: null,
          queryMismatchStatus: spec.exactUrl.queryMismatchStatus,
        };
      }
      if (spec.methods !== "*" && !spec.methods.includes(method)) {
        return {
          spec,
          params: {},
          capability: resolveCapabilityField(spec, method),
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
      capability: resolveCapabilityField(spec, method),
      auditOperation: resolveAuditField(spec, method),
      ...(requestTransform ? { requestTransform } : {}),
      ...(propertyMetadata ? { propertyMetadata } : {}),
    };
  }
  return null;
}

export function resolveProxyCapability(method: string, pathname: string): string | undefined {
  const matched = matchProxyRoute(method, pathname, pathname);
  if (!matched || matched.methodMismatchStatus || matched.queryMismatchStatus) return undefined;
  if (matched.spec.locality.kind === "denied" && matched.spec.capability === undefined) return undefined;
  return matched.capability;
}

export function resolveProxyAuditOperation(pathname: string, method?: string): string | null {
  const matched = matchProxyRoute(method ?? "GET", pathname, pathname);
  if (!matched || matched.methodMismatchStatus || matched.queryMismatchStatus) return null;
  return matched.auditOperation;
}

export function isWorkThreadPageArchiveWrite(
  specId: string | undefined,
  method: string | undefined,
): boolean {
  return (specId === "pages.collection" && method === "POST")
    || (specId === "pages.update" && method === "PUT");
}

export function resolveProxyRoute(pathname: string, method?: string, requestUrl = pathname) {
  const matched = matchProxyRoute(method ?? "GET", pathname, requestUrl);
  return {
    matched,
    capability: matched && !matched.methodMismatchStatus && !matched.queryMismatchStatus ? matched.capability : undefined,
    auditOperation: matched && !matched.methodMismatchStatus && !matched.queryMismatchStatus ? matched.auditOperation : null,
    propertyMetadata: matched?.propertyMetadata,
  };
}
