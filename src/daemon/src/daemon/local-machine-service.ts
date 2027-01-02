import { z } from "zod";
import {
  projectMachineBackends,
  projectModelOptions,
  requiresExplicitModel,
  RuntimeModelDiscoveryRequestSchema,
} from "@alook/shared";
import type { ResolveAccountEnvFn } from "../accounts/account-store.js";
import type {
  LocalRouteContext,
  LocalRouteHandlerDef,
  LocalRouteResult,
} from "../credentials/local-capability-host.js";
import { discoverModelsForRuntime } from "../discovery.js";
import { type AgentBackend } from "../drivers/index.js";
import type { HostReadyRuntime, HostRuntimeModelsFrame } from "../server/contract.js";
import { sanitizeAnalyticsSlug, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";

const LOCAL_MODEL_DISCOVERY_CACHE_MS = 5 * 60_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 40_000;

export type ModelDiscoveryProbe = Awaited<ReturnType<AgentBackend["discoverModels"]>> | null;

export interface LocalMachineServiceOptions {
  machineId?: string;
  runtimeReport: readonly HostReadyRuntime[];
  discoverModels?: (runtimeId: string) => ReturnType<AgentBackend["discoverModels"]>;
  resolveAccountEnv?: ResolveAccountEnvFn;
  reportRuntimeModels?: (frame: HostRuntimeModelsFrame) => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  now?: () => number;
  cacheTtlMs?: number;
  discoveryTimeoutMs?: number;
}

export type LocalModelDiscoveryResult =
  | {
      status: "ok";
      source: "cached_report" | "fresh_discovery";
      observedAt: string;
      runtime: HostReadyRuntime;
      runtimeReport: HostReadyRuntime[];
    }
  | { status: "not_found" }
  | { status: "timeout" }
  | { status: "error"; code: string; message: string };

export interface LocalMachineHttpResponse {
  status: number;
  body: unknown;
}

const LocalDiscoverRequestSchema = RuntimeModelDiscoveryRequestSchema.extend({
  refresh: z.boolean().optional(),
});

export class LocalMachineService {
  readonly machineId: string | undefined;
  private readonly runtimes = new Map<string, HostReadyRuntime>();
  private readonly observations = new Map<string, { observedAt: number }>();
  private readonly modelDiscoveries = new Map<string, Promise<ModelDiscoveryProbe>>();
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly discoveryTimeoutMs: number;
  private readonly discoverModelsFn?: (runtimeId: string) => ReturnType<AgentBackend["discoverModels"]>;
  private readonly resolveAccountEnvFn?: ResolveAccountEnvFn;
  private readonly reportRuntimeModelsFn?: (frame: HostRuntimeModelsFrame) => void;
  private readonly onOpTelemetryFn?: (event: DaemonOpEvent) => void;

  constructor(opts: LocalMachineServiceOptions) {
    this.machineId = opts.machineId;
    this.discoverModelsFn = opts.discoverModels;
    this.resolveAccountEnvFn = opts.resolveAccountEnv;
    this.reportRuntimeModelsFn = opts.reportRuntimeModels;
    this.onOpTelemetryFn = opts.onOpTelemetry;
    this.now = opts.now ?? Date.now;
    this.cacheTtlMs = opts.cacheTtlMs ?? LOCAL_MODEL_DISCOVERY_CACHE_MS;
    this.discoveryTimeoutMs = opts.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    for (const r of opts.runtimeReport) {
      this.runtimes.set(r.id, {
        id: r.id,
        version: r.version,
        status: r.status ?? "healthy",
        lastError: r.lastError,
        lastErrorAt: r.lastErrorAt,
        reasoning: r.reasoning,
        ...(r.installMethod !== undefined ? { installMethod: r.installMethod } : {}),
        ...(r.updateCapability !== undefined ? { updateCapability: r.updateCapability } : {}),
      });
    }
  }

  listRuntimes(): HostReadyRuntime[] {
    return [...this.runtimes.values()];
  }

  listRuntimeIds(): string[] {
    return [...this.runtimes.keys()];
  }

  getRuntime(id: string): HostReadyRuntime | undefined {
    return this.runtimes.get(id);
  }

  healthyRuntimeIds(): string[] {
    const out: string[] = [];
    for (const r of this.runtimes.values()) {
      if (r.status === "healthy") out.push(r.id);
    }
    return out;
  }

  isRuntimeHealthy(id: string): boolean {
    return this.runtimes.get(id)?.status === "healthy";
  }

  markRuntimeUnhealthy(id: string, reason: string): boolean {
    const existing = this.runtimes.get(id);
    if (!existing) return false;
    if (existing.status === "unhealthy" && existing.lastError === reason) return false;
    this.runtimes.set(id, {
      ...existing,
      status: "unhealthy",
      lastError: reason,
      lastErrorAt: new Date(this.now()).toISOString(),
    });
    return true;
  }

  markRuntimeHealthy(id: string): boolean {
    const existing = this.runtimes.get(id);
    if (!existing) return false;
    if (existing.status === "healthy" && !existing.lastError && !existing.lastErrorAt) return false;
    const healthy = { ...existing, status: "healthy" as const };
    delete healthy.lastError;
    delete healthy.lastErrorAt;
    this.runtimes.set(id, healthy);
    return true;
  }

  applyRuntimeProbe(runtime: HostReadyRuntime): boolean {
    const existing = this.runtimes.get(runtime.id);
    const merged: HostReadyRuntime = {
      id: runtime.id,
      status: runtime.status ?? "healthy",
      ...(runtime.version !== undefined ? { version: runtime.version } : {}),
      ...(runtime.lastError !== undefined ? { lastError: runtime.lastError } : {}),
      ...(runtime.lastErrorAt !== undefined ? { lastErrorAt: runtime.lastErrorAt } : {}),
      ...((runtime.reasoning ?? existing?.reasoning) !== undefined ? { reasoning: runtime.reasoning ?? existing?.reasoning } : {}),
      ...(runtime.installMethod !== undefined ? { installMethod: runtime.installMethod } : {}),
      ...(runtime.updateCapability !== undefined ? { updateCapability: runtime.updateCapability } : {}),
    };
    const unchanged = existing !== undefined
      && (existing.status ?? "healthy") === merged.status
      && existing.version === merged.version
      && existing.lastError === merged.lastError
      && existing.installMethod === merged.installMethod
      && existing.updateCapability === merged.updateCapability
      && (runtime.reasoning === undefined || existing.reasoning === merged.reasoning);
    if (unchanged) return false;
    this.runtimes.set(runtime.id, merged);
    return true;
  }

  applyRuntimeReport(runtimes: readonly HostReadyRuntime[]): boolean {
    let changed = false;
    for (const runtime of runtimes) {
      if (this.applyRuntimeProbe(runtime)) changed = true;
    }
    return changed;
  }

  private runDedupedDiscovery(runtimeId: string): Promise<ModelDiscoveryProbe> {
    const active = this.modelDiscoveries.get(runtimeId);
    if (active) return active;
    const pending = this.executeProbe(runtimeId).finally(() => {
      if (this.modelDiscoveries.get(runtimeId) === pending) {
        this.modelDiscoveries.delete(runtimeId);
      }
    });
    this.modelDiscoveries.set(runtimeId, pending);
    return pending;
  }

  private recordModelDiscoveryTelemetry(
    runtimeId: string,
    outcome: "ok" | "timeout" | "error",
    durationMs: number,
    errorCode?: string,
  ): void {
    if (!this.onOpTelemetryFn) return;
    const target = sanitizeAnalyticsSlug(runtimeId) ?? "unknown";
    const fallbackError = outcome === "timeout" ? "model_discovery_timeout" : "probe_failed";
    const safeErrorCode = outcome === "ok"
      ? undefined
      : (sanitizeAnalyticsSlug(errorCode) ?? fallbackError);
    try {
      this.onOpTelemetryFn({
        kind: "operation",
        name: "daemon.model_discovery",
        surface: "discover_models",
        target,
        outcome,
        ...(safeErrorCode ? { errorCode: safeErrorCode } : {}),
        durationMs: Math.max(0, Math.round(durationMs)),
      });
    } catch {
      // Telemetry failures must never disrupt model discovery.
    }
  }

  private isBlockingModelDiscoveryFailure(
    runtimeId: string,
    probe: Extract<NonNullable<ModelDiscoveryProbe>, { status: "healthy" }>,
  ): boolean {
    const err = probe.modelDiscoveryError;
    if (!err) return false;
    if (err.reason === "parse_empty") {
      return requiresExplicitModel(runtimeId);
    }
    return !(probe.reasoning && probe.reasoning.models.length > 0);
  }

  private async executeProbe(runtimeId: string): Promise<ModelDiscoveryProbe> {
    const startedAt = this.now();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      deadline = setTimeout(() => resolve(null), this.discoveryTimeoutMs);
      deadline.unref?.();
    });
    let probe: ModelDiscoveryProbe;
    try {
      probe = await Promise.race([
        Promise.resolve().then(
          () => this.discoverModelsFn?.(runtimeId) ?? discoverModelsForRuntime(runtimeId, this.resolveAccountEnvFn),
        ),
        timeout,
      ]).finally(() => clearTimeout(deadline));
    } catch (error) {
      this.recordModelDiscoveryTelemetry(runtimeId, "error", this.now() - startedAt, "probe_threw");
      throw error;
    }
    const durationMs = this.now() - startedAt;
    if (!probe) {
      this.recordModelDiscoveryTelemetry(runtimeId, "timeout", durationMs, "discovery_deadline_timeout");
      return null;
    }
    if (probe.status !== "healthy") {
      const outcome = /timeout|etimedout/i.test(probe.error.code) ? "timeout" : "error";
      this.recordModelDiscoveryTelemetry(runtimeId, outcome, durationMs, probe.error.code);
      return probe;
    }
    const err = probe.modelDiscoveryError;
    if (err && this.isBlockingModelDiscoveryFailure(runtimeId, probe)) {
      const outcome = err.reason === "timeout" ? "timeout" : "error";
      this.recordModelDiscoveryTelemetry(runtimeId, outcome, durationMs, err.code);
      return probe;
    }
    const current = this.runtimes.get(runtimeId);
    if (current) {
      this.runtimes.set(runtimeId, { ...current, reasoning: probe.reasoning });
    }
    if (err && err.reason !== "parse_empty") {
      const outcome = err.reason === "timeout" ? "timeout" : "error";
      this.recordModelDiscoveryTelemetry(runtimeId, outcome, durationMs, err.code);
      return probe;
    }
    this.observations.set(runtimeId, { observedAt: this.now() });
    this.recordModelDiscoveryTelemetry(runtimeId, "ok", durationMs);
    return probe;
  }

  async discoverRuntimeModels(
    runtimeId: string,
    options?: { refresh?: boolean },
  ): Promise<LocalModelDiscoveryResult> {
    const existing = this.runtimes.get(runtimeId);
    if (!existing) return { status: "not_found" };

    const nowMs = this.now();
    if (!options?.refresh) {
      const cached = this.observations.get(runtimeId);
      if (cached && cached.observedAt <= nowMs && nowMs - cached.observedAt < this.cacheTtlMs) {
        return {
          status: "ok",
          source: "cached_report",
          observedAt: new Date(cached.observedAt).toISOString(),
          runtime: existing,
          runtimeReport: this.listRuntimes(),
        };
      }
    }

    const probe = await this.runDedupedDiscovery(runtimeId);
    if (!probe) return { status: "timeout" };
    if (probe.status !== "healthy") {
      return { status: "error", code: probe.error.code, message: probe.error.message };
    }
    if (probe.modelDiscoveryError && this.isBlockingModelDiscoveryFailure(runtimeId, probe)) {
      if (probe.modelDiscoveryError.reason === "timeout") {
        return { status: "timeout" };
      }
      return {
        status: "error",
        code: probe.modelDiscoveryError.code,
        message: probe.modelDiscoveryError.message,
      };
    }
    const updated = this.runtimes.get(runtimeId) ?? existing;
    const observedAt = this.observations.get(runtimeId)?.observedAt ?? this.now();
    return {
      status: "ok",
      source: "fresh_discovery",
      observedAt: new Date(observedAt).toISOString(),
      runtime: updated,
      runtimeReport: this.listRuntimes(),
    };
  }

  private emitRuntimeModelsSync(
    requestId: string,
    runtimeId: string,
    outcome: LocalModelDiscoveryResult,
  ): void {
    if (!this.reportRuntimeModelsFn) return;
    try {
      if (outcome.status === "ok") {
        this.reportRuntimeModelsFn({
          type: "runtime_models",
          requestId,
          runtimeId,
          result: { status: "complete", runtimeReport: outcome.runtimeReport },
        });
      } else if (outcome.status === "timeout") {
        this.reportRuntimeModelsFn({
          type: "runtime_models",
          requestId,
          runtimeId,
          result: {
            status: "error",
            code: "model_discovery_timeout",
            message: "Model discovery timed out; retry the request",
          },
        });
      } else if (outcome.status === "error") {
        this.reportRuntimeModelsFn({
          type: "runtime_models",
          requestId,
          runtimeId,
          result: { status: "error", code: outcome.code, message: outcome.message },
        });
      }
    } catch {
      // Async cloud sync must never disrupt a local response.
    }
  }

  private asProjectableRuntimes() {
    return this.listRuntimes().map((runtime) => ({
      id: runtime.id,
      ...(runtime.version !== undefined ? { version: runtime.version } : {}),
      status: runtime.status ?? "healthy" as const,
      ...(runtime.reasoning !== undefined ? { reasoning: runtime.reasoning } : {}),
    }));
  }

  handleMachineInfo(machineId: string): LocalMachineHttpResponse {
    return {
      status: 200,
      body: {
        machineId,
        status: "online",
        backends: projectMachineBackends(this.asProjectableRuntimes()),
      },
    };
  }

  handleMachineModels(machineId: string, url: URL): LocalMachineHttpResponse {
    const backendId = url.searchParams.get("backend");
    const runtime = backendId ? this.getRuntime(backendId) : undefined;
    if (!runtime) {
      return {
        status: 404,
        body: { error: "backend not found", code: "BACKEND_NOT_FOUND", machineId, backendId },
      };
    }
    return {
      status: 200,
      body: projectModelOptions(
        machineId,
        { id: runtime.id, ...(runtime.reasoning ? { reasoning: runtime.reasoning } : {}) },
        url.searchParams.get("model"),
      ),
    };
  }

  async handleMachineDiscoverModels(
    machineId: string,
    url: URL,
    rawBody: unknown,
  ): Promise<LocalMachineHttpResponse> {
    const wait = url.searchParams.get("wait") === "1";
    const schema = wait ? LocalDiscoverRequestSchema : RuntimeModelDiscoveryRequestSchema;
    const parsed = schema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        status: 400,
        body: { error: "invalid request", code: "INVALID_DISCOVERY_REQUEST", machineId },
      };
    }
    const { requestId, runtimeId } = parsed.data;
    if (!this.getRuntime(runtimeId)) {
      return {
        status: 400,
        body: { error: "AI agent not found on this machine.", code: "BACKEND_NOT_FOUND", machineId },
      };
    }
    const forceRefresh = "refresh" in parsed.data && parsed.data.refresh === true;

    if (!wait) {
      void this.discoverRuntimeModels(runtimeId, { refresh: true })
        .then((outcome) => {
          this.emitRuntimeModelsSync(requestId, runtimeId, outcome);
        })
        .catch(() => {
          this.emitRuntimeModelsSync(requestId, runtimeId, {
            status: "error",
            code: "model_discovery_failed",
            message: "Couldn't load models for this AI agent.",
          });
        });
      return { status: 202, body: { dispatched: true, requestId } };
    }

    let outcome: LocalModelDiscoveryResult;
    try {
      outcome = await this.discoverRuntimeModels(runtimeId, { refresh: forceRefresh });
    } catch {
      outcome = {
        status: "error",
        code: "model_discovery_failed",
        message: "Couldn't load models for this AI agent.",
      };
    }

    if (outcome.status === "not_found") {
      return {
        status: 400,
        body: { error: "AI agent not found on this machine.", code: "BACKEND_NOT_FOUND", machineId },
      };
    }
    if (outcome.status === "timeout") {
      this.emitRuntimeModelsSync(requestId, runtimeId, outcome);
      return {
        status: 502,
        body: {
          error: "Model discovery timed out; retry the request",
          code: "model_discovery_timeout",
          machineId,
          backendId: runtimeId,
          requestId,
        },
      };
    }
    if (outcome.status === "error") {
      this.emitRuntimeModelsSync(requestId, runtimeId, outcome);
      return {
        status: 502,
        body: {
          error: outcome.message,
          code: outcome.code,
          machineId,
          backendId: runtimeId,
          requestId,
        },
      };
    }

    if (outcome.source === "fresh_discovery") {
      this.emitRuntimeModelsSync(requestId, runtimeId, outcome);
    }

    return {
      status: 200,
      body: {
        ...projectModelOptions(
          machineId,
          { id: outcome.runtime.id, ...(outcome.runtime.reasoning ? { reasoning: outcome.runtime.reasoning } : {}) },
          url.searchParams.get("model"),
        ),
        source: outcome.source,
        observedAt: outcome.observedAt,
        requestId,
      },
    };
  }
}

