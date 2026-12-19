import type * as http from "http";
import type { URL } from "url";
import { LocalClonesError } from "../clones/store.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import { isLocalClonesRef, isLocalRef, LOCAL_CLONES_REF, parseRef } from "../server/contract.js";
import type { InternalRegistration } from "./credential-broker.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import {
  normalizeContentEncoding,
  readBoundedRawBody,
  writeJson,
} from "./proxy-body-helpers.js";
import type { MatchedProxyRoute } from "./route-policy.js";

const MAX_CLONE_BODY_BYTES = 32 * 1024;
const MAX_LOCAL_CHAT_BODY_BYTES = 16 * 1024 * 1024;
const MAX_BARRIER_BODY_BYTES = 256 * 1024;
const STRICT_POS_INT_RE = /^[1-9]\d*$/;
const LOCAL_SERVER_QUERY_RE = /^\/*\.local(?:\/|#|$)/i;
const LOCAL_BEACON_SYNTAX_RE = /^l[0-9a-f]{3}$/i;

export function isLocalBeaconSyntax(raw: string): boolean {
  return LOCAL_BEACON_SYNTAX_RE.test(raw.trim());
}

export function localAlignmentActorKey(reg: InternalRegistration): string {
  return reg.clone ? `${reg.agentId}::clone:${reg.clone.cloneHandle.toLowerCase()}` : reg.agentId;
}

function parseStrictPositiveInt(raw: string | null): number | undefined | null {
  if (raw === null || raw === "") return undefined;
  if (!STRICT_POS_INT_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function parseStrictPositiveReplyTo(raw: unknown): number | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
  }
  if (typeof raw === "string") {
    const clean = raw.startsWith("#") ? raw.slice(1) : raw;
    if (clean === "") return null;
    return parseStrictPositiveInt(clean);
  }
  return null;
}

function parseLocalClonesThread(
  rawRef: string,
): { ok: true; threadSeq: number | null } | { ok: false; status: number; code: string; error: string } {
  const trimmed = rawRef.trim();
  if (!isLocalClonesRef(trimmed)) {
    return { ok: false, status: 404, code: "not_found", error: `unknown local channel: ${trimmed}` };
  }
  const parsed = parseRef(trimmed);
  if (parsed.seq !== undefined) {
    return { ok: false, status: 400, code: "invalid_ref", error: "target must be a channel or thread ref, not a message ref" };
  }
  if (
    parsed.threadRootSeq !== undefined
    && (!Number.isSafeInteger(parsed.threadRootSeq) || parsed.threadRootSeq < 1)
  ) {
    return { ok: false, status: 400, code: "invalid_ref", error: "thread root seq must be a positive integer" };
  }
  return { ok: true, threadSeq: parsed.threadRootSeq ?? null };
}

function writeClonesError(res: http.ServerResponse, err: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  if (err instanceof LocalClonesError) {
    const hint = err.hint
      ?? (err.code === "channel_not_aligned"
        ? "Run `alook inbox pull` and READ the new messages before deciding whether to resend, adjust, or skip your message."
        : undefined);
    writeJson(res, err.status, {
      error: err.message,
      code: err.code,
      ...(hint !== undefined ? { hint } : {}),
      ...(err.details ?? {}),
    });
    return;
  }
  writeJson(res, 500, {
    error: err instanceof Error ? err.message : "local clones error",
    code: "internal_error",
  });
}

async function readStrictJsonObject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes = MAX_CLONE_BODY_BYTES,
): Promise<Record<string, unknown> | null> {
  if (normalizeContentEncoding(req.headers["content-encoding"]) !== "identity") {
    req.resume();
    writeJson(res, 415, { error: "unsupported content-encoding", code: "unsupported_media_type" });
    return null;
  }
  const raw = await readBoundedRawBody(req, maxBytes);
  if (res.destroyed) return null;
  if (!raw.ok) {
    if (raw.reason === "too_large") {
      writeJson(res, 413, { error: "request body too large", code: "payload_too_large" });
    } else if (!res.writableEnded) {
      res.destroy();
    }
    return null;
  }
  if (raw.body.byteLength === 0) return {};
  try {
    const parsed = JSON.parse(raw.body.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      writeJson(res, 400, { error: "request body must be a JSON object", code: "invalid_json" });
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    writeJson(res, 400, { error: "invalid JSON payload", code: "invalid_json" });
    return null;
  }
}

/**
 * Fail-closed query barrier: rejects any `ref`, `target`, or `server` query
 * parameter targeting `/.local/*` or `.local` (case-insensitive) across all values.
 */
