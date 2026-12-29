import { isEmailReplyRef } from "@alook/shared";
import type * as http from "http";
import type * as https from "https";
import type { URL } from "url";
import type { BotWriteFence, BotWriteFenceToken } from "../daemon/daemon-bot-sync.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import type { ImConnectorManager } from "../im/im-connector-manager.js";
import { sanitizeEmailTransportError } from "../im/email/email-protocol.js";
import { handleLocalMemoryCommit, type LocalCommitResult } from "../memory/proxy.js";
import {
  createBotPiiErrorReporter,
  handleLocalPii,
  handlePiiFailure,
  type filterPiiExternalSendRequest,
  type PiiLogSink,
  type PiiProxy,
} from "../pii/proxy.js";
import type { ExternalSendResponse } from "../server/contract.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import {
  resolveAndScanReferencedAttachments,
  type LocalExternalSendAttachment,
} from "./proxy-attachment-transport.js";
import { readBoundedJsonBody, writeJson } from "./proxy-body-helpers.js";
import {
  handleClonesChatRoute,
  handleClonesManageRoute,
  writeCloneDenied,
} from "./proxy-local-clones.js";
import type { RemoteTunnelClient } from "./proxy-remote-tunnel.js";
import {
  handleLocalComputerRoute,
  type ComputerProxyController,
} from "./proxy-local-computer.js";
import {
  handleLocalMailExternalSend,
  handleLocalMailRoute,
  writeOutboundFailure,
  type EmailOutboundRateLimiter,
  type SendOwnerApprovalCardFn,
} from "./proxy-local-mail.js";
import { handleLocalTriggersRoute } from "./proxy-local-triggers.js";
import {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  isMainOnlyRoute,
  type LocalityPredicateContext,
  type MatchedProxyRoute,
} from "./route-policy.js";

const LOCAL_MACHINE_DISCOVERY_BODY_MAX_BYTES = 4 * 1024;

function createLocalWriteAliveCheck(
  res: http.ServerResponse,
  broker: Pick<CredentialBroker, "check"> | undefined,
  authHeader: string | undefined,
  botWriteFence: BotWriteFence | undefined,
  fence: BotWriteFenceToken | undefined,
): () => boolean {
  return () => {
    if (res.destroyed || res.writableEnded) return false;
    if (broker && !broker.check(authHeader).ok) return false;
    if (fence && botWriteFence && botWriteFence.check(fence, { requireNotStopped: true }) !== "ok") {
      return false;
    }
    return true;
  };
}

export function assertLocalWriteAlive(
  res: http.ServerResponse,
  broker: Pick<CredentialBroker, "check"> | undefined,
  authHeader: string | undefined,
  botWriteFence: BotWriteFence | undefined,
  fence: BotWriteFenceToken | undefined,
): boolean {
  if (res.destroyed || res.writableEnded) return false;
  if (broker) {
    const recheck = broker.check(authHeader);
    if (!recheck.ok) {
      writeJson(res, recheck.status, { error: recheck.error, code: recheck.code });
      return false;
    }
  }
  if (fence && botWriteFence && botWriteFence.check(fence, { requireNotStopped: true }) !== "ok") {
    writeJson(res, 403, { error: "Bot is no longer active on this machine", code: "bot_inactive" });
    return false;
  }
  return true;
}

export interface LocalOnlyRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  requestUrl: URL;
  matched: MatchedProxyRoute;
  broker: CredentialBroker;
  memoryCommit:
    | ((identity: { agentId: string; launchId: string }, input: { log: string; reset: boolean }) => LocalCommitResult)
    | undefined;
  memoryCommitResetError: ((agentId: string, error: unknown) => void) | undefined;
  piiProxy: PiiProxy | undefined;
  clonesService: DaemonLocalServices["clones"] | undefined;
  localTriggers?: DaemonLocalServices["localTriggers"];
  selfUploads?: DaemonLocalServices["selfUploads"];
  pullSendAlignmentGuard: PullSendAlignmentGuard;
  selfMachineId?: string;
  remoteTunnel?: RemoteTunnelClient;
  computerController: ComputerProxyController;
  imConnectorManager?: ImConnectorManager;
  emailRateLimiter: EmailOutboundRateLimiter;
  resolveOwnerHandle?: (agentId: string) => string | undefined;
  piiAlertCooldowns?: Map<string, number>;
  piiErrorAlertCooldownMs?: number;
  sendOwnerApprovalCard?: SendOwnerApprovalCardFn;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  log?: PiiLogSink;
  botWriteFence?: BotWriteFence;
  emitProxyRequestObservation?: (
    agentId: string,
    method: string,
    pathname: string,
    matched: MatchedProxyRoute | null,
  ) => void;
  observeOutboundSendResponse?: (
    res: http.ServerResponse,
    reg: { agentId: string; clone?: unknown },
    matched: MatchedProxyRoute,
  ) => void;
}

