import type {
  AdapterLaunchContext,
  BackendAdapter,
  RuntimeLane,
  RuntimeLaneOpenOptions,
  SpawnedProcess,
  SpawnedProcessHandle,
} from "../../internal/adapter.js";
import { prepareCliTransport } from "../../internal/cli-transport.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { spawnAgentProcess } from "../../internal/kill-tree.js";
import { probeCliRuntimeAsync, resolveSpawnSpec } from "../../internal/probe.js";
import { DevinAcpLane, type DevinAcpProcessFactory } from "./acp-lane.js";
import { probeDevinAcpCatalog, type DevinAcpProbeResult } from "./catalog-probe.js";

type DevinSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; shell: boolean },
) => SpawnedProcessHandle;

export class DevinDriver implements BackendAdapter, DevinAcpProcessFactory {
  readonly id = "devin";
  readonly modelCatalogOrigin = "native_report" as const;
  readonly instructionDelivery = { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] } as const;
  readonly execution = {
    lifetime: "session",
    transport: { kind: "stdio_rpc", protocol: "devin.acp.v1" },
    wakeStart: "immediate",
    terminalOwnership: "transport_request",
  } as const;

  constructor(
    private readonly catalogProbe: (
      command?: string,
      options?: { includeModels?: boolean },
    ) => Promise<DevinAcpProbeResult> = probeDevinAcpCatalog,
    private readonly spawnProcess: DevinSpawn = spawnAgentProcess,
  ) {}

  async probe(command?: string, includeModels = true) {
    const result = await probeCliRuntimeAsync("devin", {}, command);
    if (result.status !== "healthy") return result;
    let acpProbe: DevinAcpProbeResult;
    try {
      acpProbe = await this.catalogProbe(command, { includeModels });
    } catch {
      acpProbe = { status: "unhealthy", lastError: "devin_acp_probe_failed" };
    }
    if (acpProbe.status === "unhealthy") {
      return { ...result, status: "unhealthy" as const, lastError: acpProbe.lastError };
    }
    return { ...result, reasoning: acpProbe.reasoning };
  }

  async openLane(ctx: AdapterLaunchContext, options?: RuntimeLaneOpenOptions): Promise<RuntimeLane> {
    return new DevinAcpLane(this, ctx, { onRawStdoutLine: options?.onRawStdoutLine });
  }

  async spawn(ctx: AdapterLaunchContext): Promise<SpawnedProcess> {
    const { spawnEnv } = await prepareCliTransport(ctx);
    const override = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig).command;
    const spec = resolveSpawnSpec("devin", ["acp", "--process-model", "in-process"], override);
    return {
      process: this.spawnProcess(spec.command, spec.args, {
        cwd: ctx.workingDirectory,
        env: spawnEnv,
        shell: spec.shell,
      }),
    };
  }
}
