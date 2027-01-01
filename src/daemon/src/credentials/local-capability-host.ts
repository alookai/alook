import type * as http from "node:http";
import type { URL } from "node:url";
import type { BotWriteFence, BotWriteFenceToken } from "../daemon/daemon-bot-sync.js";
import type { filterPiiExternalSendRequest, PiiLogSink } from "../pii/proxy.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { CredentialBroker, InternalRegistration } from "./credential-broker.js";
import {
  createRequestAbortSignal,
  handleEnvelopeError,
  readLocalJsonBody,
  readLocalRawBody,
  replyAndDrain,
  writeJson,
} from "./proxy-body-helpers.js";
import type { CapabilityResolver } from "./proxy-types.js";
import { beginProxyOpTelemetry } from "./proxy-op-telemetry.js";
import type { LocalityPredicateContext, MatchedProxyRoute } from "./route-policy.js";

export type LocalRouteResult = { status: number; body: unknown } | { handled: true };
export type ExternalSendFilteredInput = Awaited<ReturnType<typeof filterPiiExternalSendRequest>>;

export type LocalBodyPolicy =
  | { kind: "none" }
  | { kind: "stream" }
  | { kind: "raw"; maxBytes: number; rejectEncoded?: boolean }
  | { kind: "json"; maxBytes: number; allowEmpty?: boolean; rejectEncoded?: boolean };

export interface LocalRouteContext {
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly method: string;
  readonly requestUrl: URL;
  readonly params: Record<string, string>;
  readonly reg: InternalRegistration;
  readonly broker: CredentialBroker;
  readonly body: Record<string, unknown>;
  readonly rawBody?: Buffer;
  readonly signal: AbortSignal;
  readonly assertWriteAlive: () => boolean;
  readonly isWriteAlive: () => boolean;
  readonly reportPiiError: (error: unknown) => void;
  readonly onOpTelemetry?: (event: DaemonOpEvent) => void;
  readonly log?: PiiLogSink;
  readonly extFiltered?: ExternalSendFilteredInput;
}

export interface LocalRouteHandlerDef {
  readonly id: string;
  readonly body: LocalBodyPolicy | ((method: string) => LocalBodyPolicy);
  readonly writeFence?: boolean;
  readonly preCheck?: (
    ctx: Pick<LocalRouteContext, "method" | "requestUrl" | "params" | "reg">,
  ) => LocalRouteResult | void;
  readonly handler: (ctx: LocalRouteContext) => Promise<LocalRouteResult | void> | LocalRouteResult | void;
}

export interface LocalCapabilityHostOptions {
  broker: CredentialBroker;
  capabilityResolver?: CapabilityResolver;
  botWriteFence?: BotWriteFence;
  selfMachineId?: string;
  hasLocalMachineService?: boolean;
  createPiiErrorReporter?: (reg: InternalRegistration) => (error: unknown) => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  log?: PiiLogSink;
  emitProxyRequestObservation?: (
    agentId: string, method: string, pathname: string, matched: MatchedProxyRoute | null,
  ) => void;
  observeOutboundSendResponse?: (
    res: http.ServerResponse, reg: { agentId: string; clone?: unknown }, matched: MatchedProxyRoute,
  ) => void;
}

type DispatchInput = {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  pathname: string;
  requestUrl: URL;
  matched: MatchedProxyRoute;
};

type AuthResult = {
  readonly reg: InternalRegistration;
  readonly writeFenceToken?: BotWriteFenceToken;
  readonly assertWriteAlive: () => boolean;
  readonly isWriteAlive: () => boolean;
};

function checkLocalWriteAlive(
  res: http.ServerResponse,
  broker: Pick<CredentialBroker, "check"> | undefined,
  authHeader: string | undefined,
  botWriteFence: BotWriteFence | undefined,
  fence: BotWriteFenceToken | undefined,
): { status: number; error: string; code: string } | null | false {
  if (res.destroyed || res.writableEnded) return false;
  if (broker) {
    const recheck = broker.check(authHeader);
    if (!recheck.ok) return { status: recheck.status, error: recheck.error, code: recheck.code };
  }
  if (fence && botWriteFence && botWriteFence.check(fence, { requireNotStopped: true }) !== "ok") {
    return { status: 403, error: "Bot is no longer active on this machine", code: "bot_inactive" };
  }
  return null;
}

