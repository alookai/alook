import type * as http from "http";
import { filterPiiAttachmentUploadRequest } from "../pii/attachment-filter.js";
import { PiiError } from "../pii/evaluator.js";
import { WORK_THREADS_PII_ID } from "../pii/store.js";
import {
  filterPiiDocUpdateRequest,
  filterPiiExternalSendRequest,
  filterPiiJsonStringsRequest,
  filterPiiRequest,
  writePiiError,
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
import { isWorkThreadPageArchiveWrite, type MatchedProxyRoute } from "./route-policy.js";

export type ExternalSendFilterResult = Awaited<ReturnType<typeof filterPiiExternalSendRequest>>;

export type PreparedRequestBodyResult =
  | { handled: true }
  | {
    handled: false;
    filteredBody: Buffer | undefined;
    filteredContentType: string | undefined;
    filteredSendChannel: string | undefined;
    sentAttachmentIds: string[];
    piiTriggeredFilters: { id: string; name: string }[];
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
  onPiiError?: (error: unknown) => void;
}): Promise<PreparedRequestBodyResult> {
  const { req, res, reg, matched, piiProxy, ackBeacons, onPiiError } = params;
  const failPii = (error: unknown): { handled: true } => {
    writePiiError(res, error);
    onPiiError?.(error);
    return { handled: true };
  };
  let filteredBody: Buffer | undefined;
  let filteredContentType: string | undefined;
  let filteredSendChannel: string | undefined;
  let sentAttachmentIds: string[] = [];
  let piiTriggeredFilters: { id: string; name: string }[] = [];
  let extFiltered: ExternalSendFilterResult | undefined;

  const isCommunitySend = matched?.spec.id === "channels.messages.send";
  const isCommunityInboxPull = matched?.spec.id === "users.inbox.pull";
  const isWorkThreadPageArchive = Boolean(
    reg.workThread && isWorkThreadPageArchiveWrite(matched?.spec.id, req.method),
  );
  const piiSubjectId = reg.workThread ? WORK_THREADS_PII_ID : reg.agentId;
  const extractAttachmentIds = (rawAttachments: unknown): string[] =>
    Array.isArray(rawAttachments)
      ? rawAttachments.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : [];

  let requestHasAckCursors = false;
  let requestAckPulled = false;
  let rawPullAck: string | undefined;
  let pullMax: number | undefined;
  let pullMaxInvalid = false;
  const sentAckChannelIdByRef = new Map<string, string | null>();
  const expandBeaconAck = (bodyObj: Record<string, unknown>, rawAck: unknown): void => {
    if (typeof rawAck !== "string" || !ackBeacons || !reg.capabilities.has("read")) return;
    const resolved = ackBeacons.resolveCumulativeCursors(reg.agentId, rawAck);
    if (!resolved) return;
    const cappedCursors = capUpstreamAckCursors(
      resolved.cursors,
      isCommunitySend ? filteredSendChannel : undefined,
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

  if (reg.clone?.remoteLocalOnly && matched?.requestTransform?.startsWith("pii")) {
    try {
      if (!piiProxy || (piiProxy.hasSyncedPipeline && !piiProxy.hasSyncedPipeline(piiSubjectId))) {
        req.resume();
        return failPii(
          new PiiError("PII_CONFIG_UNAVAILABLE", undefined, {
            message: "Remote clone PII policy has not been synced from the host machine.",
            hint: "Wait for or retry an RPC from the host machine so custom PII rules are synced before sending messages or uploads.",
          }),
        );
      }
    } catch (error) {
      req.resume();
      return failPii(error);
    }
  }

  if (matched?.requestTransform === "piiExternalSend") {
    try {
      extFiltered = await filterPiiExternalSendRequest(req, piiSubjectId, piiProxy);
      filteredBody = extFiltered.body;
      piiTriggeredFilters = extFiltered.triggeredFilters;
    } catch (error) {
      return failPii(error);
    }
    if (res.destroyed) return { handled: true };
  } else if (piiProxy && matched?.requestTransform === "piiSend") {
    try {
      const filtered = await filterPiiRequest(req, piiSubjectId, piiProxy);
      filteredSendChannel = filtered.channel;
      sentAttachmentIds = extractAttachmentIds(filtered.bodyObj.attachments);
      piiTriggeredFilters = filtered.triggeredFilters;
      if (isCommunitySend) expandBeaconAck(filtered.bodyObj, filtered.rawAck);
      filteredBody = Buffer.from(JSON.stringify(filtered.bodyObj), "utf8");
    } catch (error) {
      return failPii(error);
    }
    if (res.destroyed) return { handled: true };
  } else if (piiProxy && matched?.requestTransform === "piiDocWrite") {
    try {
      const filtered = await filterPiiDocUpdateRequest(req, piiSubjectId, piiProxy);
      filteredBody = filtered.body;
      piiTriggeredFilters = filtered.triggeredFilters;
    } catch (error) {
      return failPii(error);
    }
    if (res.destroyed) return { handled: true };
  } else if (piiProxy && matched?.requestTransform === "piiAttachmentUpload") {
    try {
      const filtered = await filterPiiAttachmentUploadRequest(req, piiSubjectId, piiProxy);
      filteredBody = filtered.body;
      filteredContentType = filtered.contentType;
      piiTriggeredFilters = filtered.triggeredFilters;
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
        piiTriggeredFilters = filtered.triggeredFilters;
      } else {
        const filtered = await filterPiiJsonStringsRequest(req, piiSubjectId, piiProxy);
        filteredBody = filtered.body;
        piiTriggeredFilters = filtered.triggeredFilters;
        if (
          isWorkThreadPageArchive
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
  } else if (isCommunitySend || isCommunityInboxPull || isWorkThreadPageArchive) {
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
    if (filteredBody.byteLength > 0) {
      const hasUtf8Bom = filteredBody.byteLength >= 3
        && filteredBody[0] === 0xef
        && filteredBody[1] === 0xbb
        && filteredBody[2] === 0xbf;
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(new TextDecoder("utf-8").decode(filteredBody));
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
        }
        if (isWorkThreadPageArchive && typeof bodyObj.archiveAttachmentId === "string" && bodyObj.archiveAttachmentId.trim()) {
          sentAttachmentIds = [bodyObj.archiveAttachmentId.trim()];
        }
        const hasRawAck = "ack" in bodyObj;
        const hasRawAckCursors = "ackCursors" in bodyObj;
        const hasRawPiiSpans = isCommunitySend && "piiSpans" in bodyObj;
        const hasRawSkipAlignment = isCommunitySend && "skipAlignment" in bodyObj;
        if (hasRawAck || hasRawAckCursors || hasRawPiiSpans || hasRawSkipAlignment || hasUtf8Bom) {
          const rawAck = bodyObj.ack;
          const rewritten: Record<string, unknown> = { ...bodyObj };
          // Never pass caller-supplied raw `ackCursors`, `piiSpans`, or `skipAlignment` through the proxy;
          // only daemon-managed beacons/PII filtering/alerts may populate them.
          delete rewritten.ack;
          delete rewritten.ackCursors;
          if (isCommunitySend) {
            delete rewritten.piiSpans;
            delete rewritten.skipAlignment;
          }
          expandBeaconAck(rewritten, rawAck);
          filteredBody = Buffer.from(JSON.stringify(rewritten), "utf8");
        }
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
    sentAttachmentIds,
    piiTriggeredFilters,
    extFiltered,
    requestHasAckCursors,
    requestAckPulled,
    rawPullAck,
    pullMax,
    pullMaxInvalid,
    sentAckChannelIdByRef,
  };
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