const SELF_MACHINE_SENTINEL = "self";
const LOCAL_MACHINE_DISCOVERY_BODY_MAX_BYTES = 4 * 1024;
const MACHINE_REQUIRED_RESULT: LocalRouteResult = {
  status: 400,
  body: {
    error: "self machine ID is unavailable on this daemon; pass --id <machineId>",
    code: "MACHINE_REQUIRED",
  },
};

export function createMachineRoutes(
  machineService?: LocalMachineService,
  selfMachineId?: string,
): LocalRouteHandlerDef[] {
  const resolveId = (param: string | undefined) => (param === SELF_MACHINE_SENTINEL ? selfMachineId : param);
  const route = (
    id: string,
    body: LocalRouteHandlerDef["body"],
    fn: (svc: LocalMachineService, id: string, ctx: LocalRouteContext) => Promise<LocalRouteResult> | LocalRouteResult,
  ): LocalRouteHandlerDef => ({
    id,
    body,
    preCheck: (ctx) => (!machineService || !resolveId(ctx.params.id) ? MACHINE_REQUIRED_RESULT : undefined),
    handler: (ctx) => fn(machineService!, resolveId(ctx.params.id)!, ctx),
  });
  return [
    route("machines.info", { kind: "none" }, (svc, id) => svc.handleMachineInfo(id)),
    route("machines.models", { kind: "none" }, (svc, id, ctx) => svc.handleMachineModels(id, ctx.requestUrl)),
    route(
      "machines.discoverModels",
      { kind: "json", maxBytes: LOCAL_MACHINE_DISCOVERY_BODY_MAX_BYTES, allowEmpty: true, rejectEncoded: true },
      (svc, id, ctx) => svc.handleMachineDiscoverModels(id, ctx.requestUrl, ctx.body),
    ),
  ];
}
