import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { BuiltinBackendId, BuiltinBackendSpecs } from "../contract.js";
import type { AdapterLaunchContext, BackendAdapter, ProbeResult } from "./adapter.js";
import type { SdkWorkerFactory } from "./sdk-worker-api.js";
import { prepareCliTransport } from "./cli-transport.js";
import { resolveLaunchFieldsOrDefault } from "./config.js";
import { resolveOptionalPackage } from "./optional-package.js";
import { makeModelDiscoveryError } from "./model-discovery-error.js";
import { scrubbedProbeEnv } from "./probe.js";
import { SdkRequestError, SdkWorkerLane } from "./sdk-worker-lane.js";

const PROPAGATED_SDK_PROBE_ERROR_CODES = new Set([
  "sdk_probe_timeout",
  "incompatible_configuration",
  "authentication_required",
]);

export class OptionalSdkDriver<Id extends BuiltinBackendId> implements BackendAdapter<Id, BuiltinBackendSpecs[Id]["config"]> {
  readonly modelCatalogOrigin = "native_report" as const;
  readonly execution;

  constructor(
    readonly id: Id,
    private readonly packageName: string,
    private readonly factory: SdkWorkerFactory,
    private readonly resolvePackage = resolveOptionalPackage,
    readonly instructionDelivery: BackendAdapter["instructionDelivery"] = { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] },
  ) {
    this.execution = {
      lifetime: "session", transport: { kind: "stdio_rpc", protocol: `${id}.sdk-worker.v1` },
      wakeStart: "immediate", terminalOwnership: "prompt_invocation",
    } as const;
  }

  beginTurn(): string { return `${this.id}:${randomUUID()}`; }

  async probe(command?: string, includeModels = true): Promise<ProbeResult> {
    const installed = this.resolvePackage(this.packageName);
    if (!installed) return { status: "unhealthy", lastError: "sdk_not_installed" };
    const lane = new SdkWorkerLane(this.factory, {
      modulePath: installed.entry, cwd: tmpdir(), config: { command }, probe: { includeModels },
    }, scrubbedProbeEnv());
    try {
      const result = await lane.probe() as ProbeResult;
      if (result?.status !== "healthy" && result?.status !== "unhealthy") {
        return { status: "unhealthy", lastError: "sdk_probe_invalid" };
      }
      if (
        result.status === "healthy"
        && includeModels
        && (!result.reasoning || result.reasoning.models.length === 0)
      ) {
        return {
          ...result,
          version: installed.version,
          modelDiscoveryError: makeModelDiscoveryError(`${this.id}_model`, "parse_empty"),
        };
      }
      return { ...result, version: installed.version };
    } catch (error) {
      if (error instanceof SdkRequestError && PROPAGATED_SDK_PROBE_ERROR_CODES.has(error.code)) {
        return { status: "unhealthy", lastError: error.code };
      }
      return { status: "unhealthy", lastError: "sdk_probe_failed" };
    } finally {
      await lane.stop({ reason: "probe_complete", forceAfterMs: 250 });
    }
  }

  async openLane(ctx: AdapterLaunchContext<Id, BuiltinBackendSpecs[Id]["config"]>): Promise<SdkWorkerLane> {
    const installed = this.resolvePackage(this.packageName);
    if (!installed) throw new Error(`${this.packageName} is not installed`);
    const { spawnEnv, stateDir } = await prepareCliTransport(ctx);
    const fields = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig);
    const provider = ctx.config.runtimeConfig && "provider" in ctx.config.runtimeConfig ? ctx.config.runtimeConfig.provider : undefined;
    const storageDir = ctx.instructionDelivery === "append_only" ? stateDir : undefined;
    return new SdkWorkerLane(this.factory, {
      modulePath: installed.entry, cwd: ctx.workingDirectory, sessionId: ctx.config.sessionId,
      ...(storageDir ? { storageDir } : {}),
      ...(this.instructionDelivery.kind === "native" ? { instructions: ctx.standingPrompt } : {}),
      config: { model: fields.model, command: fields.command, reasoningEffort: fields.reasoningEffort,
        ...(provider && "providerId" in provider ? { provider: { kind: provider.kind, providerId: provider.providerId, apiKey: provider.apiKey } } : {}),
      },
    }, spawnEnv);
  }
}
