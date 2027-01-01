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
import type { LocalRouteContext, LocalRouteHandlerDef, LocalRouteResult } from "./local-capability-host.js";
import {
  LocalHttpError,
  readLocalJsonBody,
  readLocalRawBody,
  readOrHandleBody,
  writeJson,
} from "./proxy-body-helpers.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import { setProxyOpTarget } from "./proxy-op-telemetry.js";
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
    const raw = await readOrHandleBody(res, () => readLocalRawBody(req, { maxBytes: 256 * 1024, rejectEncoded: true }));
    if (!raw.ok || res.destroyed) return { handled: true };
    bodyBuf = raw.value;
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

function bad(status: number, code: string, msg: string, hint?: string): never {
  throw new LocalHttpError(status, code, msg, hint);
}

async function runClonesOp(fn: () => Promise<LocalRouteResult> | LocalRouteResult): Promise<LocalRouteResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof LocalHttpError) throw err;
    const out = serializeClonesError(err);
    return { status: out.status, body: out.body };
  }
}

export function createCloneRoutes(deps: {
  clonesService?: LocalCloneRuntime;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
}): LocalRouteHandlerDef[] {
  const checkManagePreconditions = (ctx: { requestUrl: URL }): LocalRouteResult | void => {
    const rawMachine = ctx.requestUrl.searchParams.get("machine")?.trim();
    if (rawMachine !== undefined && rawMachine !== "self") {
      bad(
        400, "unsupported_operation",
        "cross-machine clones (--machine) are no longer supported", REMOTE_CLONES_RETIRED_HINT,
      );
    }
    if (!deps.clonesService) bad(503, "clones_unavailable", "local clones service unavailable");
  };

  const requireThread = (rawRef: string) => {
    const target = parseLocalClonesThread(rawRef);
    if (!target.ok) bad(target.status, target.code, target.error, target.hint);
    return target;
  };

  const manageRoute = (
    id: string,
    fn: (svc: LocalCloneRuntime, ctx: LocalRouteContext) => Promise<LocalRouteResult> | LocalRouteResult,
    maxBytes?: number,
  ): LocalRouteHandlerDef => ({
    id,
    body: maxBytes ? { kind: "json", maxBytes, allowEmpty: true, rejectEncoded: true } : { kind: "none" },
    preCheck: checkManagePreconditions,
    handler: (ctx) => runClonesOp(() => fn(deps.clonesService!, ctx)),
  });

  return [
    {
      id: "local.clones.messages",
      body: (m) =>
        m === "POST"
          ? { kind: "json", maxBytes: LOCAL_CLONES_CHAT_HTTP_MAX_BYTES, allowEmpty: true, rejectEncoded: true }
          : { kind: "none" },
      handler: (ctx) =>
        runClonesOp(async () => {
          if (ctx.method === "POST") {
            const body = ctx.body;
            const target = requireThread(typeof body.channel === "string" ? body.channel : "");
            if (!deps.clonesService) bad(503, "clones_unavailable", "local clones service unavailable");
            for (const [key, code, label] of [
              ["page", "pages_not_supported", "Alook Pages"],
              ["question", "decision_cards_not_supported", "decision cards"],
            ] as const) {
              if (body[key] !== undefined) {
                bad(400, code, `/.local/clones is text-only; ${label} are not supported in local clone chat`);
              }
            }
            if (body.attachments !== undefined) {
              if (!Array.isArray(body.attachments)) bad(400, "invalid_attachments", "attachments must be an array");
              if (body.attachments.length > 0) {
                bad(
                  400, "attachments_not_supported",
                  "/.local/clones is text-only; pass local file paths instead of attachments",
                );
              }
            }
            const text = extractMessageText(body);
            if (Buffer.byteLength(text, "utf8") > LOCAL_CLONES_MAX_TEXT_BYTES) {
              bad(
                413, "message_too_large",
                `message text exceeds 256 KiB (${LOCAL_CLONES_MAX_TEXT_BYTES} UTF-8 bytes) limit`,
              );
            }
            const replyToSeq = parseReplyTo(body.replyToSeq !== undefined ? body.replyToSeq : body.replyTo);
            if (replyToSeq === null) bad(400, "invalid_reply_to", "replyToSeq must be a positive integer");
            const actorKey = localAlignmentActorKey(ctx.reg);
            await deps.pullSendAlignmentGuard.waitForInFlightPulls(actorKey);
            if (ctx.res.destroyed || ctx.res.writableEnded || !ctx.assertWriteAlive()) return { handled: true };
            const guard = deps.pullSendAlignmentGuard.checkSend(actorKey, {
              channel: target.threadSeq === null ? LOCAL_CLONES_REF : `${LOCAL_CLONES_REF}/#${target.threadSeq}`,
            });
            if (guard.blocked) bad(409, "channel_not_aligned", guard.error, guard.hint);
            const sender = ctx.reg.clone
              ? { isMain: false, cloneHandle: ctx.reg.clone.cloneHandle }
              : { isMain: true };
            return {
              status: 200,
              body: deps.clonesService.sendMessage(ctx.reg.agentId, sender, {
                threadSeq: target.threadSeq, text, replyToSeq,
                ack: typeof body.ack === "string" ? body.ack : undefined,
              }),
            };
          }
          const target = requireThread(ctx.requestUrl.searchParams.get("ref") ?? "");
          if (!deps.clonesService) bad(503, "clones_unavailable", "local clones service unavailable");
          const before = parsePosInt(ctx.requestUrl.searchParams.get("before"));
          const after = parsePosInt(ctx.requestUrl.searchParams.get("after"));
          const around = parsePosInt(ctx.requestUrl.searchParams.get("around"));
          const limit = parsePosInt(ctx.requestUrl.searchParams.get("limit"));
          if (before === null || after === null || around === null || limit === null) {
            bad(400, "invalid_query", "invalid pagination query parameter");
          }
          return {
            status: 200,
            body: deps.clonesService.readHistory(ctx.reg.agentId, {
              threadSeq: target.threadSeq, before, after, around, limit,
            }),
          };
        }),
    },
    {
      id: "local.clones.members",
      body: { kind: "none" },
      handler: (ctx) =>
        runClonesOp(() => {
          requireThread(ctx.requestUrl.searchParams.get("ref") ?? "");
          if (!deps.clonesService) bad(503, "clones_unavailable", "local clones service unavailable");
          return { status: 200, body: deps.clonesService.listMembers(ctx.reg.agentId) };
        }),
    },
    manageRoute("local.clones.list", (s, c) => ({ status: 200, body: { clones: s.listActiveClones(c.reg.agentId) } })),
    manageRoute("local.clones.create", async (s, c) => {
      for (const [field, code] of [["backend", "invalid_backend"], ["model", "invalid_model"]] as const) {
        if (c.body[field] !== undefined && typeof c.body[field] !== "string") {
          bad(400, code, `${field} must be a non-empty string`);
        }
      }
      const opts = {
        ...(c.body.backend !== undefined ? { backend: c.body.backend as string } : {}),
        ...(c.body.model !== undefined ? { model: c.body.model as string } : {}),
      };
      return {
        status: 200,
        body: await s.createClone(
          c.reg.agentId,
          typeof c.body.purpose === "string" ? c.body.purpose : "",
          Object.keys(opts).length > 0 ? opts : undefined,
        ),
      };
    }, 32 * 1024),
    manageRoute("local.clones.deleted", (s, c) => ({
      status: 200, body: { clones: s.listDeletedClones(c.reg.agentId) },
    })),
    manageRoute("local.clones.recover", async (s, c) => ({
      status: 200, body: await s.recoverClone(c.reg.agentId, c.params.handle ?? ""),
    })),
    manageRoute("local.clones.delete", async (s, c) => ({
      status: 200, body: await s.deleteClone(c.reg.agentId, c.params.handle ?? ""),
    })),
  ];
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
    const read = await readOrHandleBody(res, () =>
      readLocalJsonBody(req, { maxBytes: 32 * 1024, allowEmpty: true, rejectEncoded: true }));
    if (!read.ok || res.destroyed) return true;
    const bodyObj = read.value;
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
          setProxyOpTarget(res, "local");
          writeJson(res, 400, { error: "invalid local clones ref", code: "invalid_ref" });
          return true;
        }
        setProxyOpTarget(res, "local");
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
  setProxyOpTarget(res, "local");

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
