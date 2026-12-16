import type * as http from "http";
import type { Cursor, Message } from "../server/contract.js";
import {
  accumulateMaxSeq,
  createMaxSeqIndex,
  lookupMaxSeq,
  normalizeChannelKey,
  parsePositiveSeq,
  type InboxAckBeaconStore,
} from "./inbox-ack-beacon-store.js";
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
  isWorkThread?: boolean;
  ackBeacons?: InboxAckBeaconStore;
  requestAckPulled: boolean;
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
  appendLocalInboxPull?: (cloudCount: number) => { messages: Message[]; hasMore: boolean; ackApplied: Cursor[] } | null;
}

export function handleInboxPullOrAckResponse(params: HandleInboxPullOrAckResponseParams): void {
  const {
    upstreamRes,
    res,
    agentId,
    isInboxPull,
    isInboxAck,
    isWorkThread,
    ackBeacons,
    requestAckPulled,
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
    appendLocalInboxPull,
  } = params;

  const chunks: Buffer[] = [];
  upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
  upstreamRes.on("end", () => {
    const body = Buffer.concat(chunks);
    const contentEncoding = normalizeContentEncoding(upstreamRes.headers["content-encoding"]);
    let parsedJson: unknown;
    let jsonValid = false;
    if (contentEncoding === "identity") {
      try {
        parsedJson = JSON.parse(body.toString("utf8"));
        jsonValid = true;
      } catch {
        jsonValid = false;
      }
    }
    let responseBody = body;
    const outHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
    try {
      if (jsonValid && parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
        if (isInboxPull && Array.isArray((parsedJson as { messages?: unknown }).messages)) {
          const pullObj = parsedJson as {
            messages: Message[];
            ackCursors?: unknown;
            ackApplied?: unknown;
            ackFailed?: unknown;
            hasMore?: unknown;
          };
          const ackCursors = parseValidChannelIdCursors(pullObj.ackCursors);
          if (!isWorkThread) {
            pullSendAlignmentGuard.recordInboxPull(agentId, {
              messages: pullObj.messages,
              ackCursors,
            });
          }
          const idByChannel = new Map((ackCursors ?? []).map((c) => [normalizeChannelKey(c.channel), c.channelId]));
          const applied = consumeAckState(pullObj.ackApplied, pullObj.ackFailed, false, idByChannel);
          if (isWorkThread && ackCursors && ackCursors.length > 0 && ackBeacons && !res.destroyed && !res.writableEnded) {
            const beaconId = ackBeacons.allocateId(agentId);
            ackBeacons.commitAccepted(agentId, beaconId, ackCursors);
            const pullRecord = parsedJson as Record<string, unknown>;
            responseBody = Buffer.from(JSON.stringify({ ...pullRecord, ackBeacon: beaconId }), "utf8");
            delete outHeaders["transfer-encoding"];
            outHeaders["content-length"] = responseBody.byteLength;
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
            }
          }
        } else if (isInboxAck && Array.isArray((parsedJson as { applied?: unknown }).applied)) {
          const ackObj = parsedJson as { applied?: unknown; failed?: unknown };
          consumeAckState(ackObj.applied, ackObj.failed, true);
        }
      }
    } finally {
      releaseInFlightPull?.();
    }
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(upstreamRes.statusCode!, outHeaders);
      res.end(responseBody);
    }
    if (!shouldTrackInboxPullStart) return;
    const runObservation = () => {
      const reportPullErr = (reason: InboxPullObservationFailureReason) =>
        reportInboxPullObservationError({ agentId, reason, contentEncoding });
      if (contentEncoding !== "identity") {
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
  });
}