export async function handleLocalOnlyRoute(ctx: LocalOnlyRouteContext): Promise<void> {
  const {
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
    resolveOwnerHandle,
    piiAlertCooldowns,
    piiErrorAlertCooldownMs,
    sendOwnerApprovalCard,
    onOpTelemetry,
    log,
    botWriteFence,
    emitProxyRequestObservation,
    observeOutboundSendResponse,
  } = ctx;
  if (matched.queryMismatchStatus) {
    writeJson(
      res,
      matched.queryMismatchStatus,
      matched.queryMismatchStatus === 404
        ? { error: "unknown local route", code: "not_found" }
        : { error: "method not allowed", code: "method_not_allowed" },
    );
    req.resume();
    return;
  }
  if (matched.methodMismatchStatus) {
    writeJson(res, matched.methodMismatchStatus, { error: "method not allowed", code: "method_not_allowed" });
    req.resume();
    return;
  }
  if (matched.spec.locality.kind === "denied") {
    writeJson(res, matched.spec.locality.status, {
      error: matched.spec.locality.error,
      code: matched.spec.locality.code,
    });
    req.resume();
    return;
  }
  if (matched.spec.locality.kind !== "local_only") {
    writeJson(res, 404, { error: "unknown local route", code: "not_found" });
    req.resume();
    return;
  }
  const localVerdict = broker.check(req.headers["authorization"]);
  if (!localVerdict.ok) {
    writeJson(res, localVerdict.status, { error: localVerdict.error, code: localVerdict.code });
    req.resume();
    return;
  }
  if (localVerdict.reg.clone && isMainOnlyRoute(matched.spec, method)) {
    writeCloneDenied(res, "main_only_denied", "this action is restricted to the main bot");
    req.resume();
    return;
  }
  if (matched.capability && !localVerdict.reg.capabilities.has(matched.capability)) {
    writeJson(res, 403, {
      error: `capability '${matched.capability}' not granted to this voucher`,
      code: "capability_denied",
    });
    req.resume();
    return;
  }
  const authHeader = req.headers["authorization"];
  const writeFenceToken = botWriteFence?.capture(localVerdict.reg.agentId);
  const assertWriteAlive = () =>
    assertLocalWriteAlive(res, broker, authHeader, botWriteFence, writeFenceToken);
  if (method !== "GET" && method !== "HEAD" && !assertWriteAlive()) {
    req.resume();
    return;
  }
  if (!localVerdict.reg.clone && matched.auditOperation) {
    emitProxyRequestObservation?.(localVerdict.reg.agentId, method, requestUrl.pathname, matched);
  }
  observeOutboundSendResponse?.(res, localVerdict.reg, matched);
  switch (matched.spec.locality.handler) {
    case "memoryCommit":
      await handleLocalMemoryCommit(
        req, res, localVerdict.reg, memoryCommit, memoryCommitResetError, assertWriteAlive,
      );
      return;
    case "piiLocal":
      await handleLocalPii(req, res, localVerdict.reg.agentId, piiProxy, log, assertWriteAlive);
      return;
    case "clonesManage":
      await handleClonesManageRoute({
        req,
        res,
        method,
        requestUrl,
        matched,
        reg: localVerdict.reg,
        clonesService,
        assertWriteAlive,
      });
      return;
    case "clonesChat":
      await handleClonesChatRoute({
        req,
        res,
        method,
        requestUrl,
        matched,
        reg: localVerdict.reg,
        clonesService,
        pullSendAlignmentGuard,
        assertWriteAlive,
      });
      return;
    case "computerLocal":
      await handleLocalComputerRoute(req, res, localVerdict.reg, computerController, {
        requestUrl,
        selfMachineId,
        remoteTunnel,
        piiProxy,
        serverBaseUrl: broker.upstreamBaseUrl,
        onOpTelemetry,
        log,
        assertWriteAlive,
        onPiiError: createBotPiiErrorReporter({
          broker,
          reg: localVerdict.reg,
          resolveOwnerHandle,
          cooldowns: piiAlertCooldowns,
          cooldownMs: piiErrorAlertCooldownMs,
          log,
        }),
      });
      return;
    case "mailLocal":
      await handleLocalMailRoute({
        req,
        res,
        method,
        requestUrl,
        matched,
        reg: localVerdict.reg,
        broker,
        imConnectorManager,
        piiProxy,
        selfUploads,
        rateLimiter: emailRateLimiter,
        resolveOwnerHandle,
        piiAlertCooldowns,
        piiErrorAlertCooldownMs,
        sendOwnerApprovalCard,
        log,
        assertWriteAlive,
        isWriteAlive: createLocalWriteAliveCheck(res, broker, authHeader, botWriteFence, writeFenceToken),
      });
      return;
    case "triggersLocal":
      await handleLocalTriggersRoute({
        req,
        res,
        requestUrl,
        matched,
        reg: localVerdict.reg,
        localTriggers,
        assertWriteAlive,
      });
      return;
    default:
      writeJson(res, 404, { error: "unknown local route", code: "not_found" });
      req.resume();
      return;
  }
}