export function hasLocalRefInQuery(requestUrl: URL): boolean {
  for (const ref of requestUrl.searchParams.getAll("ref")) {
    if (isLocalRef(ref)) return true;
  }
  for (const target of requestUrl.searchParams.getAll("target")) {
    if (isLocalRef(target)) return true;
  }
  for (const channel of requestUrl.searchParams.getAll("channel")) {
    if (isLocalRef(channel)) return true;
  }
  for (const server of requestUrl.searchParams.getAll("server")) {
    const clean = server.trim();
    if (LOCAL_SERVER_QUERY_RE.test(clean) || isLocalRef(clean)) return true;
  }
  return false;
}

/**
 * Fail-closed JSON-body barrier for cloud routes that carry channel refs in
 * their request body (`messages.properties` PUT/DELETE, `users.inbox.ack` POST)
 * so `/.local/*` refs can never leak to Alook cloud upstream.
 */
export async function checkLocalRefBodyBarrier(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  matched: MatchedProxyRoute | null;
  existingBody?: Buffer;
}): Promise<{ handled: true } | { handled: false; bufferedBody?: Buffer }> {
  const { req, res, method, matched, existingBody } = params;
  const isPropMutation = matched?.spec.id === "messages.properties" && (method === "PUT" || method === "DELETE");
  const isInboxAck = matched?.spec.id === "users.inbox.ack" && method === "POST";
  const isScheduleMutation =
    (matched?.spec.id === "schedule.events.collection" && method === "POST")
    || (matched?.spec.id === "schedule.events.item" && method === "PATCH");
  if (!isPropMutation && !isInboxAck && !isScheduleMutation) return { handled: false };

  let bodyBuf: Buffer;
  if (existingBody !== undefined) {
    bodyBuf = existingBody;
  } else {
    // RFC 9112 §6.3: requests without Content-Length or Transfer-Encoding carry
    // a zero-length body; leave the stream untouched to preserve exact framing.
    if (req.headers["content-length"] === undefined && req.headers["transfer-encoding"] === undefined) {
      return { handled: false };
    }

    if (normalizeContentEncoding(req.headers["content-encoding"]) !== "identity") {
      req.resume();
      writeJson(res, 415, { error: "unsupported content-encoding", code: "unsupported_media_type" });
      return { handled: true };
    }
    const raw = await readBoundedRawBody(req, MAX_BARRIER_BODY_BYTES);
    if (res.destroyed) return { handled: true };
    if (!raw.ok) {
      if (raw.reason === "too_large") {
        writeJson(res, 413, { error: "request body too large", code: "payload_too_large" });
      } else if (!res.writableEnded) {
        res.destroy();
      }
      return { handled: true };
    }
    bodyBuf = raw.body;
  }
  if (bodyBuf.byteLength > 0) {
    try {
      const parsed = JSON.parse(new TextDecoder("utf-8").decode(bodyBuf)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (isPropMutation && typeof obj.channel === "string" && isLocalRef(obj.channel)) {
          writeJson(res, 404, { error: "local refs cannot be forwarded to Alook cloud", code: "not_found" });
          return { handled: true };
        }
        if (isScheduleMutation && typeof obj.sourceMessageRef === "string" && isLocalRef(obj.sourceMessageRef)) {
          writeJson(res, 404, { error: "local refs cannot be forwarded to Alook cloud", code: "not_found" });
          return { handled: true };
        }
        if (isInboxAck && Array.isArray(obj.cursors)) {
          for (const cursor of obj.cursors) {
            if (
              cursor
              && typeof cursor === "object"
              && typeof (cursor as { channel?: unknown }).channel === "string"
              && isLocalRef((cursor as { channel: string }).channel)
            ) {
              writeJson(res, 404, { error: "local refs cannot be forwarded to Alook cloud", code: "not_found" });
              return { handled: true };
            }
          }
        }
      }
    } catch {
      // Preserve invalid JSON for downstream handling.
    }
  }
  return { handled: false, bufferedBody: bodyBuf };
}

