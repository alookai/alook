import {
  communityProxyRoutes,
  LOCAL_CLONES_PATH,
  LOCAL_MEMORY_COMMIT_PATH,
} from "../credentials/local-paths.js";
import { normalizeProxyBaseUrl, resolveProxyEnv } from "./proxy-env.js";
import { withTransientMutationRetry } from "./transient-mutation-retry.js";
import { LOCAL_MAIL_PROXY_ROUTES } from "@alook/shared/email-trigger-contract";
import type {
  BotFeedbackInput,
  EmailMessageDetail,
  ForwardRequest,
  MailAccountsResponse,
  MailDraftCreateRequest,
  MailDraftCreateResponse,
  MailMessagesQuery,
  MailMessagesResponse,
  MailSendRequest,
  MailSendResponse,
  PlatformBotRequest,
  PlatformMachineRequest,
  PlatformServerRequest,
  PlatformTriggerRequest,
  ScheduleCreateRequest,
  ScheduleEvent,
  ScheduleListResponse,
  ScheduleUpdateRequest,
} from "@alook/shared";
/**
 * Proxy-routed `ServerApi` client — the agent's REAL data-plane path.
 *
 * A spawned agent never gets the server's real credential. Instead `cliTransport`
 * writes a per-launch `0o600` `proxy-config.json` (`{ proxyUrl, tokenFile }`)
 * injected solely into the `alook` CLI wrapper via `<PREFIX>_PROXY_CONFIG` (with
 * direct `<PREFIX>_PROXY_URL` + `<PREFIX>_PROXY_TOKEN_FILE` kept for direct CLI
 * invocations and scripts).
 *
 * This client reads those, then calls canonical `/api/community/*` REST doors
 * carrying `Authorization: Bearer <voucher>`. The proxy validates the voucher, swaps in
 * the real key, stamps `X-Agent-Id` (derived from the voucher — NOT from anything
 * the agent says), and forwards to the data-plane upstream. So the agent's
 * identity is established by the voucher it holds, never self-asserted.
 *
 * This is the code the integration-test harness reuses verbatim — the only
 * thing that differs is that the proxy's upstream points at a local `wrangler
 * dev` instance instead of a deployed server. The credential + verification
 * path is real.
 */
import * as crypto from "node:crypto";
import * as fs from "fs";
import * as path from "path";
import type {
  AgentAttachmentDownloadResult,
  AgentAttachmentUploadResult,
  AttachmentDownloadRequest,
  AttachmentUploadRequest,
  ServerApi,
  InboxPullRequest,
  InboxPullResponse,
  InboxSnapshot,
  AckRequest,
  AckResponse,
  SendRequest,
  SendResponse,
  ReadRequest,
  ResolveRequest,
  ListChannelsRequest,
  ListChannelsResult,
  ChannelListItem,
  ChannelGroup,
  ChannelMemberResult,
  ChannelRef,
  MessageMarkListResponse,
  ServerMemberListResult,
  Page,
  Message,
  Server,
  AgentId,
  FriendRequestResult,
  FriendRemoveResult,
  FriendCard,
  UpdateProfileRequest,
  UpdateProfileResult,
  NotificationSettingCliLevel,
  NotificationSettingResult,
  LeaveChannelResult,
  ChannelRenameResult,
  CategoryCreateResult,
  ChannelCreateResult,
  CreateCategoryRequest,
  CreateChannelRequest,
  LeaveServerResult,
} from "../server/contract.js";
import { isLocalRef, parseRef } from "../server/contract.js";
import { encodeAssetPathSegments } from "@alook/shared/skill-markdown";
import { formatHandle, parseNameAndTag } from "@alook/shared/lib/discriminator";