type LocalExternalSendHandler = (
  input: {
    agentId: string;
    externalRef: string;
    text: string;
    attachments?: LocalExternalSendAttachment[];
  },
  opts?: { isWriteAlive?: () => boolean },
) => Promise<
  | { ok: true; response: ExternalSendResponse }
  | { ok: false; status: number; error: string }
>;

export interface LocalFirstRouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  pathname: string;
  requestUrl: URL;
  matched: MatchedProxyRoute;
  reg: InternalRegistration;
  broker: CredentialBroker;
  upstream: URL;
  upstreamClient: typeof http | typeof https;
  upstreamAgent: http.Agent;
  upstreamTimeoutMs: number | undefined;
  selfMachineId: string | undefined;
  machineService: DaemonLocalServices["machine"] | undefined;
  selfUploads: DaemonLocalServices["selfUploads"] | undefined;
  piiProxy?: PiiProxy;
  localExternalSend: LocalExternalSendHandler | undefined;
  imConnectorManager?: ImConnectorManager;
  emailRateLimiter: EmailOutboundRateLimiter;
  resolveOwnerHandle?: (agentId: string) => string | undefined;
  piiAlertCooldowns?: Map<string, number>;
  piiErrorAlertCooldownMs?: number;
  sendOwnerApprovalCard?: SendOwnerApprovalCardFn;
  log?: PiiLogSink;
  botWriteFence?: BotWriteFence;
  writeFenceToken?: BotWriteFenceToken;
  extFiltered: Awaited<ReturnType<typeof filterPiiExternalSendRequest>> | undefined;
  emitProxyRequestObservation: (
    agentId: string,
    method: string,
    pathname: string,
    matched: MatchedProxyRoute | null,
  ) => void;
}

