import * as http from "http";
import * as https from "https";
import { URL } from "url";
import {
  DM_FORWARD_FORBIDDEN_HINT,
  isDmRef,
  parseForwardMessageRefs,
  parseForwardTargetRef,
} from "@alook/shared";
import { createMachineRoutes } from "../daemon/local-machine-service.js";
import type { ChannelReplyTarget } from "../daemon/reply-delay-reminder.js";
import { createMemoryRoute } from "../memory/proxy.js";
import { PiiError } from "../pii/evaluator.js";
import { createBotPiiErrorReporter, createPiiRoute, handlePiiFailure, writePiiError } from "../pii/proxy.js";
import { isLocalRef } from "../server/contract.js";
import { disposeComputerScriptWorkerPool } from "./computer-script-runner.js";
import {
  CredentialBroker,
  type BotCapability,
  type Capability,
  type CloneVoucherIdentity,
  type CredentialBrokerConfig,
  type InternalRegistration,
  type ProxyHeaderNames,
  type VoucherCheck,
  type VoucherRegistration,
} from "./credential-broker.js";
import { parsePositiveSeq } from "./inbox-ack-beacon-store.js";
import { LocalCapabilityHost } from "./local-capability-host.js";
import { prepareRequestBodyAndAckState } from "./proxy-ack-rewrite.js";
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
  createRequestAbortSignal,
  parseAndValidateRequestPath,
  replyAndDrain,
  writeJson,
  type InboxPullContentEncoding,
} from "./proxy-body-helpers.js";
import type {
  InboxPullObservationFailure,
  InboxPullObservationFailureReason,
} from "./proxy-inbox-observer.js";
import {
  checkLocalRefBodyBarrier,
  createCloneRoutes,
  dispatchLocalInboxPull,
  enforceCloneChannelScope,
  hasLocalRefInQuery,
  localAlignmentActorKey,
  writeCloneDenied,
} from "./proxy-local-clones.js";
import { createLazyComputerDriverController, handleLocalComputerRoute } from "./proxy-local-computer.js";
import {
  createExternalSendRoute,
  createMailRoutes,
  EmailOutboundRateLimiter,
} from "./proxy-local-mail.js";
import { createTriggerRoutes } from "./proxy-local-triggers.js";
import { setProxyOpTarget } from "./proxy-op-telemetry.js";
import { createRemoteTunnelClient } from "./proxy-remote-tunnel.js";
import {
  DEFAULT_CAPABILITY_RESOLVER,
  type CapabilityResolver,
  type CredentialProxyOptions,
  type RunningProxy,
} from "./proxy-types.js";
import { forwardProxyRequest } from "./proxy-upstream-forward.js";
import { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  isMainOnlyRoute,
  matchProxyRoute,
  type MatchedProxyRoute,
} from "./route-policy.js";

export type { ChannelFollowMutation as LocalChannelFollowMutationInput } from "../daemon/channel-follow-watchdog.js";
export {
  CredentialBroker,
  DEFAULT_CAPABILITY_RESOLVER,
  type BotCapability,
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

const REF_GATE_META = {
  attachments: {
    logEvent: "pii_referenced_attachment_fetch_failed",
    code: "attachment_fetch_failed",
    label: "attachment",
  },
  page: {
    logEvent: "pii_referenced_page_fetch_failed",
    code: "page_fetch_failed",
    label: "Page",
  },
  forward: {
    logEvent: "pii_forwarded_source_fetch_failed",
    code: "forward_source_fetch_failed",
    label: "forwarded message",
  },
} as const;

function extractEmojiReplyTarget(filteredBody: Buffer | undefined): ChannelReplyTarget | undefined {
  if (!filteredBody?.byteLength) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8").decode(filteredBody)) as Record<string, unknown>;
    const prop = parsed?.property as Record<string, unknown> | null | undefined;
    const channel = typeof parsed.channel === "string" ? parsed.channel.trim() : "";
    if (!prop || Array.isArray(prop) || prop.type !== "emoji" || !channel) return undefined;
    const rawSeq = typeof parsed.seq === "number" || typeof parsed.seq === "string" ? String(parsed.seq) : "";
    const seq = parsePositiveSeq(rawSeq) ?? undefined;
    return { channel, ...(seq !== undefined ? { seq } : {}), kind: "emoji" };
  } catch {
    return undefined;
  }
}