export interface ProxyServerApiConfig {
  /** The credential proxy base URL (from `<PREFIX>_PROXY_URL`). */
  proxyUrl: string;
  /** The per-launch voucher string (read from `<PREFIX>_PROXY_TOKEN_FILE`). */
  voucher: string;
  /** Injectable fetch (tests). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Build a proxy-routed ServerApi from the agent's injected env. Returns null when
 * the proxy env isn't present (so a caller can decide what to do — the CLI errors).
 */
export function proxyServerApiFromEnv(prefix = "ALOOK", env: NodeJS.ProcessEnv = process.env): ServerApi | null {
  const credentials = resolveProxyEnv(prefix, env);
  if (!credentials) return null;
  return createProxyServerApi({ proxyUrl: credentials.proxyUrl, voucher: credentials.voucher });
}

export function createProxyServerApi(config: ProxyServerApiConfig): ServerApi {
  const fetchImpl = config.fetchImpl ?? fetch;
  const base = normalizeProxyBaseUrl(config.proxyUrl);
  const propertyAuditQuery = (property: unknown): string => {
    if (!property || typeof property !== "object" || Array.isArray(property)) return "";
    const type = (property as { type?: unknown }).type;
    if (type !== "emoji" && type !== "tag" && type !== "mark") return "";
    return `?type=${encodeURIComponent(type)}`;
  };

  // Empty body + res.ok → undefined (204 / empty-200 like `ack`).
  // Empty body + !res.ok → structured "upstream ... non-JSON body" (the empty-500 class).
  // Non-empty non-JSON → same non-JSON message (truncated HTML 502 is "upstream broken", not client bug).
  // JSON parse: res.ok → parsed T; !res.ok → Error with .code/.hint from the structured error body.
  // res.text() throwing (RST after headers, TypeError: terminated) → surfaces as
  // "upstream body read failed" so callers see a meaningful message instead of
  // the bare TypeError.
  async function parseJsonResponse<T>(res: Response, method: string): Promise<T> {
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      throw new Error(`upstream body read failed during ${method} (${res.status}): ${cause}`);
    }
    if (text.length === 0) {
      if (res.ok) return undefined as T;
      throw new Error(`upstream returned ${res.status} with non-JSON body during ${method}`);
    }
    let json: (T & { error?: string; code?: string; hint?: string }) | undefined;
    try {
      json = JSON.parse(text) as T & { error?: string; code?: string; hint?: string };
    } catch {
      throw new Error(`upstream returned ${res.status} with non-JSON body during ${method}`);
    }
    if (!res.ok) {
      const e = new Error(json?.error ?? `proxy ${method} failed (${res.status})`);
      // Preserve transport status independently from the server's human error
      // text. Retry policy must classify a JSON `{ error: "temporary" }` 503
      // by its stable status, while leaving the same text on a 4xx terminal.
      (e as Error & { status: number }).status = res.status;
      // Only attach when present — assigning `undefined` would leave an own
      // property that trips `"code" in err` / `hasOwnProperty` checks in
      // callers that use those as feature-tests.
      if (json?.code !== undefined) (e as { code?: string }).code = json.code;
      // Copy `hint` onto the thrown Error the same way `.code` is copied —
      // without this the owner-mismatch hint never leaves this file (see
      // plan's "Hint propagation" note).
      if (json?.hint !== undefined) (e as { hint?: string }).hint = json.hint;
      const safeFields = ["requestId", "machineId", "backendId", "itemIndex", "field", "required", "available", "status", "allowedValues", "current"];
      (e as Error & { platformDetails?: Record<string, unknown> }).platformDetails = Object.fromEntries(Object.entries(json ?? {}).filter(([key]) => safeFields.includes(key)));
      throw e;
    }
    return json as T;
  }

