import type * as http from "http";
import type { URL } from "url";
import {
  authorizeProxyRequest,
  singleBoundCloudChannelId,
  type ProxyAuthorizationTarget,
} from "./bot-policy.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import type { UpstreamFetchInit, UpstreamFetchResponse } from "./proxy-attachment-transport.js";
import { parseJsonObjectFromBuffer, readIdentityJsonBuffer, writeJson } from "./proxy-body-helpers.js";
import type { MatchedProxyRoute } from "./route-policy.js";

const APPROVAL_CARD_ROUTE_IDS = new Set(["bots.creationRequests", "servers.setupRequests"]);
const MAX_POLICY_JSON_BODY_BYTES = 256 * 1024;

export function checkPreBodyScopePolicy(params: {
  res: http.ServerResponse;
  req: http.IncomingMessage;
  reg: InternalRegistration;
  matched: MatchedProxyRoute;
  requestUrl: URL;
}): boolean {
  const { req, res, reg, matched, requestUrl } = params;
  if (reg.policy.writeScope.kind === "all") return true;
  if (matched.scopeTargetKind !== "query_ref" && matched.scopeTargetKind !== "upload_target_or_unscoped") {
    return true;
  }
  const target: ProxyAuthorizationTarget = matched.scopeTargetKind === "query_ref"
    ? { queryRefs: requestUrl.searchParams.getAll("ref") }
    : {
        pathChannelId: matched.params.channelId,
        queryTargetRefs: [
          ...requestUrl.searchParams.getAll("target"),
          ...requestUrl.searchParams.getAll("ref"),
          ...requestUrl.searchParams.getAll("channel"),
        ],
        queryChannelIds: [
          ...requestUrl.searchParams.getAll("channelId"),
          ...requestUrl.searchParams.getAll("channel_id"),
        ],
      };
  const decision = authorizeProxyRequest(reg.policy, matched, target);
  if (!decision.allowed) {
    writeJson(res, decision.status, { error: decision.error, code: decision.code });
    req.resume();
    return false;
  }
  return true;
}

