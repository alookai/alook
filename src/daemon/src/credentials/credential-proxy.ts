import * as http from "http";
import * as https from "https";
import { URL } from "url";
import {
  BOT_CAPABILITIES,
  CLONE_DENY,
  MAIN_BOT_CAPABILITIES,
  MAIN_BOT_POLICY,
  attenuatePolicy,
  authorizeCapability,
  authorizeProxyRequest,
  bindOwnerDmScope,
  isBotCapability,
  localOnlyClonePolicy,
  ownerDmClonePolicy,
  policyFromCapabilities,
  type BotCapability,
  type BotPolicy,
  type PolicyDecision,
  type PolicyNarrowing,
  type ProxyAuthorizationTarget,
  type ScopeTargetKind,
  type WriteScope,
} from "./bot-policy.js";
import {
  CredentialBroker,
  type Capability,
  type CloneOrigin,
  type CloneVoucherIdentity,
  type CredentialBrokerConfig,
  type MintCloneOptions,
  type ProxyHeaderNames,
  type VoucherCheck,
  type VoucherRegistration,
} from "./credential-broker.js";
import { isLocalRef } from "../server/contract.js";
import { PiiError } from "../pii/evaluator.js";
import { createBotPiiErrorReporter, handlePiiFailure, writePiiError } from "../pii/proxy.js";
import { prepareRequestBodyAndAckState } from "./proxy-ack-rewrite.js";
import {
  checkLocalRefBodyBarrier,
  dispatchLocalInboxPull,
  hasLocalRefInQuery,
  localAlignmentActorKey,
} from "./proxy-local-clones.js";
import {
  checkPostBodyScopePolicy,
  checkPreBodyScopePolicy,
  injectBoundInboxPullChannelId,
  maybeInjectBoundApprovalTargetChannelId,
} from "./proxy-scope-guard.js";
import { createRemoteTunnelClient } from "./proxy-remote-tunnel.js";
import {
  createUpstreamFetch,
  resolveAndScanReferencedAttachments,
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
import { DEFAULT_UPSTREAM_TIMEOUT_MS, matchProxyRoute, type MatchedProxyRoute } from "./route-policy.js";

export type { ChannelFollowMutation as LocalChannelFollowMutationInput } from "../daemon/channel-follow-watchdog.js";
export {
  BOT_CAPABILITIES,
  CLONE_DENY,
  CredentialBroker,
  DEFAULT_CAPABILITY_RESOLVER,
  MAIN_BOT_CAPABILITIES,
  MAIN_BOT_POLICY,
  attenuatePolicy,
  authorizeCapability,
  authorizeProxyRequest,
  bindOwnerDmScope,
  isBotCapability,
  localOnlyClonePolicy,
  ownerDmClonePolicy,
  policyFromCapabilities,
  type BotCapability,
  type BotPolicy,
  type Capability,
  type CapabilityResolver,
  type CloneOrigin,
  type CloneVoucherIdentity,
  type CredentialBrokerConfig,
  type CredentialProxyOptions,
  type InboxPullContentEncoding,
  type InboxPullObservationFailure,
  type InboxPullObservationFailureReason,
  type LocalExternalSendAttachment,
  type MintCloneOptions,
  type PolicyDecision,
  type PolicyNarrowing,
  type ProxyAuthorizationTarget,
  type ProxyHeaderNames,
  type RunningProxy,
  type ScopeTargetKind,
  type UpstreamFetchInit,
  type UpstreamFetchResponse,
  type VoucherCheck,
  type VoucherRegistration,
  type WriteScope,
};

const DEFAULT_UPSTREAM_KEEP_ALIVE_TIMEOUT_MS = 180_000;
const DEFAULT_UPSTREAM_KEEP_ALIVE_MSECS = 15_000;
const DEFAULT_UPSTREAM_MAX_SOCKETS = 32;
const DEFAULT_UPSTREAM_MAX_FREE_SOCKETS = 8;
const OUTBOUND_SYNC_ROUTE_IDS = new Set([
  "channels.messages.send",
  "messages.externalSend",
  "local.mail.send",
]);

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
    ...(options.upstreamTimeoutMs !== undefined ? { timeoutMs: options.upstreamTimeoutMs } : {}),
    ...(options.onOpTelemetry ? { onOpTelemetry: options.onOpTelemetry } : {}),
  });
  const wakeIngress = localServices?.wakeIngress;
  const recordLocalWakeError = localServices?.recordLocalWakeError;

  const onPull = options.onInboxPullResponse;
  const onPullSettled = options.onInboxPullSettled;
  const onProxyRequest = options.onProxyRequest;
  const pullSendAlignmentGuard = new PullSendAlignmentGuard(options.pullSendAlignment);
  const ownsComputerController = !options.computerController;
  const computerController = options.computerController ?? createLazyComputerDriverController(options.computerDriverFactory);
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

  const observeOutboundSendResponse = (
    res: http.ServerResponse,
    reg: { agentId: string; clone?: unknown },
    matched: MatchedProxyRoute,
  ): void => {
    if (!options.onOutboundMessageSent || reg.clone) return;
    if (!OUTBOUND_SYNC_ROUTE_IDS.has(matched.spec.id)) return;
    res.once("finish", () => {
      if (!res.destroyed && res.statusCode >= 200 && res.statusCode < 300) {
        try { options.onOutboundMessageSent?.(reg.agentId); } catch {}
      }
    });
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
          onOpTelemetry: options.onOpTelemetry,
          log: options.log,
          emitProxyRequestObservation,
          observeOutboundSendResponse,
        });
        return;
      }

      // ── 2. Voucher, denied routes, and unified capability validation ──────
      const rawAuth = broker.check(req.headers["authorization"]);
      if (!rawAuth.ok) {
        writeJson(res, rawAuth.status, { error: rawAuth.error, code: rawAuth.code });
        req.resume();
        return;
      }
      const reg = rawAuth.reg;

      // ── 3. Declarative denied routes (`403` / `404` / `410`) ─────────────
      if (matched.spec.locality.kind === "denied") {
        writeJson(res, matched.spec.locality.status, {
          error: matched.spec.locality.error,
          code: matched.spec.locality.code,
        });
        req.resume();
        return;
      }

      const requiredCap = resolveCap ? resolveCap(method, pathname) : matched.requiredCapability;
      const capDecision = authorizeCapability(reg.policy, requiredCap);
      if (!capDecision.allowed) {
        writeJson(res, capDecision.status, {
          error: capDecision.error,
          code: capDecision.code,
        });
        req.resume();
        return;
      }

      // Unbound clone inbox pull resolves strictly locally in `/.local/clones` (identity routing, not permission).
      if (reg.clone && !reg.clone.ownerDmChannelId && matched.spec.id === "users.inbox.pull" && clonesService) {
        await dispatchLocalInboxPull({
          req,
          res,
          reg,
          clonesService,
          pullSendAlignmentGuard,
        });
        return;
      }

      // ── 3b. Fail-closed `/.local/*` query ref barrier (never forward to cloud) ─
      if (hasLocalRefInQuery(requestUrl)) {
        writeJson(res, 404, { error: "local refs cannot be forwarded to Alook cloud", code: "not_found" });
        req.resume();
        return;
      }

      // ── 3c. Pre-body writeScope enforcement (query_ref / upload_target_or_unscoped) ─
      if (!checkPreBodyScopePolicy({ req, res, reg, matched, requestUrl })) {
        return;
      }

      observeOutboundSendResponse(res, reg, matched);

      // ── 4. Request transforms (PII send / external-send / ack beacons) ───
      let piiPolicyRevision: string | undefined;
      if (piiProxy?.policyRevision) {
        try {
          piiPolicyRevision = piiProxy.policyRevision(reg.agentId);
        } catch {
          piiPolicyRevision = undefined;
        }
      }
      const reportPiiError = createBotPiiErrorReporter({
        broker,
        reg,
        resolveOwnerHandle: options.resolveOwnerHandle,
        cooldowns: piiAlertCooldowns,
        cooldownMs: options.piiErrorAlertCooldownMs,
        log: options.log,
      });
      const prepared = await prepareRequestBodyAndAckState({
        req,
        res,
        reg,
        matched,
        piiProxy,
        ackBeacons,
        log: options.log,
        onPiiError: reportPiiError,
      });
      if (prepared.handled) return;
      let { filteredBody, filteredContentType } = prepared;
      const {
        filteredSendChannel,
        sentAttachmentIds,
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
      const bodyBarrier = await checkLocalRefBodyBarrier({
        req,
        res,
        method,
        matched,
        existingBody: filteredBody,
      });
      if (bodyBarrier.handled) return;
      if (!filteredBody && bodyBarrier.bufferedBody) filteredBody = bodyBarrier.bufferedBody;

      // ── 4b. Post-body writeScope enforcement (send_body_and_path / body_channel_ref / schedule) ─
      const postScopeOk = await checkPostBodyScopePolicy({
        res,
        reg,
        matched,
        requestUrl,
        filteredBody,
        filteredSendChannel,
        broker,
        fetchUpstream,
        timeoutMs: options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
      });
      if (!postScopeOk || res.destroyed) return;

      // ── 4c. Bound clone approval-card `targetChannelId` injection ────────
      const approvalInjected = await maybeInjectBoundApprovalTargetChannelId({
        req,
        res,
        reg,
        matched,
        filteredBody,
      });
      if (approvalInjected.handled) return;
      if (approvalInjected.filteredBody !== filteredBody) {
        filteredBody = approvalInjected.filteredBody;
        filteredContentType = "application/json";
      }

      // Main-bot and bound-clone `inbox pull --ack <localBeacon>` resolve locally.
      if (matched.spec.id === "users.inbox.pull" && rawPullAck) {
        const handled = await dispatchLocalInboxPull({
          req,
          res,
          reg,
          clonesService,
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

      // Bound clone cloud `inbox pull` is strictly scoped to its `ownerDmChannelId`.
      if (reg.clone?.ownerDmChannelId && matched.spec.id === "users.inbox.pull") {
        filteredBody = injectBoundInboxPullChannelId(filteredBody, reg.clone.ownerDmChannelId);
        filteredContentType = "application/json";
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
          log: options.log,
          extFiltered,
          emitProxyRequestObservation,
        });
        if (handledLocally) return;
      }

      // ── 5b. Cloud attachment-reference PII/DLP egress gate ─────────────
      const cloudRefAttachmentIds = matched.spec.id === "messages.externalSend"
        ? (extFiltered?.attachments ?? [])
        : sentAttachmentIds;
      if (piiProxy && cloudRefAttachmentIds.length > 0) {
        const attCheck = await resolveAndScanReferencedAttachments({
          attachmentIds: cloudRefAttachmentIds,
          needBytes: false,
          upstream,
          upstreamClient,
          upstreamAgent,
          broker,
          reg,
          timeoutMs: options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
          ...(matched.spec.id === "messages.externalSend" ? { purpose: "external_send" as const } : {}),
          selfUploads,
          piiProxy,
        });
        if (!attCheck.ok) {
          if (attCheck.kind === "pii") {
            handlePiiFailure(res, attCheck.error, {
              botId: reg.agentId,
              route: `${matched.spec.id}.attachments`,
              log: options.log,
              onPiiError: reportPiiError,
            });
          } else {
            options.log?.warn("pii_referenced_attachment_fetch_failed", {
              botId: reg.agentId,
              route: `${matched.spec.id}.attachments`,
              status: attCheck.status,
              ...(attCheck.code ? { code: attCheck.code } : {}),
            });
            if (attCheck.status >= 500) {
              writeJson(res, attCheck.status, {
                error: attCheck.error,
                code: attCheck.code ?? "attachment_fetch_failed",
                ...(attCheck.hint ? { hint: attCheck.hint } : {}),
              });
            } else {
              const fallbackHint = "Unable to fetch referenced attachment for local PII verification; "
                + "message was NOT sent.";
              writePiiError(
                res,
                new PiiError("PII_UNAVAILABLE", undefined, {
                  message: attCheck.error,
                  hint: attCheck.hint ?? fallbackHint,
                }),
              );
            }
          }
          return;
        }
        if (res.destroyed) return;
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
      const shouldObserveInboxPull = Boolean(isInboxPull && onPull && !reg.clone);
      const shouldTrackInboxPullStart = Boolean(isInboxPull && (onPull || onPullSettled) && !reg.clone);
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
      if (!reg.clone) emitProxyRequestObservation(reg.agentId, method, pathname, matched);

      if (matched.spec.id === "channels.messages.send") {
        const alignmentActorKey = localAlignmentActorKey(reg);
        await pullSendAlignmentGuard.waitForInFlightPulls(alignmentActorKey);
        if (res.destroyed) return;
        const alignment = pullSendAlignmentGuard.checkSend(alignmentActorKey, {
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
        onPull: reg.clone ? undefined : onPull,
        onPullSettled: reg.clone ? undefined : onPullSettled,
        pendingPullObservations,
        reportInboxPullObservationError,
        ...(isInboxPull && clonesService && (!reg.clone || Boolean(reg.clone.ownerDmChannelId))
          ? {
              appendLocalInboxPull: (cloudCount: number) => {
                try {
                  const remaining = pullMax !== undefined ? Math.max(0, pullMax - cloudCount) : undefined;
                  const sender = reg.clone
                    ? { isMain: false, cloneHandle: reg.clone.cloneHandle }
                    : { isMain: true };
                  if (remaining === 0) {
                    const hasMoreLocal = reg.clone
                      ? clonesService.hasUnreadForClone(reg.agentId, reg.clone.cloneHandle)
                      : clonesService.hasUnreadForMain(reg.agentId);
                    return hasMoreLocal
                      ? { messages: [], hasMore: true, ackApplied: [] }
                      : null;
                  }
                  const pulled = clonesService.pullInbox(reg.agentId, sender, { max: remaining });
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
    close: async () => {
      if (ownsComputerController) await computerController.dispose().catch(() => undefined);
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