export class LocalCapabilityHost {
  private readonly handlers = new Map<string, LocalRouteHandlerDef>();
  private readonly opts: LocalCapabilityHostOptions;

  constructor(opts: LocalCapabilityHostOptions) {
    this.opts = opts;
  }

  register(...routes: LocalRouteHandlerDef[]): this {
    for (const route of routes) {
      if (this.handlers.has(route.id)) throw new Error(`Duplicate local capability route id: ${route.id}`);
      this.handlers.set(route.id, route);
    }
    return this;
  }

  private buildWriteGuards(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: { writeFenceToken?: BotWriteFenceToken },
  ): Pick<AuthResult, "assertWriteAlive" | "isWriteAlive"> {
    const authHeader = req.headers["authorization"];
    const { broker, botWriteFence } = this.opts;
    const fence = opts.writeFenceToken;
    return {
      isWriteAlive: () => checkLocalWriteAlive(res, broker, authHeader, botWriteFence, fence) === null,
      assertWriteAlive: () => {
        const failure = checkLocalWriteAlive(res, broker, authHeader, botWriteFence, fence);
        if (failure === null) return true;
        if (failure) writeJson(res, failure.status, { error: failure.error, code: failure.code });
        return false;
      },
    };
  }

  authorizeRequest(
    input: Pick<DispatchInput, "req" | "res" | "method" | "pathname" | "matched">,
    isMainOnly: boolean,
  ): AuthResult | null {
    const { req, res, method, pathname, matched } = input;
    const deny = (status: number, body: unknown): null => {
      replyAndDrain(req, res, status, body);
      return null;
    };
    const verdict = this.opts.broker.check(req.headers["authorization"]);
    if (!verdict.ok) return deny(verdict.status, { error: verdict.error, code: verdict.code });
    const reg = verdict.reg;
    beginProxyOpTelemetry(res, matched, method, Boolean(reg.clone), this.opts.onOpTelemetry);
    if (reg.clone && isMainOnly) {
      return deny(403, {
        error: "this action is restricted to the main bot",
        code: "main_only_denied",
        hint: "Coordinate with the main bot via /.local/clones.",
      });
    }
    const requiredCap = this.opts.capabilityResolver
      ? this.opts.capabilityResolver(method, pathname)
      : matched.capability;
    if (requiredCap && !reg.capabilities.has(requiredCap)) {
      return deny(403, {
        error: `capability '${requiredCap}' not granted to this voucher`,
        code: "capability_denied",
      });
    }
    const writeFenceToken = this.opts.botWriteFence?.capture(reg.agentId);
    return { reg, writeFenceToken, ...this.buildWriteGuards(req, res, { writeFenceToken }) };
  }

  async handleLocalOnly(input: DispatchInput): Promise<void> {
    const { req, res, matched } = input;
    if (matched.queryMismatchStatus) {
      return replyAndDrain(
        req, res, matched.queryMismatchStatus,
        matched.queryMismatchStatus === 404
          ? { error: "unknown local route", code: "not_found" }
          : { error: "method not allowed", code: "method_not_allowed" },
      );
    }
    if (matched.methodMismatchStatus) {
      return replyAndDrain(req, res, matched.methodMismatchStatus, {
        error: "method not allowed", code: "method_not_allowed",
      });
    }
    if (matched.spec.locality.kind === "denied") {
      return replyAndDrain(req, res, matched.spec.locality.status, {
        error: matched.spec.locality.error, code: matched.spec.locality.code,
      });
    }
    const route = this.handlers.get(matched.spec.id);
    if (!route || matched.spec.locality.kind !== "local_only") {
      return replyAndDrain(req, res, 404, { error: "unknown local route", code: "not_found" });
    }
    const auth = this.authorizeRequest(input, matched.spec.audience === "main_only");
    if (auth) await this.executeRoute(input, route, auth, false);
  }