async function fetchScheduleItemSourceChannelId(params: {
  eventId: string;
  reg: InternalRegistration;
  broker: CredentialBroker;
  fetchUpstream: (pathname: string, init: UpstreamFetchInit) => Promise<UpstreamFetchResponse>;
  timeoutMs: number;
}): Promise<{ ok: true; sourceChannelId: string | null } | { ok: false }> {
  const { eventId, reg, broker, fetchUpstream, timeoutMs } = params;
  try {
    const res = await fetchUpstream(`/api/community/schedule/events/${encodeURIComponent(eventId)}`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${reg.runnerKey}`,
        [broker.headerNames.agentId.toLowerCase()]: reg.agentId,
        [broker.headerNames.client.toLowerCase()]: broker.clientLabel,
        [broker.headerNames.capabilities.toLowerCase()]: [...reg.policy.capabilities].join(","),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false };
    const parsed = (await res.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
    const root = parsed as Record<string, unknown>;
    const eventObj = root.event && typeof root.event === "object" && !Array.isArray(root.event)
      ? (root.event as Record<string, unknown>)
      : root;
    const rawSourceMsg = eventObj.sourceMessage;
    const sourceMessage = rawSourceMsg && typeof rawSourceMsg === "object" && !Array.isArray(rawSourceMsg)
      ? (rawSourceMsg as Record<string, unknown>)
      : null;
    const candidate =
      (typeof sourceMessage?.channelId === "string" ? sourceMessage.channelId : null)
      ?? (typeof eventObj.sourceChannelId === "string" ? eventObj.sourceChannelId : null)
      ?? (typeof root.sourceChannelId === "string" ? root.sourceChannelId : null);
    return { ok: true, sourceChannelId: candidate };
  } catch {
    return { ok: false };
  }
}

export async function checkPostBodyScopePolicy(params: {
  res: http.ServerResponse;
  reg: InternalRegistration;
  matched: MatchedProxyRoute;
  requestUrl: URL;
  filteredBody: Buffer | undefined;
  filteredSendChannel: string | undefined;
  broker: CredentialBroker;
  fetchUpstream: (pathname: string, init: UpstreamFetchInit) => Promise<UpstreamFetchResponse>;
  timeoutMs: number;
}): Promise<boolean> {
  const { res, reg, matched, requestUrl, filteredBody, filteredSendChannel, broker, fetchUpstream, timeoutMs } = params;
  if (reg.policy.writeScope.kind === "all") return true;

  const bodyObj = parseJsonObjectFromBuffer(filteredBody);
  let target: ProxyAuthorizationTarget;

  switch (matched.scopeTargetKind) {
    case "none":
    case "local_clones_body":
    case "query_ref":
    case "upload_target_or_unscoped":
      return true;
    case "send_body_and_path": {
      const bodyChannelRef =
        filteredSendChannel
        ?? (typeof bodyObj?.channel === "string" ? bodyObj.channel : undefined);
      target = {
        pathChannelId: matched.params.channelId,
        bodyChannelRef,
        queryRefs: requestUrl.searchParams.getAll("ref"),
        queryTargetRefs: [
          ...requestUrl.searchParams.getAll("target"),
          ...requestUrl.searchParams.getAll("channel"),
        ],
        queryChannelIds: [
          ...requestUrl.searchParams.getAll("channelId"),
          ...requestUrl.searchParams.getAll("channel_id"),
        ],
      };
      break;
    }
    case "body_channel_ref": {
      target = {
        pathMessageId: matched.params.messageId,
        bodyChannelRef: typeof bodyObj?.channel === "string" ? bodyObj.channel : undefined,
        queryRefs: requestUrl.searchParams.getAll("ref"),
        queryTargetRefs: [
          ...requestUrl.searchParams.getAll("target"),
          ...requestUrl.searchParams.getAll("channel"),
        ],
      };
      break;
    }
    case "body_source_msg_ref": {
      const rawSourceRef =
        typeof bodyObj?.sourceMessageRef === "string"
          ? bodyObj.sourceMessageRef
          : typeof bodyObj?.messageRef === "string"
            ? bodyObj.messageRef
            : undefined;
      target = { bodySourceRef: rawSourceRef };
      break;
    }
    case "schedule_item_guard": {
      if (reg.policy.writeScope.cloudChannelIds.size === 0) {
        target = { scheduleItemSourceChannelId: null };
        break;
      }
      const eventId = matched.params.eventId?.trim();
      if (!eventId) {
        target = { scheduleItemReadFailed: true };
        break;
      }
      const fetched = await fetchScheduleItemSourceChannelId({
        eventId,
        reg,
        broker,
        fetchUpstream,
        timeoutMs,
      });
      if (res.destroyed) return false;
      const hasNewSourceRef = Boolean(
        bodyObj && (Object.hasOwn(bodyObj, "sourceMessageRef") || Object.hasOwn(bodyObj, "messageRef")),
      );
      const newSourceRef = hasNewSourceRef
        ? (typeof bodyObj!.sourceMessageRef === "string"
            ? bodyObj!.sourceMessageRef
            : typeof bodyObj!.messageRef === "string"
              ? bodyObj!.messageRef
              : null)
        : undefined;
      target = fetched.ok
        ? {
            scheduleItemSourceChannelId: fetched.sourceChannelId,
            ...(newSourceRef !== undefined ? { scheduleItemNewSourceRef: newSourceRef } : {}),
          }
        : { scheduleItemReadFailed: true };
      break;
    }
    case "ack_cursors_body": {
      target = {
        ackCursors: Array.isArray(bodyObj?.cursors) ? bodyObj.cursors : null,
      };
      break;
    }
  }

  const decision = authorizeProxyRequest(reg.policy, matched, target);
  if (!decision.allowed) {
    writeJson(res, decision.status, { error: decision.error, code: decision.code });
    return false;
  }
  return true;
}

export async function maybeInjectBoundApprovalTargetChannelId(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  reg: InternalRegistration;
  matched: MatchedProxyRoute;
  filteredBody: Buffer | undefined;
}): Promise<{ handled: true } | { handled: false; filteredBody: Buffer | undefined }> {
  const { req, res, reg, matched, filteredBody } = params;
  if (!APPROVAL_CARD_ROUTE_IDS.has(matched.spec.id) || reg.policy.writeScope.kind === "all") {
    return { handled: false, filteredBody };
  }
  const ownerDmChannelId = singleBoundCloudChannelId(reg.policy);
  if (!ownerDmChannelId) {
    req.resume();
    writeJson(res, 403, {
      error: "approval card requests require a bound cloud channel in voucher writeScope",
      code: "scope_denied",
    });
    return { handled: true };
  }
  let bodyBuf = filteredBody;
  if (bodyBuf === undefined) {
    const raw = await readIdentityJsonBuffer(req, res, MAX_POLICY_JSON_BODY_BYTES);
    if (!raw.ok) return { handled: true };
    bodyBuf = raw.body;
  }
  const obj = parseJsonObjectFromBuffer(bodyBuf);
  if (!obj) return { handled: false, filteredBody: bodyBuf };
  const next = { ...obj, targetChannelId: ownerDmChannelId };
  return { handled: false, filteredBody: Buffer.from(JSON.stringify(next), "utf8") };
}

export function injectBoundInboxPullChannelId(
  filteredBody: Buffer | undefined,
  ownerDmChannelId: string,
): Buffer {
  const obj = parseJsonObjectFromBuffer(filteredBody) ?? {};
  const next = { ...obj, channelId: ownerDmChannelId };
  return Buffer.from(JSON.stringify(next), "utf8");
}
