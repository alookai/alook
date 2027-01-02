import type * as http from "http";
import { filterPiiAttachmentUploadRequest } from "../pii/attachment-filter.js";
import {
  filterPiiDocUpdateRequest,
  filterPiiExternalSendRequest,
  filterPiiForwardRequest,
  filterPiiJsonStringsRequest,
  filterPiiRequest,
  logPiiFailure,
  writePiiError,
  type PiiLogSink,
  type PiiProxy,
} from "../pii/proxy.js";
import type { Cursor } from "../server/contract.js";
import type { InternalRegistration } from "./credential-broker.js";
import {
  normalizeChannelKey,
  type InboxAckBeaconStore,
} from "./inbox-ack-beacon-store.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import {
  capUpstreamAckCursors,
  normalizeContentEncoding,
  parseTerminalFailedCursors,
  parseValidCursors,
  readBoundedRawBody,
  writeJson,
} from "./proxy-body-helpers.js";
import {
  canonicalChannelRef,
  isCloneApprovalCardRoute,
  localAlignmentActorKey,
} from "./proxy-local-clones.js";
import type { MatchedProxyRoute } from "./route-policy.js";

type ExternalSendFilterResult = Awaited<ReturnType<typeof filterPiiExternalSendRequest>>;

export type PreparedRequestBodyResult =
  | { handled: true }
  | {
    handled: false;
    filteredBody: Buffer | undefined;
    filteredContentType: string | undefined;
    filteredSendChannel: string | undefined;
    forwardMessageRefs: string[];
    sentAttachmentIds: string[];
    sentPageId: string | undefined;
    extFiltered: ExternalSendFilterResult | undefined;
    requestHasAckCursors: boolean;
    requestAckPulled: boolean;
    rawPullAck: string | undefined;
    pullMax: number | undefined;
    pullMaxInvalid: boolean;
    sentAckChannelIdByRef: Map<string, string | null>;
  };

export type AckStateConsumer = (
  rawApplied: unknown,
  rawFailed: unknown,
  recordAlignmentGuard: boolean,
  extraChannelIdByRef?: Map<string, string>,
) => Cursor[];