export async function handleClonesManageRoute(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  matched: MatchedProxyRoute;
  agentId: string;
  clonesService: LocalCloneRuntime | undefined;
}): Promise<void> {
  const { req, res, method, matched, agentId, clonesService } = params;
  if (!clonesService) {
    writeJson(res, 503, { error: "local clones service unavailable", code: "clones_unavailable" });
    req.resume();
    return;
  }
  try {
    if (matched.spec.id === "local.clones.list" && method === "GET") {
      req.resume();
      const clones = clonesService.listActiveClones(agentId);
      if (res.destroyed || res.writableEnded) return;
      writeJson(res, 200, { clones });
      return;
    }
    if (matched.spec.id === "local.clones.deleted" && method === "GET") {
      req.resume();
      const clones = clonesService.listDeletedClones(agentId);
      if (res.destroyed || res.writableEnded) return;
      writeJson(res, 200, { clones });
      return;
    }
    if (matched.spec.id === "local.clones.recover" && method === "POST") {
      req.resume();
      const handle = matched.params.handle ?? "";
      const recovered = clonesService.recoverClone(agentId, handle);
      if (res.destroyed || res.writableEnded) return;
      writeJson(res, 200, recovered);
      return;
    }
    if (matched.spec.id === "local.clones.create" && method === "POST") {
      const body = await readStrictJsonObject(req, res);
      if (!body) return;
      const purpose = typeof body.purpose === "string" ? body.purpose : "";
      for (const [field, code] of [["backend", "invalid_backend"], ["model", "invalid_model"]] as const) {
        if (body[field] !== undefined && typeof body[field] !== "string") {
          writeJson(res, 400, { error: `${field} must be a non-empty string`, code });
          return;
        }
      }
      const backend = body.backend as string | undefined;
      const model = body.model as string | undefined;
      const created = await clonesService.createClone(
        agentId,
        purpose,
        backend !== undefined || model !== undefined ? { ...(backend !== undefined ? { backend } : {}), ...(model !== undefined ? { model } : {}) } : undefined,
      );
      if (res.destroyed || res.writableEnded) return;
      writeJson(res, 200, created);
      return;
    }
    if (matched.spec.id === "local.clones.delete" && method === "DELETE") {
      req.resume();
      const handle = matched.params.handle ?? "";
      const deleted = await clonesService.deleteClone(agentId, handle);
      if (res.destroyed || res.writableEnded) return;
      writeJson(res, 200, deleted);
      return;
    }
    req.resume();
    writeJson(res, 405, { error: "method not allowed", code: "method_not_allowed" });
  } catch (err) {
    writeClonesError(res, err);
  }
}

export async function handleClonesChatRoute(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  requestUrl: URL;
  matched: MatchedProxyRoute;
  reg: InternalRegistration;
  clonesService: LocalCloneRuntime | undefined;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
}): Promise<void> {
  const { req, res, method, requestUrl, matched, reg, clonesService, pullSendAlignmentGuard } = params;
  if (!clonesService) {
    writeJson(res, 503, { error: "local clones service unavailable", code: "clones_unavailable" });
    req.resume();
    return;
  }
  const sender = reg.clone
    ? { isMain: false as const, cloneHandle: reg.clone.cloneHandle }
    : { isMain: true as const };

  try {
    if (matched.spec.id === "local.clones.messages" && method === "POST") {
      const body = await readStrictJsonObject(req, res, MAX_LOCAL_CHAT_BODY_BYTES);
      if (!body) return;
      const channel = typeof body.channel === "string" ? body.channel : "";
      const parsedTarget = parseLocalClonesThread(channel);
      if (!parsedTarget.ok) {
        writeJson(res, parsedTarget.status, { error: parsedTarget.error, code: parsedTarget.code });
        return;
      }
      if (Array.isArray(body.attachments) && body.attachments.length > 0) {
        writeJson(res, 400, {
          error: "/.local/clones is text-only; pass local file paths instead of attachments",
          code: "attachments_not_supported",
        });
        return;
      }
      if (body.page !== undefined) {
        writeJson(res, 400, {
          error: "/.local/clones is text-only; Alook Pages are not supported in local clone chat",
          code: "pages_not_supported",
        });
        return;
      }
      if (body.question !== undefined) {
        writeJson(res, 400, {
          error: "/.local/clones is text-only; decision cards are not supported in local clone chat",
          code: "decision_cards_not_supported",
        });
        return;
      }
      const content = body.content && typeof body.content === "object" && !Array.isArray(body.content)
        ? (body.content as Record<string, unknown>)
        : null;
      const text = typeof content?.text === "string"
        ? content.text
        : typeof body.text === "string"
          ? body.text
          : "";
      const rawReplyToInput = body.replyToSeq !== undefined ? body.replyToSeq : body.replyTo;
      const replyToSeq = parseStrictPositiveReplyTo(rawReplyToInput);
      if (replyToSeq === null) {
        writeJson(res, 400, { error: "replyToSeq must be a positive integer", code: "invalid_reply_to" });
        return;
      }
      const ack = typeof body.ack === "string" ? body.ack : undefined;
      const actorKey = localAlignmentActorKey(reg);
      const canonicalTarget = parsedTarget.threadSeq === null
        ? LOCAL_CLONES_REF
        : `${LOCAL_CLONES_REF}/#${parsedTarget.threadSeq}`;
      await pullSendAlignmentGuard.waitForInFlightPulls(actorKey);
      if (res.destroyed || res.writableEnded) return;
      const guardResult = pullSendAlignmentGuard.checkSend(actorKey, { channel: canonicalTarget });
      if (guardResult.blocked) {
        writeJson(res, 409, {
          error: guardResult.error,
          code: "channel_not_aligned",
          hint: guardResult.hint,
        });
        return;
      }
      const sent = clonesService.sendMessage(reg.agentId, sender, {
        threadSeq: parsedTarget.threadSeq,
        text,
        replyToSeq,
        ack,
      });
      writeJson(res, 200, sent);
      return;
    }

    if (matched.spec.id === "local.clones.messages" && method === "GET") {
      req.resume();
      const ref = requestUrl.searchParams.get("ref") ?? "";
      const parsedTarget = parseLocalClonesThread(ref);
      if (!parsedTarget.ok) {
        writeJson(res, parsedTarget.status, { error: parsedTarget.error, code: parsedTarget.code });
        return;
      }
      const before = parseStrictPositiveInt(requestUrl.searchParams.get("before"));
      const after = parseStrictPositiveInt(requestUrl.searchParams.get("after"));
      const around = parseStrictPositiveInt(requestUrl.searchParams.get("around"));
      const limit = parseStrictPositiveInt(requestUrl.searchParams.get("limit"));
      if (before === null || after === null || around === null || limit === null) {
        writeJson(res, 400, { error: "invalid pagination query parameter", code: "invalid_query" });
        return;
      }
      const page = clonesService.readHistory(reg.agentId, {
        threadSeq: parsedTarget.threadSeq,
        before,
        after,
        around,
        limit,
      });
      writeJson(res, 200, page);
      return;
    }

    if (matched.spec.id === "local.clones.members" && method === "GET") {
      req.resume();
      const ref = requestUrl.searchParams.get("ref") ?? "";
      const parsedTarget = parseLocalClonesThread(ref);
      if (!parsedTarget.ok) {
        writeJson(res, parsedTarget.status, { error: parsedTarget.error, code: parsedTarget.code });
        return;
      }
      writeJson(res, 200, clonesService.listMembers(reg.agentId));
      return;
    }

    req.resume();
    writeJson(res, 404, { error: "unknown local clones route", code: "not_found" });
  } catch (err) {
    writeClonesError(res, err);
  }
}

