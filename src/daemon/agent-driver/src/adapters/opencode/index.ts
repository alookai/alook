/**
 * OpenCode driver — CLI-major lanes over authenticated loopback HTTP/SSE.
 *
 * One `opencode serve` process owns one logical Alook session. CLI v1 retains
 * its durable event admission frontier. CLI v2 recovers persisted inputs and
 * messages and requires a new native idle record after every accepted input.
 */
import { randomBytes } from "node:crypto";
import type {
  AdapterLaunchContext,
  BackendAdapter,
  ProbeResult,
  RuntimeLane,
  RuntimeLaneOpenOptions,
  SpawnedProcess,
} from "../../internal/adapter.js";
import { prepareCliTransport } from "../../internal/cli-transport.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { spawnAgentProcess } from "../../internal/kill-tree.js";
import {
  probeCliRuntimeAsync,
  probeCommandOutputAsync,
  resolveSpawnSpec,
  type CommandOutputProbeResult,
  type ProbeDeps,
} from "../../internal/probe.js";
import {
  classifyCommandOutputProbeError,
  computeRemainingModelDiscoveryTimeoutMs,
  makeModelDiscoveryError,
} from "../../internal/model-discovery-error.js";
import { parseOpenCodeModelCatalog } from "../../internal/model-catalog.js";
import {
  OpenCodeServiceLane,
  type OpenCodeServiceProcessFactory,
} from "./service-lane.js";
import { legacyOpenCodeApiEnvironment } from "./legacy-auth.js";
import { discoverOpenCodeRecentContext } from "./recent-context.js";
import { OPEN_CODE_V1, resolveOpenCodeCompatibility, type OpenCodeCompatibility } from "./compatibility.js";
import { OpenCodeV2ServiceLane } from "./v2-service-lane.js";

function createOpenCodeMessageId(): string {
  return `msg_${randomBytes(16).toString("hex")}`;
}

export class OpenCodeDriver implements BackendAdapter, OpenCodeServiceProcessFactory {
  readonly id = "opencode";
  readonly modelCatalogOrigin = "native_report" as const;
  readonly instructionDelivery = { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] } as const;
  readonly execution = {
    lifetime: "session",
    transport: { kind: "http_sse", protocol: "opencode.v2.service" },
    wakeStart: "immediate",
    terminalOwnership: "transport_request",
  } as const;

  constructor(
    private readonly outputProbe?: (
      command: string,
      args: string[],
      deps?: ProbeDeps,
    ) => CommandOutputProbeResult | Promise<CommandOutputProbeResult>,
    private readonly versionProbe: (
      binary: string,
      deps?: ProbeDeps,
      override?: string,
    ) => ProbeResult | Promise<ProbeResult> = probeCliRuntimeAsync,
  ) {}

  async discoverRecentContext(request: Parameters<typeof discoverOpenCodeRecentContext>[0]) {
    if (request.recentProjectsTopK === 0) return discoverOpenCodeRecentContext(request);
    const result = await this.versionProbe("opencode", {}, request.command);
    if (result.status !== "healthy") throw new Error("Installed OpenCode CLI could not report its version");
    return discoverOpenCodeRecentContext(request, { compatibility: resolveOpenCodeCompatibility(result.version) });
  }

  async probe(
    command?: string,
    includeModels = true,
    options?: { readonly env?: Readonly<Record<string, string | undefined>> },
  ): Promise<ProbeResult> {
    const startedAt = Date.now();
    const env = options?.env as NodeJS.ProcessEnv | undefined;
    const versionDeps: ProbeDeps = env ? { env, baseEnv: env } : {};
    const result = await this.versionProbe("opencode", versionDeps, command);
    if (result.status !== "healthy") return result;
    let compatibility: OpenCodeCompatibility;
    try {
      compatibility = resolveOpenCodeCompatibility(result.version);
    } catch {
      return { ...result, status: "unhealthy" as const, lastError: "unsupported_opencode_cli_version" };
    }
    if (!includeModels) return result;
    const spec = resolveSpawnSpec(
      "opencode",
      [...compatibility.modelArgs],
      command,
      env ? { env } : {},
    );
    const outputDeps: ProbeDeps = {
      timeoutMs: computeRemainingModelDiscoveryTimeoutMs(startedAt),
      ...(env ? { env, baseEnv: env } : {}),
    };
    const output = this.outputProbe
      ? (env
          ? await this.outputProbe(spec.command, spec.args, outputDeps)
          : await this.outputProbe(spec.command, spec.args))
      : await probeCommandOutputAsync(spec.command, spec.args, process.platform, outputDeps);
    if (!output.ok) {
      return {
        ...result,
        reasoning: undefined,
        modelDiscoveryError: classifyCommandOutputProbeError("opencode_model", output.error),
      };
    }
    const reasoning = parseOpenCodeModelCatalog(output.output);
    if (!reasoning) {
      return {
        ...result,
        reasoning: undefined,
        modelDiscoveryError: makeModelDiscoveryError("opencode_model", "parse_empty"),
      };
    }
    return { ...result, reasoning };
  }

  beginTurn(): string {
    return createOpenCodeMessageId();
  }

  async openLane(ctx: AdapterLaunchContext, options?: RuntimeLaneOpenOptions): Promise<RuntimeLane> {
    const command = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig).command;
    const result = await this.versionProbe("opencode", {}, command);
    if (result.status !== "healthy") throw new Error("Installed OpenCode CLI could not report its version");
    const compatibility = resolveOpenCodeCompatibility(result.version);
    const factory: OpenCodeServiceProcessFactory = {
      spawnService: (launch, port, password) => this.spawnService(launch, port, password, compatibility),
    };
    const Lane = compatibility.major === 1 ? OpenCodeServiceLane : OpenCodeV2ServiceLane;
    return new Lane(factory, ctx, {
      onRawStdoutLine: options?.onRawStdoutLine,
    });
  }

  async spawnService(
    ctx: AdapterLaunchContext,
    port: number,
    password: string,
    compatibility: OpenCodeCompatibility = OPEN_CODE_V1,
  ): Promise<SpawnedProcess> {
    const { spawnEnv } = await prepareCliTransport(ctx, {
      OPENCODE_SERVER_PASSWORD: password,
      ...(compatibility.major === 2 ? { OPENCODE_PASSWORD: password } : {}),
    });
    const fields = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig);
    Object.assign(spawnEnv, await legacyOpenCodeApiEnvironment(spawnEnv, fields.model));
    const override = fields.command;
    const args = [
      ...compatibility.serviceArgs,
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
    ];
    const spec = resolveSpawnSpec("opencode", args, override);
    return {
      process: spawnAgentProcess(spec.command, spec.args, {
        cwd: ctx.workingDirectory,
        env: spawnEnv,
        shell: spec.shell,
      }),
    };
  }
}
