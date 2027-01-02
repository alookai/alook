import {
  COMMUNITY_BOT_ACTOR_HEADER,
  LOCAL_MACHINE_ID_HEADER,
  PII_ATTACHMENT_FILTERED_HEADER,
  PII_ATTACHMENT_FILTERS_HEADER,
} from "@alook/shared";
import { OWNER_AUTH_CAPABILITY_HEADER } from "@alook/shared/owner-auth";
import type * as http from "http";
import type * as https from "https";
import type { URL } from "url";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import { SAFE_SCHEDULE_ID_RE } from "../auth/owner-schedule-ledger.js";
import type { ChannelFollowMutation } from "../daemon/channel-follow-watchdog.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import type { InboxAckBeaconStore } from "./inbox-ack-beacon-store.js";
import {
  OWNER_VERIFY_MAX_BUFFER_BYTES,
  createIngestLocalWakesTransform,
  createSyncChannelFollowTransform,
  pipeJsonResponse,
  type JsonResponseTransform,
} from "./json-response-pipeline.js";
import { confirmedAckWatermarkCursors, createAckStateConsumer } from "./proxy-ack-rewrite.js";
import { localAlignmentActorKey } from "./proxy-local-clones.js";
import {
  createSelfUploadCapture,
  resolveUpstreamTimeoutMs,
} from "./proxy-attachment-transport.js";
import { joinPath, parseValidCursors, writeJson } from "./proxy-body-helpers.js";
import { hasProxyOpTelemetry, tagProxyOpErrorCode } from "./proxy-op-telemetry.js";
import {
  handleInboxPullOrAckResponse,
  type InboxPullObservationFailure,
} from "./proxy-inbox-observer.js";
import type { CredentialProxyOptions } from "./proxy-types.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import type { MatchedProxyRoute } from "./route-policy.js";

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
  requestHasAckCursors: boolean;
  requestAckPulled: boolean;
  sentAckChannelIdByRef: Map<string, string | null>;
  selfMachineId: string | undefined;
  selfUploads: DaemonLocalServices["selfUploads"] | undefined;
  piiPolicyRevision?: string | undefined;
  ackBeacons: InboxAckBeaconStore | undefined;
  applyFollowMutation: ((input: ChannelFollowMutation) => void) | undefined;
  wakeIngress: DaemonLocalServices["wakeIngress"] | undefined;
  recordLocalWakeError: DaemonLocalServices["recordLocalWakeError"] | undefined;
  pullSendAlignmentGuard: PullSendAlignmentGuard;
  onPull: CredentialProxyOptions["onInboxPullResponse"];
  onPullSettled: CredentialProxyOptions["onInboxPullSettled"];
  upstreamOverride?: {
    rawUrl: string;
    authToken: string;
    extraHeaders?: Record<string, string>;
  };
  pendingPullObservations: Map<ReturnType<typeof setImmediate>, () => void>;
  reportInboxPullObservationError: (failure: InboxPullObservationFailure) => void;
  ownerIngress?: DaemonGateway;
  botSelfHandle?: string;
  fallbackOwnerHandle?: string;
  onSendBlocked?: () => void;
  onChannelRenamed?: (
    agentId: string,
    channelId: string,
    name: string,
    expectedOwnerDmRef?: string,
  ) => void;
  appendLocalInboxPull?: (cloudCount: number) => {
    messages: import("../server/contract.js").Message[];
    hasMore: boolean;
    ackApplied: import("../server/contract.js").Cursor[];
  } | null;
}

function parseChannelRenameRequest(
  requestUrl: URL,
  filteredBody: Buffer | undefined,
): { name: string; ref?: string } | null {
  try {
    const parsed = filteredBody
      ? (JSON.parse(filteredBody.toString("utf8")) as Record<string, unknown>)
      : null;
    const name = typeof parsed?.name === "string" ? parsed.name.trim() : "";
    if (!name) return null;
    const refs = requestUrl.searchParams.getAll("ref");
    const ref = refs.length === 1 ? refs[0]!.trim() : "";
    return { name, ...(ref ? { ref } : {}) };
  } catch {
    return null;
  }
}