  async tryHandleLocalFirst(
    input: DispatchInput & {
      reg: InternalRegistration;
      writeFenceToken?: BotWriteFenceToken;
      extFiltered?: ExternalSendFilteredInput;
    },
  ): Promise<boolean> {
    const { matched } = input;
    const route = this.handlers.get(matched.spec.id);
    if (!route || matched.spec.locality.kind !== "local_first") return false;
    const predicateCtx: LocalityPredicateContext = {
      method: input.method, pathname: input.pathname, url: input.requestUrl, params: matched.params,
      ...(this.opts.selfMachineId ? { machineId: this.opts.selfMachineId } : {}),
      ...(input.extFiltered ? { externalRef: input.extFiltered.externalRef } : {}),
      hasLocalMachineService: Boolean(this.opts.hasLocalMachineService),
    };
    if (!matched.spec.locality.shouldHandleLocally(predicateCtx)) return false;
    const auth: AuthResult = {
      reg: input.reg, writeFenceToken: input.writeFenceToken,
      ...this.buildWriteGuards(input.req, input.res, { writeFenceToken: input.writeFenceToken }),
    };
    await this.executeRoute(input, route, auth, true, input.extFiltered);
    return true;
  }

  private async executeRoute(
    input: DispatchInput,
    route: LocalRouteHandlerDef,
    auth: AuthResult,
    observeAlways: boolean,
    extFiltered?: ExternalSendFilteredInput,
  ): Promise<void> {
    const { req, res, method, pathname, requestUrl, matched } = input;
    const { reg, assertWriteAlive, isWriteAlive } = auth;
    const writeFenceEnabled = route.writeFence ?? (method !== "GET" && method !== "HEAD");
    if (writeFenceEnabled && !assertWriteAlive()) {
      req.resume?.();
      return;
    }
    let abort: { signal: AbortSignal; dispose: () => void } | undefined;
    try {
      const early = route.preCheck?.({ method, requestUrl, params: matched.params, reg });
      if (early) {
        req.resume?.();
        if ("status" in early) writeJson(res, early.status, early.body);
        return;
      }
      const bodyPolicy = typeof route.body === "function" ? route.body(method) : route.body;
      let body: Record<string, unknown> = {};
      let rawBody: Buffer | undefined;
      if (bodyPolicy.kind === "none") req.resume?.();
      else if (bodyPolicy.kind === "raw") {
        rawBody = await readLocalRawBody(req, bodyPolicy);
        if (res.destroyed || (writeFenceEnabled && !assertWriteAlive())) return;
      } else if (bodyPolicy.kind === "json") {
        body = await readLocalJsonBody(req, bodyPolicy);
        if (res.destroyed || (writeFenceEnabled && !assertWriteAlive())) return;
      }
      if (!reg.clone && (observeAlways || matched.auditOperation)) {
        this.opts.emitProxyRequestObservation?.(reg.agentId, method, pathname, matched);
      }
      if (!observeAlways) this.opts.observeOutboundSendResponse?.(res, reg, matched);
      abort = createRequestAbortSignal(res);
      const reportPiiError = this.opts.createPiiErrorReporter?.(reg) ?? (() => undefined);
      const result = await route.handler({
        req, res, method, requestUrl, params: matched.params, reg,
        broker: this.opts.broker, body, ...(rawBody !== undefined ? { rawBody } : {}),
        signal: abort.signal, assertWriteAlive, isWriteAlive, reportPiiError,
        onOpTelemetry: this.opts.onOpTelemetry, log: this.opts.log,
        ...(extFiltered !== undefined ? { extFiltered } : {}),
      });
      if (result && "status" in result) writeJson(res, result.status, result.body);
    } catch (err) {
      req.resume?.();
      if (handleEnvelopeError(res, err)) return;
      throw err;
    } finally {
      abort?.dispose();
    }
  }
}
