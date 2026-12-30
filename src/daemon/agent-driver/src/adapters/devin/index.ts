import type {
  AdapterLaunchContext,
  BackendAdapter,
  RuntimeLane,
  RuntimeLaneOpenOptions,
  SpawnedProcess,
} from "../../internal/adapter.js";
import { spawnAcpCliProcess, type AcpCliSpawnFn } from "../../internal/acp-lane-helpers.js";
import { spawnAgentProcess } from "../../internal/kill-tree.js";
import { probeCliRuntimeAsync } from "../../internal/probe.js";
import { DevinAcpLane, type DevinAcpProcessFactory } from "./acp-lane.js";
import { probeDevinAcpCatalog, type DevinAcpProbeResult } from "./catalog-probe.js";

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
    private readonly spawnProcess: AcpCliSpawnFn = spawnAgentProcess,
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
      return {
        ...result,
        status: "unhealthy" as const,
        lastError: acpProbe.lastError,
        ...(acpProbe.lastErrorDetail ? { lastErrorDetail: acpProbe.lastErrorDetail } : {}),
      };
    }
    return { ...result, reasoning: acpProbe.reasoning };
  }

  async openLane(ctx: AdapterLaunchContext, options?: RuntimeLaneOpenOptions): Promise<RuntimeLane> {
    return new DevinAcpLane(this, ctx, { onRawStdoutLine: options?.onRawStdoutLine });
  }

  spawn(ctx: AdapterLaunchContext): Promise<SpawnedProcess> {
    return spawnAcpCliProcess(ctx, "devin", ["acp", "--process-model", "in-process"], {
      spawnProcess: this.spawnProcess,
    });
  }
}