  async function callUpload(req: AttachmentUploadRequest): Promise<AgentAttachmentUploadResult> {
    const form = new FormData();
    // The Blob's `type` becomes `File.type` on the server after multipart parsing;
    // without it, the server's MIME allowlist rejects every upload with 400.
    const blobType = req.file.contentType ?? "application/octet-stream";
    const bytes =
      req.file.data instanceof Uint8Array
        ? new Blob([new Uint8Array(req.file.data)], { type: blobType })
        : req.file.data;
    form.append("file", bytes as Blob, req.file.filename);
    if (req.thumbnail) {
      const thumbnailType = req.thumbnail.contentType ?? "image/jpeg";
      const thumbnailBytes = req.thumbnail.data instanceof Uint8Array
        ? new Blob([new Uint8Array(req.thumbnail.data)], { type: thumbnailType })
        : req.thumbnail.data;
      form.append("thumbnail", thumbnailBytes as Blob, req.thumbnail.filename);
    }
    if (req.width !== undefined) form.append("width", String(req.width));
    if (req.height !== undefined) form.append("height", String(req.height));
    if (req.displayMode) form.append("displayMode", req.displayMode);
    // Keep the existing API path and optional target query for legacy callers.
    const query = req.target !== undefined ? `?target=${encodeURIComponent(req.target)}` : "";
    const url = `${base}/api/community/channels/${REF_PLACEHOLDER_ID}/attachments${query}`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { authorization: `Bearer ${config.voucher}` },
      body: form,
    });
    return parseJsonResponse<AgentAttachmentUploadResult>(res, "attachmentUpload");
  }

  // --- Canonical id-in-path message door (route/disc trunk) -----------------
  // send/read RETARGETED off the flat verbs (`/api/send`, `/api/read`) onto the
  // one canonical door `channels/{id}/messages`. The bot holds a REF, not an id,
  // and a ref carries `/` so it can't sit in a path segment — so the bot uses
  // the `resolve` placeholder id and passes the ref as body (POST) / query
  // (GET), which the door resolves server-side (resolveMessageTarget). Same wire
  // BODY as before (the door's bot arm parses the identical send/read schema);
  // only the PATH + verb-shape change. Mirrors callUpload/callListServers'
  // bespoke real-path pattern; the credential proxy preserves this canonical
  // REST path unchanged.
  const REF_PLACEHOLDER_ID = "resolve";

  function omitAgentId(req: unknown): Record<string, unknown> {
    const { agentId: _omit, ...wire } = (req ?? {}) as Record<string, unknown>;
    return wire;
  }

  async function requestJson<T>(
    endpointPath: string,
    method: string,
    label: string,
    body?: unknown,
  ): Promise<T> {
    const res = await fetchImpl(`${base}${endpointPath}`, {
      method,
      headers: {
        authorization: `Bearer ${config.voucher}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return parseJsonResponse<T>(res, label);
  }

  function callSend(req: SendRequest): Promise<SendResponse> {
    const endpoint = isLocalRef(req.channel)
      ? `${LOCAL_CLONES_PATH}/messages`
      : communityProxyRoutes.channelMessages(REF_PLACEHOLDER_ID);
    return requestJson<SendResponse>(endpoint, "POST", "send", omitAgentId(req));
  }

  function callForward(req: ForwardRequest): Promise<SendResponse> {
    return requestJson<SendResponse>(
      communityProxyRoutes.messageForward,
      "POST",
      "forward",
      omitAgentId(req),
    );
  }

  function callExternalSend(
    req: Parameters<NonNullable<ServerApi["externalSend"]>>[0],
  ): Promise<Awaited<ReturnType<NonNullable<ServerApi["externalSend"]>>>> {
    return requestJson(communityProxyRoutes.externalSend, "POST", "externalSend", req);
  }

  function callMailAccounts(): Promise<MailAccountsResponse> {
    return requestJson<MailAccountsResponse>(LOCAL_MAIL_PROXY_ROUTES.accounts, "GET", "mailAccounts");
  }

  function callMailList(req: MailMessagesQuery): Promise<MailMessagesResponse> {
    const params = new URLSearchParams();
    if (req.account !== undefined) params.set("account", req.account);
    if (req.query !== undefined) params.set("query", req.query);
    if (req.unread !== undefined) params.set("unread", req.unread ? "true" : "false");
    if (req.limit !== undefined) params.set("limit", String(req.limit));
    if (req.cursor !== undefined) params.set("cursor", req.cursor);
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return requestJson<MailMessagesResponse>(`${LOCAL_MAIL_PROXY_ROUTES.messages}${suffix}`, "GET", "mailList");
  }

  function callMailRead(req: { mailRef: string }): Promise<EmailMessageDetail> {
    return requestJson<EmailMessageDetail>(LOCAL_MAIL_PROXY_ROUTES.message(req.mailRef), "GET", "mailRead");
  }

  function callMailDraft(req: MailDraftCreateRequest): Promise<MailDraftCreateResponse> {
    return requestJson<MailDraftCreateResponse>(LOCAL_MAIL_PROXY_ROUTES.drafts, "POST", "mailDraft", req);
  }

  function callMailSend(req: MailSendRequest): Promise<MailSendResponse> {
    return requestJson<MailSendResponse>(LOCAL_MAIL_PROXY_ROUTES.send, "POST", "mailSend", req);
  }

  function callRead(req: ReadRequest): Promise<Page<Message>> {
    const q = new URLSearchParams();
    q.set("ref", req.channel);
    if (req.before !== undefined) q.set("before", String(req.before));
    if (req.after !== undefined) q.set("after", String(req.after));
    if (req.around !== undefined) q.set("around", String(req.around));
    if (req.limit !== undefined) q.set("limit", String(req.limit));
    const basePath = isLocalRef(req.channel)
      ? `${LOCAL_CLONES_PATH}/messages`
      : communityProxyRoutes.channelMessages(REF_PLACEHOLDER_ID);
    return requestJson<Page<Message>>(`${basePath}?${q.toString()}`, "GET", "read");
  }

  function callChannelMember(
    req: { agentId?: AgentId; channel: ChannelRef },
  ): Promise<ChannelMemberResult> {
    const basePath = isLocalRef(req.channel)
      ? `${LOCAL_CLONES_PATH}/members`
      : `/api/community/channels/${REF_PLACEHOLDER_ID}/members`;
    return requestJson<ChannelMemberResult>(
      `${basePath}?ref=${encodeURIComponent(req.channel)}`,
      "GET",
      "channelMember",
    );
  }

  function callResolve(req: ResolveRequest): Promise<{ message: Message }> {
    const q = new URLSearchParams({ ref: req.channel, seq: String(req.seq) });
    return requestJson<{ message: Message }>(
      `/api/community/messages/${REF_PLACEHOLDER_ID}?${q.toString()}`,
      "GET",
      "resolve",
    );
  }

  function callMessagePropertySet(
    req: Parameters<ServerApi["messagePropertySet"]>[0],
  ): Promise<Awaited<ReturnType<ServerApi["messagePropertySet"]>>> {
    return requestJson(
      `${communityProxyRoutes.messageProperties(REF_PLACEHOLDER_ID)}${propertyAuditQuery(req.property)}`,
      "PUT",
      "messagePropertySet",
      req,
    );
  }

  function callMessagePropertyList(
    req: Parameters<ServerApi["messagePropertyList"]>[0],
  ): Promise<Awaited<ReturnType<ServerApi["messagePropertyList"]>>> {
    const q = new URLSearchParams({ ref: req.channel, seq: String(req.seq) });
    return requestJson(
      `${communityProxyRoutes.messageProperties(REF_PLACEHOLDER_ID)}?${q.toString()}`,
      "GET",
      "messagePropertyList",
    );
  }

  function callMessagePropertyRemove(
    req: Parameters<ServerApi["messagePropertyRemove"]>[0],
  ): Promise<Awaited<ReturnType<ServerApi["messagePropertyRemove"]>>> {
    return requestJson(
      `${communityProxyRoutes.messageProperties(REF_PLACEHOLDER_ID)}${propertyAuditQuery(req.property)}`,
      "DELETE",
      "messagePropertyRemove",
      req,
    );
  }

  function callListMembers(
    req: { agentId?: AgentId; server: string; limit?: number; cursor?: string },
  ): Promise<ServerMemberListResult> {
    const q = new URLSearchParams();
    q.set("server", req.server);
    if (req.limit !== undefined) q.set("limit", String(req.limit));
    if (req.cursor !== undefined) q.set("cursor", req.cursor);
    return requestJson<ServerMemberListResult>(
      `/api/community/servers/${REF_PLACEHOLDER_ID}/members?${q.toString()}`,
      "GET",
      "listMembers",
    );
  }

  function sanitizeChannelListItem(item: ChannelListItem): ChannelListItem {
    return {
      ref: item.ref,
      name: item.name,
      type: item.type,
      visibility: item.visibility,
      ...(item.memberCount !== undefined ? { memberCount: item.memberCount } : {}),
      ...(item.unread !== undefined ? { unread: item.unread } : {}),
      ...(item.last !== undefined ? { last: item.last } : {}),
      ...(item.unrepliedMention ? { unrepliedMention: true as const } : {}),
      ...(item.unrepliedMentionRef !== undefined ? { unrepliedMentionRef: item.unrepliedMentionRef } : {}),
    };
  }

  async function callListChannels(req: ListChannelsRequest): Promise<ListChannelsResult> {
    if (req.channel) {
      const q = new URLSearchParams({ channel: req.channel });
      if (req.limit !== undefined) q.set("limit", String(req.limit));
      const body = await requestJson<{ channels?: ChannelListItem[] }>(
        `/api/community/servers/${REF_PLACEHOLDER_ID}/channels?${q.toString()}`,
        "GET",
        "listChannels",
      );
      return { channels: (body.channels ?? []).map(sanitizeChannelListItem) };
    }
    if (req.server) {
      const body = await requestJson<{ groups?: ChannelGroup<ChannelListItem["type"]>[] }>(
        `/api/community/servers/${REF_PLACEHOLDER_ID}/channels?server=${encodeURIComponent(req.server)}`,
        "GET",
        "listChannels",
      );
      return {
        groups: (body.groups ?? []).map((group) => ({
          category: group.category,
          channels: group.channels.map(sanitizeChannelListItem),
        })),
      };
    }
    const q = new URLSearchParams({ view: "recent" });
    if (req.limit !== undefined) q.set("limit", String(req.limit));
    const body = await requestJson<{ channels?: ChannelListItem[]; groups?: ChannelGroup<ChannelListItem["type"]>[] }>(
      `/api/community/servers/channels?${q.toString()}`,
      "GET",
      "listChannels",
    );
    if (Array.isArray(body.channels)) {
      return { channels: body.channels.map(sanitizeChannelListItem) };
    }
    return {
      groups: (body.groups ?? []).map((group) => ({
        category: group.category,
        channels: group.channels.map(sanitizeChannelListItem),
      })),
    };
  }

  async function callListFriends(): Promise<{
    accepted: FriendCard[];
    pendingOutgoing: FriendCard[];
    pendingIncoming: FriendCard[];
  }> {
    // Blocked-friend data is owner-only. Both reads derive the bot from its credential.
    const [acceptedBody, pendingBody] = await Promise.all([
      requestJson<{ accepted: FriendCard[] }>("/api/community/friends/accepted", "GET", "listFriends"),
      requestJson<{ pendingIncoming: FriendCard[]; pendingOutgoing: FriendCard[] }>(
        "/api/community/friends/pending",
        "GET",
        "listFriends",
      ),
    ]);
    return {
      accepted: acceptedBody.accepted ?? [],
      pendingIncoming: pendingBody.pendingIncoming ?? [],
      pendingOutgoing: pendingBody.pendingOutgoing ?? [],
    };
  }

  function callInboxPull(req: InboxPullRequest): Promise<InboxPullResponse> {
    return requestJson<InboxPullResponse>(
      communityProxyRoutes.inboxPull,
      "POST",
      "inboxPull",
      omitAgentId(req),
    );
  }

  function callListMarks(): Promise<MessageMarkListResponse> {
    return requestJson<MessageMarkListResponse>(communityProxyRoutes.marks, "GET", "markList");
  }

  function callAck(req: AckRequest): Promise<AckResponse> {
    return requestJson<AckResponse>(
      communityProxyRoutes.inboxAck,
      "POST",
      "ack",
      omitAgentId(req),
    );
  }

  function callFriendRequest(req: { agentId: AgentId; username: string }): Promise<FriendRequestResult> {
    return requestJson<FriendRequestResult>("/api/community/friends/request", "POST", "friendRequest", omitAgentId(req));
  }

  function callFriendRemove(req: { agentId: AgentId; username: string }): Promise<FriendRemoveResult> {
    return requestJson<FriendRemoveResult>(
      `/api/community/friends/resolve?username=${encodeURIComponent(req.username)}`,
      "DELETE",
      "friendRemove",
    );
  }

  function callCommit(req: Parameters<ServerApi["commit"]>[0]): ReturnType<ServerApi["commit"]> {
    return requestJson<Awaited<ReturnType<ServerApi["commit"]>>>(
      LOCAL_MEMORY_COMMIT_PATH,
      "POST",
      "commit",
      { log: req.log, reset: req.reset },
    );
  }

  async function callUpdateProfile(req: UpdateProfileRequest): Promise<UpdateProfileResult> {
    const { CommunityAgentUpdateProfileRequestSchema } = await import("@alook/shared");
    const parsed = CommunityAgentUpdateProfileRequestSchema.safeParse(req);
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? "invalid profile update");
    }

    const updated: Array<"avatar" | "bio"> = [];
    let avatarUrl: string | undefined;
    if (req.avatar) {
      const body = await withTransientMutationRetry(async () => {
        // Fetch can consume request bodies; each attempt needs fresh FormData.
        // A lost response may hide a published avatar; retries can create
        // another candidate/version.
        const form = new FormData();
        const blob = new Blob([new Uint8Array(req.avatar!.data)], { type: req.avatar!.contentType });
        form.append("file", blob, req.avatar!.filename);
        const res = await fetchImpl(`${base}${communityProxyRoutes.avatar}`, {
          method: "POST",
          headers: { authorization: `Bearer ${config.voucher}` },
          body: form,
        });
        return parseJsonResponse<{ url: string }>(res, "updateProfile avatar");
      });
      avatarUrl = body.url;
      updated.push("avatar");
    }

    let bio: string | undefined;
    if (req.bio !== undefined) {
      try {
        const body = await withTransientMutationRetry(async () => {
          const res = await fetchImpl(`${base}${communityProxyRoutes.profile}`, {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${config.voucher}`,
            },
            body: JSON.stringify({ aboutMe: req.bio }),
          });
          return parseJsonResponse<{ aboutMe: string }>(res, "updateProfile bio");
        });
        bio = body.aboutMe;
        updated.push("bio");
      } catch (err) {
        if (avatarUrl !== undefined && err instanceof Error) {
          (err as Error & { hint?: string }).hint = "avatar was applied; bio was not applied";
        }
        throw err;
      }
    }

    return {
      updated,
      ...(bio !== undefined ? { bio } : {}),
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    };
  }

  function callGetNotificationSetting(req: { target: string }): Promise<NotificationSettingResult> {
    const trimmed = req.target.trim();
    return requestJson<NotificationSettingResult>(
      `${communityProxyRoutes.notifications}?ref=${encodeURIComponent(trimmed)}`,
      "GET",
      "getNotificationSetting",
    );
  }

  function callSetNotificationSetting(req: {
    target: string;
    level: NotificationSettingCliLevel;
  }): Promise<NotificationSettingResult> {
    const trimmed = req.target.trim();
    const isServerRef = trimmed.startsWith("/") && !trimmed.slice(1).includes("/") && Boolean(parseNameAndTag(trimmed.slice(1)));
    const endpoint = isServerRef
      ? `${communityProxyRoutes.notificationServer(REF_PLACEHOLDER_ID)}?server=${encodeURIComponent(trimmed.slice(1))}`
      : `${communityProxyRoutes.notificationChannel(REF_PLACEHOLDER_ID)}?ref=${encodeURIComponent(trimmed)}`;
    return withTransientMutationRetry(() => {
      if (req.level === "default") {
        return requestJson<NotificationSettingResult>(endpoint, "DELETE", "setNotificationSetting");
      }
      return requestJson<NotificationSettingResult>(endpoint, "PUT", "setNotificationSetting", {
        level: req.level,
      });
    });
  }

  function callInboxSnapshot(): Promise<InboxSnapshot> {
    return requestJson<InboxSnapshot>(communityProxyRoutes.inboxSnapshot, "GET", "inboxSnapshot");
  }

  function writeAtomicDownloadedFile(destPath: string, buf: Buffer, label: string): void {
    const destDir = path.dirname(destPath);
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const realDestDir = fs.realpathSync(destDir);
    if (!fs.statSync(realDestDir).isDirectory()) {
      throw new Error(`${label}: destination parent is not a directory: ${destDir}`);
    }
    const realDestPath = path.join(realDestDir, path.basename(destPath));
    try {
      if (fs.lstatSync(realDestPath).isSymbolicLink()) {
        throw new Error(`${label}: refusing symlinked destination file: ${destPath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const tmp = `${realDestPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, buf, { mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, realDestPath);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      throw err;
    }
  }

  async function callDownload(req: AttachmentDownloadRequest): Promise<AgentAttachmentDownloadResult> {
    // The stored attachment's channel authorizes access; the path channel is a placeholder.
    const res = await fetchImpl(
      `${base}/api/community/channels/${REF_PLACEHOLDER_ID}/attachments/${encodeURIComponent(req.id)}`,
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${config.voucher}`,
        },
      },
    );
    if (!res.ok) {
      await parseJsonResponse<never>(res, "attachmentDownload");
      throw new Error("unreachable: parseJsonResponse must throw on !res.ok");
    }
    const encoded = res.headers.get("x-alook-filename");
    const filename = encoded ? decodeURIComponent(encoded) : path.basename(req.destPath);
    const contentType = res.headers.get("content-type") || "application/octet-stream";
    const size = Number(res.headers.get("content-length") ?? "0");
    const buf = Buffer.from(await res.arrayBuffer());
    writeAtomicDownloadedFile(req.destPath, buf, "attachmentDownload");
    return { path: req.destPath, filename, contentType, size: size || buf.byteLength };
  }

  // --- Folded verbs: real REST paths, not flat `/api/<verb>` ---------------
  // listServers and joinServer FOLDED onto the human routes (GET /servers,
  // POST /invites/<token>/join). The unified route returns a SUPERSET; the lean
  // contract projection (Fork C — Aigneis condition 1) happens HERE, at the
  // single proxy response boundary, NOT per CLI command. These hit
  // `/api/community/...` directly and the credential proxy preserves the path
  // unchanged. Mirrors the existing callUpload/callDownload
  // custom-path pattern.

  function projectServer(row: { name: string; discriminator: string }): Server {
    return { handle: formatHandle(row.name, row.discriminator) };
  }

  async function callListServers(): Promise<{ servers: Server[] }> {
    const body = await requestJson<{ servers: Array<{ name: string; discriminator: string }> }>(
      "/api/community/servers",
      "GET",
      "listServers",
    );
    return { servers: body.servers.map(projectServer) };
  }

  async function callJoinServer(req: { agentId: AgentId; invite: string }): Promise<{ server: Server }> {
    const body = await requestJson<{ server?: { name: string; discriminator: string } }>(
      `/api/community/invites/${encodeURIComponent(req.invite)}/join`,
      "POST",
      "joinServer",
      {},
    );
    if (!body.server) {
      throw new Error("joinServer: upstream response missing server");
    }
    return { server: projectServer(body.server) };
  }

  async function callLeaveChannel(
    req: { agentId: AgentId; channel: ChannelRef },
  ): Promise<LeaveChannelResult> {
    const parsed = parseRef(req.channel);
    const scope = parsed.threadRootSeq === undefined ? "channel" : "thread";
    const collection = scope === "thread" ? "participants" : "members";
    await requestJson<void>(
      `/api/community/channels/${REF_PLACEHOLDER_ID}/${collection}/self?ref=${encodeURIComponent(req.channel)}`,
      "DELETE",
      "leaveChannel",
    );
    return { left: req.channel, scope };
  }

  async function callRenameChannel(
    req: { agentId: AgentId; channel: ChannelRef; name: string },
  ): Promise<ChannelRenameResult> {
    const body = await requestJson<{ name?: string }>(
      `/api/community/channels/${REF_PLACEHOLDER_ID}?ref=${encodeURIComponent(req.channel)}`,
      "PATCH",
      "renameChannel",
      { name: req.name },
    );
    return { channel: req.channel, name: typeof body?.name === "string" ? body.name : req.name };
  }

  async function callCreateCategory(req: CreateCategoryRequest): Promise<CategoryCreateResult> {
    const body = await requestJson<{
      server?: string;
      category?: { name: string; private?: boolean };
    }>(
      `/api/community/servers/${REF_PLACEHOLDER_ID}/categories?server=${encodeURIComponent(req.server)}`,
      "POST",
      "createCategory",
      {
        name: req.name,
        ...(req.private !== undefined ? { private: req.private } : {}),
      },
    );
    if (!body?.category || typeof body.category.name !== "string") {
      throw new Error("createCategory: upstream response missing category");
    }
    return {
      server: typeof body.server === "string" ? body.server : req.server,
      category: {
        name: body.category.name,
        private: Boolean(body.category.private),
      },
    };
  }

  async function callCreateChannel(req: CreateChannelRequest): Promise<ChannelCreateResult> {
    const body = await requestJson<{
      ref?: string;
      visibility?: "public" | "private";
      category?: string;
      members?: unknown;
      channel?: { name?: string; type?: string; topic?: string | null };
    }>(
      "/api/community/channels",
      "POST",
      "createChannel",
      omitAgentId(req),
    );
    if (!body?.channel || typeof body.channel.name !== "string") {
      throw new Error("createChannel: upstream response missing channel");
    }
    const channelName = body.channel.name;
    const channelType = body.channel.type === "forum" ? "forum" : "text";
    const ref = typeof body.ref === "string" ? body.ref : `/${req.server}/${channelName}`;
    const visibility = body.visibility === "private" ? "private" : "public";
    const topic = typeof body.channel.topic === "string" && body.channel.topic.length > 0
      ? body.channel.topic
      : undefined;
    const category = typeof body.category === "string" && body.category.length > 0
      ? body.category
      : undefined;
    const members = visibility === "private" && Array.isArray(body.members)
      ? body.members.filter((m): m is string => typeof m === "string" && m.length > 0)
      : undefined;
    return {
      ref,
      name: channelName,
      type: channelType,
      visibility,
      ...(category ? { category } : {}),
      ...(topic ? { topic } : {}),
      ...(members ? { members } : {}),
    };
  }

  async function callLeaveServer(
    req: { agentId: AgentId; server: string },
  ): Promise<LeaveServerResult> {
    await requestJson<void>(
      `/api/community/servers/${REF_PLACEHOLDER_ID}/leave?server=${encodeURIComponent(req.server)}`,
      "POST",
      "leaveServer",
    );
    return { left: req.server, scope: "server" };
  }

  function platformCall(endpointPath: string, method = "GET", body?: unknown): Promise<Record<string, unknown>> {
    return requestJson<Record<string, unknown>>(`/api/community${endpointPath}`, method, "platform", body);
  }

  async function callPlatformMachine(req: PlatformMachineRequest): Promise<Record<string, unknown>> {
    if (req.action === "list") return platformCall("/machines?view=list");
    const machine = `/machines/${encodeURIComponent(req.machineId)}`;
    if (req.action === "backends") return platformCall(machine);
    return platformCall(`${machine}/discover-models?wait=1${req.model ? `&model=${encodeURIComponent(req.model)}` : ""}`, "POST", { requestId: req.requestId ?? crypto.randomUUID(), runtimeId: req.backendId, ...(req.refresh ? { refresh: true } : {}) });
  }

  async function callPlatformBot(req: PlatformBotRequest): Promise<Record<string, unknown>> {
    if (req.action === "list") return platformCall("/bots");
    return platformCall("/bots/creation-requests", "POST", { requestId: req.requestId, bots: req.bots });
  }

  async function callPlatformServer(req: PlatformServerRequest): Promise<Record<string, unknown>> {
    const { action: _action, ...payload } = req;
    return platformCall("/servers/setup-requests", "POST", payload);
  }

  async function callPlatformTrigger(req: PlatformTriggerRequest): Promise<Record<string, unknown>> {
    if (req.action === "list") return platformCall("/bots/me/webhooks");
    if (req.action === "deliveries") {
      const qs = req.limit !== undefined ? `?limit=${req.limit}` : "";
      return platformCall(`/bots/me/webhooks/${encodeURIComponent(req.triggerId)}/deliveries${qs}`);
    }
    if (req.action === "test") {
      return platformCall(`/bots/me/webhooks/${encodeURIComponent(req.triggerId)}/test`, "POST");
    }
    if (req.action === "qr") {
      return platformCall(`/bots/me/webhooks/${encodeURIComponent(req.triggerId)}/im-qr`);
    }
    return platformCall("/bots/trigger-requests", "POST", req.request);
  }

  function callScheduleList(req: {
    from?: string;
    to?: string;
    creatorHandle?: string;
  }): Promise<ScheduleListResponse> {
    const params = new URLSearchParams();
    if (req.from) params.set("from", req.from);
    if (req.to) params.set("to", req.to);
    if (req.creatorHandle) params.set("creatorHandle", req.creatorHandle);
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return requestJson<ScheduleListResponse>(`/api/community/schedule/events${suffix}`, "GET", "scheduleList");
  }

  function callScheduleCreate(req: ScheduleCreateRequest): Promise<{ event: ScheduleEvent }> {
    return requestJson<{ event: ScheduleEvent }>("/api/community/schedule/events", "POST", "scheduleCreate", req);
  }

  function callScheduleUpdate(req: { id: string; patch: ScheduleUpdateRequest }): Promise<{ event: ScheduleEvent }> {
    return requestJson<{ event: ScheduleEvent }>(
      `/api/community/schedule/events/${encodeURIComponent(req.id)}`,
      "PATCH",
      "scheduleUpdate",
      req.patch,
    );
  }

  async function callScheduleDelete(req: { id: string }): Promise<{ deleted: true }> {
    await requestJson<void>(
      `/api/community/schedule/events/${encodeURIComponent(req.id)}`,
      "DELETE",
      "scheduleDelete",
    );
    return { deleted: true };
  }

  return {
    platformFeedback: (req: BotFeedbackInput) => platformCall("/platform/feedback", "POST", req),
    platformMachine: callPlatformMachine,
    platformBot: callPlatformBot,
    platformServer: callPlatformServer,
    platformTrigger: callPlatformTrigger,
    scheduleList: callScheduleList,
    scheduleCreate: callScheduleCreate,
    scheduleUpdate: callScheduleUpdate,
    scheduleDelete: callScheduleDelete,
    listServers: (_r: { agentId: AgentId }) => callListServers(),
    joinServer: callJoinServer,
    leaveServer: callLeaveServer,
    listChannels: callListChannels,
    channelMember: callChannelMember,
    leaveChannel: callLeaveChannel,
    renameChannel: callRenameChannel,
    createCategory: callCreateCategory,
    createChannel: callCreateChannel,
    inboxPull: callInboxPull,
    inboxSnapshot: (_r: { agentId: AgentId }) => callInboxSnapshot(),
    ack: callAck,
    send: callSend,
    forward: callForward,
    externalSend: callExternalSend,
    mailAccounts: callMailAccounts,
    mailList: callMailList,
    mailRead: callMailRead,
    mailDraft: callMailDraft,
    mailSend: callMailSend,
    pageList: async (req) => {
      const query = new URLSearchParams();
      if (req.type) query.set("type", req.type);
      if (req.limit !== undefined) query.set("limit", String(req.limit));
      if (req.cursor) query.set("cursor", req.cursor);
      if (req.includeExcerpt) query.set("includeExcerpt", "1");
      const qs = query.toString();
      return platformCall(qs ? `/pages?${qs}` : "/pages") as ReturnType<ServerApi["pageList"]>;
    },
    pageDelete: (req) => platformCall(`/pages/${encodeURIComponent(req.id)}`, "DELETE") as ReturnType<ServerApi["pageDelete"]>,
    pageCover: async (req) => {
      const response = await fetchImpl(`${base}/api/community/pages/${encodeURIComponent(req.id)}/cover`, {
        method: "PUT", headers: { authorization: `Bearer ${config.voucher}`, "content-type": req.contentType }, body: new Uint8Array(req.data),
      });
      return parseJsonResponse<{ id: string; etag: string }>(response, "pageCover");
    },
    pageCreate: async (req) => {
      const { AlookPageEmbedSchema } = await import("@alook/shared");
      return AlookPageEmbedSchema.parse(await platformCall("/pages", "POST", req));
    },
    pageUpdate: async (req) => {
      const { AlookPageEmbedSchema } = await import("@alook/shared");
      return AlookPageEmbedSchema.parse(await platformCall(`/pages/${encodeURIComponent(req.id)}`, "PUT", {
        archiveAttachmentId: req.archiveAttachmentId,
        ...(req.title ? { title: req.title } : {}),
      }));
    },
    pageDocRead: (req) => platformCall(`/pages/${encodeURIComponent(req.id)}/doc`, "GET") as ReturnType<NonNullable<ServerApi["pageDocRead"]>>,
    pageDocWrite: (req) => platformCall(`/pages/${encodeURIComponent(req.id)}/doc`, "PUT", {
      markdown: req.markdown,
      ifMatch: req.ifMatch,
      ...(req.title ? { title: req.title } : {}),
      ...(req.themeCss !== undefined ? { themeCss: req.themeCss } : {}),
    }) as ReturnType<NonNullable<ServerApi["pageDocWrite"]>>,
    pageAssetList: (req) => platformCall(`/pages/${encodeURIComponent(req.id)}/assets`, "GET") as
      ReturnType<NonNullable<ServerApi["pageAssetList"]>>,
    pageAssetUpload: async (req) => {
      const url = `${base}/api/community/pages/${encodeURIComponent(req.id)}/assets`;
      const headers: Record<string, string> = { authorization: `Bearer ${config.voucher}` };
      let body: FormData | Uint8Array;
      if (req.path !== undefined) {
        const form = new FormData();
        form.append("file", new Blob([new Uint8Array(req.data)], { type: req.contentType }), req.filename ?? "file");
        form.append("path", req.path);
        if (req.ifMatch !== undefined) form.append("ifMatch", req.ifMatch);
        body = form;
      } else {
        headers["content-type"] = req.contentType;
        body = new Uint8Array(req.data);
      }
      return parseJsonResponse<
        { path: string; name: string; contentType: string; size: number; etag?: string; url: string }
      >(await fetchImpl(url, { method: "POST", headers, body }), "pageAssetUpload");
    },
    pageAssetDownload: async (req) => {
      const segs = encodeAssetPathSegments(req.path);
      const url = `${base}/api/community/pages/${encodeURIComponent(req.id)}/assets/${segs}`;
      const res = await fetchImpl(url, { method: "GET", headers: { authorization: `Bearer ${config.voucher}` } });
      if (!res.ok) await parseJsonResponse<never>(res, "pageAssetDownload");
      const buf = Buffer.from(await res.arrayBuffer());
      writeAtomicDownloadedFile(req.destPath, buf, "pageAssetDownload");
      return {
        path: req.path, destPath: req.destPath, size: buf.byteLength,
        contentType: res.headers.get("content-type") || "application/octet-stream",
      };
    },
    pageAssetDelete: async (req) => platformCall(
      `/pages/${encodeURIComponent(req.id)}/assets/${encodeAssetPathSegments(req.path)}`, "DELETE",
    ) as ReturnType<NonNullable<ServerApi["pageAssetDelete"]>>,
    pageWriterList: (req) => platformCall(`/pages/${encodeURIComponent(req.id)}/writers`, "GET") as
      ReturnType<NonNullable<ServerApi["pageWriterList"]>>,
    pageWriterGrant: (req) => platformCall(
      `/pages/${encodeURIComponent(req.id)}/writers`, "POST", { handle: req.handle },
    ) as ReturnType<NonNullable<ServerApi["pageWriterGrant"]>>,
    pageWriterRevoke: (req) => platformCall(
      `/pages/${encodeURIComponent(req.id)}/writers/${encodeURIComponent(req.userId)}`, "DELETE",
    ) as ReturnType<NonNullable<ServerApi["pageWriterRevoke"]>>,
    pageKvGet: (req) => {
      const q = req.key !== undefined ? `?key=${encodeURIComponent(req.key)}` : "";
      return platformCall(`/pages/${encodeURIComponent(req.id)}/kv${q}`, "GET") as ReturnType<
        NonNullable<ServerApi["pageKvGet"]>
      >;
    },
    pageKvWrite: (req) => platformCall(`/pages/${encodeURIComponent(req.id)}/kv`, "POST", {
      op: req.op,
      key: req.key,
      ...(req.op === "set" ? { value: req.value } : {}),
      ...(req.op === "inc" && req.delta !== undefined ? { delta: req.delta } : {}),
    }) as ReturnType<NonNullable<ServerApi["pageKvWrite"]>>,
    read: callRead,
    resolve: callResolve,
    listMembers: callListMembers,
    attachmentUpload: callUpload,
    attachmentDownload: callDownload,
    updateProfile: callUpdateProfile,
    getNotificationSetting: callGetNotificationSetting,
    setNotificationSetting: callSetNotificationSetting,
    messagePropertySet: callMessagePropertySet,
    messagePropertyList: callMessagePropertyList,
    messagePropertyRemove: callMessagePropertyRemove,
    listMarks: (_r: { agentId: AgentId }) => callListMarks(),
    friendRequest: callFriendRequest,
    friendRemove: callFriendRemove,
    listFriends: (_r: { agentId: AgentId }) => callListFriends(),
    commit: callCommit,
  };
}
