import { isEmailReplyRef } from "@alook/shared";
import type * as http from "http";
import type * as https from "https";
import type { URL } from "url";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import type { ImConnectorManager } from "../im/im-connector-manager.js";
import { handleLocalMemoryCommit, type LocalCommitResult } from "../memory/proxy.js";
import { scanAttachmentForPii } from "../pii/attachment-filter.js";
import {
  handleLocalPii,
  writePiiError,
  type filterPiiExternalSendRequest,
  type PiiProxy,
} from "../pii/proxy.js";
import type { ExternalSendResponse } from "../server/contract.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import type { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import {
  fetchUpstreamAttachmentViaPool,
  type LocalExternalSendAttachment,
} from "./proxy-attachment-transport.js";
import { readBoundedJsonBody, writeJson } from "./proxy-body-helpers.js";
import {
  handleClonesChatRoute,
  handleClonesManageRoute,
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
import {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  type LocalityPredicateContext,
  type MatchedProxyRoute,
} from "./route-policy.js";

const LOCAL_MACHINE_DISCOVERY_BODY_MAX_BYTES = 4 * 1024;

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
  emitProxyRequestObservation?: (
    agentId: string,
    method: string,
    pathname: string,
    matched: MatchedProxyRoute | null,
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
    emitProxyRequestObservation,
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
  if (localVerdict.reg.workThread && matched.spec.locality.handler !== "computerLocal") {
    writeJson(res, 403, {
      error: "work thread voucher cannot access local bot routes",
      code: "work_thread_scope_denied",
    });
    req.resume();
    return;
  }
  const isCloneAllowedLocal =
    matched.spec.locality.handler === "clonesChat"
    || matched.spec.locality.handler === "computerLocal"
    || (matched.spec.cloneReadAllowed === true && method === "GET");
  if (localVerdict.reg.clone && !isCloneAllowedLocal) {
    writeJson(res, 403, {
      error: "local clone cannot perform Alook cloud writes or main-bot management actions",
      code: "clone_read_only",
    });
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
  if (!localVerdict.reg.clone && !localVerdict.reg.workThread && matched.auditOperation) {
    emitProxyRequestObservation?.(localVerdict.reg.agentId, method, requestUrl.pathname, matched);
  }
  switch (matched.spec.locality.handler) {
    case "memoryCommit":
      await handleLocalMemoryCommit(req, res, localVerdict.reg, memoryCommit, memoryCommitResetError);
      return;
    case "piiLocal":
      await handleLocalPii(req, res, localVerdict.reg.agentId, piiProxy);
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
      });
      return;
    case "computerLocal":
      await handleLocalComputerRoute(req, res, localVerdict.reg, computerController, {
        requestUrl,
        selfMachineId,
        remoteTunnel,
        piiProxy,
        serverBaseUrl: broker.upstreamBaseUrl,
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
      });
      return;
    default:
      writeJson(res, 404, { error: "unknown local route", code: "not_found" });
      req.resume();
      return;
  }
}

export type LocalExternalSendHandler = (input: {
  agentId: string;
  externalRef: string;
  text: string;
  attachments?: LocalExternalSendAttachment[];
}) => Promise<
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
  extFiltered: Awaited<ReturnType<typeof filterPiiExternalSendRequest>> | undefined;
  piiTriggeredFilters: { id: string; name: string }[];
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
    extFiltered,
    piiTriggeredFilters,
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

  if (!reg.clone && !reg.workThread) emitProxyRequestObservation(reg.agentId, method, pathname, matched);
  switch (matched.spec.locality.handler) {
    case "localExternalSend": {
      if (!extFiltered) {
        writeJson(res, 400, { error: "invalid external send request" });
        return true;
      }
      if (isEmailReplyRef(extFiltered.externalRef)) {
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
          },
          {
            externalRef: extFiltered.externalRef,
            text: extFiltered.text,
            ...(extFiltered.attachments.length > 0 ? { attachmentIds: extFiltered.attachments } : {}),
          },
        );
        if (!mailResult.ok) {
          writeOutboundFailure(res, mailResult);
          return true;
        }
        writeJson(res, 200, {
          ...mailResult.response,
          ...(piiTriggeredFilters.length > 0 ? { pii: { triggeredFilters: piiTriggeredFilters } } : {}),
        });
        return true;
      }
      if (!localExternalSend) {
        writeJson(res, 503, { error: "WeChat IM connector unavailable", code: "im_unavailable" });
        return true;
      }
      try {
        const resolvedAttachments: LocalExternalSendAttachment[] = [];
        const fetchTimeout = upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
        const piiSubjectId = reg.workThread ? "work_threads" : reg.agentId;
        let currentPiiRevision: string | undefined;
        if (piiProxy?.policyRevision) {
          try {
            currentPiiRevision = piiProxy.policyRevision(piiSubjectId);
          } catch (piiError) {
            writePiiError(res, piiError);
            return true;
          }
        }
        for (const attachmentId of extFiltered.attachments) {
          const cached = selfUploads?.get(reg.agentId, attachmentId) ?? null;
          if (cached) {
            if (piiProxy && (currentPiiRevision === undefined || cached.piiPolicyRevision !== currentPiiRevision)) {
              try {
                await scanAttachmentForPii(piiProxy, piiSubjectId, cached);
              } catch (piiError) {
                writePiiError(res, piiError);
                return true;
              }
            }
            resolvedAttachments.push(cached);
            continue;
          }
          const fetched = await fetchUpstreamAttachmentViaPool(
            upstream,
            upstreamClient,
            upstreamAgent,
            broker,
            reg,
            attachmentId,
            fetchTimeout,
            { purpose: "external_send" },
          );
          if (!fetched.ok) {
            writeJson(res, fetched.status, {
              error: fetched.error,
              ...(fetched.code ? { code: fetched.code } : {}),
              ...(fetched.hint ? { hint: fetched.hint } : {}),
            });
            return true;
          }
          if (piiProxy) {
            try {
              await scanAttachmentForPii(piiProxy, piiSubjectId, fetched.attachment);
            } catch (piiError) {
              writePiiError(res, piiError);
              return true;
            }
          }
          resolvedAttachments.push(fetched.attachment);
        }
        const localResult = await localExternalSend({
          agentId: reg.agentId,
          externalRef: extFiltered.externalRef,
          text: extFiltered.text,
          ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        });
        if (!localResult.ok) {
          writeJson(res, localResult.status, { error: localResult.error });
          return true;
        }
        writeJson(res, 200, {
          ...localResult.response,
          ...(piiTriggeredFilters.length > 0 ? { pii: { triggeredFilters: piiTriggeredFilters } } : {}),
        });
      } catch (err) {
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
        const reply = machineService.handleMachineInfo(targetMachineId);
        writeJson(res, reply.status, reply.body);
        req.resume();
        return true;
      }
      if (matched.spec.locality.handler === "machineModels") {
        const reply = machineService.handleMachineModels(targetMachineId, requestUrl);
        writeJson(res, reply.status, reply.body);
        req.resume();
        return true;
      }
      const body = await readBoundedJsonBody(req, LOCAL_MACHINE_DISCOVERY_BODY_MAX_BYTES);
      if (res.destroyed) return true;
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
