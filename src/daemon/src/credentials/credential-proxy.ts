import * as http from "http";
import * as https from "https";
import { URL } from "url";
import {
  DM_FORWARD_FORBIDDEN_HINT,
  isDmRef,
  parseForwardMessageRefs,
  parseForwardTargetRef,
} from "@alook/shared";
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
import { PiiError } from "../pii/evaluator.js";
import { createBotPiiErrorReporter, handlePiiFailure, writePiiError } from "../pii/proxy.js";
import { prepareRequestBodyAndAckState } from "./proxy-ack-rewrite.js";
import {
  checkLocalRefBodyBarrier,
  dispatchLocalInboxPull,
  enforceCloneChannelScope,
  hasLocalRefInQuery,
  localAlignmentActorKey,
  writeCloneDenied,
} from "./proxy-local-clones.js";
import { createRemoteTunnelClient } from "./proxy-remote-tunnel.js";
import {
  createUpstreamFetch,
  resolveAndScanForwardedMessages,
  resolveAndScanReferencedAttachments,
  resolveAndScanReferencedPage,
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
import { assertLocalWriteAlive, handleLocalOnlyRoute, tryHandleLocalFirstRoute } from "./proxy-local-routes.js";
import { disposeComputerScriptWorkerPool } from "./computer-script-runner.js";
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
import { DEFAULT_UPSTREAM_TIMEOUT_MS, isMainOnlyRoute, matchProxyRoute, type MatchedProxyRoute } from "./route-policy.js";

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
const OUTBOUND_SYNC_ROUTE_IDS = new Set([
  "channels.messages.send",
  "messages.forward",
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
  const localTriggers = localServices?.localTriggers;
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
    ownerIngress: localServices?.ownerIngress,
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
    const cloneHandle = typeof (reg.clone as { cloneHandle?: unknown } | undefined)?.cloneHandle === "string"
      ? (reg.clone as { cloneHandle: string }).cloneHandle
      : null;
    const isCloneCloudSend = Boolean(cloneHandle && matched.spec.id === "channels.messages.send");
    if (!isCloneCloudSend && (!options.onOutboundMessageSent || reg.clone)) return;
    if (!isCloneCloudSend && !OUTBOUND_SYNC_ROUTE_IDS.has(matched.spec.id)) return;
    res.once("finish", () => {
      if (!res.destroyed && res.statusCode >= 200 && res.statusCode < 300) {
        try {
          if (isCloneCloudSend) {
            clonesService?.touchCloneLastSpokeAt?.(reg.agentId, cloneHandle!);
          } else {
            options.onOutboundMessageSent?.(reg.agentId);
          }
        } catch {}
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
          localTriggers,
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
          botWriteFence: options.localServices?.botWriteFence,
          emitProxyRequestObservation,
          observeOutboundSendResponse,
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

      // ── 2b. Diff-only clone main-only & unbound-clone gate ───────────────
      if (reg.clone && isMainOnlyRoute(matched.spec, method)) {
        writeCloneDenied(res, "main_only_denied", "this action is restricted to the main bot");
        req.resume();
        return;
      }
      const requiredCap = resolveCap ? resolveCap(method, pathname) : matched?.capability;
      if (requiredCap && !reg.capabilities.has(requiredCap)) {
        writeJson(res, 403, { error: `capability '${requiredCap}' not granted to this voucher`, code: "capability_denied" });
        req.resume();
        return;
      }
      const authHeader = req.headers["authorization"];
      const isMutatingMethod = method !== "GET" && method !== "HEAD";
      const botWriteFence = options.localServices?.botWriteFence;
      const writeFenceToken = isMutatingMethod ? botWriteFence?.capture(reg.agentId) : undefined;
      const assertCloudWriteAlive = (): boolean =>
        !isMutatingMethod
        || assertLocalWriteAlive(res, broker, authHeader, botWriteFence, writeFenceToken);
      if (reg.clone && matched.spec.id === "users.inbox.pull" && !reg.clone.ownerDmChannelId) {
        if (!assertCloudWriteAlive()) {
          req.resume();
          return;
        }
        await dispatchLocalInboxPull({
          req,
          res,
          reg,
          clonesService,
          pullSendAlignmentGuard,
          assertWriteAlive: assertCloudWriteAlive,
        });
        return;
      }
      if (reg.clone && (!reg.clone.ownerDmChannelId || !reg.clone.ownerDmRef) && method !== "GET") {
        writeCloneDenied(res, "clone_channel_denied", "unbound local clone cannot perform cloud writes");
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

      if (!assertCloudWriteAlive()) {
        req.resume();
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
        excludeChannelIds: !reg.clone && matched.spec.id === "users.inbox.pull"
          ? clonesService?.listActiveOwnerDmChannelIds?.(reg.agentId)
          : undefined,
        log: options.log,
        onPiiError: reportPiiError,
      });
      if (prepared.handled) return;
      let { filteredBody } = prepared;
      const {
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
      } = prepared;
      const isCommunitySend = matched.spec.id === "channels.messages.send";
      const isMessageForward = matched.spec.id === "messages.forward";
      const isOutboundCommunitySend = isCommunitySend || isMessageForward;

      // Fail-closed `/.local/*` body target barrier (never forward to cloud).
      if (
        (filteredSendChannel && isLocalRef(filteredSendChannel))
        || (isMessageForward && forwardMessageRefs.some(isLocalRef))
      ) {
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

      const scoped = { method, url: requestUrl, body: filteredBody, sendChannel: filteredSendChannel };
      if (reg.clone && enforceCloneChannelScope(res, matched, reg, scoped)) {
        if (!filteredBody) req.resume();
        return;
      }

      if (isMessageForward && forwardMessageRefs.length > 0 && filteredSendChannel) {
        const parsedRefs = parseForwardMessageRefs(forwardMessageRefs);
        const parsedTarget = parseForwardTargetRef(filteredSendChannel);
        if (
          parsedRefs.ok
          && parsedTarget.ok
          && isDmRef(parsedRefs.sourceChannelRef)
          && parsedRefs.sourceChannelRef.toLowerCase() !== parsedTarget.targetRef.toLowerCase()
        ) {
          writeJson(res, 403, {
            error: "1:1 DM messages cannot be forwarded outward to another conversation",
            code: "DM_FORWARD_FORBIDDEN",
            hint: DM_FORWARD_FORBIDDEN_HINT,
          });
          return;
        }
      }

      // Main-bot or bound-clone `inbox pull --ack <localBeacon>` is resolved locally.
      if (matched.spec.id === "users.inbox.pull" && rawPullAck) {
        if (!assertCloudWriteAlive()) {
          if (!filteredBody) req.resume();
          return;
        }
        const handled = await dispatchLocalInboxPull({
          req,
          res,
          reg,
          clonesService,
          pullSendAlignmentGuard,
          assertWriteAlive: assertCloudWriteAlive,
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
          fetchUpstream,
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
          botWriteFence,
          writeFenceToken,
          extFiltered,
          emitProxyRequestObservation,
        });
        if (handledLocally) return;
      }

      // ── 5b. Cloud attachment/Page-reference PII/DLP egress gates ───────
      const writeRefGateFailure = (
        result:
          | { kind: "pii"; error: unknown }
          | { kind: "fetch"; status: number; error: string; code?: string; hint?: string },
        suffix: "attachments" | "page" | "forward",
      ): void => {
        const route = `${matched.spec.id}.${suffix}`;
        if (result.kind === "pii") {
          handlePiiFailure(res, result.error, {
            botId: reg.agentId, route, log: options.log, onPiiError: reportPiiError,
          });
          return;
        }
        const isPage = suffix === "page";
        const isForward = suffix === "forward";
        const logEvent = isPage
          ? "pii_referenced_page_fetch_failed"
          : isForward
            ? "pii_forwarded_source_fetch_failed"
            : "pii_referenced_attachment_fetch_failed";
        options.log?.warn(logEvent, {
          botId: reg.agentId, route, status: result.status, ...(result.code ? { code: result.code } : {}),
        });
        const isForwardPassthrough =
          isForward
          && (result.status === 400
            || result.status === 403
            || result.status === 404
            || result.status === 429);
        if ((isPage && (result.status === 404 || result.status === 429)) || isForwardPassthrough) {
          writeJson(res, result.status, {
            error: result.error,
            ...(result.code ? { code: result.code } : {}),
            ...(result.hint ? { hint: result.hint } : {}),
          });
        } else if (result.status >= 500) {
          const fallbackCode = isPage
            ? "page_fetch_failed"
            : isForward
              ? "forward_source_fetch_failed"
              : "attachment_fetch_failed";
          writeJson(res, result.status, {
            error: result.error, code: result.code ?? fallbackCode, ...(result.hint ? { hint: result.hint } : {}),
          });
        } else {
          const label = isPage ? "Page" : isForward ? "forwarded message" : "attachment";
          const fallbackHint = `Unable to fetch referenced ${label} `
            + "for local PII verification; message was NOT sent.";
          writePiiError(res, new PiiError("PII_UNAVAILABLE", undefined, {
            message: result.error, hint: result.hint ?? fallbackHint,
          }));
        }
      };

      const refGateBase = {
        fetchUpstream, broker, reg, selfUploads, piiProxy,
        timeoutMs: options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
      };
      const cloudRefAttachmentIds = matched.spec.id === "messages.externalSend"
        ? (extFiltered?.attachments ?? [])
        : sentAttachmentIds;
      if (piiProxy && cloudRefAttachmentIds.length > 0) {
        const attCheck = await resolveAndScanReferencedAttachments({
          ...refGateBase, attachmentIds: cloudRefAttachmentIds, needBytes: false,
          ...(matched.spec.id === "messages.externalSend" ? { purpose: "external_send" as const } : {}),
        });
        if (!attCheck.ok) {
          writeRefGateFailure(attCheck, "attachments");
          return;
        }
        if (res.destroyed) return;
      }

      if (piiProxy && isCommunitySend && sentPageId) {
        const pageAbort = new AbortController();
        const onClose = () => pageAbort.abort();
        res.once("close", onClose);
        const pageCheck = await resolveAndScanReferencedPage({
          ...refGateBase, pageId: sentPageId, signal: pageAbort.signal,
        }).finally(() => res.removeListener("close", onClose));
        if (!pageCheck.ok) {
          writeRefGateFailure(pageCheck, "page");
          return;
        }
        if (res.destroyed) return;
      }

      if (piiProxy && isMessageForward && forwardMessageRefs.length > 0) {
        const fwdAbort = new AbortController();
        const onClose = () => fwdAbort.abort();
        res.once("close", onClose);
        const fwdCheck = await resolveAndScanForwardedMessages({
          ...refGateBase, messageRefs: forwardMessageRefs, signal: fwdAbort.signal,
        }).finally(() => res.removeListener("close", onClose));
        if (!fwdCheck.ok) {
          writeRefGateFailure(fwdCheck, "forward");
          return;
        }
        if (res.destroyed) return;
      }

      // ── 6. Cloud forwarding setup (send target, observers, pre-forward) ──
      let sendTarget: { channel?: string; channelId?: string } | undefined;
      if (matched.requestTransform === "piiSend" || matched.requestTransform === "piiForward") {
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

      if (isOutboundCommunitySend) {
        const actorKey = localAlignmentActorKey(reg);
        await pullSendAlignmentGuard.waitForInFlightPulls(actorKey);
        if (res.destroyed) return;
        const alignment = pullSendAlignmentGuard.checkSend(actorKey, {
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
      if (!assertCloudWriteAlive()) {
        if (!filteredBody) req.resume();
        return;
      }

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

      const botSelfHandle = options.resolveBotHandle?.(reg.agentId);
      const isBotForward = matched?.spec.id === "messages.forward";
      if ((isCommunitySend || isBotForward) && filteredBody && botSelfHandle && localServices?.ownerIngress) {
        filteredBody = localServices.ownerIngress.signOutboundBotMessage({
          body: filteredBody,
          botSelfHandle,
          isForward: isBotForward,
        });
      }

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
        isCommunitySend: isOutboundCommunitySend,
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
        ownerIngress: localServices?.ownerIngress,
        botSelfHandle,
        fallbackOwnerHandle: options.resolveOwnerHandle?.(reg.agentId),
        ...(clonesService
          ? {
              onChannelRenamed: (agentId: string, channelId: string, name: string) => {
                clonesService.syncOwnerDmThreadTitle?.(agentId, channelId, name);
              },
            }
          : {}),
        ...(isInboxPull && clonesService && (!reg.clone || reg.clone.ownerDmChannelId)
          ? {
              appendLocalInboxPull: (cloudCount: number) => {
                try {
                  const sender = reg.clone ? { isMain: false, cloneHandle: reg.clone.cloneHandle } : { isMain: true };
                  const remaining = pullMax !== undefined ? Math.max(0, pullMax - cloudCount) : undefined;
                  if (remaining === 0) {
                    return clonesService.hasUnreadForMember?.(reg.agentId, sender)
                      ? { messages: [], hasMore: true, ackApplied: [] } : null;
                  }
                  const p = clonesService.pullInbox(reg.agentId, sender, { max: remaining });
                  return p.messages.length > 0 ? { messages: p.messages, hasMore: p.hasMore, ackApplied: p.ackApplied } : null;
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
      await disposeComputerScriptWorkerPool();
    },
  };
}
