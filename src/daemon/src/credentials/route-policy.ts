import { isEmailReplyRef } from "@alook/shared/email-trigger-contract";
import type { ProxyOwnerIngressPolicy } from "../auth/daemon-gateway.js";
import {
  LOCAL_CLONES_PATH,
  LOCAL_COMPUTER_PATH,
  LOCAL_MAIL_PATH,
  LOCAL_MEMORY_COMMIT_PATH,
  LOCAL_PII_PATH,
  LOCAL_TRIGGERS_PATH,
} from "./local-paths.js";

export const communityProxyRoutes = {
  channelMessages: (channelId: string) => `/api/community/channels/${channelId}/messages`,
  externalSend: "/api/community/messages/external-send",
  messageForward: "/api/community/messages/forward",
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
const MODEL_DISCOVERY_WAIT_TIMEOUT_MS = 55_000;

type LocalHandlerId =
  | "memoryCommit"
  | "piiLocal"
  | "clonesManage"
  | "clonesChat"
  | "computerLocal"
  | "mailLocal"
  | "triggersLocal"
  | "localExternalSend"
  | "machineInfo"
  | "machineModels"
  | "machineDiscoverModels";

type RequestTransform =
  | "piiSend"
  | "piiForward"
  | "piiExternalSend"
  | "piiDocWrite"
  | "piiAttachmentUpload"
  | "piiJsonStrings"
  | "piiPageUpload";
type ResponseTransform = "syncChannelFollow" | "ingestLocalWakes";
type ResponseObserver = "inboxPull" | "inboxAck" | "selfUploadCache";

export interface LocalityPredicateContext {
  method: string;
  pathname: string;
  url: URL;
  params: Readonly<Record<string, string>>;
  machineId?: string;
  externalRef?: string;
  hasLocalMachineService?: boolean;
}

type RouteLocality =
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
  /** Main-bot-only method gate (static main-only route IDs live in `MAIN_ONLY_ROUTE_IDS`). */
  mainOnly?: (method: string) => boolean;
  /** Clone write/ack route restricted to the clone's bound Owner DM thread. */
  channelScoped?: "send" | "property" | "rename" | "ack" | "schedule";
  requestTransform?: RequestTransform | ((method: string) => RequestTransform | undefined);
  responseTransform?: readonly ResponseTransform[];
  responseObserver?: ResponseObserver;
  ownerIngress: ProxyOwnerIngressPolicy;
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

type RouteBuilderExtra = Omit<
  ProxyRouteSpec,
  "id" | "methods" | "pattern" | "capability" | "locality" | "ownerIngress"
>;

function cloudRoute(
  id: string,
  methods: readonly string[],
  pattern: RegExp,
  capability: ProxyRouteSpec["capability"],
  ownerIngress: ProxyOwnerIngressPolicy,
  extra?: RouteBuilderExtra,
): ProxyRouteSpec {
  return {
    id,
    methods,
    pattern,
    capability,
    auditOperation: null,
    ownerIngress,
    ...extra,
    locality: { kind: "cloud_only" },
  };
}

function localRoute(
  id: string,
  methods: readonly string[],
  pattern: RegExp,
  handler: LocalHandlerId,
  capability: ProxyRouteSpec["capability"],
  ownerIngress: ProxyOwnerIngressPolicy,
  extra?: RouteBuilderExtra,
): ProxyRouteSpec {
  return {
    id,
    methods,
    pattern,
    capability,
    auditOperation: null,
    ownerIngress,
    ...extra,
    locality: { kind: "local_only", handler },
  };
}

function deniedRoute(
  id: string,
  pattern: RegExp,
  status: 403 | 404 | 410,
  code: string,
  error: string,
  capability?: ProxyRouteSpec["capability"],
): ProxyRouteSpec {
  return {
    id,
    methods: "*",
    pattern,
    ...(capability !== undefined ? { capability } : {}),
    auditOperation: null,
    ownerIngress: "public_or_self_state",
    locality: { kind: "denied", status, code, error },
  };
}

function selfMachineRoute(
  id: string,
  methods: readonly string[],
  pattern: RegExp,
  handler: LocalHandlerId,
  cloudTimeoutMs?: (url: URL) => number,
): ProxyRouteSpec {
  return {
    id,
    methods,
    pattern,
    params: (match) => ({ id: decodeSegment(match[1]!) }),
    capability: "read",
    auditOperation: null,
    ownerIngress: "public_or_self_state",
    locality: {
      kind: "local_first",
      shouldHandleLocally: isSelfMachine,
      handler,
      ...(cloudTimeoutMs ? { cloudTimeoutMs } : {}),
    },
  };
}

function localMailRoute(
  id: string,
  method: "GET" | "POST",
  suffix: string,
  extra?: Partial<Pick<ProxyRouteSpec, "params" | "auditOperation">>,
): ProxyRouteSpec {
  return localRoute(
    id,
    [method],
    new RegExp(`^${escapeRegExp(LOCAL_MAIL_PATH)}${suffix}$`),
    "mailLocal",
    method === "GET" ? "read" : "send",
    "public_or_self_state",
    extra,
  );
}

function localTriggerRoute(
  id: string, method: "GET" | "POST" | "PATCH" | "DELETE", suffix: string, withId = false,
): ProxyRouteSpec {
  return localRoute(
    id, [method], new RegExp(`^${LOCAL_TRIGGERS_RE}${suffix}$`), "triggersLocal",
    method === "GET" ? "read" : "send", "public_or_self_state", withId ? { params: decodeTriggerId } : undefined,
  );
}

const LOCAL_CLONES_RE = escapeRegExp(LOCAL_CLONES_PATH);
const LOCAL_TRIGGERS_RE = escapeRegExp(LOCAL_TRIGGERS_PATH);
const decodeHandle = (match: RegExpExecArray) => ({ handle: decodeSegment(match[1]!) });
const decodeTriggerId = (match: RegExpExecArray) => ({ id: decodeSegment(match[1]!) });
const decodeChannelId = (match: RegExpExecArray) => ({ channelId: decodeSegment(match[1]!) });
const getReadElseSend = (method: string) => (method === "GET" ? "read" : "send");
const nonGetMainOnly = (method: string) => method !== "GET";
const methodAudit = (map: Readonly<Record<string, string>>) => (method: string) => map[method] ?? null;
const PUB: ProxyOwnerIngressPolicy = "public_or_self_state";

export const PROXY_ROUTE_TABLE: readonly ProxyRouteSpec[] = [
  // ── Local-only daemon routes (`/__alook/local/*`) ──────────────────────
  localRoute(
    "local.memoryCommit",
    ["POST"],
    new RegExp(`^${escapeRegExp(LOCAL_MEMORY_COMMIT_PATH)}$`),
    "memoryCommit",
    "send",
    PUB,
    { exactUrl: { path: LOCAL_MEMORY_COMMIT_PATH, queryMismatchStatus: 405, methodMismatchStatus: 405 } },
  ),
  localRoute(
    "local.pii",
    ["GET", "POST"],
    new RegExp(`^${escapeRegExp(LOCAL_PII_PATH)}$`),
    "piiLocal",
    getReadElseSend,
    PUB,
  ),
  localRoute(
    "local.computer",
    ["POST"],
    new RegExp(`^${escapeRegExp(LOCAL_COMPUTER_PATH)}$`),
    "computerLocal",
    "read",
    PUB,
    {
      exactUrl: {
        path: LOCAL_COMPUTER_PATH,
        allowedQueryKeys: ["machine"],
        queryMismatchStatus: 405,
        methodMismatchStatus: 405,
      },
    },
  ),
  localRoute(
    "local.clones.messages",
    ["GET", "POST"],
    new RegExp(`^${LOCAL_CLONES_RE}/messages$`),
    "clonesChat",
    "read",
    PUB,
  ),
  localRoute("local.clones.members", ["GET"], new RegExp(`^${LOCAL_CLONES_RE}/members$`), "clonesChat", "read", PUB),
  localRoute("local.clones.list", ["GET"], new RegExp(`^${LOCAL_CLONES_RE}$`), "clonesManage", "read", PUB),
  localRoute("local.clones.create", ["POST"], new RegExp(`^${LOCAL_CLONES_RE}$`), "clonesManage", "send", PUB),
  localRoute("local.clones.deleted", ["GET"], new RegExp(`^${LOCAL_CLONES_RE}/deleted$`), "clonesManage", "read", PUB),
  localRoute(
    "local.clones.recover",
    ["POST"],
    new RegExp(`^${LOCAL_CLONES_RE}/([^/]+)/recover$`),
    "clonesManage",
    "send",
    PUB,
    { params: decodeHandle },
  ),
  localRoute(
    "local.clones.delete", ["DELETE"], new RegExp(`^${LOCAL_CLONES_RE}/([^/]+)$`), "clonesManage", "send", PUB,
    { params: decodeHandle },
  ),
  localMailRoute("local.mail.accounts", "GET", "/accounts"),
  localMailRoute("local.mail.messages", "GET", "/messages"),
  localMailRoute("local.mail.message", "GET", "/messages/([^/]+)", {
    params: (match) => ({ mailRef: decodeSegment(match[1]!) }),
  }),
  localMailRoute("local.mail.drafts", "POST", "/drafts", { auditOperation: "send" }),
  localMailRoute("local.mail.send", "POST", "/send", { auditOperation: "send" }),
  localTriggerRoute("local.triggers.list", "GET", ""),
  localTriggerRoute("local.triggers.add", "POST", ""),
  localTriggerRoute("local.triggers.testDraft", "POST", "/test"),
  localTriggerRoute("local.triggers.detail", "GET", "/([^/]+)", true),
  localTriggerRoute("local.triggers.update", "PATCH", "/([^/]+)", true),
  localTriggerRoute("local.triggers.delete", "DELETE", "/([^/]+)", true),
  localTriggerRoute("local.triggers.start", "POST", "/([^/]+)/start", true),
  localTriggerRoute("local.triggers.stop", "POST", "/([^/]+)/stop", true),
  localTriggerRoute("local.triggers.test", "POST", "/([^/]+)/test", true),
  deniedRoute("local.deniedFallback", /^\/__alook\/local(?:\/|$)/, 404, "not_found", "unknown local route"),

  // ── Explicitly denied `/api/community/*` routes ────────────────────────
  deniedRoute(
    "denied.nap",
    /^\/api\/community\/bots\/me\/nap(?:\/|$)/,
    410,
    "command_removed",
    "nap was removed; use local commit to record a memory review",
  ),
  deniedRoute(
    "denied.botPii",
    /^\/api\/community\/bots\/[^/]+\/pii\/?$/,
    403,
    "forbidden",
    "PII management requires a human owner session",
  ),

  // ── Machines: self-machine `local_first`, owner list `cloud_only`, rest 403
  cloudRoute("machines.list", ["GET"], /^\/api\/community\/machines$/, "read", PUB),
  selfMachineRoute("machines.info", ["GET"], /^\/api\/community\/machines\/([^/]+)$/, "machineInfo"),
  selfMachineRoute("machines.models", ["GET"], /^\/api\/community\/machines\/([^/]+)\/models$/, "machineModels"),
  selfMachineRoute(
    "machines.discoverModels",
    ["POST"],
    /^\/api\/community\/machines\/([^/]+)\/discover-models$/,
    "machineDiscoverModels",
    (url) => (url.searchParams.get("wait") === "1" ? MODEL_DISCOVERY_WAIT_TIMEOUT_MS : DEFAULT_UPSTREAM_TIMEOUT_MS),
  ),
  deniedRoute(
    "machines.denied",
    /^\/api\/community\/machines(?:\/|$)/,
    403,
    "forbidden",
    "Machine management is not available to bots",
    "read",
  ),

  // ── External IM send (`local_first` for `ext_wx_*`, `cloud_only` otherwise)
  {
    id: "messages.externalSend",
    methods: ["POST"],
    pattern: /^\/api\/community\/messages\/external-send$/,
    capability: "send",
    auditOperation: "send",
    requestTransform: "piiExternalSend",
    ownerIngress: "public_or_self_state",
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
  cloudRoute("messages.forward", ["POST"], /^\/api\/community\/messages\/forward$/, "send", PUB, {
    auditOperation: "send",
    requestTransform: "piiForward",
    responseTransform: ["ingestLocalWakes"],
  }),

  // ── Channel messages & attachments (strictly `cloud_only`) ─────────────
  cloudRoute("channels.messages.seq", ["GET"], /^\/api\/community\/channels\/([^/]+)\/messages\/seq\/[^/]+$/, "read",
    "owner_sanitized_history", {
      params: decodeChannelId, auditOperation: "resolve",
    }),
  cloudRoute("channels.messages.send", ["POST"], /^\/api\/community\/channels\/([^/]+)\/messages\/?$/, "send", PUB, {
    params: decodeChannelId,
    auditOperation: "send",
    channelScoped: "send",
    requestTransform: "piiSend",
    responseTransform: ["ingestLocalWakes"],
  }),
  cloudRoute("channels.messages.read", ["GET"], /^\/api\/community\/channels\/([^/]+)\/messages\/?$/, "read",
    "owner_sanitized_history", {
      params: decodeChannelId, auditOperation: "read",
    }),
  cloudRoute(
    "channels.attachments.download",
    ["GET", "POST"],
    /^\/api\/community\/channels\/([^/]+)\/attachments\/([^/]+)\/?$/,
    "attach",
    PUB,
    {
      params: (match) => ({ channelId: decodeSegment(match[1]!), attachmentId: decodeSegment(match[2]!) }),
      auditOperation: "attachmentDownload",
      mainOnly: nonGetMainOnly,
    },
  ),
  cloudRoute(
    "channels.attachments.upload",
    ["POST"],
    /^\/api\/community\/channels\/([^/]+)\/attachments\/?$/,
    "attach",
    PUB,
    {
      params: decodeChannelId,
      auditOperation: "attachmentUpload",
      channelScoped: "send",
      requestTransform: "piiAttachmentUpload",
      responseObserver: "selfUploadCache",
    },
  ),
  cloudRoute(
    "channels.members",
    ["GET", "DELETE"],
    /^\/api\/community\/channels\/[^/]+\/members(?:\/self)?$/,
    "server",
    PUB,
    {
      auditOperation: methodAudit({ GET: "channelMember" }),
      mainOnly: nonGetMainOnly,
    },
  ),
  cloudRoute(
    "channels.participants.self",
    ["DELETE"],
    /^\/api\/community\/channels\/[^/]+\/participants\/self$/,
    "server",
    PUB,
  ),
  cloudRoute("channels.create", ["POST"], /^\/api\/community\/channels$/, "server", PUB, {
    auditOperation: "createChannel",
    requestTransform: "piiJsonStrings",
  }),
  cloudRoute("channels.rename", ["PATCH"], /^\/api\/community\/channels\/resolve$/, "send", PUB, {
    channelScoped: "rename",
    requestTransform: "piiJsonStrings",
  }),

  // ── Messages (properties, reactions, hydrate) ──────────────────────────
  cloudRoute(
    "messages.properties",
    ["GET", "PUT", "DELETE"],
    /^\/api\/community\/messages\/([^/]+)\/properties$/,
    getReadElseSend,
    PUB,
    {
      params: (match) => ({ messageId: decodeSegment(match[1]!) }),
      auditOperation: methodAudit({
        GET: "messagePropertyList",
        PUT: "messagePropertySet",
        DELETE: "messagePropertyRemove",
      }),
      propertyAuditQuery: true,
      channelScoped: "property",
      requestTransform: (method) => (method === "PUT" ? "piiJsonStrings" : undefined),
      responseTransform: ["syncChannelFollow"],
    },
  ),
  cloudRoute("messages.resolve", ["GET"], /^\/api\/community\/messages\/[^/]+$/, "read",
    "owner_sanitized_history", { auditOperation: "resolve" }),

  // ── Users (inbox, marks, profile, avatar) ──────────────────────────────
  cloudRoute("users.inbox.pull", ["POST"], /^\/api\/community\/users\/me\/inbox\/pull$/, "read",
    "owner_signed_messages_inbox", {
      auditOperation: "inboxPull",
      responseObserver: "inboxPull",
    }),
  cloudRoute("users.inbox.ack", ["POST"], /^\/api\/community\/users\/me\/inbox\/ack$/, "send", PUB, {
    channelScoped: "ack",
    responseObserver: "inboxAck",
  }),
  cloudRoute("users.inbox.snapshot", ["GET", "POST"], /^\/api\/community\/users\/me\/inbox\/snapshot$/, "read", PUB, {
    auditOperation: "inboxSnapshot",
  }),
  cloudRoute("users.marks", ["GET"], /^\/api\/community\/users\/me\/marks$/, "read",
    "owner_sanitized_history", { auditOperation: "markList" }),
  cloudRoute("users.profile", ["GET", "PATCH"], /^\/api\/community\/users\/me\/profile$/, "profile", PUB, {
    auditOperation: methodAudit({ PATCH: "profileBioUpdate" }),
    requestTransform: (method) => (method === "PATCH" ? "piiJsonStrings" : undefined),
  }),
  cloudRoute("users.avatar", ["POST"], /^\/api\/community\/users\/me\/avatar$/, "profile", PUB, {
    auditOperation: "profileAvatarUpdate",
    requestTransform: "piiAttachmentUpload",
  }),
  cloudRoute("users.notifications.list", ["GET"], /^\/api\/community\/users\/me\/notifications$/, "read", PUB),
  cloudRoute(
    "users.notifications.channel",
    ["PUT", "DELETE"],
    /^\/api\/community\/users\/me\/notifications\/channel\/resolve$/,
    "profile",
    PUB,
  ),
  cloudRoute(
    "users.notifications.server",
    ["PUT", "DELETE"],
    /^\/api\/community\/users\/me\/notifications\/server\/resolve$/,
    "profile",
    PUB,
  ),

  // ── Servers & invites ──────────────────────────────────────────────────
  cloudRoute("servers.channels.all", ["GET"], /^\/api\/community\/servers\/channels$/, "server", PUB, {
    auditOperation: "listChannels",
  }),
  cloudRoute("servers.channels.one", ["GET"], /^\/api\/community\/servers\/[^/]+\/channels$/, "server", PUB, {
    auditOperation: "listChannels",
  }),
  cloudRoute("servers.members", ["GET"], /^\/api\/community\/servers\/[^/]+\/members$/, "server", PUB, {
    auditOperation: "listMembers",
  }),
  cloudRoute(
    "servers.categories.create",
    ["POST"],
    /^\/api\/community\/servers\/[^/]+\/categories$/,
    "server",
    PUB,
    {
      auditOperation: "createCategory",
      requestTransform: "piiJsonStrings",
    },
  ),
  cloudRoute("servers.leave", ["POST"], /^\/api\/community\/servers\/[^/]+\/leave$/, "server", PUB),
  cloudRoute("servers.list", ["GET", "POST"], /^\/api\/community\/servers$/, "server", PUB, {
    mainOnly: nonGetMainOnly,
  }),
  cloudRoute("invites.join", ["POST"], /^\/api\/community\/invites\/[^/]+\/join$/, "server", PUB),

  // ── Friends ────────────────────────────────────────────────────────────
  cloudRoute("friends.list", ["GET"], /^\/api\/community\/friends\/(accepted|pending)$/, "friend", PUB, {
    auditOperation: "listFriends",
  }),
  cloudRoute("friends.blocked", ["GET"], /^\/api\/community\/friends\/blocked$/, "friend", PUB),
  cloudRoute("friends.request", ["POST"], /^\/api\/community\/friends\/request$/, "friend", PUB, {
    auditOperation: "friendRequest",
  }),
  cloudRoute("friends.remove", ["DELETE"], /^\/api\/community\/friends\/[^/]+$/, "friend", PUB, {
    auditOperation: "friendRemove",
  }),

  // ── Bots, platform feedback, schedule, pages ───────────────────────────
  cloudRoute("bots.list", ["GET"], /^\/api\/community\/bots$/, "read", PUB),
  cloudRoute("bots.creationRequests", ["POST"], /^\/api\/community\/bots\/creation-requests$/, "send", PUB, {
    requestTransform: "piiJsonStrings",
  }),
  cloudRoute("servers.setupRequests", ["POST"], /^\/api\/community\/servers\/setup-requests$/, "send", PUB, {
    requestTransform: "piiJsonStrings",
  }),
  cloudRoute("bots.me.webhooks.list", ["GET"], /^\/api\/community\/bots\/me\/webhooks$/, "read",
    "owner_clamped_sync", { auditOperation: "triggerList" }),
  cloudRoute(
    "bots.me.webhooks.deliveries",
    ["GET"],
    /^\/api\/community\/bots\/me\/webhooks\/[^/]+\/deliveries$/,
    "read",
    PUB,
    { auditOperation: "triggerDeliveries" },
  ),
  cloudRoute("bots.me.webhooks.test", ["POST"], /^\/api\/community\/bots\/me\/webhooks\/[^/]+\/test$/, "send", PUB, {
    auditOperation: "triggerTest",
  }),
  cloudRoute("bots.me.webhooks.imQr", ["GET"], /^\/api\/community\/bots\/me\/webhooks\/[^/]+\/im-qr$/, "read", PUB, {
    auditOperation: "triggerQrStatus",
  }),
  cloudRoute("bots.triggerRequests", ["POST"], /^\/api\/community\/bots\/trigger-requests$/, "send", PUB, {
    auditOperation: "triggerRequest",
    requestTransform: "piiJsonStrings",
  }),
  cloudRoute("platform.feedback", ["POST"], /^\/api\/community\/platform\/feedback$/, "send", PUB, {
    requestTransform: "piiJsonStrings",
  }),
  cloudRoute("schedule.events.collection", ["GET", "POST"], /^\/api\/community\/schedule\/events$/, getReadElseSend,
    PUB, {
      auditOperation: methodAudit({ GET: "scheduleList", POST: "scheduleCreate" }),
      channelScoped: "schedule",
      requestTransform: (method) => (method === "POST" ? "piiJsonStrings" : undefined),
    }),
  cloudRoute(
    "schedule.events.item",
    ["GET", "PATCH", "DELETE"],
    /^\/api\/community\/schedule\/events\/[^/]+$/,
    getReadElseSend,
    PUB,
    {
      auditOperation: methodAudit({ GET: "scheduleGet", PATCH: "scheduleUpdate", DELETE: "scheduleDelete" }),
      mainOnly: nonGetMainOnly,
      requestTransform: (method) => (method === "PATCH" ? "piiJsonStrings" : undefined),
    },
  ),
  cloudRoute("pages.doc.read", ["GET"], /^\/api\/community\/pages\/[^/]+\/doc$/, "read", PUB),
  cloudRoute("pages.doc.write", ["PUT"], /^\/api\/community\/pages\/[^/]+\/doc$/, "send", PUB, {
    requestTransform: "piiDocWrite",
  }),
  cloudRoute("pages.state.read", ["GET"], /^\/api\/community\/pages\/[^/]+\/state$/, "read", PUB),
  cloudRoute("pages.state.write", ["PUT"], /^\/api\/community\/pages\/[^/]+\/state$/, "send", PUB, {
    requestTransform: "piiJsonStrings",
  }),
  cloudRoute("pages.cover", ["PUT"], /^\/api\/community\/pages\/[^/]+\/cover$/, "attach", PUB, {
    requestTransform: "piiAttachmentUpload",
  }),
  cloudRoute("pages.cover.read", ["GET"], /^\/api\/community\/pages\/[^/]+\/cover$/, "read", PUB),
  cloudRoute("pages.assets.upload", ["POST"], /^\/api\/community\/pages\/[^/]+\/assets$/, "attach", PUB, {
    requestTransform: "piiAttachmentUpload",
  }),
  cloudRoute("pages.assets.read", ["GET"], /^\/api\/community\/pages\/[^/]+\/assets\/[^/]+$/, "read", PUB),
  cloudRoute("pages.operations", ["POST"], /^\/api\/community\/pages\/[^/]+\/operations$/, "send", PUB, {
    requestTransform: "piiJsonStrings",
  }),
  cloudRoute("pages.update", ["PUT"], /^\/api\/community\/pages\/[^/]+$/, "attach", PUB, {
    requestTransform: "piiPageUpload",
  }),
  cloudRoute("pages.delete", ["DELETE"], /^\/api\/community\/pages\/[^/]+$/, "send", PUB),
  cloudRoute(
    "pages.collection",
    ["GET", "POST"],
    /^\/api\/community\/pages$/,
    (method) => (method === "GET" ? "read" : "attach"),
    PUB,
    { requestTransform: (method) => (method === "POST" ? "piiPageUpload" : undefined) },
  ),

  // ── Fail-closed `/api` fallback ────────────────────────────────────────
  deniedRoute("api.deniedFallback", /^\/api(?:\/|$)/, 404, "not_found", "unknown API route"),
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

const MAIN_ONLY_ROUTE_IDS = new Set([
  "local.memoryCommit", "local.pii", "local.clones.create", "local.clones.deleted",
  "local.clones.recover", "local.clones.delete", "messages.externalSend", "messages.forward",
  "channels.participants.self", "channels.create", "users.inbox.snapshot", "users.profile", "users.avatar",
  "servers.categories.create", "servers.leave", "invites.join", "bots.triggerRequests", "platform.feedback",
  "pages.delete", "machines.discoverModels",
]);

export function isMainOnlyRoute(spec: ProxyRouteSpec, method: string): boolean {
  if (spec.mainOnly?.(method) || MAIN_ONLY_ROUTE_IDS.has(spec.id)) return true;
  return spec.id.startsWith("local.mail.")
    || spec.id.startsWith("local.triggers.")
    || spec.id.startsWith("users.notifications.")
    || spec.id.startsWith("friends.")
    || spec.id.startsWith("bots.me.webhooks.");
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