/**
 * Handles `POST /api/community/users/me/inbox/pull` directly in the local clones
 * store when either:
 *   1. The caller is a local clone (clones have no cloud inbox).
 *   2. The caller is the main bot acknowledging a local `[ack:lxxx]` beacon
 *      (including already-consumed syntactically local `lxxx` beacons not in cloud).
 * Returns wire-compliant `InboxPullResponse` (`ackApplied` populated).
 */
export async function handleCloneOrLocalBeaconInboxPull(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  reg: InternalRegistration;
  clonesService: LocalCloneRuntime;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
  parsed?: { ack?: string; max?: number; maxInvalid?: boolean; hasCloudBeacon?: boolean };
}): Promise<boolean> {
  const { req, res, reg, clonesService, pullSendAlignmentGuard, parsed } = params;
  const sender = reg.clone
    ? { isMain: false as const, cloneHandle: reg.clone.cloneHandle }
    : { isMain: true as const };

  let ack: string | undefined;
  let max: number | undefined;
  let maxInvalid = false;
  let hasCloudBeacon = false;
  if (parsed !== undefined) {
    ack = parsed.ack;
    max = parsed.max;
    maxInvalid = parsed.maxInvalid === true;
    hasCloudBeacon = parsed.hasCloudBeacon === true;
  } else {
    const bodyObj = await readStrictJsonObject(req, res);
    if (!bodyObj) return true;
    ack = typeof bodyObj.ack === "string" ? bodyObj.ack : undefined;
    if (bodyObj.max !== undefined) {
      if (typeof bodyObj.max === "number" && Number.isSafeInteger(bodyObj.max) && bodyObj.max >= 1) {
        max = bodyObj.max;
      } else {
        maxInvalid = true;
      }
    }
  }

  const isLocalMainBeacon = Boolean(
    ack
      && (clonesService.hasLocalBeacon(reg.agentId, sender, ack)
        || (isLocalBeaconSyntax(ack) && !hasCloudBeacon)),
  );
  if (!reg.clone && !isLocalMainBeacon) {
    return false;
  }
  if (maxInvalid) {
    writeJson(res, 400, { error: "max must be a positive integer", code: "invalid_max" });
    return true;
  }

  const actorKey = localAlignmentActorKey(reg);
  const release = pullSendAlignmentGuard.beginInboxPull(actorKey);
  try {
    const pulled = clonesService.pullInbox(reg.agentId, sender, { ack, max });
    if (pulled.messages.length > 0) {
      pullSendAlignmentGuard.recordInboxPull(actorKey, { messages: pulled.messages });
    }
    writeJson(res, 200, {
      messages: pulled.messages,
      hasMore: pulled.hasMore,
      markedCount: pulled.markedCount,
      ackApplied: pulled.ackApplied,
      ackFailed: pulled.ackFailed,
    });
  } catch (err) {
    writeClonesError(res, err);
  } finally {
    release();
  }
  return true;
}