export async function tryHandleLocalFirstRoute(ctx: LocalFirstRouteContext): Promise<boolean> {
  const {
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
    upstreamTimeoutMs,
    selfMachineId,
    machineService,
    selfUploads,
    piiProxy,
    localExternalSend,
    imConnectorManager,
    emailRateLimiter,
    resolveOwnerHandle,
    piiAlertCooldowns,
    piiErrorAlertCooldownMs,
    sendOwnerApprovalCard,
    log,
    botWriteFence,
    writeFenceToken,
    extFiltered,
    emitProxyRequestObservation,
  } = ctx;

  if (matched.spec.locality.kind !== "local_first") return false;

  const predicateCtx: LocalityPredicateContext = {
    method,
    pathname,
    url: requestUrl,
    params: matched.params,
    ...(selfMachineId ? { machineId: selfMachineId } : {}),
    ...(extFiltered ? { externalRef: extFiltered.externalRef } : {}),
    hasLocalMachineService: Boolean(machineService),
  };
  if (!matched.spec.locality.shouldHandleLocally(predicateCtx)) return false;

  switch (matched.spec.locality.handler) {
    case "localExternalSend": {
      if (!extFiltered) {
        writeJson(res, 400, { error: "invalid external send request" });
        return true;
      }
      const authHeader = req.headers["authorization"];
      const assertWriteAlive = () =>
        assertLocalWriteAlive(res, broker, authHeader, botWriteFence, writeFenceToken);
      const isWriteAlive = createLocalWriteAliveCheck(res, broker, authHeader, botWriteFence, writeFenceToken);
      if (!assertWriteAlive()) return true;
      if (!reg.clone) emitProxyRequestObservation(reg.agentId, method, pathname, matched);
      if (isEmailReplyRef(extFiltered.externalRef)) {
        try {
          const mailResult = await handleLocalMailExternalSend(
            {
              reg,
              broker,
              imConnectorManager,
              piiProxy,
              selfUploads,
              rateLimiter: emailRateLimiter,
              resolveOwnerHandle,
              piiAlertCooldowns,
              piiErrorAlertCooldownMs,
              sendOwnerApprovalCard,
              log,
              assertWriteAlive,
              isWriteAlive,
            },
            {
              externalRef: extFiltered.externalRef,
              text: extFiltered.text,
              ...(extFiltered.attachments.length > 0 ? { attachmentIds: extFiltered.attachments } : {}),
            },
          );
          if (!assertWriteAlive()) return true;
          if (!mailResult.ok) {
            writeOutboundFailure(res, mailResult);
            return true;
          }
          writeJson(res, 200, mailResult.response);
        } catch (err) {
          if (!assertWriteAlive()) return true;
          writeJson(res, 502, {
            error: sanitizeEmailTransportError(err, "Local email send failed"),
          });
        }
        return true;
      }
      if (!localExternalSend) {
        writeJson(res, 503, { error: "WeChat IM connector unavailable", code: "im_unavailable" });
        return true;
      }
      try {
        const resolved = await resolveAndScanReferencedAttachments({
          attachmentIds: extFiltered.attachments,
          needBytes: true,
          upstream,
          upstreamClient,
          upstreamAgent,
          broker,
          reg,
          timeoutMs: upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
          purpose: "external_send",
          selfUploads,
          piiProxy,
        });
        if (!resolved.ok) {
          if (resolved.kind === "pii") {
            handlePiiFailure(res, resolved.error, {
              botId: reg.agentId,
              route: "messages.externalSend.attachments",
              log,
              onPiiError: createBotPiiErrorReporter({
                broker,
                reg,
                resolveOwnerHandle,
                cooldowns: piiAlertCooldowns,
                cooldownMs: piiErrorAlertCooldownMs,
                log,
              }),
            });
          } else {
            log?.warn("pii_referenced_attachment_fetch_failed", {
              botId: reg.agentId,
              route: "messages.externalSend.attachments",
              status: resolved.status,
              ...(resolved.code ? { code: resolved.code } : {}),
            });
            writeJson(res, resolved.status, {
              error: resolved.error,
              ...(resolved.code ? { code: resolved.code } : {}),
              ...(resolved.hint ? { hint: resolved.hint } : {}),
            });
          }
          return true;
        }
        if (!assertWriteAlive()) return true;
        const resolvedAttachments = resolved.attachments;
        const localResult = await localExternalSend(
          {
            agentId: reg.agentId,
            externalRef: extFiltered.externalRef,
            text: extFiltered.text,
            ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
          },
          { isWriteAlive },
        );
        if (!assertWriteAlive()) return true;
        if (!localResult.ok) {
          writeJson(res, localResult.status, { error: localResult.error });
          return true;
        }
        writeJson(res, 200, localResult.response);
      } catch (err) {
        if (!assertWriteAlive()) return true;
        writeJson(res, 502, {
          error: err instanceof Error ? err.message : "Local external send failed",
        });
      }
      return true;
    }
    case "machineInfo":
    case "machineModels":
    case "machineDiscoverModels": {
      const targetMachineId = matched.params.id === "self" ? selfMachineId : matched.params.id;
      if (!machineService || !targetMachineId) {
        req.resume();
        writeJson(res, 400, {
          error: "self machine ID is unavailable on this daemon; pass --id <machineId>",
          code: "MACHINE_REQUIRED",
        });
        return true;
      }
      if (matched.spec.locality.handler === "machineInfo") {
        if (!reg.clone) emitProxyRequestObservation(reg.agentId, method, pathname, matched);
        const reply = machineService.handleMachineInfo(targetMachineId);
        writeJson(res, reply.status, reply.body);
        req.resume();
        return true;
      }
      if (matched.spec.locality.handler === "machineModels") {
        if (!reg.clone) emitProxyRequestObservation(reg.agentId, method, pathname, matched);
        const reply = machineService.handleMachineModels(targetMachineId, requestUrl);
        writeJson(res, reply.status, reply.body);
        req.resume();
        return true;
      }
      const body = await readBoundedJsonBody(req, LOCAL_MACHINE_DISCOVERY_BODY_MAX_BYTES);
      if (res.destroyed) return true;
      if (!assertLocalWriteAlive(res, broker, req.headers["authorization"], botWriteFence, writeFenceToken)) {
        return true;
      }
      if (!reg.clone) emitProxyRequestObservation(reg.agentId, method, pathname, matched);
      const reply = await machineService.handleMachineDiscoverModels(targetMachineId, requestUrl, body);
      if (!res.destroyed && !res.writableEnded) {
        writeJson(res, reply.status, reply.body);
      }
      return true;
    }
    default:
      return false;
  }
}
