import * as http from "http";
import * as https from "https";
import { URL } from "url";
import {
  CredentialBroker,
  type Capability,
  type CredentialBrokerConfig,
  type ProxyHeaderNames,
  type VoucherCheck,
  type VoucherRegistration,
} from "./credential-broker.js";
import { prepareRequestBodyAndAckState } from "./proxy-ack-rewrite.js";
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
import {
  DEFAULT_CAPABILITY_RESOLVER,
  type CapabilityResolver,
  type CredentialProxyOptions,
  type ProxySendTarget,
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
  type CredentialBrokerConfig,
  type CredentialProxyOptions,
  type InboxPullContentEncoding,
  type InboxPullObservationFailure,
  type InboxPullObservationFailureReason,
  type LocalExternalSendAttachment,
  type ProxyHeaderNames,
  type ProxySendTarget,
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
  const piiProxy = localServices?.pii ?? options.pii;
  const applyFollowMutation = localServices?.follow?.applyMutation ?? options.onChannelFollowMutation;
  const onFollowMessageSent = localServices?.follow?.onMessageSent;
  const localExternalSend = localServices?.im?.sendExternalReply ?? options.onLocalExternalSend;
  const machineService = localServices?.machine;
  const selfMachineId = localServices?.machineId ?? machineService?.machineId;
  const selfUploads = localServices?.selfUploads;
  const ackBeacons = localServices?.ackBeacons ?? options.ackBeacons;
  const wakeIngress = localServices?.wakeIngress;
  const recordLocalWakeError = localServices?.recordLocalWakeError;

  const onPull = options.onInboxPullResponse;
  const onPullSettled = options.onInboxPullSettled;
  const onProxyRequest = options.onProxyRequest;
  const pullSendAlignmentGuard = new PullSendAlignmentGuard(options.pullSendAlignment);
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
    sendTarget?: ProxySendTarget,
  ): void => {
    if (!onProxyRequest) return;
    try {
      const metadata = matched?.propertyMetadata;
      const operation = matched?.auditOperation ?? null;
      if (sendTarget) {
        onProxyRequest(agentId, method, pathname, metadata, operation, sendTarget);
      } else {
        onProxyRequest(agentId, method, pathname, metadata, operation);
      }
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
      const { requestUrl, pathname, normalizedDecodedPath } = parsedPath;
      const matched = matchProxyRoute(method, pathname, rawUrl);
      if (!matched && /^\/(?:api|__alook)(?:\/|$)/i.test(normalizedDecodedPath)) {
        writeJson(res, 404, { error: "unknown API route", code: "not_found" });
        req.resume();
        return;
      }

      // ── 1. Local-only `/__alook/local/*` boundary (handled before generic auth) ──
      if (matched && (matched.spec.locality.kind === "local_only" || matched.spec.id === "local.deniedFallback")) {
        await handleLocalOnlyRoute({
          req,
          res,
          matched,
          broker,
          memoryCommit,
          memoryCommitResetError,
          piiProxy,
        });
        return;
      }

      // ── 2. Voucher & capability validation ───────────────────────────────
      const requiredCap = resolveCap ? resolveCap(method, pathname) : matched?.capability;
      const verdict = broker.check(req.headers["authorization"], requiredCap);
      if (!verdict.ok) {
        writeJson(res, verdict.status, { error: verdict.error, code: verdict.code });
        req.resume();
        return;
      }
      const reg = verdict.reg;

      // ── 3. Declarative denied routes (`403` / `404` / `410`) ─────────────
      if (matched && matched.spec.locality.kind === "denied") {
        writeJson(res, matched.spec.locality.status, {
          error: matched.spec.locality.error,
          code: matched.spec.locality.code,
        });
        req.resume();
        return;
      }

      // ── 4. Request transforms (PII send / external-send / ack beacons) ───
      const prepared = await prepareRequestBodyAndAckState({
        req,
        res,
        reg,
        matched,
        piiProxy,
        ackBeacons,
      });
      if (prepared.handled) return;
      const {
        filteredBody,
        filteredSendChannel,
        piiTriggeredFilters,
        extFiltered,
        requestHasAckCursors,
        requestAckPulled,
        sentAckChannelIdByRef,
      } = prepared;
      const isCommunitySend = matched?.spec.id === "channels.messages.send";

      // ── 5. Declarative `local_first` dispatch (self-machine / `ext_wx_*`) ─
      if (matched && matched.spec.locality.kind === "local_first") {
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
          localExternalSend,
          extFiltered,
          piiTriggeredFilters,
          emitProxyRequestObservation,
        });
        if (handledLocally) return;
      }

      // ── 6. Cloud forwarding setup (send target, observers, pre-forward) ──
      let sendTarget: ProxySendTarget | undefined;
      if (matched?.spec.requestTransform === "piiSend") {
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

      const observer = matched?.spec.responseObserver;
      const isInboxPull = observer === "inboxPull";
      const isInboxAck = observer === "inboxAck";
      const shouldObserveInboxPull = Boolean(isInboxPull && onPull);
      const shouldTrackInboxPullStart = Boolean(isInboxPull && (onPull || onPullSettled));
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
      emitProxyRequestObservation(reg.agentId, method, pathname, matched, sendTarget);

      if (matched?.spec.id === "channels.messages.send") {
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
        sendTarget,
        filteredBody,
        piiTriggeredFilters,
        requestHasAckCursors,
        requestAckPulled,
        sentAckChannelIdByRef,
        selfMachineId,
        selfUploads,
        ackBeacons,
        applyFollowMutation,
        onFollowMessageSent,
        wakeIngress,
        recordLocalWakeError,
        pullSendAlignmentGuard,
        onPull,
        onPullSettled,
        pendingPullObservations,
        reportInboxPullObservationError,
      });
    })();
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
  const fetchUpstream = createUpstreamFetch(upstream, upstreamClient, upstreamAgent);

  return {
    url,
    port,
    fetchUpstream,
    close: () =>
      new Promise<void>((resolve) => {
        for (const [handle, runObservation] of [...pendingPullObservations]) {
          clearImmediate(handle);
          pendingPullObservations.delete(handle);
          runObservation();
        }
        selfUploads?.clear();
        upstreamAgent.destroy();
        server.close(() => resolve());
      }),
  };
}
