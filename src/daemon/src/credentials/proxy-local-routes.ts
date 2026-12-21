import type * as http from "http";
import type * as https from "https";
import type { URL } from "url";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import { handleLocalMemoryCommit, type LocalCommitResult } from "../memory/proxy.js";
import {
  handleLocalPii,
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
  type RemoteTunnelClient,
} from "./proxy-local-clones.js";
import {
  handleLocalComputerRoute,
  type ComputerProxyController,
} from "./proxy-local-computer.js";
import { isLivePreviewError, type LivePreviewHost } from "../live-preview/live-preview-host.js";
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
  livePreview?: LivePreviewHost;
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
    livePreview,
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
  if (localVerdict.reg.workThread) {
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
        selfMachineId,
        remoteTunnel,
        piiProxy,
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
        selfMachineId,
        remoteTunnel,
        piiProxy,
        selfUploads,
      });
      return;
    case "computerLocal":
      await handleLocalComputerRoute(req, res, localVerdict.reg, computerController);
      return;
    case "livePreviewLocal": {
      if (!livePreview) {
        writeJson(res, 503, { error: "live preview service unavailable", code: "live_preview_unavailable" });
        req.resume();
        return;
      }
      const agentId = localVerdict.reg.agentId;
      try {
        if (method === "GET" || method === "DELETE") {
          writeJson(res, 200, method === "GET" ? { previews: livePreview.list(agentId) } : livePreview.close(matched.params.previewId ?? "", agentId));
          req.resume();
          return;
        }
        const raw = await readBoundedJsonBody(req, 4096);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return writeJson(res, 400, { error: "invalid live preview payload", code: "invalid_request" });
        const body = raw as { port?: unknown; host?: unknown; ttl?: unknown; title?: unknown };
        writeJson(res, 201, livePreview.open({
          port: Number(body.port),
          agentId,
          ...(typeof body.host === "string" ? { host: body.host } : {}),
          ...(typeof body.ttl === "string" ? { ttl: body.ttl } : {}),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
        }));
      } catch (err) {
        if (isLivePreviewError(err)) {
          writeJson(res, err.status, { error: err.message, code: err.code });
        } else {
          writeJson(res, 400, { error: "invalid live preview request", code: "invalid_request" });
        }
      }
      return;
    }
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
  localExternalSend: LocalExternalSendHandler | undefined;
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
    localExternalSend,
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
      if (!localExternalSend) {
        writeJson(res, 503, { error: "WeChat IM connector unavailable", code: "im_unavailable" });
        return true;
      }
      try {
        const resolvedAttachments: LocalExternalSendAttachment[] = [];
        const fetchTimeout = upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
        for (const attachmentId of extFiltered.attachments) {
          const cached = selfUploads?.get(reg.agentId, attachmentId) ?? null;
          if (cached) {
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
          );
          if (!fetched.ok) {
            writeJson(res, fetched.status, { error: fetched.error });
            return true;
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
