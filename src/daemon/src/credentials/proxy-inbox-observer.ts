import type * as http from "http";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import type { Cursor, Message } from "../server/contract.js";
import {
  accumulateMaxSeq,
  createMaxSeqIndex,
  lookupMaxSeq,
  normalizeChannelKey,
  parsePositiveSeq,
} from "./inbox-ack-beacon-store.js";
import {
  OWNER_VERIFY_MAX_BUFFER_BYTES,
  readBoundedJsonStream,
  writeOwnerAuthVerifyFailed502,
} from "./json-response-pipeline.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import type { AckStateConsumer } from "./proxy-ack-rewrite.js";
import {
  normalizeContentEncoding,
  parseValidChannelIdCursors,
  type InboxPullContentEncoding,
} from "./proxy-body-helpers.js";

export type InboxPullObservationFailureReason =
  | "unexpected_content_encoding"
  | "invalid_json"
  | "invalid_inbox_shape"
  | "observer_failed";

export interface InboxPullObservationFailure {
  agentId: string;
  reason: InboxPullObservationFailureReason;
  contentEncoding: InboxPullContentEncoding;
}

export interface HandleInboxPullOrAckResponseParams {
  upstreamRes: http.IncomingMessage;
  res: http.ServerResponse;
  agentId: string;
  isInboxPull: boolean;
  isInboxAck: boolean;
  requestAckPulled: boolean;
  requestedAckCursors?: ReadonlyArray<{ channel: string; seq: number }>;
  shouldObserveInboxPull: boolean;
  shouldTrackInboxPullStart: boolean;
  inboxPullObservationToken: unknown;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
  consumeAckState: AckStateConsumer;
  releaseInFlightPull: (() => void) | null;
  onPull:
    | ((
      agentId: string,
      messages: Message[],
      observationToken?: unknown,
    ) => void)
    | undefined;
  onPullSettled:
    | ((
      agentId: string,
      observationToken: unknown,
      meta: { hasMore: boolean; emptyPull: boolean; drained: boolean },
    ) => void)
    | undefined;
  pendingPullObservations: Map<ReturnType<typeof setImmediate>, () => void>;
  reportInboxPullObservationError: (failure: InboxPullObservationFailure) => void;
  ownerIngress?: DaemonGateway;
  botSelfUserId?: string;
  botSelfHandle?: string;
  fallbackOwnerHandle?: string;
  appendLocalInboxPull?: (cloudCount: number) => { messages: Message[]; hasMore: boolean; ackApplied: Cursor[] } | null;
}

