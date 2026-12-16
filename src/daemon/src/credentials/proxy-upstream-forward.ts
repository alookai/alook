import {
  COMMUNITY_BOT_ACTOR_HEADER,
  LOCAL_MACHINE_ID_HEADER,
  PII_ATTACHMENT_FILTERED_HEADER,
  PII_ATTACHMENT_FILTERS_HEADER,
} from "@alook/shared";
import { WORK_THREAD_HEADER } from "@alook/shared/community-cli-contract";
import type * as http from "http";
import type * as https from "https";
import type { URL } from "url";
import type { ChannelFollowMutation } from "../daemon/channel-follow-watchdog.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import type { InboxAckBeaconStore } from "./inbox-ack-beacon-store.js";
import {
  createAnnotatePiiTransform,
  createIngestLocalWakesTransform,
  createSyncChannelFollowTransform,
  pipeJsonResponse,
  type JsonResponseTransform,
} from "./json-response-pipeline.js";
import { createAckStateConsumer } from "./proxy-ack-rewrite.js";
import {
  createSelfUploadCapture,
  resolveUpstreamTimeoutMs,
} from "./proxy-attachment-transport.js";
import { joinPath, writeJson } from "./proxy-body-helpers.js";
import {
  handleInboxPullOrAckResponse,
  type InboxPullObservationFailure,
} from "./proxy-inbox-observer.js";
import type { PausedRequestErrorGuard } from "../pii/attachment-filter.js";
import type { CredentialProxyOptions } from "./proxy-types.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import { isWorkThreadPageArchiveWrite, type MatchedProxyRoute } from "./route-policy.js";

export interface ForwardProxyRequestParams {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  rawUrl: string;
  requestUrl: URL;
  matched: MatchedProxyRoute | null;
  reg: InternalRegistration;
  broker: CredentialBroker;
  upstream: URL;
  upstreamClient: typeof http | typeof https;
  upstreamAgent: http.Agent;
  explicitTimeoutMs: number | undefined;
  isCommunitySend: boolean;
  isInboxPull: boolean;
  isInboxAck: boolean;
  shouldObserveInboxPull: boolean;
  shouldTrackInboxPullStart: boolean;
  inboxPullObservationToken: unknown;
  filteredBody: Buffer | undefined;
  filteredContentType?: string | undefined;
  filteredPrefix?: Buffer | undefined;
  pausedRequestGuard?: PausedRequestErrorGuard | undefined;
  piiAttachmentFiltersHeader?: string | undefined;
  piiTriggeredFilters: { id: string; name: string }[];
  requestHasAckCursors: boolean;
  requestAckPulled: boolean;
  sentAckChannelIdByRef: Map<string, string | null>;
  selfMachineId: string | undefined;
  selfUploads: DaemonLocalServices["selfUploads"] | undefined;
  ackBeacons: InboxAckBeaconStore | undefined;
  applyFollowMutation: ((input: ChannelFollowMutation) => void) | undefined;
  wakeIngress: DaemonLocalServices["wakeIngress"] | undefined;
  recordLocalWakeError: DaemonLocalServices["recordLocalWakeError"] | undefined;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
  onPull: CredentialProxyOptions["onInboxPullResponse"];
  onPullSettled: CredentialProxyOptions["onInboxPullSettled"];
  sentAttachmentIds?: readonly string[];
  onWorkThreadAttachmentUploaded?: CredentialProxyOptions["onWorkThreadAttachmentUploaded"];
  onWorkThreadAttachmentsConsumed?: CredentialProxyOptions["onWorkThreadAttachmentsConsumed"];
  pendingPullObservations: Map<ReturnType<typeof setImmediate>, () => void>;
  reportInboxPullObservationError: (failure: InboxPullObservationFailure) => void;
  appendLocalInboxPull?: (cloudCount: number) => {
    messages: import("../server/contract.js").Message[];
    hasMore: boolean;
    ackApplied: import("../server/contract.js").Cursor[];
  } | null;
}

