import type * as http from "http";
import type { URL } from "url";
import { serializeClonesError } from "../clones/beacons.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import {
  LOCAL_CLONES_MAX_TEXT_BYTES,
  LOCAL_CLONES_REF,
  formatRef,
  isLocalBeaconSyntax,
  isLocalClonesRef,
  isLocalRef,
  parseFullMessageRef,
  parseLocalClonesTarget,
  parseRef,
} from "../server/contract.js";
import type { InternalRegistration } from "./credential-broker.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import { normalizeContentEncoding, readBoundedRawBody, writeJson } from "./proxy-body-helpers.js";
import type { MatchedProxyRoute } from "./route-policy.js";

const STRICT_POS_INT_RE = /^[1-9]\d*$/;
const LOCAL_SERVER_QUERY_RE = /^\/*\.local(?:\/|#|$)/i;
const LOCAL_CLONES_CHAT_HTTP_MAX_BYTES = 320 * 1024;
const REMOTE_CLONES_RETIRED_HINT =
  "Cross-machine clones were retired; use `alook computer run --machine <cm_id>` to run shell/file/GUI commands on another online machine.";

export function localAlignmentActorKey(reg: InternalRegistration): string {
  return reg.clone ? `${reg.agentId}::clone:${reg.clone.cloneHandle.toLowerCase()}` : reg.agentId;
}

export function canonicalChannelRef(raw: string): string | null {
  try {
    const parsed = parseRef(raw.trim());
    if (parsed.seq !== undefined) return null;
    return formatRef({
      server: parsed.server,
      channel: parsed.channel,
      threadRootSeq: parsed.threadRootSeq,
    }).toLowerCase();
  } catch {
    return null;
  }
}

export function isCloneApprovalCardRoute(id: string): boolean {
  return id === "bots.creationRequests" || id === "servers.setupRequests";
}

export function writeCloneDenied(res: http.ServerResponse, code: string, error: string): void {
  writeJson(res, 403, { error, code, hint: "Coordinate with the main bot via /.local/clones." });
}

function queryParamsMatchScope(url: URL, cid: string, allowedRef: string): boolean {
  for (const key of ["ref", "target", "channel"] as const) {
    for (const val of url.searchParams.getAll(key)) {
      if (canonicalChannelRef(val) !== allowedRef) return false;
    }
  }
  for (const val of url.searchParams.getAll("channelId")) {
    if (val !== cid) return false;
  }
  return true;
}

function matchMessageRefChannel(raw: unknown, allowedRef: string): boolean {
  if (typeof raw !== "string") return false;
  const parsed = parseFullMessageRef(raw);
  return Boolean(parsed && canonicalChannelRef(parsed.channelRef) === allowedRef);
}

export function enforceCloneChannelScope(
  res: http.ServerResponse,
  matched: MatchedProxyRoute,
  reg: InternalRegistration,
  info: { method: string; url: URL; body?: Buffer; sendChannel?: string },
): boolean {
  const scope = matched.spec.channelScoped;
  if (!reg.clone || !scope) return false;
  if ((scope === "property" || scope === "schedule") && info.method === "GET") return false;

  const { ownerDmChannelId: cid, ownerDmRef } = reg.clone;
  const allowedRef = ownerDmRef ? canonicalChannelRef(ownerDmRef) : null;
  const matchRef = (raw: string | null | undefined) => Boolean(raw && canonicalChannelRef(raw) === allowedRef);

  let allowed = false;
  if (cid && allowedRef && queryParamsMatchScope(info.url, cid, allowedRef)) {
    const pathId = matched.params.channelId;
    if (matched.spec.id === "channels.attachments.upload") {
      const targets = info.url.searchParams.getAll("target");
      const pathOk = !pathId || pathId === "resolve" || pathId === cid;
      allowed = pathOk && targets.length <= 1;
    } else if (scope === "send") {
      const pathOk = pathId === "resolve" || pathId === cid;
      allowed = pathOk && matchRef(info.sendChannel);
    } else if (scope === "rename") {
      allowed = info.url.searchParams.getAll("ref").length === 1;
    } else if (info.body?.byteLength) {
      try {
        const obj = JSON.parse(new TextDecoder("utf-8").decode(info.body)) as Record<string, unknown>;
        if (scope === "property") {
          allowed = matched.params.messageId === "resolve"
            && typeof obj.channel === "string"
            && matchRef(obj.channel);
        } else if (scope === "schedule") {
          const hasSource = obj.sourceMessageRef !== undefined;
          const hasLegacy = obj.messageRef !== undefined;
          allowed = (hasSource || hasLegacy)
            && (!hasSource || matchMessageRefChannel(obj.sourceMessageRef, allowedRef))
            && (!hasLegacy || matchMessageRefChannel(obj.messageRef, allowedRef));
        } else {
          allowed = Array.isArray(obj.cursors)
            && obj.cursors.length > 0
            && obj.cursors.every((c: { channel?: unknown; channelId?: unknown }) => (
              typeof c?.channel === "string"
              && matchRef(c.channel)
              && (!c.channelId || c.channelId === cid)
            ));
        }
      } catch {
        allowed = false;
      }
    }
  }
  if (!allowed) {
    writeCloneDenied(res, "clone_channel_denied", "clone write is restricted to its bound owner DM thread");
  }
  return !allowed;
}

function parsePosInt(raw: string | number | null | undefined): number | undefined | null {
  if (raw === null || raw === undefined || raw === "") return undefined;
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
  if (!STRICT_POS_INT_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function parseReplyTo(raw: unknown): number | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number") return parsePosInt(raw);
  if (typeof raw === "string") {
    const cleaned = raw.startsWith("#") ? raw.slice(1) : raw;
    return cleaned === "" ? null : parsePosInt(cleaned);
  }
  return null;
}

function parseLocalClonesThread(rawRef: string) {
  const trimmed = rawRef.trim();
  if (!isLocalClonesRef(trimmed)) {
    return { ok: false as const, status: 404, code: "not_found", error: `unknown local channel: ${trimmed}` };
  }
  if (parseRef(trimmed).seq !== undefined) {
    return {
      ok: false as const,
      status: 400,
      code: "invalid_ref",
      error: "target must be a channel or thread ref, not a message ref",
    };
  }
  const target = parseLocalClonesTarget(trimmed);
  if (!target) {
    return {
      ok: false as const,
      status: 400,
      code: "invalid_ref",
      error: "thread root seq must be a positive integer",
    };
  }
  if (target.machineId !== null) {
    return {
      ok: false as const,
      status: 400,
      code: "unsupported_operation",
      error: "cross-machine clone channels (/.local/<machineId>) are no longer supported",
      hint: REMOTE_CLONES_RETIRED_HINT,
    };
  }
  return { ok: true as const, ...target };
}

function extractMessageText(body: Record<string, unknown>): string {
  const content =
    body.content && typeof body.content === "object" && !Array.isArray(body.content)
      ? (body.content as Record<string, unknown>)
      : null;
  if (typeof content?.text === "string") return content.text;
  return typeof body.text === "string" ? body.text : "";
}

async function readStrictJsonObject(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes = 32 * 1024,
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

export function hasLocalRefInQuery(requestUrl: URL): boolean {
  for (const key of ["ref", "target", "channel"] as const) {
    if (requestUrl.searchParams.getAll(key).some(isLocalRef)) return true;
  }
  return requestUrl.searchParams
    .getAll("server")
    .some((s) => LOCAL_SERVER_QUERY_RE.test(s.trim()) || isLocalRef(s));
}

export async function checkLocalRefBodyBarrier(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  matched: MatchedProxyRoute | null;
  existingBody?: Buffer;
}): Promise<{ handled: true } | { handled: false; bufferedBody?: Buffer }> {
  const { req, res, method, matched, existingBody } = params;
  const isProp = matched?.spec.id === "messages.properties" && (method === "PUT" || method === "DELETE");
  const isAck = matched?.spec.id === "users.inbox.ack" && method === "POST";
  const isSched =
    (matched?.spec.id === "schedule.events.collection" && method === "POST")
    || (matched?.spec.id === "schedule.events.item" && method === "PATCH");
  if (!isProp && !isAck && !isSched) return { handled: false };

  let bodyBuf: Buffer;
  if (existingBody !== undefined) {
    bodyBuf = existingBody;
  } else {
    if (req.headers["content-length"] === undefined && req.headers["transfer-encoding"] === undefined) {
      return { handled: false };
    }
    if (normalizeContentEncoding(req.headers["content-encoding"]) !== "identity") {
      req.resume();
      writeJson(res, 415, { error: "unsupported content-encoding", code: "unsupported_media_type" });
      return { handled: true };
    }
    const raw = await readBoundedRawBody(req, 256 * 1024);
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
      const obj = JSON.parse(new TextDecoder("utf-8").decode(bodyBuf)) as Record<string, unknown> | null;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const blocked =
          (isProp && typeof obj.channel === "string" && isLocalRef(obj.channel))
          || (isSched && typeof obj.sourceMessageRef === "string" && isLocalRef(obj.sourceMessageRef))
          || (isAck
            && Array.isArray(obj.cursors)
            && obj.cursors.some(
              (c) =>
                typeof (c as { channel?: unknown })?.channel === "string"
                && isLocalRef((c as { channel: string }).channel),
            ));
        if (blocked) {
          writeJson(res, 404, { error: "local refs cannot be forwarded to Alook cloud", code: "not_found" });
          return { handled: true };
        }
      }
    } catch {}
  }
  return { handled: false, bufferedBody: bodyBuf };
}

export async function handleClonesManageRoute(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  requestUrl: URL;
  matched: MatchedProxyRoute;
  reg: InternalRegistration;
  clonesService?: LocalCloneRuntime;
  assertWriteAlive?: () => boolean;
}): Promise<void> {
  const { req, res, method, requestUrl, matched, reg, clonesService, assertWriteAlive } = params;
  const rawMachine = requestUrl.searchParams.get("machine")?.trim();
  if (rawMachine !== undefined && rawMachine !== "self") {
    req.resume();
    writeJson(res, 400, {
      error: "cross-machine clones (--machine) are no longer supported",
      code: "unsupported_operation",
      hint: REMOTE_CLONES_RETIRED_HINT,
    });
    return;
  }
  if (!clonesService) {
    req.resume();
    writeJson(res, 503, { error: "local clones service unavailable", code: "clones_unavailable" });
    return;
  }
  const isCreate = matched.spec.id === "local.clones.create" && method === "POST";
  const body = isCreate ? await readStrictJsonObject(req, res) : (req.resume(), undefined);
  if (isCreate && !body) return;
  if (isCreate && assertWriteAlive && !assertWriteAlive()) return;
  try {
    switch (matched.spec.id) {
      case "local.clones.list":
        writeJson(res, 200, { clones: clonesService.listActiveClones(reg.agentId) });
        return;
      case "local.clones.deleted":
        writeJson(res, 200, { clones: clonesService.listDeletedClones(reg.agentId) });
        return;
      case "local.clones.create": {
        for (const [field, code] of [
          ["backend", "invalid_backend"],
          ["model", "invalid_model"],
        ] as const) {
          if (body![field] !== undefined && typeof body![field] !== "string") {
            writeJson(res, 400, { error: `${field} must be a non-empty string`, code });
            return;
          }
        }
        const opts = {
          ...(body!.backend !== undefined ? { backend: body!.backend as string } : {}),
          ...(body!.model !== undefined ? { model: body!.model as string } : {}),
        };
        const purpose = typeof body!.purpose === "string" ? body!.purpose : "";
        const created = await clonesService.createClone(
          reg.agentId,
          purpose,
          Object.keys(opts).length > 0 ? opts : undefined,
        );
        if (!res.destroyed && !res.writableEnded) writeJson(res, 200, created as unknown as Record<string, unknown>);
        return;
      }
      case "local.clones.recover": {
        const recovered = await clonesService.recoverClone(reg.agentId, matched.params.handle ?? "");
        if (!res.destroyed && !res.writableEnded) writeJson(res, 200, recovered as unknown as Record<string, unknown>);
        return;
      }
      case "local.clones.delete": {
        const deleted = await clonesService.deleteClone(reg.agentId, matched.params.handle ?? "");
        if (!res.destroyed && !res.writableEnded) writeJson(res, 200, deleted as unknown as Record<string, unknown>);
        return;
      }
      default:
        writeJson(res, 404, { error: "unknown local clones route", code: "not_found" });
    }
  } catch (err) {
    const out = serializeClonesError(err);
    if (!res.destroyed && !res.writableEnded) writeJson(res, out.status, out.body as Record<string, unknown>);
  }
}

export async function handleClonesChatRoute(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  requestUrl: URL;
  matched: MatchedProxyRoute;
  reg: InternalRegistration;
  clonesService?: LocalCloneRuntime;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
  assertWriteAlive?: () => boolean;
}): Promise<void> {
  const {
    req,
    res,
    method,
    requestUrl,
    matched,
    reg,
    clonesService,
    pullSendAlignmentGuard,
    assertWriteAlive,
  } = params;
  const sender = reg.clone ? { isMain: false, cloneHandle: reg.clone.cloneHandle } : { isMain: true };

  if (matched.spec.id === "local.clones.messages" && method === "POST") {
    const body = await readStrictJsonObject(req, res, LOCAL_CLONES_CHAT_HTTP_MAX_BYTES);
    if (!body) return;
    if (assertWriteAlive && !assertWriteAlive()) return;
    const target = parseLocalClonesThread(typeof body.channel === "string" ? body.channel : "");
    if (!target.ok) {
      writeJson(res, target.status, {
        error: target.error,
        code: target.code,
        ...(target.hint ? { hint: target.hint } : {}),
      });
      return;
    }
    if (!clonesService) {
      writeJson(res, 503, { error: "local clones service unavailable", code: "clones_unavailable" });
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
    if (body.attachments !== undefined) {
      if (!Array.isArray(body.attachments)) {
        writeJson(res, 400, { error: "attachments must be an array", code: "invalid_attachments" });
        return;
      }
      if (body.attachments.length > 0) {
        writeJson(res, 400, {
          error: "/.local/clones is text-only; pass local file paths instead of attachments",
          code: "attachments_not_supported",
        });
        return;
      }
    }
    const text = extractMessageText(body);
    if (Buffer.byteLength(text, "utf8") > LOCAL_CLONES_MAX_TEXT_BYTES) {
      writeJson(res, 413, {
        error: `message text exceeds 256 KiB (${LOCAL_CLONES_MAX_TEXT_BYTES} UTF-8 bytes) limit`,
        code: "message_too_large",
      });
      return;
    }
    const replyToSeq = parseReplyTo(body.replyToSeq !== undefined ? body.replyToSeq : body.replyTo);
    if (replyToSeq === null) {
      writeJson(res, 400, { error: "replyToSeq must be a positive integer", code: "invalid_reply_to" });
      return;
    }
    const actorKey = localAlignmentActorKey(reg);
    await pullSendAlignmentGuard.waitForInFlightPulls(actorKey);
    if (res.destroyed || res.writableEnded) return;
    if (assertWriteAlive && !assertWriteAlive()) return;
    const guard = pullSendAlignmentGuard.checkSend(actorKey, {
      channel: target.threadSeq === null ? LOCAL_CLONES_REF : `${LOCAL_CLONES_REF}/#${target.threadSeq}`,
    });
    if (guard.blocked) {
      writeJson(res, 409, { error: guard.error, code: "channel_not_aligned", hint: guard.hint });
      return;
    }
    try {
      const sent = clonesService.sendMessage(reg.agentId, sender, {
        threadSeq: target.threadSeq,
        text,
        replyToSeq,
        ack: typeof body.ack === "string" ? body.ack : undefined,
      });
      writeJson(res, 200, sent as unknown as Record<string, unknown>);
    } catch (err) {
      const out = serializeClonesError(err);
      writeJson(res, out.status, out.body as Record<string, unknown>);
    }
    return;
  }

  req.resume();
  const target = parseLocalClonesThread(requestUrl.searchParams.get("ref") ?? "");
  if (!target.ok) {
    writeJson(res, target.status, {
      error: target.error,
      code: target.code,
      ...(target.hint ? { hint: target.hint } : {}),
    });
    return;
  }
  if (!clonesService) {
    writeJson(res, 503, { error: "local clones service unavailable", code: "clones_unavailable" });
    return;
  }
  try {
    if (matched.spec.id === "local.clones.members") {
      writeJson(res, 200, clonesService.listMembers(reg.agentId) as unknown as Record<string, unknown>);
      return;
    }
    const before = parsePosInt(requestUrl.searchParams.get("before"));
    const after = parsePosInt(requestUrl.searchParams.get("after"));
    const around = parsePosInt(requestUrl.searchParams.get("around"));
    const limit = parsePosInt(requestUrl.searchParams.get("limit"));
    if (before === null || after === null || around === null || limit === null) {
      writeJson(res, 400, { error: "invalid pagination query parameter", code: "invalid_query" });
      return;
    }
    writeJson(
      res,
      200,
      clonesService.readHistory(reg.agentId, {
        threadSeq: target.threadSeq,
        before,
        after,
        around,
        limit,
      }) as unknown as Record<string, unknown>,
    );
  } catch (err) {
    const out = serializeClonesError(err);
    writeJson(res, out.status, out.body as Record<string, unknown>);
  }
}

export async function dispatchLocalInboxPull(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  reg: InternalRegistration;
  clonesService?: LocalCloneRuntime;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
  parsed?: { ack?: string; max?: number; maxInvalid?: boolean; hasCloudBeacon?: boolean };
  assertWriteAlive?: () => boolean;
}): Promise<boolean> {
  const { req, res, reg, clonesService, pullSendAlignmentGuard, parsed, assertWriteAlive } = params;
  const sender = reg.clone ? { isMain: false, cloneHandle: reg.clone.cloneHandle } : { isMain: true };
  let ack = parsed?.ack;
  let max = parsed?.max;
  let maxInvalid = parsed?.maxInvalid === true;

  if (parsed === undefined) {
    const bodyObj = await readStrictJsonObject(req, res);
    if (!bodyObj) return true;
    if (assertWriteAlive && !assertWriteAlive()) return true;
    ack = typeof bodyObj.ack === "string" ? bodyObj.ack : undefined;
    if (bodyObj.max !== undefined) {
      const m = parsePosInt(bodyObj.max as number);
      if (m === null) maxInvalid = true;
      else max = m;
    }
  }

  let threadSeq: number | undefined;
  let effectiveAck = ack;

  if (!reg.clone || reg.clone.ownerDmChannelId) {
    if (!ack) return false;
    const hasOwnLocalBeacon = Boolean(clonesService?.hasLocalBeacon(reg.agentId, sender, ack));
    if (!hasOwnLocalBeacon) {
      if (ack.startsWith("/") || isLocalRef(ack)) {
        const target = parseLocalClonesTarget(ack);
        if (!target) {
          if (!isLocalRef(ack)) return false;
          writeJson(res, 400, { error: "invalid local clones ref", code: "invalid_ref" });
          return true;
        }
        if (target.seq !== null) {
          writeJson(res, 400, {
            error: "inbox pull --ack target must be a channel or thread ref, not a message ref",
            code: "invalid_ref",
          });
          return true;
        }
        if (target.machineId !== null) {
          writeJson(res, 400, {
            error: "cross-machine clone channels (/.local/<machineId>) are no longer supported",
            code: "unsupported_operation",
            hint: REMOTE_CLONES_RETIRED_HINT,
          });
          return true;
        }
        threadSeq = target.threadSeq ?? undefined;
        effectiveAck = undefined;
      } else if (!(clonesService && isLocalBeaconSyntax(ack) && !parsed?.hasCloudBeacon)) {
        return false;
      }
    }
  }

  if (maxInvalid) {
    writeJson(res, 400, { error: "max must be a positive integer", code: "invalid_max" });
    return true;
  }
  if (!clonesService) {
    writeJson(res, 503, { error: "local clones service unavailable", code: "clones_unavailable" });
    return true;
  }

  const actorKey = localAlignmentActorKey(reg);
  const release = pullSendAlignmentGuard.beginInboxPull(actorKey);
  try {
    const pulled = clonesService.pullInbox(reg.agentId, sender, {
      ack: effectiveAck,
      max,
      ...(threadSeq !== undefined ? { threadSeq } : {}),
    });
    if (pulled.messages.length > 0) {
      pullSendAlignmentGuard.recordInboxPull(actorKey, { messages: pulled.messages as never });
    }
    writeJson(res, 200, {
      messages: pulled.messages,
      hasMore: pulled.hasMore,
      markedCount: pulled.markedCount,
      ackApplied: pulled.ackApplied,
      ackFailed: pulled.ackFailed,
    });
  } catch (err) {
    const out = serializeClonesError(err);
    writeJson(res, out.status, out.body as Record<string, unknown>);
  } finally {
    release();
  }
  return true;
}