export async function prepareRequestBodyAndAckState(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  reg: InternalRegistration;
  matched: MatchedProxyRoute | null;
  piiProxy: PiiProxy | undefined;
  ackBeacons: InboxAckBeaconStore | undefined;
  excludeChannelIds?: readonly string[];
  log?: PiiLogSink;
  onPiiError?: (error: unknown) => void;
}): Promise<PreparedRequestBodyResult> {
  const { req, res, reg, matched, piiProxy, ackBeacons, excludeChannelIds, log, onPiiError } = params;
  let filteredBody: Buffer | undefined;
  let filteredContentType: string | undefined;
  let filteredSendChannel: string | undefined;
  let forwardMessageRefs: string[] = [];
  let sentAttachmentIds: string[] = [];
  let sentPageId: string | undefined;
  let extFiltered: ExternalSendFilterResult | undefined;

  const isCommunitySend = matched?.spec.id === "channels.messages.send";
  const isMessageForward = matched?.spec.id === "messages.forward";
  const isCommunityInboxPull = matched?.spec.id === "users.inbox.pull";
  const isCloneApprovalCard = Boolean(reg.clone?.ownerDmChannelId && matched && isCloneApprovalCardRoute(matched.spec.id));
  const isPageArchiveWrite =
    (matched?.spec.id === "pages.collection" && req.method === "POST")
    || (matched?.spec.id === "pages.update" && req.method === "PUT");
  const isScheduleWrite =
    (matched?.spec.id === "schedule.events.collection" && req.method === "POST")
    || (matched?.spec.id === "schedule.events.item" && req.method === "PATCH");
  const piiSubjectId = reg.agentId;
  const failPii = (error: unknown): { handled: true } => {
    logPiiFailure(error, { botId: piiSubjectId, route: matched?.spec.id ?? "proxy.request", log });
    writePiiError(res, error);
    onPiiError?.(error);
    return { handled: true };
  };
  const extractAttachmentIds = (rawAttachments: unknown): string[] =>
    Array.isArray(rawAttachments)
      ? rawAttachments
          .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
          .map((id) => id.trim())
      : [];
  const extractPageId = (rawPage: unknown): string | undefined => {
    if (!rawPage || typeof rawPage !== "object" || Array.isArray(rawPage)) return undefined;
    const rawId = (rawPage as { id?: unknown }).id;
    return typeof rawId === "string" && rawId.trim().length > 0 ? rawId.trim() : undefined;
  };

  let requestHasAckCursors = false;
  let requestAckPulled = false;
  let rawPullAck: string | undefined;
  let pullMax: number | undefined;
  let pullMaxInvalid = false;
  const sentAckChannelIdByRef = new Map<string, string | null>();
  const expandBeaconAck = (bodyObj: Record<string, unknown>, rawAck: unknown): void => {
    if (typeof rawAck !== "string" || !ackBeacons || !reg.capabilities.has("read") || !reg.capabilities.has("send")) return;
    const resolved = ackBeacons.resolveCumulativeCursors(localAlignmentActorKey(reg), rawAck);
    if (!resolved) return;
    const cid = reg.clone?.ownerDmChannelId;
    const ref = reg.clone?.ownerDmRef ? canonicalChannelRef(reg.clone.ownerDmRef) : null;
    const cursors = reg.clone
      ? resolved.cursors.filter((c) => {
          if (cid && c.channelId) return c.channelId === cid;
          const cursorRef = canonicalChannelRef(c.channel);
          return ref !== null && cursorRef !== null && cursorRef === ref;
        })
      : resolved.cursors;
    const cappedCursors = capUpstreamAckCursors(
      cursors,
      (isCommunitySend || isMessageForward) ? filteredSendChannel : undefined,
    );
    if (cappedCursors.length > 0) {
      for (const cursor of cappedCursors) {
        if (!cursor.channelId) continue;
        const key = normalizeChannelKey(cursor.channel);
        const prev = sentAckChannelIdByRef.get(key);
        if (prev === undefined) sentAckChannelIdByRef.set(key, cursor.channelId);
        else if (prev !== cursor.channelId) sentAckChannelIdByRef.set(key, null);
      }
      bodyObj.ackCursors = cappedCursors;
      requestHasAckCursors = true;
    }
  };

  if (matched?.requestTransform === "piiExternalSend") {
    try {
      extFiltered = await filterPiiExternalSendRequest(req, piiSubjectId, piiProxy);
      filteredBody = extFiltered.body;
    } catch (error) {
      return failPii(error);
    }
    if (res.destroyed) return { handled: true };
  } else if (piiProxy && matched?.requestTransform === "piiSend") {
    try {
      const filtered = await filterPiiRequest(req, piiSubjectId, piiProxy);
      filteredSendChannel = filtered.channel;
      sentAttachmentIds = extractAttachmentIds(filtered.bodyObj.attachments);
      sentPageId = extractPageId(filtered.bodyObj.page);
      if (isCommunitySend) expandBeaconAck(filtered.bodyObj, filtered.rawAck);
      filteredBody = Buffer.from(JSON.stringify(filtered.bodyObj), "utf8");
    } catch (error) {
      return failPii(error);
    }
    if (res.destroyed) return { handled: true };
  } else if (piiProxy && matched?.requestTransform === "piiForward") {
    try {
      const filtered = await filterPiiForwardRequest(req, piiSubjectId, piiProxy);
      filteredSendChannel = filtered.target;
      forwardMessageRefs = filtered.messageRefs;
      expandBeaconAck(filtered.bodyObj, filtered.rawAck);
      filteredBody = Buffer.from(JSON.stringify(filtered.bodyObj), "utf8");
    } catch (error) {
      return failPii(error);
    }
    if (res.destroyed) return { handled: true };
  } else if (piiProxy && matched?.requestTransform === "piiDocWrite") {
    try {
      const filtered = await filterPiiDocUpdateRequest(req, piiSubjectId, piiProxy);
      filteredBody = filtered.body;
    } catch (error) {
      return failPii(error);
    }
    if (res.destroyed) return { handled: true };
  } else if (piiProxy && matched?.requestTransform === "piiAttachmentUpload") {
    try {
      const filtered = await filterPiiAttachmentUploadRequest(req, piiSubjectId, piiProxy);
      filteredBody = filtered.body;
      filteredContentType = filtered.contentType;
    } catch (error) {
      return failPii(error);
    }
    if (res.destroyed) return { handled: true };
  } else if (
    piiProxy
    && (matched?.requestTransform === "piiJsonStrings" || matched?.requestTransform === "piiPageUpload")
  ) {
    try {
      const rawContentType = req.headers["content-type"];
      const contentType = (Array.isArray(rawContentType) ? rawContentType[0] ?? "" : rawContentType ?? "").trim().toLowerCase();
      const mediaType = contentType.split(";", 1)[0]?.trim() ?? "";
      if (matched.requestTransform === "piiPageUpload" && mediaType === "multipart/form-data") {
        const filtered = await filterPiiAttachmentUploadRequest(req, piiSubjectId, piiProxy);
        filteredBody = filtered.body;
        filteredContentType = filtered.contentType;
      } else {
        const filtered = await filterPiiJsonStringsRequest(req, piiSubjectId, piiProxy);
        filteredBody = isCloneApprovalCard
          ? Buffer.from(JSON.stringify({ ...filtered.bodyObj, targetChannelId: reg.clone!.ownerDmChannelId }), "utf8")
          : filtered.body;
        if (
          isPageArchiveWrite
          && typeof filtered.bodyObj.archiveAttachmentId === "string"
          && filtered.bodyObj.archiveAttachmentId.trim()
        ) {
          sentAttachmentIds = [filtered.bodyObj.archiveAttachmentId.trim()];
        }
      }
    } catch (error) {
      return failPii(error);
    }
    if (res.destroyed) return { handled: true };
  } else if (
    isCommunitySend || isMessageForward || isCommunityInboxPull
    || isCloneApprovalCard || isScheduleWrite || matched?.spec.id === "channels.rename"
  ) {
    if (normalizeContentEncoding(req.headers["content-encoding"]) !== "identity") {
      req.resume();
      writeJson(res, 415, { error: "unsupported content-encoding", code: "unsupported_media_type" });
      return { handled: true };
    }
    const rawBody = await readBoundedRawBody(req, isCommunitySend ? 256 * 1024 : 64 * 1024);
    if (res.destroyed) return { handled: true };
    if (!rawBody.ok) {
      if (rawBody.reason === "too_large") {
        writeJson(res, 413, { error: "request body too large" });
      } else if (!res.writableEnded) {
        res.destroy();
      }
      return { handled: true };
    }
    filteredBody = rawBody.body;
    const isEmptyObj = filteredBody.byteLength === 0 && (isCommunityInboxPull || isCloneApprovalCard);
    if (filteredBody.byteLength > 0 || isEmptyObj) {
      const hasUtf8Bom = filteredBody.byteLength >= 3
        && filteredBody[0] === 0xef
        && filteredBody[1] === 0xbb
        && filteredBody[2] === 0xbf;
      let parsedBody: unknown;
      try {
        parsedBody = isEmptyObj ? {} : JSON.parse(new TextDecoder("utf-8").decode(filteredBody));
      } catch {
        writeJson(res, 400, { error: "invalid json payload", code: "invalid_request" });
        return { handled: true };
      }
      if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
        const bodyObj = parsedBody as Record<string, unknown>;
        if (isCommunityInboxPull && bodyObj.ackPulled === true) {
          requestAckPulled = true;
        }
        if (isCommunityInboxPull) {
          if (typeof bodyObj.ack === "string" && bodyObj.ack.trim()) rawPullAck = bodyObj.ack.trim();
          if ((requestAckPulled || rawPullAck) && !reg.capabilities.has("send")) {
            writeJson(res, 403, { error: "capability 'send' not granted to this voucher", code: "capability_denied" });
            return { handled: true };
          }
          if (bodyObj.max !== undefined) {
            if (typeof bodyObj.max === "number" && Number.isSafeInteger(bodyObj.max) && bodyObj.max >= 1) {
              pullMax = bodyObj.max;
            } else {
              pullMaxInvalid = true;
            }
          }
        }
        if (isCommunitySend) {
          if (!filteredSendChannel && typeof bodyObj.channel === "string" && bodyObj.channel.trim()) {
            filteredSendChannel = bodyObj.channel;
          }
          sentAttachmentIds = extractAttachmentIds(bodyObj.attachments);
          sentPageId = extractPageId(bodyObj.page);
        }
        if (isMessageForward) {
          if (!filteredSendChannel && typeof bodyObj.target === "string" && bodyObj.target.trim()) {
            filteredSendChannel = bodyObj.target;
          }
          if (Array.isArray(bodyObj.messageRefs)) {
            forwardMessageRefs = bodyObj.messageRefs.filter((v): v is string => typeof v === "string");
          }
        }
        const isMsgOrPull = isCommunitySend || isMessageForward || isCommunityInboxPull;
        const needPullScope = isCommunityInboxPull && (Boolean(reg.clone?.ownerDmChannelId) || !reg.clone);
        if (
          (isMsgOrPull && ("ack" in bodyObj || "ackCursors" in bodyObj))
          || ((isCommunitySend || isMessageForward) && ("piiSpans" in bodyObj || "skipAlignment" in bodyObj))
          || hasUtf8Bom || needPullScope || isCloneApprovalCard
        ) {
          const rawAck = isMsgOrPull ? bodyObj.ack : undefined;
          const rewritten: Record<string, unknown> = { ...bodyObj };
          // Never pass caller-supplied raw `ackCursors`, `piiSpans`, or `skipAlignment` through the proxy;
          // only daemon-managed beacons/PII filtering/alerts may populate them.
          if (isMsgOrPull) {
            delete rewritten.ack;
            delete rewritten.ackCursors;
          }
          if (isCommunitySend || isMessageForward) {
            delete rewritten.piiSpans;
            delete rewritten.skipAlignment;
          }
          if (isCloneApprovalCard) {
            rewritten.targetChannelId = reg.clone!.ownerDmChannelId;
          } else if (isCommunityInboxPull && reg.clone?.ownerDmChannelId) {
            rewritten.channelId = reg.clone.ownerDmChannelId;
            delete rewritten.excludeChannelIds;
            delete rewritten.excludeDmChildThreads;
          } else if (isCommunityInboxPull && !reg.clone) {
            rewritten.excludeDmChildThreads = true;
            if (excludeChannelIds?.length) {
              const prev = Array.isArray(rewritten.excludeChannelIds)
                ? rewritten.excludeChannelIds.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
              rewritten.excludeChannelIds = [...new Set([...prev, ...excludeChannelIds])];
            }
          }
          expandBeaconAck(rewritten, rawAck);
          filteredBody = Buffer.from(JSON.stringify(rewritten), "utf8");
        }
      } else if (isCloneApprovalCard) {
        writeJson(res, 400, { error: "invalid json payload", code: "invalid_request" });
        return { handled: true };
      } else if (hasUtf8Bom) {
        filteredBody = filteredBody.subarray(3);
      }
    }
  }

  return {
    handled: false,
    filteredBody,
    filteredContentType,
    filteredSendChannel,
    forwardMessageRefs,
    sentAttachmentIds,
    sentPageId,
    extFiltered,
    requestHasAckCursors,
    requestAckPulled,
    rawPullAck,
    pullMax,
    pullMaxInvalid,
    sentAckChannelIdByRef,
  };
}

