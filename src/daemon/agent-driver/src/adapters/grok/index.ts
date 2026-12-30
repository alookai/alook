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
import { GrokAcpLane, type GrokAcpProcessFactory } from "./acp-lane.js";
import { probeGrokAcpCatalog, type GrokAcpProbeResult } from "./catalog-probe.js";
import { discoverGrokRecentContext } from "./recent-context.js";

export class GrokDriver implements BackendAdapter, GrokAcpProcessFactory {
  readonly id = "grok";
  readonly modelCatalogOrigin = "native_report" as const;
  readonly instructionDelivery = { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] } as const;
  readonly execution = {
    lifetime: "session",
    transport: { kind: "stdio_rpc", protocol: "grok.acp.v1" },
    wakeStart: "immediate",
    terminalOwnership: "transport_request",
  } as const;

  discoverRecentContext(request: Parameters<typeof discoverGrokRecentContext>[0]) {
    return discoverGrokRecentContext(request);
  }

  constructor(
    private readonly catalogProbe: (command?: string, options?: { includeModels?: boolean }) => Promise<GrokAcpProbeResult> = probeGrokAcpCatalog,
    private readonly spawnProcess: AcpCliSpawnFn = spawnAgentProcess,
  ) {}

  async probe(command?: string, includeModels = true) {
    const result = await probeCliRuntimeAsync("grok", {}, command);
    if (result.status !== "healthy") return result;
    let acpProbe: GrokAcpProbeResult;
    try {
      acpProbe = includeModels
        ? await this.catalogProbe(command)
        : await this.catalogProbe(command, { includeModels: false });
    } catch {
      acpProbe = { status: "unhealthy", lastError: "grok_acp_probe_failed" };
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
    return new GrokAcpLane(this, ctx, { onRawStdoutLine: options?.onRawStdoutLine });
  }

  spawn(ctx: AdapterLaunchContext): Promise<SpawnedProcess> {
    return spawnAcpCliProcess(ctx, "grok", ["agent", "--no-leader", "stdio"], {
      envOverrides: { GROK_DISABLE_AUTOUPDATER: "1" },
      spawnProcess: this.spawnProcess,
    });
  }
}
