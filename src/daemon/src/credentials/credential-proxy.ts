import * as http from "http";
import * as https from "https";
import { URL } from "url";
import { parseRef, WORK_SERVER } from "@alook/shared/community-cli-contract";
import {
  CredentialBroker,
  type Capability,
  type CloneVoucherIdentity,
  type CredentialBrokerConfig,
  type ProxyHeaderNames,
  type VoucherCheck,
  type VoucherRegistration,
} from "./credential-broker.js";
import { isLocalRef } from "../server/contract.js";
import { notifyOwnerOnBrokenPiiFilter } from "../pii/proxy.js";
import { WORK_THREADS_PII_ID } from "../pii/store.js";
import { prepareRequestBodyAndAckState } from "./proxy-ack-rewrite.js";
import {
  checkLocalRefBodyBarrier,
  createRemoteTunnelClient,
  dispatchLocalOrRemoteInboxPull,
  hasLocalRefInQuery,
} from "./proxy-local-clones.js";
import {
  createUpstreamFetch,
  type LocalExternalSendAttachment,
  type UpstreamFetchInit,
  type UpstreamFetchResponse,
} from "./proxy-attachment-transport.js";
import {
  parseAndValidateRequestPath,
  writeJson,
  type InboxPullContentEncoding,
} from "./proxy-body-helpers.js";
import type {
  InboxPullObservationFailure,
  InboxPullObservationFailureReason,
} from "./proxy-inbox-observer.js";
import { handleLocalOnlyRoute, tryHandleLocalFirstRoute } from "./proxy-local-routes.js";
import { createLazyComputerDriverController } from "./proxy-local-computer.js";
import { EmailOutboundRateLimiter } from "./proxy-local-mail.js";
import {
  DEFAULT_CAPABILITY_RESOLVER,
  type CapabilityResolver,
  type CredentialProxyOptions,
  type RunningProxy,
} from "./proxy-types.js";
import { forwardProxyRequest } from "./proxy-upstream-forward.js";
import { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import { matchProxyRoute, type MatchedProxyRoute } from "./route-policy.js";

export type { ChannelFollowMutation as LocalChannelFollowMutationInput } from "../daemon/channel-follow-watchdog.js";
export {
  CredentialBroker,
  DEFAULT_CAPABILITY_RESOLVER,
  type Capability,
  type CapabilityResolver,
  type CloneVoucherIdentity,
  type CredentialBrokerConfig,
  type CredentialProxyOptions,
  type InboxPullContentEncoding,
  type InboxPullObservationFailure,
  type InboxPullObservationFailureReason,
  type LocalExternalSendAttachment,
  type ProxyHeaderNames,
  type RunningProxy,
  type UpstreamFetchInit,
  type UpstreamFetchResponse,
  type VoucherCheck,
  type VoucherRegistration,
};

const DEFAULT_UPSTREAM_KEEP_ALIVE_TIMEOUT_MS = 180_000;
const DEFAULT_UPSTREAM_KEEP_ALIVE_MSECS = 15_000;
const DEFAULT_UPSTREAM_MAX_SOCKETS = 32;
const DEFAULT_UPSTREAM_MAX_FREE_SOCKETS = 8;

const WORK_THREAD_SEND_FORBIDDEN_BODY = {
  error: "cannot send message to a work thread via CLI; reply directly in your thread instead",
  code: "work_thread_send_forbidden",
};

function isWorkThreadRef(ref: string | undefined | null): boolean {
  if (!ref) return false;
  try {
    return parseRef(ref.trim()).server === WORK_SERVER;
  } catch {
    return false;
  }
}

export async function startCredentialProxy(
  broker: CredentialBroker,
  options: CredentialProxyOptions = {},
): Promise<RunningProxy> {
  const host = options.host ?? "127.0.0.1";
  const resolveCap = options.capabilityResolver;
  const upstream = new URL(broker.upstreamBaseUrl);
  const upstreamClient = upstream.protocol === "https:" ? https : http;
  const upstreamAgent = new upstreamClient.Agent({
    keepAlive: true,
    keepAliveMsecs: DEFAULT_UPSTREAM_KEEP_ALIVE_MSECS,
    timeout: options.upstreamKeepAliveTimeoutMs ?? DEFAULT_UPSTREAM_KEEP_ALIVE_TIMEOUT_MS,
    maxSockets: DEFAULT_UPSTREAM_MAX_SOCKETS,
    maxFreeSockets: DEFAULT_UPSTREAM_MAX_FREE_SOCKETS,
  });

  const localServices = options.localServices;
  const memoryCommit = localServices?.memory?.commit ?? options.onMemoryCommit;
  const memoryCommitResetError = localServices?.memory?.onResetError ?? options.onMemoryCommitResetError;
  const clonesService = localServices?.clones;
  const piiProxy = localServices?.pii ?? options.pii;
  const applyFollowMutation = localServices?.follow?.applyMutation ?? options.onChannelFollowMutation;
  const localExternalSend = localServices?.im?.sendExternalReply ?? options.onLocalExternalSend;
  const imConnectorManager = localServices?.imConnectorManager ?? options.imConnectorManager;
  const emailRateLimiter = new EmailOutboundRateLimiter(options.emailRateLimit);
  const machineService = localServices?.machine;
  const selfMachineId = localServices?.machineId ?? machineService?.machineId;
  const machineApiKey = localServices?.machineApiKey;
  const selfUploads = localServices?.selfUploads;
  const fetchUpstream = createUpstreamFetch(upstream, upstreamClient, upstreamAgent);
  const ackBeacons = localServices?.ackBeacons ?? options.ackBeacons;
  const remoteTunnel = createRemoteTunnelClient({
    fetchUpstream,
    broker,
    selfMachineId,
    selfHostFingerprint: localServices?.hostFingerprint,
    e2eeKey: localServices?.e2eeKey,
    peerKeyPinStore: localServices?.peerKeyPinStore,
    tunnelOutbox: localServices?.tunnelOutbox,
    ...(options.resolveMainBot ? { resolveMainBot: options.resolveMainBot } : {}),
    ...(options.upstreamTimeoutMs !== undefined ? { timeoutMs: options.upstreamTimeoutMs } : {}),
  });
  const wakeIngress = localServices?.wakeIngress;
  const recordLocalWakeError = localServices?.recordLocalWakeError;

  const onPull = options.onInboxPullResponse;
  const onPullSettled = options.onInboxPullSettled;
  const onProxyRequest = options.onProxyRequest;
  const pullSendAlignmentGuard = new PullSendAlignmentGuard(options.pullSendAlignment);
  const computerController = createLazyComputerDriverController(options.computerDriverFactory);
  const piiAlertCooldowns = new Map<string, number>();
  const pendingPullObservations = new Map<ReturnType<typeof setImmediate>, () => void>();
  const reportInboxPullObservationError = (failure: InboxPullObservationFailure): void => {
    try {
      options.onInboxPullObservationError?.(failure);
    } catch {
      // Observational callback — never disrupt the proxy response.
    }
  };

  const emitProxyRequestObservation = (
    agentId: string,
    method: string,
    pathname: string,
    matched: MatchedProxyRoute | null,
  ): void => {
    if (!onProxyRequest) return;
    try {
      const metadata = matched?.propertyMetadata;
      const operation = matched?.auditOperation ?? null;
      onProxyRequest(agentId, method, pathname, metadata, operation);
    } catch {
      // Observational callback — never disrupt the proxy.
    }
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const rawUrl = req.url ?? "/";
      const parsedPath = parseAndValidateRequestPath(rawUrl);
      if (!parsedPath.ok) {
        writeJson(res, 400, { error: "malformed request path", code: "invalid_request" });
        req.resume();
        return;
      }
      const { requestUrl, pathname } = parsedPath;
      const matched = matchProxyRoute(method, pathname, rawUrl);
      if (!matched) {
        writeJson(res, 404, { error: "unknown API route", code: "not_found" });
        req.resume();
        return;
      }

      // ── 1. Local-only `/__alook/local/*` boundary (handled before generic auth) ──
      if (matched && (matched.spec.locality.kind === "local_only" || matched.spec.id === "local.deniedFallback")) {
        await handleLocalOnlyRoute({
          req,
          res,
          method,
          requestUrl,
          matched,
          broker,
          memoryCommit,
          memoryCommitResetError,
          piiProxy,
          clonesService,
          selfUploads,
          pullSendAlignmentGuard,
          selfMachineId,
          remoteTunnel,
          computerController,
          imConnectorManager,
          emailRateLimiter,
          resolveOwnerHandle: options.resolveOwnerHandle,
          piiAlertCooldowns,
          piiErrorAlertCooldownMs: options.piiErrorAlertCooldownMs,
          sendOwnerApprovalCard: options.sendOwnerApprovalCard,
          emitProxyRequestObservation,
        });
        return;
      }

      // ── 2. Voucher & capability validation ───────────────────────────────
      const rawAuth = broker.check(req.headers["authorization"]);
      if (!rawAuth.ok) {
        writeJson(res, rawAuth.status, { error: rawAuth.error, code: rawAuth.code });
        req.resume();
        return;
      }
      const reg = rawAuth.reg;

      // ── 2b. Local clone inbox pull + fail-closed cloud read-only gate ────
      let remoteCloneAttachmentOverride:
        | { rawUrl: string; authToken: string; extraHeaders: Record<string, string> }
        | undefined;
      if (reg.clone) {
        if (matched?.spec.id === "users.inbox.pull" && clonesService) {
          const requiredCap = resolveCap ? resolveCap(method, pathname) : matched.capability;
          if (requiredCap && !reg.capabilities.has(requiredCap)) {
            writeJson(res, 403, { error: `capability '${requiredCap}' not granted to this voucher`, code: "capability_denied" });
            req.resume();
            return;
          }
          await dispatchLocalOrRemoteInboxPull({
            req,
            res,
            reg,
            clonesService,
            selfMachineId,
            pullSendAlignmentGuard,
          });
          return;
        }
        if (reg.clone.remoteLocalOnly) {
          const isUpload =
            matched.spec.id === "channels.attachments.upload"
            && method === "POST"
            && matched.params.channelId === "resolve"
            && ![...requestUrl.searchParams.keys()].some((k) =>
              /^(?:target|ref|channel|channelid|channel_id)$/i.test(k),
            );
          const isDownload =
            matched.spec.id === "channels.attachments.download"
            && method === "GET"
            && matched.params.channelId === "resolve"
            && Boolean(matched.params.attachmentId);
          if (isUpload || isDownload) {
            if (!machineApiKey) {
              writeJson(res, 503, {
                error: "remote clone attachment transport unavailable",
                code: "clones_unavailable",
              });
              req.resume();
              return;
            }
            remoteCloneAttachmentOverride = {
              rawUrl: isUpload
                ? "/api/community/machines/self/local-clones/attachments"
                : `/api/community/machines/self/local-clones/attachments/${encodeURIComponent(matched.params.attachmentId!)}`,
              authToken: machineApiKey,
              extraHeaders: { "x-alook-remote-bot-id": reg.agentId },
            };
          } else {
            writeJson(res, 403, {
              error: "remote local clone cannot access Alook cloud APIs",
              code: "clone_read_only",
            });
            req.resume();
            return;
          }
        } else if (!(matched?.spec.cloneReadAllowed === true && method === "GET")) {
          writeJson(res, 403, {
            error: "local clone cannot perform Alook cloud writes or main-bot management actions",
            code: "clone_read_only",
          });
          req.resume();
          return;
        }
      }
      if (reg.workThread) {
        const workRule = matched?.spec.workThreadAllowed;
        const allowed =
          workRule === true
          || (Array.isArray(workRule) && workRule.includes(method))
          || (method === "GET" && matched?.spec.cloneReadAllowed === true);
        const pathChannelId = matched?.params.channelId;
        const isAttachmentUpload = matched?.spec.id === "channels.attachments.upload";
        const hasCrossTargetQuery = isAttachmentUpload && [...requestUrl.searchParams.keys()].some((k) => /^(?:target|ref|channel|channelid|channel_id)$/i.test(k));
        const hasCrossChannelUpload = isAttachmentUpload && Boolean(pathChannelId && pathChannelId !== "resolve" && pathChannelId !== reg.workThread.channelId);
        if (!allowed || hasCrossTargetQuery || hasCrossChannelUpload) {
          writeJson(res, 403, {
            error: "work thread voucher is restricted to owner-readable cloud GET endpoints, its own thread uploads, and owner actions",
            code: "work_thread_scope_denied",
          });
          req.resume();
          return;
        }
        if (
          matched?.spec.id === "channels.messages.send"
          && (
            (pathChannelId && pathChannelId !== "resolve" && pathChannelId === reg.workThread.channelId)
            || [...requestUrl.searchParams.entries()].some(([k, v]) => k.toLowerCase() === "ref" && isWorkThreadRef(v))
          )
        ) {
          writeJson(res, 403, WORK_THREAD_SEND_FORBIDDEN_BODY);
          req.resume();
          return;
        }
      }
      const requiredCap = resolveCap ? resolveCap(method, pathname) : matched?.capability;
      if (requiredCap && !reg.capabilities.has(requiredCap)) {
        writeJson(res, 403, {
          error: `capability '${requiredCap}' not granted to this voucher`,
          code: "capability_denied",
        });
        req.resume();
        return;
      }

      // ── 3. Declarative denied routes (`403` / `404` / `410`) ─────────────
      if (matched.spec.locality.kind === "denied") {
        writeJson(res, matched.spec.locality.status, {
          error: matched.spec.locality.error,
          code: matched.spec.locality.code,
        });
        req.resume();
        return;
      }

      // ── 3b. Fail-closed `/.local/*` query ref barrier (never forward to cloud) ─
      if (hasLocalRefInQuery(requestUrl)) {
        writeJson(res, 404, { error: "local refs cannot be forwarded to Alook cloud", code: "not_found" });
        req.resume();
        return;
      }

      // ── 4. Request transforms (PII send / external-send / ack beacons) ───
      let piiPolicyRevision: string | undefined;
      if (piiProxy?.policyRevision) {
        try {
          piiPolicyRevision = piiProxy.policyRevision(reg.workThread ? WORK_THREADS_PII_ID : reg.agentId);
        } catch {
          piiPolicyRevision = undefined;
        }
      }
      const prepared = await prepareRequestBodyAndAckState({
        req,
        res,
        reg,
        matched,
        piiProxy,
        ackBeacons,
        onPiiError: (error) => {
          if (reg.workThread) return;
          notifyOwnerOnBrokenPiiFilter({
            botId: reg.agentId,
            upstreamBaseUrl: broker.upstreamBaseUrl,
            upstreamToken: reg.runnerKey,
            extraHeaders: {
              [broker.headerNames.agentId]: reg.agentId,
              [broker.headerNames.client]: broker.clientLabel,
              [broker.headerNames.capabilities]: [...reg.capabilities].join(","),
            },
            ownerHandle: options.resolveOwnerHandle?.(reg.agentId),
            error,
            cooldowns: piiAlertCooldowns,
            cooldownMs: options.piiErrorAlertCooldownMs,
          });
        },
      });
      if (prepared.handled) return;
      let { filteredBody } = prepared;
      const {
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
      } = prepared;
      const isCommunitySend = matched.spec.id === "channels.messages.send";

      // Fail-closed `/.local/*` body target barrier (never forward to cloud).
      if (filteredSendChannel && isLocalRef(filteredSendChannel)) {
        writeJson(res, 404, { error: "local refs cannot be forwarded to Alook cloud", code: "not_found" });
        return;
      }
      if (reg.workThread && isCommunitySend && isWorkThreadRef(filteredSendChannel)) {
        writeJson(res, 403, WORK_THREAD_SEND_FORBIDDEN_BODY);
        return;
      }
      const bodyBarrier = await checkLocalRefBodyBarrier({
        req,
        res,
        method,
        matched,
        existingBody: filteredBody,
      });
      if (bodyBarrier.handled) return;
      if (!filteredBody && bodyBarrier.bufferedBody) filteredBody = bodyBarrier.bufferedBody;

      // Main-bot `inbox pull --ack <localBeacon>` is resolved locally or routed to the issuing remote machine.
      if (!reg.clone && !reg.workThread && matched.spec.id === "users.inbox.pull" && rawPullAck) {
        const handled = await dispatchLocalOrRemoteInboxPull({
          req,
          res,
          reg,
          clonesService,
          selfMachineId,
          remoteTunnel,
          pullSendAlignmentGuard,
          parsed: {
            ack: rawPullAck,
            max: pullMax,
            maxInvalid: pullMaxInvalid,
            hasCloudBeacon: requestHasAckCursors,
          },
        });
        if (handled) return;
      }

      // ── 5. Declarative `local_first` dispatch (self-machine / `ext_wx_*`) ─
      if (matched.spec.locality.kind === "local_first") {
        const handledLocally = await tryHandleLocalFirstRoute({
          req,
          res,
          method,
          pathname,
          requestUrl,
          matched,
          reg,
          broker,
          upstream,
          upstreamClient,
          upstreamAgent,
          upstreamTimeoutMs: options.upstreamTimeoutMs,
          selfMachineId,
          machineService,
          selfUploads,
          piiProxy,
          localExternalSend,
          imConnectorManager,
          emailRateLimiter,
          resolveOwnerHandle: options.resolveOwnerHandle,
          piiAlertCooldowns,
          piiErrorAlertCooldownMs: options.piiErrorAlertCooldownMs,
          sendOwnerApprovalCard: options.sendOwnerApprovalCard,
          extFiltered,
          piiTriggeredFilters,
          emitProxyRequestObservation,
        });
        if (handledLocally) return;
      }

      // ── 6. Cloud forwarding setup (send target, observers, pre-forward) ──
      let sendTarget: { channel?: string; channelId?: string } | undefined;
      if (matched.requestTransform === "piiSend") {
        const pathChannelId = matched.params.channelId && matched.params.channelId !== "resolve"
          ? matched.params.channelId
          : undefined;
        if (filteredSendChannel || pathChannelId) {
          sendTarget = {
            ...(filteredSendChannel ? { channel: filteredSendChannel } : {}),
            ...(pathChannelId ? { channelId: pathChannelId } : {}),
          };
        }
      }

      const observer = matched.spec.responseObserver;
      const isInboxPull = observer === "inboxPull";
      const isInboxAck = observer === "inboxAck";
      const shouldObserveInboxPull = Boolean(isInboxPull && onPull && !reg.clone && !reg.workThread);
      const shouldTrackInboxPullStart = Boolean(isInboxPull && (onPull || onPullSettled) && !reg.clone && !reg.workThread);
      let inboxPullObservationToken: unknown;
      if (shouldTrackInboxPullStart) {
        try {
          inboxPullObservationToken = options.onInboxPullStart?.(reg.agentId);
        } catch {
          reportInboxPullObservationError({
            agentId: reg.agentId,
            reason: "observer_failed",
            contentEncoding: "identity",
          });
        }
      }
      if (!reg.clone && !reg.workThread) emitProxyRequestObservation(reg.agentId, method, pathname, matched);

      if (matched.spec.id === "channels.messages.send" && !reg.workThread) {
        await pullSendAlignmentGuard.waitForInFlightPulls(reg.agentId);
        if (res.destroyed) return;
        const alignment = pullSendAlignmentGuard.checkSend(reg.agentId, {
          channel: sendTarget?.channel,
          channelId: sendTarget?.channelId,
        });
        if (alignment.blocked) {
          writeJson(res, 409, {
            error: alignment.error,
            code: "channel_not_aligned",
            hint: alignment.hint,
          });
          return;
        }
      }

      if (options.beforeForwardRequest) {
        try {
          await options.beforeForwardRequest(reg.agentId, method, pathname);
        } catch {
          // Pre-forward synchronization is best-effort.
        }
        if (res.destroyed) return;
      }

      if (res.destroyed) return;

      // ── 7–8. Response transforms & upstream forwarding ───────────────────
      forwardProxyRequest({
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
        explicitTimeoutMs: options.upstreamTimeoutMs,
        isCommunitySend,
        isInboxPull,
        isInboxAck,
        shouldObserveInboxPull,
        shouldTrackInboxPullStart,
        inboxPullObservationToken,
        filteredBody,
        filteredContentType,
        piiTriggeredFilters,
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
        sentAttachmentIds,
        onWorkThreadAttachmentUploaded: options.onWorkThreadAttachmentUploaded,
        onWorkThreadAttachmentsConsumed: options.onWorkThreadAttachmentsConsumed,
        ...(remoteCloneAttachmentOverride ? { upstreamOverride: remoteCloneAttachmentOverride } : {}),
        pendingPullObservations,
        reportInboxPullObservationError,
        ...(isInboxPull && !reg.clone && !reg.workThread && clonesService
          ? {
              appendLocalInboxPull: (cloudCount: number) => {
                try {
                  const remaining = pullMax !== undefined ? Math.max(0, pullMax - cloudCount) : undefined;
                  if (remaining === 0) {
                    return clonesService.hasUnreadForMain(reg.agentId)
                      ? { messages: [], hasMore: true, ackApplied: [] }
                      : null;
                  }
                  const pulled = clonesService.pullInbox(reg.agentId, { isMain: true }, { max: remaining });
                  return pulled.messages.length > 0
                    ? { messages: pulled.messages, hasMore: pulled.hasMore, ackApplied: pulled.ackApplied }
                    : null;
                } catch {
                  return null;
                }
              },
            }
          : {}),
      });
    })().catch((err) => {
      if (!res.destroyed && !res.writableEnded) {
        writeJson(res, 500, {
          error: err instanceof Error ? err.message : "internal proxy error",
          code: "internal_error",
        });
      }
      req.resume();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (options.port ?? 0);
  const url = `http://${host}:${port}`;

  return {
    url,
    port,
    fetchUpstream,
    deliverOutboxRpc: (entry, reg) => remoteTunnel.deliverOutboxRpc(entry, reg),
    close: async () => {
      await computerController.dispose().catch(() => undefined);
      await new Promise<void>((resolve) => {
        for (const [handle, runObservation] of [...pendingPullObservations]) {
          clearImmediate(handle);
          pendingPullObservations.delete(handle);
          runObservation();
        }
        selfUploads?.clear();
        upstreamAgent.destroy();
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}