export async function startCredentialProxy(
  broker: CredentialBroker,
  options: CredentialProxyOptions = {},
): Promise<RunningProxy> {
  const host = options.host ?? "127.0.0.1";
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
  const clonesService = localServices?.clones;
  const piiProxy = localServices?.pii ?? options.pii;
  const imConnectorManager = localServices?.imConnectorManager ?? options.imConnectorManager;
  const emailRateLimiter = new EmailOutboundRateLimiter(options.emailRateLimit);
  const machineService = localServices?.machine;
  const selfMachineId = localServices?.machineId ?? machineService?.machineId;
  const selfUploads = localServices?.selfUploads;
  const fetchUpstream = createUpstreamFetch(upstream, upstreamClient, upstreamAgent);
  const ackBeacons = localServices?.ackBeacons ?? options.ackBeacons;
  const remoteTunnel = createRemoteTunnelClient({
    fetchUpstream, broker, selfMachineId,
    selfHostFingerprint: localServices?.hostFingerprint,
    e2eeKey: localServices?.e2eeKey,
    peerKeyPinStore: localServices?.peerKeyPinStore,
    ownerIngress: localServices?.ownerIngress,
    ...(options.upstreamTimeoutMs !== undefined ? { timeoutMs: options.upstreamTimeoutMs } : {}),
    ...(options.onOpTelemetry ? { onOpTelemetry: options.onOpTelemetry } : {}),
  });
  const pullSendAlignmentGuard = new PullSendAlignmentGuard(options.pullSendAlignment);
  const computerController = options.computerController
    ?? createLazyComputerDriverController(options.computerDriverFactory);
  const piiAlertCooldowns = new Map<string, number>();
  const pendingPullObservations = new Map<ReturnType<typeof setImmediate>, () => void>();

  const reportInboxPullObservationError = (failure: InboxPullObservationFailure): void => {
    try {
      options.onInboxPullObservationError?.(failure);
    } catch {}
  };

  const emitProxyRequestObservation = (
    agentId: string, method: string, pathname: string, matched: MatchedProxyRoute | null,
  ): void => {
    if (!options.onProxyRequest) return;
    try {
      options.onProxyRequest(agentId, method, pathname, matched?.propertyMetadata, matched?.auditOperation ?? null);
    } catch {}
  };

  const observeOutboundSendResponse = (
    res: http.ServerResponse, reg: { agentId: string; clone?: unknown }, matched: MatchedProxyRoute,
  ): void => {
    const cloneHandle = typeof (reg.clone as { cloneHandle?: unknown } | undefined)?.cloneHandle === "string"
      ? (reg.clone as { cloneHandle: string }).cloneHandle
      : null;
    const isCloneCloudSend = Boolean(cloneHandle && matched.spec.id === "channels.messages.send");
    if (!isCloneCloudSend && (!options.onOutboundMessageSent || reg.clone || !matched.spec.outboundSync)) return;
    res.once("finish", () => {
      if (!res.destroyed && res.statusCode >= 200 && res.statusCode < 300) {
        try {
          if (isCloneCloudSend) clonesService?.touchCloneLastSpokeAt?.(reg.agentId, cloneHandle!);
          else options.onOutboundMessageSent?.(reg.agentId);
        } catch {}
      }
    });
  };

  const createPiiErrorReporter = (reg: InternalRegistration) =>
    createBotPiiErrorReporter({
      broker, reg, resolveOwnerHandle: options.resolveOwnerHandle,
      cooldowns: piiAlertCooldowns, cooldownMs: options.piiErrorAlertCooldownMs, log: options.log,
    });

  const capabilityHost = new LocalCapabilityHost({
    broker, capabilityResolver: options.capabilityResolver, botWriteFence: localServices?.botWriteFence,
    selfMachineId, hasLocalMachineService: Boolean(machineService),
    createPiiErrorReporter, onOpTelemetry: options.onOpTelemetry,
    log: options.log, emitProxyRequestObservation, observeOutboundSendResponse,
  }).register(
    createMemoryRoute({
      commit: localServices?.memory?.commit ?? options.onMemoryCommit,
      onResetError: localServices?.memory?.onResetError ?? options.onMemoryCommitResetError,
    }),
    createPiiRoute(piiProxy),
    {
      id: "local.computer",
      body: { kind: "stream" },
      writeFence: true,
      handler: async (ctx) => {
        await handleLocalComputerRoute(ctx.req, ctx.res, ctx.reg, computerController, {
          requestUrl: ctx.requestUrl, selfMachineId, remoteTunnel, piiProxy,
          serverBaseUrl: ctx.broker.upstreamBaseUrl, onOpTelemetry: ctx.onOpTelemetry,
          log: ctx.log, assertWriteAlive: ctx.assertWriteAlive, onPiiError: ctx.reportPiiError,
          protectedDirs: localServices?.protectedTransferDirs,
        });
        return { handled: true };
      },
    },
    ...createCloneRoutes({ clonesService, pullSendAlignmentGuard }),
    ...createMailRoutes({
      imConnectorManager, piiProxy, selfUploads,
      rateLimiter: emailRateLimiter, sendOwnerApprovalCard: options.sendOwnerApprovalCard,
    }),
    ...createTriggerRoutes(localServices?.localTriggers),
    ...createMachineRoutes(machineService, selfMachineId),
    createExternalSendRoute({
      fetchUpstream, upstreamTimeoutMs: options.upstreamTimeoutMs, selfUploads, piiProxy,
      localExternalSend: localServices?.im?.sendExternalReply ?? options.onLocalExternalSend,
      imConnectorManager, rateLimiter: emailRateLimiter, sendOwnerApprovalCard: options.sendOwnerApprovalCard,
    }),
  );

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const rawUrl = req.url ?? "/";
      const parsedPath = parseAndValidateRequestPath(rawUrl);
      if (!parsedPath.ok) {
        return replyAndDrain(req, res, 400, { error: "malformed request path", code: "invalid_request" });
      }
      const { requestUrl, pathname } = parsedPath;
      const matched = matchProxyRoute(method, pathname, rawUrl);
      if (!matched) return replyAndDrain(req, res, 404, { error: "unknown API route", code: "not_found" });

      // ── 1. Local-only `/__alook/local/*` boundary (handled via LocalCapabilityHost) ──
      if (matched.spec.locality.kind === "local_only" || matched.spec.id === "local.deniedFallback") {
        await capabilityHost.handleLocalOnly({ req, res, method, pathname, requestUrl, matched });
        return;
      }

      // ── 2. Unified AuthZ, clone audience, capability, & write-fence gate ─
      const auth = capabilityHost.authorizeRequest(
        { req, res, method, pathname, matched },
        isMainOnlyRoute(matched.spec, method),
      );
      if (!auth) return;
      const { reg, writeFenceToken, assertWriteAlive } = auth;
      const isMutatingMethod = method !== "GET" && method !== "HEAD";
      const assertCloudWriteAlive = (): boolean => !isMutatingMethod || assertWriteAlive();
      if (reg.clone && matched.spec.id === "users.inbox.pull" && !reg.clone.ownerDmChannelId) {
        setProxyOpTarget(res, "local");
        if (!assertCloudWriteAlive()) {
          req.resume();
          return;
        }
        await dispatchLocalInboxPull({
          req, res, reg, clonesService, pullSendAlignmentGuard, assertWriteAlive: assertCloudWriteAlive,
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
        return replyAndDrain(req, res, matched.spec.locality.status, {
          error: matched.spec.locality.error, code: matched.spec.locality.code,
        });
      }

      // ── 3b. Fail-closed `/.local/*` query ref barrier (never forward to cloud) ─
      if (hasLocalRefInQuery(requestUrl)) {
        return replyAndDrain(req, res, 404, {
          error: "local refs cannot be forwarded to Alook cloud", code: "not_found",
        });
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
      const reportPiiError = createPiiErrorReporter(reg);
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

      // ── 5. Declarative `local_first` dispatch (self-machine / `ext_wx_*` / email) ─
      if (matched.spec.locality.kind === "local_first") {
        const handledLocally = await capabilityHost.tryHandleLocalFirst({
          req,
          res,
          method,
          pathname,
          requestUrl,
          matched,
          reg,
          writeFenceToken,
          extFiltered,
        });
        if (handledLocally) return;
      }

      // ── 5b. Cloud attachment/Page-reference PII/DLP egress gates ───────
      const writeRefGateFailure = (
        result:
          | { kind: "pii"; error: unknown }
          | { kind: "fetch"; status: number; error: string; code?: string; hint?: string },
        suffix: keyof typeof REF_GATE_META,
      ): void => {
        const route = `${matched.spec.id}.${suffix}`;
        if (result.kind === "pii") {
          handlePiiFailure(res, result.error, {
            botId: reg.agentId, route, log: options.log, onPiiError: reportPiiError,
          });
          return;
        }
        const meta = REF_GATE_META[suffix];
        options.log?.warn(meta.logEvent, {
          botId: reg.agentId, route, status: result.status, ...(result.code ? { code: result.code } : {}),
        });
        const passthrough = (suffix === "page" && (result.status === 404 || result.status === 429))
          || (suffix === "forward" && [400, 403, 404, 429].includes(result.status));
        if (passthrough || result.status >= 500) {
          writeJson(res, result.status, {
            error: result.error,
            ...(result.status >= 500 ? { code: result.code ?? meta.code } : result.code ? { code: result.code } : {}),
            ...(result.hint ? { hint: result.hint } : {}),
          });
        } else {
          const fallbackHint = `Unable to fetch referenced ${meta.label} `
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
      const runRefGate = async (
        suffix: keyof typeof REF_GATE_META,
        fn: (signal: AbortSignal) => Promise<
          { ok: true }
          | { ok: false; kind: "pii"; error: unknown }
          | { ok: false; kind: "fetch"; status: number; error: string; code?: string; hint?: string }
        >,
      ): Promise<boolean> => {
        const abort = createRequestAbortSignal(res);
        const check = await fn(abort.signal).finally(abort.dispose);
        if (!check.ok) {
          writeRefGateFailure(check, suffix);
          return false;
        }
        return !res.destroyed;
      };
      const cloudRefAttachmentIds = matched.spec.id === "messages.externalSend"
        ? (extFiltered?.attachments ?? [])
        : sentAttachmentIds;
      if (piiProxy && cloudRefAttachmentIds.length > 0) {
        const ok = await runRefGate("attachments", () => resolveAndScanReferencedAttachments({
          ...refGateBase, attachmentIds: cloudRefAttachmentIds, needBytes: false,
          ...(matched.spec.id === "messages.externalSend" ? { purpose: "external_send" as const } : {}),
        }));
        if (!ok) return;
      }
      if (piiProxy && isCommunitySend && sentPageId) {
        const ok = await runRefGate("page", (signal) =>
          resolveAndScanReferencedPage({ ...refGateBase, pageId: sentPageId, signal }),
        );
        if (!ok) return;
      }
      if (piiProxy && isMessageForward && forwardMessageRefs.length > 0) {
        const ok = await runRefGate("forward", (signal) =>
          resolveAndScanForwardedMessages({ ...refGateBase, messageRefs: forwardMessageRefs, signal }),
        );
        if (!ok) return;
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
      const shouldObserveInboxPull = Boolean(isInboxPull && options.onInboxPullResponse && !reg.clone);
      const shouldTrackInboxPullStart = Boolean(
        isInboxPull && (options.onInboxPullResponse || options.onInboxPullSettled) && !reg.clone,
      );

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
      const replyTarget: ChannelReplyTarget | undefined = !reg.clone && options.onChannelResponded
        ? isOutboundCommunitySend && sendTarget?.channel
          ? { channel: sendTarget.channel, kind: "send" }
          : matched.spec.id === "messages.properties" && method === "PUT"
            ? extractEmojiReplyTarget(filteredBody)
            : undefined
        : undefined;
      let sendBlocked = false;
      if (replyTarget) {
        res.once("finish", () => {
          if (!sendBlocked && !res.destroyed && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              options.onChannelResponded?.(reg.agentId, replyTarget);
            } catch {}
          }
        });
      }

      const botSelfHandle = options.resolveBotHandle?.(reg.agentId);
      const isBotForward = matched.spec.id === "messages.forward";
      if ((isCommunitySend || isBotForward) && filteredBody && botSelfHandle && localServices?.ownerIngress) {
        filteredBody = localServices.ownerIngress.signOutboundBotMessage({
          body: filteredBody,
          botSelfHandle,
          isForward: isBotForward,
        });
      }

      // ── 7–8. Response transforms & upstream forwarding ───────────────────
      forwardProxyRequest({
        req, res, method, rawUrl, requestUrl, matched, reg, broker, upstream, upstreamClient, upstreamAgent,
        explicitTimeoutMs: options.upstreamTimeoutMs, isCommunitySend: isOutboundCommunitySend,
        isInboxPull, isInboxAck, shouldObserveInboxPull, shouldTrackInboxPullStart, inboxPullObservationToken,
        filteredBody, filteredContentType, requestHasAckCursors, requestAckPulled, sentAckChannelIdByRef,
        selfMachineId, selfUploads, piiPolicyRevision, ackBeacons,
        applyFollowMutation: localServices?.follow?.applyMutation ?? options.onChannelFollowMutation,
        wakeIngress: localServices?.wakeIngress, recordLocalWakeError: localServices?.recordLocalWakeError,
        pullSendAlignmentGuard,
        onPull: reg.clone ? undefined : options.onInboxPullResponse,
        onPullSettled: reg.clone ? undefined : options.onInboxPullSettled,
        pendingPullObservations, reportInboxPullObservationError,
        ownerIngress: localServices?.ownerIngress, botSelfHandle,
        fallbackOwnerHandle: options.resolveOwnerHandle?.(reg.agentId),
        ...(replyTarget?.kind === "send" ? { onSendBlocked: () => { sendBlocked = true; } } : {}),
        ...(clonesService
          ? {
              onChannelRenamed: (
                agentId: string,
                channelId: string,
                name: string,
                expectedOwnerDmRef?: string,
              ) => {
                clonesService.syncOwnerDmThreadTitle?.(agentId, channelId, name, expectedOwnerDmRef);
              },
            }
          : {}),
        ...(isInboxPull && clonesService && (!reg.clone || reg.clone.ownerDmChannelId)
          ? {
              appendLocalInboxPull: (cloudCount: number) => {
                try {
                  const sender = reg.clone
                    ? { isMain: false, cloneHandle: reg.clone.cloneHandle }
                    : { isMain: true };
                  const remaining = pullMax !== undefined ? Math.max(0, pullMax - cloudCount) : undefined;
                  if (remaining === 0) {
                    return clonesService.hasUnreadForMember?.(reg.agentId, sender)
                      ? { messages: [], hasMore: true, ackApplied: [] }
                      : null;
                  }
                  const p = clonesService.pullInbox(reg.agentId, sender, { max: remaining });
                  return p.messages.length > 0
                    ? { messages: p.messages, hasMore: p.hasMore, ackApplied: p.ackApplied }
                    : null;
                } catch {
                  return null;
                }
              },
            }
          : {}),
      });
    })().catch((err) => {
      replyAndDrain(req, res, 500, {
        error: err instanceof Error ? err.message : "internal proxy error",
        code: "internal_error",
      });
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
      if (!options.computerController) await computerController.dispose().catch(() => undefined);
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
