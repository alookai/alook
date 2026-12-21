import { randomUUID } from "node:crypto";
import type * as http from "http";
import type { URL } from "url";
import { serializeClonesError } from "../clones/beacons.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import { PiiError } from "../pii/evaluator.js";
import { checkTextsForPii, writePiiError, type PiiProxy } from "../pii/proxy.js";
import {
  LOCAL_CLONES_MAX_TEXT_BYTES,
  LOCAL_CLONES_REF,
  MAX_REMOTE_CLONE_ATTACHMENTS,
  REMOTE_CLONE_ATTACHMENT_ID_RE,
  formatLocalClonesBase,
  isLocalBeaconSyntax,
  isLocalClonesRef,
  isLocalRef,
  isValidLocalMachineId,
  parseLocalClonesTarget,
  parseRef,
  parseRemoteBeacon,
  type AgentAttachmentRef,
} from "../server/contract.js";
import type { InternalRegistration } from "./credential-broker.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import { normalizeContentEncoding, readBoundedRawBody, writeJson } from "./proxy-body-helpers.js";
import {
  createRemoteTunnelClient,
  type LocalClonesInnerRequest,
  type RemoteTunnelClient,
} from "./proxy-remote-tunnel.js";
import { matchProxyRoute, type MatchedProxyRoute } from "./route-policy.js";