export function forwardProxyRequest(params: ForwardProxyRequestParams): void {
  const {
    req,
    res,
    method,
    rawUrl,
    requestUrl,
    matched,
    reg,
    broker,
    upstream,
    upstreamClient,
    upstreamAgent,
    explicitTimeoutMs,
    isCommunitySend,
    isInboxPull,
    isInboxAck,
    shouldObserveInboxPull,
    shouldTrackInboxPullStart,
    inboxPullObservationToken,
    filteredBody,
    filteredContentType,
    filteredPrefix,
    pausedRequestGuard,
    piiAttachmentFiltersHeader,
    piiTriggeredFilters,
    requestHasAckCursors,
    requestAckPulled,
    sentAckChannelIdByRef,
    selfMachineId,
    selfUploads,
    ackBeacons,
    applyFollowMutation,
    wakeIngress,
    recordLocalWakeError,
    pullSendAlignmentGuard,
    onPull,
    onPullSettled,
    sentAttachmentIds,
    onWorkThreadAttachmentUploaded,
    onWorkThreadAttachmentsConsumed,
    pendingPullObservations,
    reportInboxPullObservationError,
    appendLocalInboxPull,
  } = params;

  if (
    res.destroyed
    || pausedRequestGuard?.hasError()
    || (!filteredBody && !req.complete && req.destroyed)
  ) {
    return;
  }

  // ── 7. Response transforms & self-upload cache capture setup ─────────────
  const observer = matched?.spec.responseObserver;
  const declaredResponseTransforms = matched?.spec.responseTransform ?? [];
  const wantsPiiAnnotation = Boolean(
    declaredResponseTransforms.includes("annotatePii")
    && piiTriggeredFilters.length > 0,
  );
  const consumeAckState = createAckStateConsumer({
    agentId: reg.agentId,
    ackBeacons,
    pullSendAlignmentGuard,
    sentAckChannelIdByRef,
  });

  const responseTransforms: JsonResponseTransform[] = [];
  if (declaredResponseTransforms.includes("syncChannelFollow") && !reg.workThread) {
    responseTransforms.push(
      createSyncChannelFollowTransform({
        agentId: reg.agentId,
        applyFollowMutation,
      }),
    );
  }
  if (isCommunitySend && requestHasAckCursors) {
    responseTransforms.push((ctx) => {
      if (ctx.body.state !== "sent") return;
      consumeAckState(ctx.body.ackApplied, ctx.body.ackFailed, false);
    });
  }
  if (wantsPiiAnnotation) {
    responseTransforms.push(createAnnotatePiiTransform(piiTriggeredFilters));
  }
  if (declaredResponseTransforms.includes("ingestLocalWakes") && selfMachineId && wakeIngress) {
    responseTransforms.push(createIngestLocalWakesTransform({ wakeIngress, recordLocalWakeError }));
  }
  if (reg.workThread && matched?.spec.id === "channels.attachments.upload" && onWorkThreadAttachmentUploaded) {
    const workChannelId = reg.workThread.channelId;
    responseTransforms.push((ctx) => {
      const attachmentId = typeof ctx.body.id === "string" ? ctx.body.id.trim() : "";
      if (attachmentId) {
        onWorkThreadAttachmentUploaded(workChannelId, attachmentId);
      }
    });
  }
  const isWorkThreadPageArchive = isWorkThreadPageArchiveWrite(matched?.spec.id, method);
  if (
    reg.workThread
    && (isCommunitySend || isWorkThreadPageArchive)
    && sentAttachmentIds
    && sentAttachmentIds.length > 0
    && onWorkThreadAttachmentsConsumed
  ) {
    const workChannelId = reg.workThread.channelId;
    responseTransforms.push((ctx) => {
      if (isCommunitySend ? ctx.body.state === "sent" : typeof ctx.body.id === "string" && ctx.body.id.trim().length > 0) {
        onWorkThreadAttachmentsConsumed(workChannelId, sentAttachmentIds);
      }
    });
  }

  const uploadCapture = createSelfUploadCapture(req, reg.workThread ? undefined : observer, selfUploads);
  if (filteredBody) {
    uploadCapture.setBufferedBody(filteredBody, filteredContentType);
  }
  if (uploadCapture.active) {
    responseTransforms.push((ctx) => {
      uploadCapture.observeJsonBody(ctx.body, reg.agentId);
    });
  }

  // ── 8. Build upstream request headers & forward ──────────────────────────
  const outHeaders: http.OutgoingHttpHeaders = { ...req.headers };
  delete outHeaders["authorization"];
  delete outHeaders["host"];
  delete outHeaders["connection"];
  delete outHeaders["keep-alive"];
  delete outHeaders[LOCAL_MACHINE_ID_HEADER.toLowerCase()];
  delete outHeaders["x-alook-shell-ppid"];
  delete outHeaders[WORK_THREAD_HEADER.toLowerCase()];
  delete outHeaders[COMMUNITY_BOT_ACTOR_HEADER.toLowerCase()];
  delete outHeaders[PII_ATTACHMENT_FILTERS_HEADER];
  delete outHeaders[PII_ATTACHMENT_FILTERED_HEADER];
  outHeaders["authorization"] = `Bearer ${reg.runnerKey}`;
  if (reg.workThread) {
    delete outHeaders[broker.headerNames.agentId.toLowerCase()];
    outHeaders[WORK_THREAD_HEADER.toLowerCase()] = reg.workThread.channelId;
  } else {
    outHeaders[broker.headerNames.agentId.toLowerCase()] = reg.agentId;
  }
  outHeaders[broker.headerNames.client.toLowerCase()] = broker.clientLabel;
  outHeaders[broker.headerNames.capabilities.toLowerCase()] = [...reg.capabilities].join(",");
  if (isCommunitySend && selfMachineId) {
    outHeaders[LOCAL_MACHINE_ID_HEADER.toLowerCase()] = selfMachineId;
  }
  if (piiAttachmentFiltersHeader) {
    outHeaders[PII_ATTACHMENT_FILTERS_HEADER] = piiAttachmentFiltersHeader;
  }
  if (filteredContentType) {
    outHeaders["content-type"] = filteredContentType;
  }
  if (isInboxPull || isInboxAck || responseTransforms.length > 0 || uploadCapture.active) {
    outHeaders["accept-encoding"] = "identity";
  }
  if (filteredBody) {
    delete outHeaders["transfer-encoding"];
    outHeaders["content-length"] = filteredBody.byteLength;
  }

  let responded = false;
  let upstreamRes: http.IncomingMessage | undefined;
  const releaseInFlightPull = isInboxPull ? pullSendAlignmentGuard.beginInboxPull(reg.agentId) : null;

  const upstreamReq = upstreamClient.request(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
      method,
      path: joinPath(upstream.pathname, rawUrl),
      headers: outHeaders,
      agent: upstreamAgent,
    },
    (res_) => {
      responded = true;
      upstreamRes = res_;
      const destroyResIfIncomplete = () => {
        releaseInFlightPull?.();
        if (!res_.complete) res.destroy();
      };
      res_.on("error", destroyResIfIncomplete);
      res_.on("close", destroyResIfIncomplete);

      if (
        (isInboxPull || isInboxAck)
        && res_.statusCode !== undefined
        && res_.statusCode >= 200
        && res_.statusCode < 300
      ) {
        handleInboxPullOrAckResponse({
          upstreamRes: res_,
          res,
          agentId: reg.agentId,
          isInboxPull,
          isInboxAck,
          isWorkThread: Boolean(reg.workThread),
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
        });
        return;
      }
      if (
        isInboxPull
        && appendLocalInboxPull
        && !requestHasAckCursors
        && (res_.statusCode === undefined || res_.statusCode >= 500)
        && !res.destroyed
        && !res.writableEnded
      ) {
        const localFallback = appendLocalInboxPull(0);
        if (localFallback && localFallback.messages.length > 0) {
          pullSendAlignmentGuard.recordInboxPull(reg.agentId, { messages: localFallback.messages });
          releaseInFlightPull?.();
          res_.off("error", destroyResIfIncomplete);
          res_.off("close", destroyResIfIncomplete);
          res_.on("error", () => {});
          res_.resume();
          writeJson(res, 200, {
            messages: localFallback.messages,
            hasMore: true,
            markedCount: 0,
            ackApplied: localFallback.ackApplied,
            ackFailed: [],
          });
          return;
        }
      }
      releaseInFlightPull?.();

      pipeJsonResponse(res_, res, {
        ...(isCommunitySend && requestHasAckCursors ? { maxBufferBytes: 1024 * 1024 } : {}),
        transforms: responseTransforms,
      });
    },
  );

  upstreamReq.on("error", (err) => {
    if (responded || res.destroyed || res.writableEnded) {
      releaseInFlightPull?.();
      return;
    }
    responded = true;
    if (isInboxPull && appendLocalInboxPull && !requestHasAckCursors) {
      const localFallback = appendLocalInboxPull(0);
      if (localFallback && localFallback.messages.length > 0) {
        pullSendAlignmentGuard.recordInboxPull(reg.agentId, { messages: localFallback.messages });
        releaseInFlightPull?.();
        writeJson(res, 200, {
          messages: localFallback.messages,
          hasMore: true,
          markedCount: 0,
          ackApplied: localFallback.ackApplied,
          ackFailed: [],
        });
        return;
      }
    }
    releaseInFlightPull?.();
    writeJson(res, 502, { error: `upstream error: ${err.message}`, code: "upstream_error" });
  });

  const upstreamTimeoutMs = resolveUpstreamTimeoutMs(matched, requestUrl, explicitTimeoutMs);
  upstreamReq.setTimeout(upstreamTimeoutMs, () => {
    if (responded) {
      releaseInFlightPull?.();
      upstreamReq.destroy();
      upstreamRes?.destroy();
      res.destroy();
      return;
    }
    responded = true;
    upstreamReq.destroy();
    upstreamRes?.destroy();
    if (res.destroyed || res.writableEnded) {
      releaseInFlightPull?.();
      return;
    }
    if (isInboxPull && appendLocalInboxPull && !requestHasAckCursors) {
      const localFallback = appendLocalInboxPull(0);
      if (localFallback && localFallback.messages.length > 0) {
        pullSendAlignmentGuard.recordInboxPull(reg.agentId, { messages: localFallback.messages });
        releaseInFlightPull?.();
        writeJson(res, 200, {
          messages: localFallback.messages,
          hasMore: true,
          markedCount: 0,
          ackApplied: localFallback.ackApplied,
          ackFailed: [],
        });
        return;
      }
    }
    releaseInFlightPull?.();
    writeJson(res, 504, {
      error: `upstream request timed out after ${upstreamTimeoutMs}ms`,
      code: "upstream_timeout",
    });
  });

  res.on("close", () => {
    releaseInFlightPull?.();
    if (!res.writableEnded) {
      upstreamReq.destroy();
      upstreamRes?.destroy();
    }
  });

  if (filteredBody) {
    pausedRequestGuard?.release();
    upstreamReq.end(filteredBody);
  } else if (filteredPrefix) {
    const abortUpstream = () => {
      upstreamReq.destroy();
    };
    req.on("error", abortUpstream);
    req.on("close", () => {
      if (!req.complete) abortUpstream();
    });
    pausedRequestGuard?.release();
    uploadCapture.feedChunk(filteredPrefix);
    uploadCapture.attachRequestStream(req);
    upstreamReq.write(filteredPrefix);
    req.pipe(upstreamReq);
  } else {
    const abortUpstream = () => {
      upstreamReq.destroy();
    };
    req.on("error", abortUpstream);
    req.on("close", () => {
      if (!req.complete) abortUpstream();
    });
    pausedRequestGuard?.release();
    uploadCapture.attachRequestStream(req);
    req.pipe(upstreamReq);
  }
}