export function confirmedAckWatermarkCursors(
  requested: readonly Cursor[],
  applied: readonly Cursor[],
): Array<{ channel: string; seq: number }> {
  if (requested.length === 0 || applied.length === 0) return [];
  const maxById = new Map<string, { channel: string; seq: number }>();
  const maxByChannelWithoutId = new Map<string, { channel: string; seq: number }>();
  const maxByChannelAll = new Map<string, { channel: string; seq: number }>();
  const recordMax = (map: Map<string, { channel: string; seq: number }>, key: string, cursor: Cursor) => {
    const prev = map.get(key);
    if (!prev || cursor.seq > prev.seq) map.set(key, { channel: cursor.channel, seq: cursor.seq });
  };
  for (const cursor of requested) {
    const key = normalizeChannelKey(cursor.channel);
    recordMax(maxByChannelAll, key, cursor);
    if (cursor.channelId) recordMax(maxById, cursor.channelId, cursor);
    else recordMax(maxByChannelWithoutId, key, cursor);
  }
  const confirmed: Array<{ channel: string; seq: number }> = [];
  for (const cursor of applied) {
    const key = normalizeChannelKey(cursor.channel);
    const matched = cursor.channelId
      ? (maxById.get(cursor.channelId) ?? maxByChannelWithoutId.get(key))
      : maxByChannelAll.get(key);
    if (!matched) continue;
    confirmed.push({ channel: matched.channel, seq: Math.min(cursor.seq, matched.seq) });
  }
  return confirmed;
}