const STRICT_POS_INT_RE = /^[1-9]\d*$/;
const LOCAL_SERVER_QUERY_RE = /^\/*\.local(?:\/|#|$)/i;
const LOCAL_CLONES_CHAT_HTTP_MAX_BYTES = 320 * 1024;

export {
  createRemoteTunnelClient,
  isLocalBeaconSyntax,
  type LocalClonesInnerRequest,
  type RemoteTunnelClient,
};

export function localAlignmentActorKey(reg: InternalRegistration): string {
  return reg.clone ? `${reg.agentId}::clone:${reg.clone.cloneHandle.toLowerCase()}` : reg.agentId;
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
  return { ok: true as const, ...target };
}

function resolveAttachmentMeta(
  agentId: string,
  raw: unknown,
  selfUploads: DaemonLocalServices["selfUploads"] | undefined,
  allowPreResolved: boolean,
): AgentAttachmentRef | null {
  if (typeof raw === "string" && REMOTE_CLONE_ATTACHMENT_ID_RE.test(raw)) {
    const cached = selfUploads?.get(agentId, raw);
    return cached
      ? { id: raw, filename: cached.filename, contentType: cached.contentType, size: cached.size }
      : { id: raw, filename: raw, contentType: null, size: null };
  }
  if (
    allowPreResolved
    && raw
    && typeof raw === "object"
    && typeof (raw as AgentAttachmentRef).id === "string"
    && REMOTE_CLONE_ATTACHMENT_ID_RE.test((raw as AgentAttachmentRef).id)
  ) {
    const att = raw as AgentAttachmentRef;
    return {
      id: att.id,
      filename: typeof att.filename === "string" && att.filename ? att.filename : att.id,
      contentType: typeof att.contentType === "string" ? att.contentType : null,
      size: typeof att.size === "number" && Number.isFinite(att.size) ? att.size : null,
    };
  }
  return null;
}

function resolveAttachmentList(
  agentId: string,
  rawList: unknown,
  selfUploads: DaemonLocalServices["selfUploads"] | undefined,
  allowPreResolved: boolean,
): { ok: true; attachments: AgentAttachmentRef[] } | { ok: false; code: string; error: string } {
  if (!Array.isArray(rawList)) {
    return { ok: false, code: "invalid_attachments", error: "attachments must be an array" };
  }
  if (rawList.length > MAX_REMOTE_CLONE_ATTACHMENTS) {
    return {
      ok: false,
      code: "invalid_attachments",
      error: "attachments must contain at most 10 valid attachment IDs",
    };
  }
  const attachments: AgentAttachmentRef[] = [];
  for (const raw of rawList) {
    const resolved = resolveAttachmentMeta(agentId, raw, selfUploads, allowPreResolved);
    if (!resolved) {
      return { ok: false, code: "invalid_attachments", error: "invalid attachment entry" };
    }
    attachments.push(resolved);
  }
  return { ok: true, attachments };
}

function extractMessageText(body: Record<string, unknown>): string {
  const content =
    body.content && typeof body.content === "object" && !Array.isArray(body.content)
      ? (body.content as Record<string, unknown>)
      : null;
  if (typeof content?.text === "string") return content.text;
  return typeof body.text === "string" ? body.text : "";
}

async function checkCrossMachinePii(
  res: http.ServerResponse,
  piiProxy: PiiProxy | undefined,
  agentId: string,
  texts: readonly string[],
  remoteLocalOnly = false,
): Promise<boolean> {
  if (remoteLocalOnly) {
    try {
      if (!piiProxy || (piiProxy.hasSyncedPipeline && !piiProxy.hasSyncedPipeline(agentId))) {
        writePiiError(
          res,
          new PiiError("PII_CONFIG_UNAVAILABLE", undefined, {
            message: "Remote clone PII policy has not been synced from the host machine.",
            hint: "Wait for or retry an RPC from the host machine so custom PII rules are synced before sending messages or uploads.",
          }),
        );
        return false;
      }
    } catch (err) {
      writePiiError(res, err);
      return false;
    }
  }
  if (!piiProxy) return true;
  const nonEmpty = texts.filter((t) => t.length > 0);
  if (nonEmpty.length === 0) return true;
  try {
    await checkTextsForPii(piiProxy, agentId, nonEmpty);
    return true;
  } catch (err) {
    writePiiError(res, err);
    return false;
  }
}

function errRes(status: number, code: string, error: string): { status: number; body: Record<string, unknown> } {
  return { status, body: { error, code } };
}

export async function executeLocalClonesRequest(
  inner: LocalClonesInnerRequest,
  ctx: {
    agentId: string;
    sender: { isMain: boolean; cloneHandle?: string };
    selfMachineId?: string;
    remoteLocalOnly?: boolean;
    allowPreResolvedAttachments?: boolean;
    clonesService: LocalCloneRuntime;
    selfUploads?: DaemonLocalServices["selfUploads"];
  },
): Promise<{ status: number; body: unknown }> {
  if (
    !inner
    || typeof inner !== "object"
    || Array.isArray(inner)
    || typeof inner.method !== "string"
    || typeof inner.pathname !== "string"
  ) {
    return errRes(400, "invalid_request", "invalid local clones request");
  }
  let matched: MatchedProxyRoute | null;
  try {
    matched = matchProxyRoute(inner.method, inner.pathname, inner.pathname);
  } catch {
    return errRes(400, "invalid_handle", "malformed route path");
  }
  if (!matched || matched.methodMismatchStatus || matched.queryMismatchStatus) {
    return errRes(404, "not_found", "unknown local clones route");
  }
  const query =
    inner.query && typeof inner.query === "object" && !Array.isArray(inner.query) ? inner.query : {};
  const body =
    inner.body && typeof inner.body === "object" && !Array.isArray(inner.body) ? inner.body : {};
  const { agentId, sender, clonesService, selfUploads } = ctx;

  try {
    switch (matched.spec.id) {
      case "local.clones.list":
        return { status: 200, body: { clones: clonesService.listActiveClones(agentId) } };
      case "local.clones.deleted":
        return { status: 200, body: { clones: clonesService.listDeletedClones(agentId) } };
      case "local.clones.create": {
        for (const [field, code] of [
          ["backend", "invalid_backend"],
          ["model", "invalid_model"],
        ] as const) {
          if (body[field] !== undefined && typeof body[field] !== "string") {
            return errRes(400, code, `${field} must be a non-empty string`);
          }
        }
        const opts = {
          ...(body.backend !== undefined ? { backend: body.backend as string } : {}),
          ...(body.model !== undefined ? { model: body.model as string } : {}),
        };
        const purpose = typeof body.purpose === "string" ? body.purpose : "";
        return {
          status: 200,
          body: await clonesService.createClone(
            agentId,
            purpose,
            Object.keys(opts).length > 0 ? opts : undefined,
          ),
        };
      }
      case "local.clones.recover":
        return { status: 200, body: clonesService.recoverClone(agentId, matched.params.handle ?? "") };
      case "local.clones.delete":
        return { status: 200, body: await clonesService.deleteClone(agentId, matched.params.handle ?? "") };
      case "local.clones.members": {
        const target = parseLocalClonesThread(query.ref ?? "");
        return target.ok
          ? { status: 200, body: clonesService.listMembers(agentId) }
          : errRes(target.status, target.code, target.error);
      }
      case "local.clones.messages": {
        if (inner.method === "GET") {
          const target = parseLocalClonesThread(query.ref ?? "");
          if (!target.ok) return errRes(target.status, target.code, target.error);
          const before = parsePosInt(query.before);
          const after = parsePosInt(query.after);
          const around = parsePosInt(query.around);
          const limit = parsePosInt(query.limit);
          if (before === null || after === null || around === null || limit === null) {
            return errRes(400, "invalid_query", "invalid pagination query parameter");
          }
          return {
            status: 200,
            body: clonesService.readHistory(agentId, {
              threadSeq: target.threadSeq,
              before,
              after,
              around,
              limit,
            }),
          };
        }
        const target = parseLocalClonesThread(typeof body.channel === "string" ? body.channel : "");
        if (!target.ok) return errRes(target.status, target.code, target.error);
        if (body.page !== undefined) {
          return errRes(400, "pages_not_supported", "/.local/clones is text-only; Alook Pages are not supported in local clone chat");
        }
        if (body.question !== undefined) {
          return errRes(400, "decision_cards_not_supported", "/.local/clones is text-only; decision cards are not supported in local clone chat");
        }
        let attachments: AgentAttachmentRef[] | undefined;
        if (body.attachments !== undefined) {
          if (!Array.isArray(body.attachments)) {
            return errRes(400, "invalid_attachments", "attachments must be an array");
          }
          if (body.attachments.length > 0) {
            const allowRemoteAttachments = Boolean(
              ctx.remoteLocalOnly || (target.machineId !== null && target.machineId !== ctx.selfMachineId),
            );
            if (!allowRemoteAttachments) {
              return errRes(400, "attachments_not_supported", "/.local/clones is text-only; pass local file paths instead of attachments");
            }
            const resolvedList = resolveAttachmentList(
              agentId,
              body.attachments,
              selfUploads,
              ctx.allowPreResolvedAttachments === true,
            );
            if (!resolvedList.ok) return errRes(400, resolvedList.code, resolvedList.error);
            attachments = resolvedList.attachments;
          }
        }
        const text = extractMessageText(body);
        if (Buffer.byteLength(text, "utf8") > LOCAL_CLONES_MAX_TEXT_BYTES) {
          return errRes(
            413,
            "message_too_large",
            `message text exceeds 256 KiB (${LOCAL_CLONES_MAX_TEXT_BYTES} UTF-8 bytes) limit`,
          );
        }
        const replyToSeq = parseReplyTo(body.replyToSeq !== undefined ? body.replyToSeq : body.replyTo);
        if (replyToSeq === null) {
          return errRes(400, "invalid_reply_to", "replyToSeq must be a positive integer");
        }
        return {
          status: 200,
          body: clonesService.sendMessage(agentId, sender, {
            threadSeq: target.threadSeq,
            text,
            ...(attachments?.length ? { attachments } : {}),
            replyToSeq,
            ack: typeof body.ack === "string" ? body.ack : undefined,
          }),
        };
      }
      case "users.inbox.pull": {
        const max = parsePosInt(body.max as string | number | undefined);
        const threadSeq =
          body.threadSeq === undefined || body.threadSeq === null
            ? undefined
            : parsePosInt(body.threadSeq as string | number);
        if (max === null) return errRes(400, "invalid_max", "max must be a positive integer");
        if (threadSeq === null) return errRes(400, "invalid_ref", "invalid threadSeq");
        const pulled = clonesService.pullInbox(agentId, sender, {
          ack: typeof body.ack === "string" ? body.ack : undefined,
          max,
          ...(threadSeq !== undefined ? { threadSeq } : {}),
        });
        return {
          status: 200,
          body: {
            messages: pulled.messages,
            hasMore: pulled.hasMore,
            markedCount: pulled.markedCount,
            ackApplied: pulled.ackApplied,
            ackFailed: pulled.ackFailed,
          },
        };
      }
      default:
        return errRes(404, "not_found", "unknown local clones route");
    }
  } catch (err) {
    return serializeClonesError(err);
  }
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

async function finishLocalOrRemote(
  res: http.ServerResponse,
  remoteId: string | null,
  reg: InternalRegistration,
  inner: LocalClonesInnerRequest,
  deps: {
    clonesService?: LocalCloneRuntime;
    remoteTunnel?: RemoteTunnelClient;
    selfMachineId?: string;
    sender?: { isMain: boolean; cloneHandle?: string };
    selfUploads?: DaemonLocalServices["selfUploads"];
  },
): Promise<{ status: number; body: unknown } | null> {
  if (remoteId) {
    if (reg.clone) {
      writeJson(res, 403, { error: "local clone cannot access remote machines", code: "clone_read_only" });
      return null;
    }
    if (!deps.remoteTunnel) {
      writeJson(res, 503, { error: "remote local clones tunnel unavailable", code: "clones_unavailable" });
      return null;
    }
    const out = await deps.remoteTunnel.sendTunnelRpc(remoteId, reg, inner);
    if (!res.destroyed && !res.writableEnded) writeJson(res, out.status, out.body as Record<string, unknown>);
    return out;
  }
  if (!deps.clonesService) {
    writeJson(res, 503, { error: "local clones service unavailable", code: "clones_unavailable" });
    return null;
  }
  const out = await executeLocalClonesRequest(inner, {
    agentId: reg.agentId,
    sender: deps.sender ?? { isMain: true },
    selfMachineId: deps.selfMachineId,
    remoteLocalOnly: reg.clone?.remoteLocalOnly,
    clonesService: deps.clonesService,
    selfUploads: deps.selfUploads,
  });
  if (!res.destroyed && !res.writableEnded) writeJson(res, out.status, out.body as Record<string, unknown>);
  return out;
}

export async function handleClonesManageRoute(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  requestUrl: URL;
  matched: MatchedProxyRoute;
  reg: InternalRegistration;
  clonesService?: LocalCloneRuntime;
  selfMachineId?: string;
  remoteTunnel?: RemoteTunnelClient;
  piiProxy?: PiiProxy;
}): Promise<void> {
  const { req, res, method, requestUrl, matched, reg, clonesService, selfMachineId, remoteTunnel, piiProxy } = params;
  const rawMachine = requestUrl.searchParams.get("machine")?.trim();
  if (rawMachine !== undefined && rawMachine !== "self" && !isValidLocalMachineId(rawMachine)) {
    req.resume();
    writeJson(res, 400, {
      error: '--machine must be "self" or a valid machine ID (cm_<id>)',
      code: "invalid_machine",
    });
    return;
  }
  const remoteId = rawMachine && rawMachine !== "self" && rawMachine !== selfMachineId ? rawMachine : null;
  if (remoteId && reg.clone) {
    req.resume();
    writeJson(res, 403, { error: "local clone cannot access remote machines", code: "clone_read_only" });
    return;
  }
  const isCreate = matched.spec.id === "local.clones.create" && method === "POST";
  const body = isCreate ? await readStrictJsonObject(req, res) : (req.resume(), undefined);
  if (isCreate && !body) return;
  const allowlistedCreateBody: Record<string, unknown> | undefined = isCreate && body
    ? {
        ...(body.purpose !== undefined ? { purpose: body.purpose } : {}),
        ...(body.backend !== undefined ? { backend: body.backend } : {}),
        ...(body.model !== undefined ? { model: body.model } : {}),
      }
    : undefined;
  if (remoteId && isCreate && typeof allowlistedCreateBody?.purpose === "string") {
    if (!(await checkCrossMachinePii(res, piiProxy, reg.agentId, [allowlistedCreateBody.purpose]))) return;
  }
  const finalBody =
    remoteId && method !== "GET"
      ? {
          ...(allowlistedCreateBody ?? {}),
          nonce: typeof body?.nonce === "string" && body.nonce.trim() ? body.nonce.trim() : randomUUID(),
        }
      : allowlistedCreateBody;
  await finishLocalOrRemote(
    res,
    remoteId,
    reg,
    { method, pathname: requestUrl.pathname, body: finalBody },
    { clonesService, remoteTunnel, selfMachineId },
  );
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
  selfMachineId?: string;
  remoteTunnel?: RemoteTunnelClient;
  piiProxy?: PiiProxy;
  selfUploads?: DaemonLocalServices["selfUploads"];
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
    selfMachineId,
    remoteTunnel,
    piiProxy,
    selfUploads,
  } = params;
  const sender = reg.clone ? { isMain: false, cloneHandle: reg.clone.cloneHandle } : { isMain: true };

  if (matched.spec.id === "local.clones.messages" && method === "POST") {
    const body = await readStrictJsonObject(req, res, LOCAL_CLONES_CHAT_HTTP_MAX_BYTES);
    if (!body) return;
    const target = parseLocalClonesThread(typeof body.channel === "string" ? body.channel : "");
    if (!target.ok) {
      writeJson(res, target.status, { error: target.error, code: target.code });
      return;
    }
    const remoteId = target.machineId && target.machineId !== selfMachineId ? target.machineId : null;
    if (remoteId && reg.clone) {
      writeJson(res, 403, { error: "local clone cannot access remote machines", code: "clone_read_only" });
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
    const text = extractMessageText(body);
    if (Buffer.byteLength(text, "utf8") > LOCAL_CLONES_MAX_TEXT_BYTES) {
      writeJson(res, 413, {
        error: `message text exceeds 256 KiB (${LOCAL_CLONES_MAX_TEXT_BYTES} UTF-8 bytes) limit`,
        code: "message_too_large",
      });
      return;
    }
    const isCrossMachine = Boolean(remoteId || reg.clone?.remoteLocalOnly);
    let resolvedAtts: AgentAttachmentRef[] | undefined;
    if (body.attachments !== undefined) {
      if (!Array.isArray(body.attachments)) {
        writeJson(res, 400, { error: "attachments must be an array", code: "invalid_attachments" });
        return;
      }
      if (body.attachments.length > 0) {
        if (!isCrossMachine) {
          writeJson(res, 400, {
            error: "/.local/clones is text-only; pass local file paths instead of attachments",
            code: "attachments_not_supported",
          });
          return;
        }
        const parsedAtts = resolveAttachmentList(reg.agentId, body.attachments, selfUploads, false);
        if (!parsedAtts.ok) {
          writeJson(res, 400, { error: parsedAtts.error, code: parsedAtts.code });
          return;
        }
        resolvedAtts = parsedAtts.attachments;
      }
    }
    if (isCrossMachine) {
      const piiTexts = [text, ...(resolvedAtts?.map((att) => att.filename) ?? [])];
      if (!(await checkCrossMachinePii(res, piiProxy, reg.agentId, piiTexts, Boolean(reg.clone?.remoteLocalOnly)))) return;
    }
    const actorKey = localAlignmentActorKey(reg);
    const base = remoteId
      ? target.channelBase
      : reg.clone?.remoteLocalOnly
        ? formatLocalClonesBase(selfMachineId)
        : LOCAL_CLONES_REF;
    await pullSendAlignmentGuard.waitForInFlightPulls(actorKey);
    if (res.destroyed || res.writableEnded) return;
    const guard = pullSendAlignmentGuard.checkSend(actorKey, {
      channel: target.threadSeq === null ? base : `${base}/#${target.threadSeq}`,
    });
    if (guard.blocked) {
      writeJson(res, 409, { error: guard.error, code: "channel_not_aligned", hint: guard.hint });
      return;
    }
    const sendBody: Record<string, unknown> = {
      channel: typeof body.channel === "string" ? body.channel : "",
      content: { text },
      ...(body.replyToSeq !== undefined ? { replyToSeq: body.replyToSeq } : {}),
      ...(body.replyTo !== undefined ? { replyTo: body.replyTo } : {}),
      ...(typeof body.ack === "string" ? { ack: body.ack } : {}),
      ...(resolvedAtts
        ? { attachments: remoteId ? resolvedAtts : resolvedAtts.map((att) => att.id) }
        : {}),
      ...(remoteId
        ? { nonce: typeof body.nonce === "string" && body.nonce.trim() ? body.nonce.trim() : randomUUID() }
        : {}),
    };
    await finishLocalOrRemote(
      res,
      remoteId,
      reg,
      { method: "POST", pathname: requestUrl.pathname, body: sendBody },
      { clonesService, remoteTunnel, selfMachineId, sender, selfUploads },
    );
    return;
  }

  req.resume();
  const target = parseLocalClonesThread(requestUrl.searchParams.get("ref") ?? "");
  if (!target.ok) {
    writeJson(res, target.status, { error: target.error, code: target.code });
    return;
  }
  const remoteId = target.machineId && target.machineId !== selfMachineId ? target.machineId : null;
  await finishLocalOrRemote(
    res,
    remoteId,
    reg,
    { method, pathname: requestUrl.pathname, query: Object.fromEntries(requestUrl.searchParams.entries()) },
    { clonesService, remoteTunnel, selfMachineId, sender, selfUploads },
  );
}

export async function dispatchLocalOrRemoteInboxPull(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  reg: InternalRegistration;
  clonesService?: LocalCloneRuntime;
  selfMachineId?: string;
  remoteTunnel?: RemoteTunnelClient;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
  parsed?: { ack?: string; max?: number; maxInvalid?: boolean; hasCloudBeacon?: boolean };
}): Promise<boolean> {
  const { req, res, reg, clonesService, selfMachineId, remoteTunnel, pullSendAlignmentGuard, parsed } = params;
  const sender = reg.clone ? { isMain: false, cloneHandle: reg.clone.cloneHandle } : { isMain: true };
  let ack = parsed?.ack;
  let max = parsed?.max;
  let maxInvalid = parsed?.maxInvalid === true;

  if (parsed === undefined) {
    const bodyObj = await readStrictJsonObject(req, res);
    if (!bodyObj) return true;
    ack = typeof bodyObj.ack === "string" ? bodyObj.ack : undefined;
    if (bodyObj.max !== undefined) {
      const m = parsePosInt(bodyObj.max as number);
      if (m === null) maxInvalid = true;
      else max = m;
    }
  }

  let remoteId: string | null = null;
  let pullBody: Record<string, unknown> = { ...(ack ? { ack } : {}), ...(max !== undefined ? { max } : {}) };

  if (!reg.clone) {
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
        remoteId = target.machineId && target.machineId !== selfMachineId ? target.machineId : null;
        pullBody = {
          ...(target.threadSeq !== null ? { threadSeq: target.threadSeq } : {}),
          ...(max !== undefined ? { max } : {}),
        };
      } else if (ack.includes(":")) {
        const remote = parseRemoteBeacon(ack);
        if (!remote) {
          writeJson(res, 400, {
            error: "invalid remote ack beacon",
            code: "invalid_ack",
            hint: "Use `alook inbox pull --ack /.local/<machineId>` to ack a remote machine channel.",
          });
          return true;
        }
        if (remote.machineId === selfMachineId) {
          writeJson(res, 400, {
            error: "remote ack beacon targets this machine",
            code: "invalid_ack",
            hint: "Use `alook inbox pull --ack /.local/clones` for this machine.",
          });
          return true;
        }
        remoteId = remote.machineId;
      } else if (!(clonesService && isLocalBeaconSyntax(ack) && !parsed?.hasCloudBeacon)) {
        return false;
      }
    }
  }

  if (maxInvalid) {
    writeJson(res, 400, { error: "max must be a positive integer", code: "invalid_max" });
    return true;
  }

  const actorKey = localAlignmentActorKey(reg);
  const release = pullSendAlignmentGuard.beginInboxPull(actorKey);
  try {
    const out = await finishLocalOrRemote(
      res,
      remoteId,
      reg,
      { method: "POST", pathname: "/api/community/users/me/inbox/pull", body: pullBody },
      { clonesService, remoteTunnel, selfMachineId, sender },
    );
    const msgs =
      out && out.status >= 200 && out.status < 300
        ? (out.body as { messages?: unknown[] } | null)?.messages
        : undefined;
    if (Array.isArray(msgs) && msgs.length > 0) {
      pullSendAlignmentGuard.recordInboxPull(actorKey, { messages: msgs as never });
    }
  } finally {
    release();
  }
  return true;
}