export function handleInboxPullOrAckResponse(params: HandleInboxPullOrAckResponseParams): void {
  const {
    upstreamRes,
    res,
    agentId,
    isInboxPull,
    isInboxAck,
    requestAckPulled,
    requestedAckCursors,
    shouldObserveInboxPull,
    shouldTrackInboxPullStart,
    inboxPullObservationToken,
    pullSendAlignmentGuard,
    consumeAckState,
    releaseInFlightPull,
    onPull,
    onPullSettled,
    pendingPullObservations,
    reportInboxPullObservationError,
    ownerIngress,
    botSelfUserId,
    botSelfHandle,
    fallbackOwnerHandle,
    appendLocalInboxPull,
  } = params;

  const requireOwnerVerify = Boolean(isInboxPull && ownerIngress?.isPinned());
  const contentEncoding = normalizeContentEncoding(upstreamRes.headers["content-encoding"]);

  const ALLOWED_INBOX_OUTER_KEYS = new Set([
    "messages", "hasMore", "markedCount", "ackCursors", "ackApplied", "ackFailed",
    "unackedCount", "nextCursor", "serverTime", "pulledAt",
  ]);
  const handleBuffered = (body: Buffer, parsedJson: unknown, jsonValid: boolean, decompressed = false) => {
    if (requireOwnerVerify) {
      const validShape = jsonValid && parsedJson && typeof parsedJson === "object"
        && !Array.isArray(parsedJson) && Array.isArray((parsedJson as { messages?: unknown }).messages)
        && (parsedJson as { messages: unknown[] }).messages.every(
          (item) => Boolean(item && typeof item === "object" && !Array.isArray(item)),
        );
      if (!validShape) {
        releaseInFlightPull?.();
        writeOwnerAuthVerifyFailed502(res, "invalid inbox response failed owner verification");
        if (shouldTrackInboxPullStart) {
          reportInboxPullObservationError({
            agentId,
            reason: !jsonValid ? "invalid_json" : "invalid_inbox_shape",
            contentEncoding,
          });
        }
        return;
      }
    }
    let responseBody = body;
    const outHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
    if (decompressed) {
      delete outHeaders["content-encoding"];
      delete outHeaders["transfer-encoding"];
      delete outHeaders.etag;
      outHeaders["content-length"] = responseBody.byteLength;
    }
    let verifyFailed = false;
    try {
      if (jsonValid && parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
        if (isInboxPull && Array.isArray((parsedJson as { messages?: unknown }).messages)) {
          const pullRecord = parsedJson as Record<string, unknown>;
          let bodyRewritten = decompressed;
          for (const k of Object.keys(pullRecord)) {
            if (!ALLOWED_INBOX_OUTER_KEYS.has(k)) {
              delete pullRecord[k];
              bodyRewritten = true;
            }
          }
          const pullObj = parsedJson as {
            messages: Message[];
            ackCursors?: unknown;
            ackApplied?: unknown;
            ackFailed?: unknown;
            hasMore?: unknown;
          };
          if (ownerIngress && pullObj.messages.length > 0) {
            pullObj.messages = ownerIngress.verifyInboxMessages(pullObj.messages, {
              actorKey: agentId,
              botSelfUserId,
              botSelfHandle,
              fallbackOwnerHandle,
            });
            bodyRewritten = true;
          }
          const ackCursors = parseValidChannelIdCursors(pullObj.ackCursors);
          pullSendAlignmentGuard.recordInboxPull(agentId, {
            messages: pullObj.messages,
            ackCursors,
          });
          const idByChannel = new Map((ackCursors ?? []).map((c) => [normalizeChannelKey(c.channel), c.channelId]));
          const applied = consumeAckState(pullObj.ackApplied, pullObj.ackFailed, false, idByChannel);
          if (requestedAckCursors && requestedAckCursors.length > 0) {
            ownerIngress?.recordInboxAckedCursors(agentId, requestedAckCursors);
          }
          if (requestAckPulled && pullObj.messages.length > 0 && ownerIngress) {
            const localDelivered: Array<{ channel: string; seq: number }> = [];
            for (const m of pullObj.messages) {
              if (!m || typeof m !== "object" || typeof m.channel !== "string" || typeof m.seq !== "string") continue;
              if (m.relation !== "owner" && m.relation !== "household_bot") continue;
              const seqNum = parsePositiveSeq(m.seq);
              if (seqNum !== null) localDelivered.push({ channel: m.channel, seq: seqNum });
            }
            if (localDelivered.length > 0) ownerIngress.recordInboxAckedCursors(agentId, localDelivered);
          }
          const emptyFinalPull = pullObj.messages.length === 0 && pullObj.hasMore === false;
          const appliedIndex = createMaxSeqIndex();
          accumulateMaxSeq(appliedIndex, applied);
          const allMessagesAcked = pullObj.messages.every((m) => {
            if (!m || typeof m !== "object" || typeof m.channel !== "string" || typeof m.seq !== "string") return false;
            const seqNum = parsePositiveSeq(m.seq);
            if (seqNum === null) return false;
            const k = normalizeChannelKey(m.channel);
            return lookupMaxSeq(appliedIndex, k, idByChannel.get(k)) >= seqNum;
          });
          try {
            onPullSettled?.(agentId, inboxPullObservationToken, {
              hasMore: pullObj.hasMore === true,
              emptyPull: emptyFinalPull,
              drained: emptyFinalPull
                || (requestAckPulled && pullObj.hasMore === false && pullObj.messages.length > 0 && allMessagesAcked),
            });
          } catch {
            reportInboxPullObservationError({
              agentId,
              reason: "observer_failed",
              contentEncoding,
            });
          }
          // Append local clones unread BEFORE releasing the in-flight pull gate so
          // PullSendAlignmentGuard records local channels before any concurrent send proceeds.
          if (appendLocalInboxPull && !res.destroyed && !res.writableEnded) {
            const localPull = appendLocalInboxPull(pullObj.messages.length);
            if (localPull && (localPull.messages.length > 0 || localPull.hasMore)) {
              if (localPull.messages.length > 0) {
                pullSendAlignmentGuard.recordInboxPull(agentId, { messages: localPull.messages });
              }
              const pullRecord = parsedJson as Record<string, unknown>;
              const merged: Record<string, unknown> = {
                ...pullRecord,
                messages: localPull.messages.length > 0
                  ? [...pullObj.messages, ...localPull.messages]
                  : pullObj.messages,
                hasMore: pullObj.hasMore === true || localPull.hasMore,
              };
              if (localPull.ackApplied.length > 0) {
                if (Array.isArray(pullRecord.ackApplied)) {
                  merged.ackApplied = [...pullRecord.ackApplied, ...localPull.ackApplied];
                } else if (pullObj.messages.length === 0) {
                  // Cloud returned 0 messages (e.g., inactive bot) without `ackApplied`;
                  // all returned messages are local and already acknowledged locally.
                  merged.ackApplied = localPull.ackApplied;
                  merged.ackFailed = [];
                }
              }
              responseBody = Buffer.from(JSON.stringify(merged), "utf8");
              delete outHeaders["transfer-encoding"];
              outHeaders["content-length"] = responseBody.byteLength;
              bodyRewritten = false;
            }
          }
          if (bodyRewritten) {
            responseBody = Buffer.from(JSON.stringify(parsedJson), "utf8");
            delete outHeaders["transfer-encoding"];
            outHeaders["content-length"] = responseBody.byteLength;
          }
        } else if (isInboxAck) {
          if (Array.isArray((parsedJson as { applied?: unknown }).applied)) {
            const ackObj = parsedJson as { applied?: unknown; failed?: unknown };
            consumeAckState(ackObj.applied, ackObj.failed, true);
          }
          if (requestedAckCursors && requestedAckCursors.length > 0) {
            ownerIngress?.recordInboxAckedCursors(agentId, requestedAckCursors);
          }
        }
      }
    } catch {
      if (requireOwnerVerify) {
        verifyFailed = true;
        writeOwnerAuthVerifyFailed502(res, "inbox owner verification threw");
      }
    } finally {
      releaseInFlightPull?.();
    }
    if (verifyFailed) return;
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(upstreamRes.statusCode!, outHeaders);
      res.end(responseBody);
    }
    if (!shouldTrackInboxPullStart) return;
    const runObservation = () => {
      const reportPullErr = (reason: InboxPullObservationFailureReason) =>
        reportInboxPullObservationError({ agentId, reason, contentEncoding });
      if (contentEncoding !== "identity" && !decompressed) {
        reportPullErr("unexpected_content_encoding");
        return;
      }
      if (!jsonValid) {
        reportPullErr("invalid_json");
        return;
      }
      const obj = parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)
        ? parsedJson as Record<string, unknown>
        : null;
      if (!obj || !Array.isArray(obj.messages)) {
        reportPullErr("invalid_inbox_shape");
        return;
      }
      if (shouldObserveInboxPull && obj.messages.length > 0) {
        try {
          onPull!(agentId, obj.messages as Message[], inboxPullObservationToken);
        } catch {
          reportPullErr("observer_failed");
        }
      }
    };
    if (shouldObserveInboxPull) {
      const handle = setImmediate(() => {
        pendingPullObservations.delete(handle);
        runObservation();
      });
      pendingPullObservations.set(handle, runObservation);
    } else {
      runObservation();
    }
  };

  void readBoundedJsonStream(upstreamRes, OWNER_VERIFY_MAX_BUFFER_BYTES, {
    allowDecompress: (!requireOwnerVerify || isInboxAck) && Boolean(ownerIngress),
    passthroughCompressed: !requireOwnerVerify && !ownerIngress,
    allowInvalidJson: !requireOwnerVerify,
    enforceMaxBytes: isInboxPull,
  }).then((buffered) => {
    if (!buffered.ok) {
      releaseInFlightPull?.();
      writeOwnerAuthVerifyFailed502(res, buffered.error);
      if (shouldTrackInboxPullStart) {
        reportInboxPullObservationError({
          agentId,
          reason: buffered.reason === "compressed" ? "unexpected_content_encoding" : "invalid_json",
          contentEncoding,
        });
      }
      return;
    }
    handleBuffered(buffered.rawBody, buffered.parsed, buffered.jsonValid, buffered.decompressed);
  });
}