function parseRequestedAckCursors(
  filteredBody: Buffer | undefined,
  field: "cursors" | "ackCursors",
): import("../server/contract.js").Cursor[] {
  if (!filteredBody) return [];
  try {
    const parsed = JSON.parse(filteredBody.toString("utf8")) as Record<string, unknown>;
    return parseValidCursors(parsed?.[field]);
  } catch {
    return [];
  }
}

function prepareScheduleLedgerAudit(args: {
  matched: MatchedProxyRoute | null;
  method: string;
  requestUrl: URL;
  filteredBody: Buffer | undefined;
  ownerIngress?: DaemonGateway;
  agentId: string;
}): { transform?: JsonResponseTransform; onSuccess?: () => void; requireFailClosed: boolean } {
  const { matched, method, requestUrl, filteredBody, ownerIngress, agentId } = args;
  if (!ownerIngress) return { requireFailClosed: false };
  const op = matched?.spec.id === "schedule.events.collection" && method === "POST"
    ? "create"
    : matched?.spec.id === "schedule.events.item" && method === "PATCH"
      ? "update"
      : matched?.spec.id === "schedule.events.item" && method === "DELETE"
        ? "delete"
        : null;
  if (!op) return { requireFailClosed: false };
  let pathId: string | null = null;
  if (op !== "create") {
    const rawId = requestUrl.pathname.match(/\/schedule\/events\/([^/?#]+)$/)?.[1];
    if (rawId) {
      try { pathId = decodeURIComponent(rawId); } catch {}
    }
  }
  if (op === "delete") {
    return {
      requireFailClosed: false,
      ...(pathId ? { onSuccess: () => ownerIngress.removeAuthorizedSchedule(agentId, pathId!) } : {}),
    };
  }
  if (!filteredBody) return { requireFailClosed: false };
  let patch: { title?: string; description?: string; sourceMessageRef?: string; isRecurring?: boolean } | null = null;
  let hasAck = false;
  let hasStartAt = false;
  try {
    const parsed = JSON.parse(filteredBody.toString("utf8")) as Record<string, unknown>;
    hasAck = op === "update" && parsed.ack === true;
    hasStartAt = op === "update" && Object.hasOwn(parsed, "startAt");
    const isRecurring = op === "create"
      ? Boolean(parsed.recurrence)
      : Object.hasOwn(parsed, "recurrence")
        ? parsed.recurrence !== null
        : undefined;
    patch = {
      ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
      ...(typeof parsed.description === "string" ? { description: parsed.description } : {}),
      ...(typeof parsed.sourceMessageRef === "string" ? { sourceMessageRef: parsed.sourceMessageRef } : {}),
      ...(isRecurring !== undefined ? { isRecurring } : {}),
    };
  } catch {
    return { requireFailClosed: false };
  }
  const active = op === "create"
    ? patch.title !== undefined
    : patch.title !== undefined || patch.description !== undefined
      || patch.sourceMessageRef !== undefined || patch.isRecurring !== undefined;
  const shouldConsumeOnAck = hasAck && !hasStartAt;
  if (!active && !shouldConsumeOnAck) return { requireFailClosed: false };
  const reqPatch = patch;
  return {
    requireFailClosed: ownerIngress.isPinned(),
    transform: (ctx) => {
      const evObj = ctx.body.event && typeof ctx.body.event === "object"
        ? (ctx.body.event as Record<string, unknown>)
        : ctx.body;
      const scheduleId = pathId ?? (typeof evObj.id === "string" ? evObj.id : null);
      if (!scheduleId || !SAFE_SCHEDULE_ID_RE.test(scheduleId)) return;
      if (active) {
        const next = op === "create"
          ? {
            title: reqPatch.title,
            description: reqPatch.description ?? "",
            sourceMessageRef: reqPatch.sourceMessageRef ?? "",
            isRecurring: reqPatch.isRecurring,
          }
          : reqPatch;
        ownerIngress.recordAuthorizedSchedule(agentId, scheduleId, next, op === "create");
      }
      if (shouldConsumeOnAck) ownerIngress.consumeOneTimeSchedule(agentId, scheduleId);
    },
  };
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
    requestHasAckCursors,
    requestAckPulled,
    sentAckChannelIdByRef,
    selfMachineId,
    selfUploads,
    piiPolicyRevision,
    ackBeacons,
    applyFollowMutation,
    wakeIngress,
    recordLocalWakeError,
    pullSendAlignmentGuard,
    onPull,
    onPullSettled,
    upstreamOverride,
    pendingPullObservations,
    reportInboxPullObservationError,
    ownerIngress,
    botSelfHandle,
    fallbackOwnerHandle,
    onSendBlocked,
    onChannelRenamed,
    appendLocalInboxPull,
  } = params;

  if (
    res.destroyed
    || (!filteredBody && !req.complete && req.destroyed)
  ) {
    return;
  }

  // ── 7. Response transforms & self-upload cache capture setup ─────────────
  const ingressCheck = ownerIngress ? ownerIngress.gateHttpIngress(matched?.spec) : null;
  if (ingressCheck && !ingressCheck.ok && ownerIngress?.isPinned()) {
    writeJson(res, 502, { error: ingressCheck.error, code: "owner_auth_verify_failed" });
    return;
  }
  const isPinned = ownerIngress?.isPinned() === true;
  const ownerIngressPolicy = ingressCheck?.ok ? ingressCheck.policy : matched?.spec.ownerIngress;
  const isHistoryRoute = ownerIngressPolicy === "owner_sanitized_history";
  const requiresClampedSync = Boolean(ownerIngressPolicy === "owner_clamped_sync" && isPinned);
  const observer = matched?.spec.responseObserver;
  const declaredResponseTransforms = matched?.spec.responseTransform ?? [];
  const actorKey = localAlignmentActorKey(reg);
  const consumeAckState = createAckStateConsumer({
    agentId: actorKey,
    ackBeacons,
    pullSendAlignmentGuard,
    sentAckChannelIdByRef,
  });

  const responseTransforms: JsonResponseTransform[] = [];
  if (declaredResponseTransforms.includes("syncChannelFollow")) {
    responseTransforms.push(
      createSyncChannelFollowTransform({
        agentId: reg.agentId,
        applyFollowMutation: reg.clone ? undefined : applyFollowMutation,
      }),
    );
  }
  const requestedSendAckCursors = isCommunitySend && requestHasAckCursors
    ? parseRequestedAckCursors(filteredBody, "ackCursors")
    : [];
  const requestedInboxAckCursors = isInboxAck
    ? parseRequestedAckCursors(filteredBody, "cursors")
    : isInboxPull && requestHasAckCursors
      ? parseRequestedAckCursors(filteredBody, "ackCursors")
      : [];
  if (isCommunitySend && requestHasAckCursors) {
    responseTransforms.push((ctx) => {
      if (ctx.body.state !== "sent") return;
      const applied = consumeAckState(ctx.body.ackApplied, ctx.body.ackFailed, false);
      const confirmed = confirmedAckWatermarkCursors(requestedSendAckCursors, applied);
      if (confirmed.length > 0) {
        ownerIngress?.recordInboxAckedCursors(actorKey, confirmed);
      }
    });
  }
  if (isCommunitySend && (hasProxyOpTelemetry(res) || onSendBlocked)) {
    responseTransforms.push((ctx) => {
      if (ctx.body.state === "blocked") {
        onSendBlocked?.();
        if (hasProxyOpTelemetry(res)) tagProxyOpErrorCode(res, "channel_not_aligned");
      }
    });
  }
  if (declaredResponseTransforms.includes("ingestLocalWakes") && selfMachineId && wakeIngress) {
    responseTransforms.push(createIngestLocalWakesTransform({ wakeIngress, recordLocalWakeError }));
  }
  if (matched?.spec.id === "channels.rename" && onChannelRenamed) {
    const renameReq = parseChannelRenameRequest(requestUrl, filteredBody);
    if (renameReq) {
      responseTransforms.push((ctx) => {
        if (typeof ctx.body.id !== "string" || !ctx.body.id) return;
        if (reg.clone) {
          if (!reg.clone.ownerDmChannelId || ctx.body.id !== reg.clone.ownerDmChannelId) return;
        } else if (isPinned && !renameReq.ref) {
          return;
        }
        onChannelRenamed(
          reg.agentId,
          ctx.body.id,
          renameReq.name,
          reg.clone ? reg.clone.ownerDmRef : renameReq.ref,
        );
      });
    }
  }

  const uploadCapture = createSelfUploadCapture(
    req,
    observer,
    selfUploads,
    piiPolicyRevision,
  );
  if (filteredBody) {
    uploadCapture.setBufferedBody(filteredBody, filteredContentType);
  }
  if (uploadCapture.active) {
    responseTransforms.push((ctx) => {
      uploadCapture.observeJsonBody(ctx.body, reg.agentId);
    });
  }
  // Sanitize history/resolve/marks reads: strip internal/forged keys, validate forum hint, tag `[SERVER]` notes.
  if (isHistoryRoute && ownerIngress) {
    responseTransforms.push((ctx) => {
      const result = ownerIngress.sanitizeHistoryJsonBody(ctx.body);
      if (!result.ok) throw new Error(result.error);
      if (result.changed) ctx.bodyModified = true;
    });
  }
  const scheduleAudit = prepareScheduleLedgerAudit({
    matched, method, requestUrl, filteredBody, ownerIngress, agentId: reg.agentId,
  });
  if (scheduleAudit.transform) responseTransforms.push(scheduleAudit.transform);
  const externalTagKind: "properties" | "channels" | "schedules" | null = isPinned
    ? matched?.spec.id === "messages.properties" && method === "GET"
      ? "properties"
      : matched?.spec.id === "servers.channels.all" || matched?.spec.id === "servers.channels.one"
        ? "channels"
        : (matched?.spec.id === "schedule.events.collection" && (method === "GET" || method === "POST"))
          || (matched?.spec.id === "schedule.events.item" && (method === "GET" || method === "PATCH"))
          ? "schedules"
          : null
    : null;
  if (externalTagKind && ownerIngress) {
    responseTransforms.push((ctx) => {
      if (ownerIngress.tagPinnedServerFields(ctx.body, externalTagKind)) ctx.bodyModified = true;
    });
  }
  const requiresScheduleLedger = scheduleAudit.requireFailClosed;
  if (requiresClampedSync && ownerIngress) {
    responseTransforms.push((ctx) => {
      if (matched?.spec.id === "bots.me.webhooks.list" && Array.isArray(ctx.body.webhooks)) {
        const clamped = ownerIngress.clampWebhooksList(ctx.body.webhooks, reg.agentId);
        if (clamped.modified) {
          ctx.body.webhooks = clamped.webhooks;
          ctx.bodyModified = true;
        }
      }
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
  delete outHeaders[COMMUNITY_BOT_ACTOR_HEADER.toLowerCase()];
  delete outHeaders[PII_ATTACHMENT_FILTERS_HEADER];
  delete outHeaders[PII_ATTACHMENT_FILTERED_HEADER];
  outHeaders["authorization"] = `Bearer ${upstreamOverride?.authToken ?? reg.runnerKey}`;
  if (upstreamOverride?.extraHeaders) {
    for (const [k, v] of Object.entries(upstreamOverride.extraHeaders)) {
      outHeaders[k.toLowerCase()] = v;
    }
  }
  outHeaders[broker.headerNames.agentId.toLowerCase()] = reg.agentId;
  outHeaders[broker.headerNames.client.toLowerCase()] = broker.clientLabel;
  outHeaders[broker.headerNames.capabilities.toLowerCase()] = [...reg.capabilities].join(",");
  if (isCommunitySend && selfMachineId) {
    outHeaders[LOCAL_MACHINE_ID_HEADER.toLowerCase()] = selfMachineId;
  }
  if (isInboxPull) {
    outHeaders[OWNER_AUTH_CAPABILITY_HEADER] = "1";
  }
  if (filteredContentType) {
    outHeaders["content-type"] = filteredContentType;
  }
  if (
    isInboxPull
    || isInboxAck
    || responseTransforms.length > 0
    || uploadCapture.active
    || requiresClampedSync
  ) {
    outHeaders["accept-encoding"] = "identity";
  }
  if (filteredBody) {
    delete outHeaders["transfer-encoding"];
    outHeaders["content-length"] = filteredBody.byteLength;
  }

  let responded = false;
  let upstreamRes: http.IncomingMessage | undefined;
  const releaseInFlightPull = isInboxPull ? pullSendAlignmentGuard.beginInboxPull(actorKey) : null;
  // Keep telemetry target="cloud": fallback still paid the cloud roundtrip latency.
  const tryWriteLocalInboxFallback = (beforeWrite?: () => void): boolean => {
    if (!isInboxPull || !appendLocalInboxPull || requestHasAckCursors) return false;
    const localFallback = appendLocalInboxPull(0);
    if (!localFallback || localFallback.messages.length === 0) return false;
    pullSendAlignmentGuard.recordInboxPull(actorKey, { messages: localFallback.messages });
    releaseInFlightPull?.();
    beforeWrite?.();
    writeJson(res, 200, {
      messages: localFallback.messages,
      hasMore: true,
      markedCount: 0,
      ackApplied: localFallback.ackApplied,
      ackFailed: [],
    });
    return true;
  };

  const upstreamReq = upstreamClient.request(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
      method,
      path: joinPath(upstream.pathname, upstreamOverride?.rawUrl ?? rawUrl),
      headers: outHeaders,
      agent: upstreamAgent,
    },
    (res_) => {
      responded = true;
      upstreamRes = res_;
      const destroyResIfIncomplete = () => {
        releaseInFlightPull?.();
        if (!res_.complete && !res.destroyed) {
          tagProxyOpErrorCode(res, "upstream_error");
          res.destroy();
        }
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
          agentId: actorKey,
          isInboxPull,
          isInboxAck,
          requestAckPulled,
          requestedAckCursors: requestedInboxAckCursors,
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
          botSelfUserId: reg.agentId,
          botSelfHandle,
          fallbackOwnerHandle,
          appendLocalInboxPull,
        });
        return;
      }
      if (
        (res_.statusCode === undefined || res_.statusCode >= 500)
        && !res.destroyed
        && !res.writableEnded
        && tryWriteLocalInboxFallback(() => {
          res_.off("error", destroyResIfIncomplete);
          res_.off("close", destroyResIfIncomplete);
          res_.on("error", () => {});
          res_.resume();
        })
      ) {
        return;
      }
      if (res_.statusCode !== undefined && res_.statusCode >= 200 && res_.statusCode < 300) {
        scheduleAudit.onSuccess?.();
      }
      releaseInFlightPull?.();

      const needsFullVerify = requiresClampedSync || externalTagKind !== null || requiresScheduleLedger;
      const needsHistoryVerify = !needsFullVerify && isHistoryRoute && Boolean(ownerIngress);
      const needsSendAck = !needsFullVerify && !needsHistoryVerify && isCommunitySend && requestHasAckCursors;
      pipeJsonResponse(res_, res, {
        ...(needsFullVerify || needsHistoryVerify
          ? { maxBufferBytes: OWNER_VERIFY_MAX_BUFFER_BYTES, failClosedOnOverflow: true }
          : needsSendAck
            ? { maxBufferBytes: 1024 * 1024, ...(isPinned ? { failClosedOnOverflow: true } : {}) }
            : {}),
        ...(needsHistoryVerify && !isPinned ? { allowBoundedDecompress: true } : {}),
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
    if (tryWriteLocalInboxFallback()) return;
    releaseInFlightPull?.();
    writeJson(res, 502, { error: `upstream error: ${err.message}`, code: "upstream_error" });
  });

  const upstreamTimeoutMs = resolveUpstreamTimeoutMs(matched, requestUrl, explicitTimeoutMs);
  upstreamReq.setTimeout(upstreamTimeoutMs, () => {
    if (responded) {
      releaseInFlightPull?.();
      tagProxyOpErrorCode(res, "upstream_timeout");
      res.destroy();
      upstreamReq.destroy();
      upstreamRes?.destroy();
      return;
    }
    responded = true;
    upstreamReq.destroy();
    upstreamRes?.destroy();
    if (res.destroyed || res.writableEnded) {
      releaseInFlightPull?.();
      return;
    }
    if (tryWriteLocalInboxFallback()) return;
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
    upstreamReq.end(filteredBody);
  } else {
    const abortUpstream = () => {
      upstreamReq.destroy();
    };
    req.on("error", abortUpstream);
    req.on("close", () => {
      if (!req.complete) abortUpstream();
    });
    uploadCapture.attachRequestStream(req);
    req.pipe(upstreamReq);
  }
}