export function createAckStateConsumer(params: {
  agentId: string;
  ackBeacons: InboxAckBeaconStore | undefined;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
  sentAckChannelIdByRef: Map<string, string | null>;
}): AckStateConsumer {
  const { agentId, ackBeacons, pullSendAlignmentGuard, sentAckChannelIdByRef } = params;
  return (
    rawApplied: unknown,
    rawFailed: unknown,
    recordAlignmentGuard: boolean,
    extraChannelIdByRef?: Map<string, string>,
  ): Cursor[] => {
    const enrichChannelId = (cursor: Cursor): Cursor | null => {
      if (cursor.channelId) return cursor;
      const key = normalizeChannelKey(cursor.channel);
      const sentCid = sentAckChannelIdByRef.get(key);
      const extraCid = extraChannelIdByRef?.get(key);
      if (sentCid === null || (sentCid !== undefined && extraCid !== undefined && sentCid !== extraCid)) {
        return null;
      }
      const cid = sentCid ?? extraCid;
      return cid ? { ...cursor, channelId: cid } : cursor;
    };
    const applied = parseValidCursors(rawApplied);
    const terminalFailed = parseTerminalFailedCursors(rawFailed);
    const enrichedApplied = applied
      .map(enrichChannelId)
      .filter((cursor): cursor is Cursor => cursor !== null);
    // Require a resolved channelId before consuming terminal failures so ref-only
    // failures can never wildcard-evict channelId-bearing beacons for a renamed channel.
    const enrichedFailed = terminalFailed
      .map(enrichChannelId)
      .filter((cursor): cursor is Cursor => cursor !== null && Boolean(cursor.channelId));
    const toConsume = [...enrichedApplied, ...enrichedFailed];
    if (toConsume.length > 0) {
      ackBeacons?.consumeAcknowledgedCursors(agentId, toConsume);
    }
    if (recordAlignmentGuard && applied.length > 0) {
      pullSendAlignmentGuard.recordInboxAck(agentId, { applied });
    }
    return enrichedApplied;
  };
}
