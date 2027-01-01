import { isEmailReplyRef } from "@alook/shared/email-trigger-contract";
import type { ProxyOwnerIngressPolicy } from "../auth/daemon-gateway.js";
import type { BotCapability } from "./credential-broker.js";
import {
  LOCAL_CLONES_PATH,
  LOCAL_COMPUTER_PATH,
  LOCAL_MAIL_PATH,
  LOCAL_MEMORY_COMMIT_PATH,
  LOCAL_PII_PATH,
  LOCAL_TRIGGERS_PATH,
} from "./local-paths.js";

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 20_000;
const MODEL_DISCOVERY_WAIT_TIMEOUT_MS = 55_000;

type RouteAudience = "main_only" | "main_and_clone";

type LocalPiiPolicy =
  | { mode: "none"; exemptionReason: string }
  | { mode: "handler_managed"; rationale: string }
  | { mode: "request_transform"; transform: RequestTransform };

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
  | { kind: "local_only" }
  | {
      kind: "local_first";
      shouldHandleLocally: (ctx: LocalityPredicateContext) => boolean;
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
  capability?: string | ((method: string) => string | undefined);
  audience?: RouteAudience;
  auditOperation?: string | null | ((method: string) => string | null);
  outboundSync?: boolean;
  propertyAuditQuery?: boolean;
  locality: RouteLocality;
  localPiiPolicy?: LocalPiiPolicy;
  /** Main-bot-only method gate for cloud routes (local routes declare explicit `audience`). */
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

function decodeRouteSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function compileRoutePath(routePath: string): {
  pattern: RegExp;
  params?: (match: RegExpExecArray) => Record<string, string>;
} {
  const names: string[] = [];
  const body = routePath
    .split("/")
    .map((seg) => (seg.startsWith(":") && seg.length > 1
      ? (names.push(seg.slice(1)), "([^/]+)")
      : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  const pattern = new RegExp(`^${body}$`);
  return names.length === 0
    ? { pattern }
    : { pattern, params: (m) => Object.fromEntries(names.map((n, i) => [n, decodeRouteSegment(m[i + 1]!)])) };
}

function localRoute(
  id: string,
  methods: readonly string[],
  routePath: string,
  capability: BotCapability | ((method: string) => BotCapability | undefined),
  audience: RouteAudience,
  localPiiPolicy: LocalPiiPolicy,
  ownerIngress: ProxyOwnerIngressPolicy,
  extra?: Partial<Pick<ProxyRouteSpec, "exactUrl" | "auditOperation" | "outboundSync">> & {
    shouldHandleLocally?: (ctx: LocalityPredicateContext) => boolean;
    cloudTimeoutMs?: (url: URL) => number;
  },
): ProxyRouteSpec {
  const { pattern, params } = compileRoutePath(routePath);
  const { shouldHandleLocally, cloudTimeoutMs, ...rest } = extra ?? {};
  const locality: RouteLocality = shouldHandleLocally
    ? { kind: "local_first", shouldHandleLocally, ...(cloudTimeoutMs ? { cloudTimeoutMs } : {}) }
    : { kind: "local_only" };
  return {
    id, methods, pattern, ...(params ? { params } : {}), capability, audience, localPiiPolicy,
    ...(localPiiPolicy.mode === "request_transform" ? { requestTransform: localPiiPolicy.transform } : {}),
    auditOperation: null, ownerIngress, ...rest, locality,
  };
}

const decodeChannelId = (match: RegExpExecArray) => ({ channelId: decodeRouteSegment(match[1]!) });
const getReadElseSend = (method: string) => (method === "GET" ? "read" : "send");
const nonGetMainOnly = (method: string) => method !== "GET";
const methodAudit = (map: Readonly<Record<string, string>>) => (method: string) => map[method] ?? null;
const PUB: ProxyOwnerIngressPolicy = "public_or_self_state";
const isSelfMachine = (ctx: LocalityPredicateContext): boolean =>
  ctx.params.id === "self" || Boolean(ctx.hasLocalMachineService && ctx.machineId && ctx.params.id === ctx.machineId);

const CLONES_PII: LocalPiiPolicy = {
  mode: "none", exemptionReason: "Host-local clone lifecycle and /.local/clones chat; never leaves this machine.",
};
const MAIL_READ_PII: LocalPiiPolicy = {
  mode: "none", exemptionReason: "Read-only local Gmail metadata/message retrieval.",
};
const MAIL_WRITE_PII: LocalPiiPolicy = {
  mode: "handler_managed",
  rationale: "enforceEmailPii scans subject, text, recipients, and attachments before draft/send.",
};
const TRIGGERS_PII: LocalPiiPolicy = {
  mode: "none", exemptionReason: "Local script trigger management; scripts and state stay on host.",
};

export const PROXY_ROUTE_TABLE: readonly ProxyRouteSpec[] = [
  // ── Local-only daemon routes (`/__alook/local/*`, mandatory audience + PII policy) ──
  localRoute("local.memoryCommit", ["POST"], LOCAL_MEMORY_COMMIT_PATH, "send", "main_only",
    { mode: "none", exemptionReason: "Local daemon memory commit log; never leaves the host." }, PUB,
    { exactUrl: { path: LOCAL_MEMORY_COMMIT_PATH, queryMismatchStatus: 405, methodMismatchStatus: 405 } }),
  localRoute("local.pii", ["GET", "POST"], LOCAL_PII_PATH, getReadElseSend, "main_only",
    { mode: "none", exemptionReason: "Local PII rule management endpoint; never leaves host." }, PUB),
  localRoute("local.computer", ["POST"], LOCAL_COMPUTER_PATH, "read", "main_and_clone",
    { mode: "handler_managed", rationale: "proxy-local-computer.ts scans computer payloads and screenshots." }, PUB, {
      exactUrl: {
        path: LOCAL_COMPUTER_PATH, allowedQueryKeys: ["machine"],
        queryMismatchStatus: 405, methodMismatchStatus: 405,
      },
    }),
  ...([
    ["local.clones.messages", ["GET", "POST"], "/messages", "read", "main_and_clone"],
    ["local.clones.members", ["GET"], "/members", "read", "main_and_clone"],
    ["local.clones.list", ["GET"], "", "read", "main_and_clone"],
    ["local.clones.create", ["POST"], "", "send", "main_only"],
    ["local.clones.deleted", ["GET"], "/deleted", "read", "main_only"],
    ["local.clones.recover", ["POST"], "/:handle/recover", "send", "main_only"],
    ["local.clones.delete", ["DELETE"], "/:handle", "send", "main_only"],
  ] as const).map(([id, methods, suffix, cap, aud]) =>
    localRoute(id, methods, `${LOCAL_CLONES_PATH}${suffix}`, cap, aud, CLONES_PII, PUB)),
  ...([
    ["local.mail.accounts", "GET", "/accounts", false],
    ["local.mail.messages", "GET", "/messages", false],
    ["local.mail.message", "GET", "/messages/:mailRef", false],
    ["local.mail.drafts", "POST", "/drafts", false],
    ["local.mail.send", "POST", "/send", true],
  ] as const).map(([id, m, suffix, sync]) =>
    localRoute(id, [m], `${LOCAL_MAIL_PATH}${suffix}`, m === "GET" ? "read" : "send", "main_only",
      m === "GET" ? MAIL_READ_PII : MAIL_WRITE_PII, PUB,
      m === "POST" ? { auditOperation: "send", ...(sync ? { outboundSync: true } : {}) } : undefined)),
  ...([
    ["local.triggers.list", "GET", ""],
    ["local.triggers.add", "POST", ""],
    ["local.triggers.testDraft", "POST", "/test"],
    ["local.triggers.detail", "GET", "/:id"],
    ["local.triggers.update", "PATCH", "/:id"],
    ["local.triggers.delete", "DELETE", "/:id"],
    ["local.triggers.start", "POST", "/:id/start"],
    ["local.triggers.stop", "POST", "/:id/stop"],
    ["local.triggers.test", "POST", "/:id/test"],
  ] as const).map(([id, m, suffix]) =>
    localRoute(id, [m], `${LOCAL_TRIGGERS_PATH}${suffix}`, m === "GET" ? "read" : "send",
      "main_only", TRIGGERS_PII, PUB)),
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
  localRoute("machines.info", ["GET"], "/api/community/machines/:id", "read", "main_and_clone",
    { mode: "none", exemptionReason: "Read-only local machine runtime info." }, PUB,
    { shouldHandleLocally: isSelfMachine }),
  localRoute("machines.models", ["GET"], "/api/community/machines/:id/models", "read", "main_and_clone",
    { mode: "none", exemptionReason: "Read-only local machine model catalog." }, PUB,
    { shouldHandleLocally: isSelfMachine }),
  localRoute("machines.discoverModels", ["POST"], "/api/community/machines/:id/discover-models",
    "read", "main_only",
    { mode: "none", exemptionReason: "Control-plane model discovery trigger ({ runtimeIds?, force? }); no text." },
    PUB, {
      shouldHandleLocally: isSelfMachine,
      cloudTimeoutMs: (url) =>
        url.searchParams.get("wait") === "1" ? MODEL_DISCOVERY_WAIT_TIMEOUT_MS : DEFAULT_UPSTREAM_TIMEOUT_MS,
    }),
  deniedRoute(
    "machines.denied",
    /^\/api\/community\/machines(?:\/|$)/,
    403,
    "forbidden",
    "Machine management is not available to bots",
    "read",
  ),

  // ── External IM send (`local_first` for `ext_wx_*`/email, `cloud_only` otherwise)
  localRoute("messages.externalSend", ["POST"], "/api/community/messages/external-send", "send", "main_only",
    { mode: "request_transform", transform: "piiExternalSend" }, PUB, {
      shouldHandleLocally: (ctx) =>
        Boolean(ctx.externalRef && (ctx.externalRef.startsWith("ext_wx_") || isEmailReplyRef(ctx.externalRef))),
      auditOperation: "send", outboundSync: true,
    }),
  cloudRoute("messages.forward", ["POST"], /^\/api\/community\/messages\/forward$/, "send", PUB, {
    auditOperation: "send",
    outboundSync: true,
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
    outboundSync: true,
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
      params: (match) => ({ channelId: decodeRouteSegment(match[1]!), attachmentId: decodeRouteSegment(match[2]!) }),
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
      params: (match) => ({ messageId: decodeRouteSegment(match[1]!) }),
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
  cloudRoute("pages.kv.read", ["GET"], /^\/api\/community\/pages\/[^/]+\/kv$/, "read", PUB),
  cloudRoute("pages.kv.write", ["POST"], /^\/api\/community\/pages\/[^/]+\/kv$/, "send", PUB, {
    requestTransform: "piiJsonStrings",
  }),
  cloudRoute("pages.cover", ["PUT"], /^\/api\/community\/pages\/[^/]+\/cover$/, "attach", PUB, {
    requestTransform: "piiAttachmentUpload",
  }),
  cloudRoute("pages.cover.read", ["GET"], /^\/api\/community\/pages\/[^/]+\/cover$/, "read", PUB),
  cloudRoute("pages.assets.list", ["GET"], /^\/api\/community\/pages\/[^/]+\/assets$/, "read", PUB),
  cloudRoute("pages.assets.upload", ["POST"], /^\/api\/community\/pages\/[^/]+\/assets$/, "attach", PUB, {
    requestTransform: "piiAttachmentUpload",
  }),
  cloudRoute("pages.assets.read", ["GET"], /^\/api\/community\/pages\/[^/]+\/assets\/.+$/, "read", PUB),
  cloudRoute("pages.assets.delete", ["DELETE"], /^\/api\/community\/pages\/[^/]+\/assets\/.+$/, "send", PUB),
  cloudRoute(
    "pages.writers.collection",
    ["GET", "POST"],
    /^\/api\/community\/pages\/[^/]+\/writers$/,
    getReadElseSend,
    PUB,
    {
      mainOnly: nonGetMainOnly,
      requestTransform: (method) => (method === "POST" ? "piiJsonStrings" : undefined),
    },
  ),
  cloudRoute(
    "pages.writers.item",
    ["DELETE"],
    /^\/api\/community\/pages\/[^/]+\/writers\/[^/]+$/,
    "send",
    PUB,
  ),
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

const CLOUD_MAIN_ONLY_ROUTE_IDS = new Set([
  "messages.forward",
  "channels.participants.self",
  "channels.create",
  "users.inbox.snapshot",
  "users.profile",
  "users.avatar",
  "servers.categories.create",
  "servers.leave",
  "invites.join",
  "bots.triggerRequests",
  "platform.feedback",
  "pages.delete",
  "pages.writers.item",
]);

export function isMainOnlyRoute(spec: ProxyRouteSpec, method: string): boolean {
  if (spec.audience === "main_only") return true;
  if (spec.audience === "main_and_clone") return false;
  if (spec.mainOnly?.(method) || CLOUD_MAIN_ONLY_ROUTE_IDS.has(spec.id)) return true;
  return spec.id.startsWith("users.notifications.")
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
