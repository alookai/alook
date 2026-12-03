import {
  LOCAL_MEMORY_COMMIT_PATH,
  LOCAL_REMIND_AFTER_HEADER,
  LOCAL_REMINDER_CLEARED_HEADER,
} from "../credentials/localPaths.js";
import { communityProxyRoutes } from "../credentials/route-policy.js";
import { normalizeProxyBaseUrl, resolveProxyEnv } from "./proxyEnv.js";
import { withTransientMutationRetry } from "./transientMutationRetry.js";
import type {
  BotFeedbackInput,
  PlatformBotRequest,
  PlatformMachineRequest,
  PlatformServerRequest,
  ScheduleCreateRequest,
  ScheduleEvent,
  ScheduleListResponse,
  ScheduleUpdateRequest,
} from "@alook/shared";
/**
 * Proxy-routed `ServerApi` client — the agent's REAL data-plane path.
 *
 * A spawned agent never gets the server's real credential. Instead `cliTransport`
 * injects, into the agent's env:
 *   - `<PREFIX>_PROXY_URL`         — the local credential proxy's URL
 *   - `<PREFIX>_PROXY_TOKEN_FILE`  — a 0600 file holding the per-launch `vch_` voucher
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
  LeaveChannelResult,
  LeaveServerResult,
} from "../server/contract.js";
import { parseRef } from "../server/contract.js";
import { formatHandle } from "@alook/shared/lib/discriminator";

export { LOCAL_REMIND_AFTER_HEADER, LOCAL_REMINDER_CLEARED_HEADER };

const zeroReminderRequests = new WeakSet<object>();
const proxyClearedReminderResponses = new WeakSet<object>();

export function markSendClearReminder(req: object): void {
  zeroReminderRequests.add(req);
}

export function wasReminderClearedByProxy(res: object): boolean {
  return proxyClearedReminderResponses.has(res);
}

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
      const safeFields = ["requestId", "machineId", "backendId", "itemIndex", "field", "required", "available", "status", "allowedValues"];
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
    // Keep the existing API path and optional target query for legacy callers.
    const query = req.target === undefined ? "" : `?target=${encodeURIComponent(req.target)}`;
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

  async function callSend(req: SendRequest): Promise<SendResponse> {
    // agentId stripped like `call()` does — identity rides the voucher only.
    // Route through `unknown` first: SendRequest is a typed shape with no index
    // signature, so a direct `as Record<string, unknown>` is rejected (call()
    // gets this for free because its param is already `unknown`).
    const { agentId: _omit, ...wire } = (req ?? {}) as unknown as Record<string, unknown>;
    const clearReminder = req !== null && typeof req === "object" && zeroReminderRequests.has(req);
    const res = await fetchImpl(`${base}${communityProxyRoutes.channelMessages(REF_PLACEHOLDER_ID)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.voucher}`,
        ...(clearReminder ? { [LOCAL_REMIND_AFTER_HEADER]: "0" } : {}),
      },
      body: JSON.stringify(wire),
    });
    const parsed = await parseJsonResponse<SendResponse>(res, "send");
    if (clearReminder && res.headers.get(LOCAL_REMINDER_CLEARED_HEADER) === "1" && parsed && typeof parsed === "object") {
      proxyClearedReminderResponses.add(parsed);
    }
    return parsed;
  }

  async function callExternalSend(
    req: Parameters<NonNullable<ServerApi["externalSend"]>>[0],
  ): Promise<Awaited<ReturnType<NonNullable<ServerApi["externalSend"]>>>> {
    const res = await fetchImpl(`${base}${communityProxyRoutes.externalSend}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.voucher}`,
      },
      body: JSON.stringify(req),
    });
    return parseJsonResponse(res, "externalSend");
  }

  async function callRead(req: ReadRequest): Promise<Page<Message>> {
    // The ref + seq anchors go on the query string (a GET has no body). Encode
    // the ref — it carries `/` and can carry `#`/`@` in DM handles. Precedent:
    // callUpload's `?target=${encodeURIComponent(...)}`.
    const q = new URLSearchParams()
    q.set("ref", req.channel)
    if (req.before !== undefined) q.set("before", String(req.before))
    if (req.after !== undefined) q.set("after", String(req.after))
    if (req.around !== undefined) q.set("around", String(req.around))
    if (req.limit !== undefined) q.set("limit", String(req.limit))
    const res = await fetchImpl(
      `${base}${communityProxyRoutes.channelMessages(REF_PLACEHOLDER_ID)}?${q.toString()}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${config.voucher}` },
      },
    );
    return parseJsonResponse<Page<Message>>(res, "read");
  }

  async function callChannelMember(
    req: { agentId?: AgentId; channel: ChannelRef },
  ): Promise<ChannelMemberResult> {
    // Canonical members door: GET channels/{id}/members. The bot holds a ref
    // (not an id), so it uses the `resolve` placeholder id and carries the ref on
    // the query; the door resolves it server-side (member-scoped → 404, ①-C) and
    // returns the lean `ChannelMemberResult` (visibility + members/hint).
    const res = await fetchImpl(
      `${base}/api/community/channels/${REF_PLACEHOLDER_ID}/members?ref=${encodeURIComponent(req.channel)}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${config.voucher}` },
      },
    );
    return parseJsonResponse<ChannelMemberResult>(res, "channelMember");
  }

  async function callResolve(req: ResolveRequest): Promise<{ message: Message }> {
    // Canonical hydrate door: GET messages/{id}. The bot holds a ref+seq (not a
    // messageId), so it uses the `resolve` placeholder id and carries ref+seq on
    // the query; the door resolves ref+seq → message server-side (member-scoped
    // → 404, ①-C) and returns the `{ message }` agent shape. Encode the ref (it
    // carries `/`, and `#`/`@` in DM handles). resolve is locate∘hydrate — a
    // SEPARATE door from the seq→id lookup (which returns `{ id }`), NOT folded.
    const q = new URLSearchParams()
    q.set("ref", req.channel)
    q.set("seq", String(req.seq))
    const res = await fetchImpl(
      `${base}/api/community/messages/${REF_PLACEHOLDER_ID}?${q.toString()}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${config.voucher}` },
      },
    );
    return parseJsonResponse<{ message: Message }>(res, "resolve");
  }

  async function callMessagePropertySet(
    req: Parameters<ServerApi["messagePropertySet"]>[0],
  ): Promise<Awaited<ReturnType<ServerApi["messagePropertySet"]>>> {
    const res = await fetchImpl(
      `${base}${communityProxyRoutes.messageProperties(REF_PLACEHOLDER_ID)}${propertyAuditQuery(req.property)}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.voucher}`,
        },
        body: JSON.stringify(req),
      },
    );
    return parseJsonResponse(res, "messagePropertySet");
  }

  async function callMessagePropertyList(
    req: Parameters<ServerApi["messagePropertyList"]>[0],
  ): Promise<Awaited<ReturnType<ServerApi["messagePropertyList"]>>> {
    const q = new URLSearchParams();
    q.set("ref", req.channel);
    q.set("seq", String(req.seq));
    const res = await fetchImpl(
      `${base}${communityProxyRoutes.messageProperties(REF_PLACEHOLDER_ID)}?${q.toString()}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${config.voucher}` },
      },
    );
    return parseJsonResponse(res, "messagePropertyList");
  }

  async function callMessagePropertyRemove(
    req: Parameters<ServerApi["messagePropertyRemove"]>[0],
  ): Promise<Awaited<ReturnType<ServerApi["messagePropertyRemove"]>>> {
    const res = await fetchImpl(
      `${base}${communityProxyRoutes.messageProperties(REF_PLACEHOLDER_ID)}${propertyAuditQuery(req.property)}`,
      {
        method: "DELETE",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.voucher}`,
        },
        body: JSON.stringify(req),
      },
    );
    return parseJsonResponse(res, "messagePropertyRemove");
  }

  async function callListMembers(
    req: { agentId?: AgentId; server: string; limit?: number; cursor?: string },
  ): Promise<ServerMemberListResult> {
    // Canonical server-member door: GET servers/{id}/members. RETARGETED off the
    // flat `listMembers` verb. The bot addresses by server ref/name (not id), so
    // it uses the `resolve` placeholder id and carries the ref on `?server=`
    // (plus optional `limit`/`cursor` for the paginated roster); the door
    // resolves it member-scoped (→ 404, ①-C) and returns the lean
    // `{ members: [{handle, role, online, status}], hasMore, cursor? }` shape.
    // Encode the ref (server names can carry `#`/spaces).
    const q = new URLSearchParams()
    q.set("server", req.server)
    if (req.limit !== undefined) q.set("limit", String(req.limit))
    if (req.cursor !== undefined) q.set("cursor", req.cursor)
    const res = await fetchImpl(
      `${base}/api/community/servers/${REF_PLACEHOLDER_ID}/members?${q.toString()}`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${config.voucher}` },
      },
    );
    return parseJsonResponse<ServerMemberListResult>(res, "listMembers");
  }

  async function callListChannels(req: ListChannelsRequest): Promise<{ groups: ChannelGroup[] }> {
    const url = req.server
      ? `${base}/api/community/servers/${REF_PLACEHOLDER_ID}/channels?server=${encodeURIComponent(req.server)}`
      : `${base}/api/community/servers/channels`;
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${config.voucher}` },
    });
    const body = await parseJsonResponse<{ groups?: ChannelGroup[] }>(res, "listChannels");
    return {
      groups: (body.groups ?? []).map((group) => ({
        category: group.category,
        channels: group.channels.map(({ ref, name, type, visibility, memberCount }) => ({
          ref,
          name,
          type,
          visibility,
          ...(memberCount !== undefined ? { memberCount } : {}),
        })),
      })),
    };
  }

  async function callListFriends(): Promise<{
    accepted: FriendCard[];
    pendingOutgoing: FriendCard[];
    pendingIncoming: FriendCard[];
  }> {
    // Blocked-friend data is owner-only. Both reads derive the bot from its credential.
    const get = async (path: string) => {
      const res = await fetchImpl(`${base}/api/community/friends/${path}`, {
        method: "GET",
        headers: { authorization: `Bearer ${config.voucher}` },
      });
      return res;
    };
    const [acceptedRes, pendingRes] = await Promise.all([get("accepted"), get("pending")]);
    const acceptedBody = await parseJsonResponse<{ accepted: FriendCard[] }>(acceptedRes, "listFriends");
    const pendingBody = await parseJsonResponse<{
      pendingIncoming: FriendCard[];
      pendingOutgoing: FriendCard[];
    }>(pendingRes, "listFriends");
    return {
      accepted: acceptedBody.accepted ?? [],
      pendingIncoming: pendingBody.pendingIncoming ?? [],
      pendingOutgoing: pendingBody.pendingOutgoing ?? [],
    };
  }

  async function callInboxPull(req: InboxPullRequest): Promise<InboxPullResponse> {
    // Self-scoped on the server; never forward a target-user identity.
    const { agentId: _omit, ...wire } = (req ?? {}) as unknown as Record<string, unknown>;
    const res = await fetchImpl(`${base}${communityProxyRoutes.inboxPull}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.voucher}`,
      },
      body: JSON.stringify(wire),
    });
    return parseJsonResponse<InboxPullResponse>(res, "inboxPull");
  }

  async function callListMarks(): Promise<MessageMarkListResponse> {
    const res = await fetchImpl(`${base}${communityProxyRoutes.marks}`, {
      method: "GET",
      headers: { authorization: `Bearer ${config.voucher}` },
    });
    return parseJsonResponse<MessageMarkListResponse>(res, "markList");
  }

  async function callAck(req: AckRequest): Promise<AckResponse> {
    // Preserve failed[]: partial cursor success must not become a full-ack receipt.
    const { agentId: _omit, ...wire } = (req ?? {}) as unknown as Record<string, unknown>;
    const res = await fetchImpl(`${base}${communityProxyRoutes.inboxAck}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.voucher}`,
      },
      body: JSON.stringify(wire),
    });
    return parseJsonResponse<AckResponse>(res, "ack");
  }

  async function callFriendRequest(req: { agentId: AgentId; username: string }): Promise<FriendRequestResult> {
    // The credential owns requester identity; bot requests retain owner approval.
    const { agentId: _omit, ...wire } = (req ?? {}) as unknown as Record<string, unknown>;
    const res = await fetchImpl(`${base}/api/community/friends/request`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.voucher}`,
      },
      body: JSON.stringify(wire),
    });
    return parseJsonResponse<FriendRequestResult>(res, "friendRequest");
  }

  async function callFriendRemove(req: { agentId: AgentId; username: string }): Promise<FriendRemoveResult> {
    const res = await fetchImpl(
      `${base}/api/community/friends/resolve?username=${encodeURIComponent(req.username)}`,
      {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${config.voucher}`,
        },
      },
    );
    return parseJsonResponse<FriendRemoveResult>(res, "friendRemove");
  }

  async function callCommit(req: Parameters<ServerApi["commit"]>[0]): ReturnType<ServerApi["commit"]> {
    const res = await fetchImpl(`${base}${LOCAL_MEMORY_COMMIT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.voucher}` },
      body: JSON.stringify({ log: req.log, reset: req.reset }),
    });
    return parseJsonResponse<Awaited<ReturnType<ServerApi["commit"]>>>(res, "commit");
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

  async function callInboxSnapshot(): Promise<InboxSnapshot> {
    // Server fetches do not advance read state. CLI pull performs a separate ack.
    const res = await fetchImpl(`${base}${communityProxyRoutes.inboxSnapshot}`, {
      method: "GET",
      headers: { authorization: `Bearer ${config.voucher}` },
    });
    return parseJsonResponse<InboxSnapshot>(res, "inboxSnapshot");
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
      // Error responses ARE JSON. Streaming success responses are binary.
      // Route through the shared helper so empty/HTML-502/read-fail all
      // surface as the same "upstream ..." message the other calls use.
      // parseJsonResponse ALWAYS throws when `!res.ok` (empty→non-JSON msg,
      // parse-fail→non-JSON msg, structured JSON→Error carrying .code/.hint).
      await parseJsonResponse<never>(res, "attachmentDownload");
      throw new Error("unreachable: parseJsonResponse must throw on !res.ok");
    }
    const encoded = res.headers.get("x-alook-filename");
    const filename = encoded ? decodeURIComponent(encoded) : path.basename(req.destPath);
    const contentType = res.headers.get("content-type") || "application/octet-stream";
    const size = Number(res.headers.get("content-length") ?? "0");
    const buf = Buffer.from(await res.arrayBuffer());
    fs.mkdirSync(path.dirname(req.destPath), { recursive: true });
    const tmp = `${req.destPath}.tmp`;
    try {
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, req.destPath);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch {  }
      throw err;
    }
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
    const res = await fetchImpl(`${base}/api/community/servers`, {
      method: "GET",
      headers: { authorization: `Bearer ${config.voucher}` },
    });
    const body = await parseJsonResponse<{ servers: Array<{ name: string; discriminator: string }> }>(
      res,
      "listServers",
    );

    return { servers: body.servers.map(projectServer) };
  }

  async function callJoinServer(req: { agentId: AgentId; invite: string }): Promise<{ server: Server }> {
    // The invite token is a ROUTE PARAM on the folded route (POST
    // /invites/<token>/join), not a body field. Body is empty; identity rides
    // the voucher as everywhere else.
    const res = await fetchImpl(
      `${base}/api/community/invites/${encodeURIComponent(req.invite)}/join`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.voucher}`,
        },
        body: "{}",
      },
    );
    const body = await parseJsonResponse<{ server?: { name: string; discriminator: string } }>(res, "joinServer");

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
    const res = await fetchImpl(
      `${base}/api/community/channels/${REF_PLACEHOLDER_ID}/${collection}/self?ref=${encodeURIComponent(req.channel)}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${config.voucher}` },
      },
    );
    await parseJsonResponse<void>(res, "leaveChannel");
    return { left: req.channel, scope };
  }

  async function callLeaveServer(
    req: { agentId: AgentId; server: string },
  ): Promise<LeaveServerResult> {
    const res = await fetchImpl(
      `${base}/api/community/servers/${REF_PLACEHOLDER_ID}/leave?server=${encodeURIComponent(req.server)}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${config.voucher}` },
      },
    );
    await parseJsonResponse<void>(res, "leaveServer");
    return { left: req.server, scope: "server" };
  }

  async function platformCall(path: string, method = "GET", body?: unknown): Promise<Record<string, unknown>> {
    const response = await fetchImpl(`${base}/api/community${path}`, { method,
      headers: { authorization: `Bearer ${config.voucher}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return parseJsonResponse<Record<string, unknown>>(response, "platform");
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

  async function callScheduleList(req: {
    from?: string;
    to?: string;
    creatorHandle?: string;
  }): Promise<ScheduleListResponse> {
    const params = new URLSearchParams();
    if (req.from) params.set("from", req.from);
    if (req.to) params.set("to", req.to);
    if (req.creatorHandle) params.set("creatorHandle", req.creatorHandle);
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    const res = await fetchImpl(`${base}/api/community/schedule/events${suffix}`, {
      method: "GET",
      headers: { authorization: `Bearer ${config.voucher}` },
    });
    return parseJsonResponse<ScheduleListResponse>(res, "scheduleList");
  }

  async function callScheduleCreate(req: ScheduleCreateRequest): Promise<{ event: ScheduleEvent }> {
    const res = await fetchImpl(`${base}/api/community/schedule/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.voucher}`,
      },
      body: JSON.stringify(req),
    });
    return parseJsonResponse<{ event: ScheduleEvent }>(res, "scheduleCreate");
  }

  async function callScheduleUpdate(req: { id: string; patch: ScheduleUpdateRequest }): Promise<{ event: ScheduleEvent }> {
    const res = await fetchImpl(`${base}/api/community/schedule/events/${encodeURIComponent(req.id)}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.voucher}`,
      },
      body: JSON.stringify(req.patch),
    });
    return parseJsonResponse<{ event: ScheduleEvent }>(res, "scheduleUpdate");
  }

  async function callScheduleDelete(req: { id: string }): Promise<{ deleted: true }> {
    const res = await fetchImpl(`${base}/api/community/schedule/events/${encodeURIComponent(req.id)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${config.voucher}` },
    });
    await parseJsonResponse<void>(res, "scheduleDelete");
    return { deleted: true };
  }

  return {
    platformFeedback: (req: BotFeedbackInput) => platformCall("/platform/feedback", "POST", req),
    platformMachine: callPlatformMachine,
    platformBot: callPlatformBot,
    platformServer: callPlatformServer,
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
    inboxPull: callInboxPull,
    inboxSnapshot: (_r: { agentId: AgentId }) => callInboxSnapshot(),
    ack: callAck,
    send: callSend,
    externalSend: callExternalSend,
    pageList: async (req) => {
      const query = new URLSearchParams();
      if (req.limit !== undefined) query.set("limit", String(req.limit));
      if (req.cursor) query.set("cursor", req.cursor);
      return platformCall(`/pages?${query}`) as ReturnType<ServerApi["pageList"]>;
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
    page: (req) => platformCall(`/pages/${encodeURIComponent(req.id)}/operations`, "POST", req.operation),
    read: callRead,
    resolve: callResolve,
    listMembers: callListMembers,
    attachmentUpload: callUpload,
    attachmentDownload: callDownload,
    updateProfile: callUpdateProfile,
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
