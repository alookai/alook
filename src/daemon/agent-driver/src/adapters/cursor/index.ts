/**
 * Cursor driver — persistent Agent Client Protocol (ACP) over stdio.
 *
 * One `cursor-agent acp` process owns one physical Cursor session. A root
 * prompt establishes the stable terminal owner; busy input steers through a
 * concurrent `session/prompt` with its own JSON-RPC request id. Superseded
 * responses settle only their own request, and only the current prompt can
 * emit the root terminal.
 */
import type {
  AdapterLaunchContext,
  BackendAdapter,
  ProbeResult,
  RuntimeLane,
  RuntimeLaneOpenOptions,
  SpawnedProcess,
} from "../../internal/adapter.js";
import { spawnAcpCliProcess } from "../../internal/acp-lane-helpers.js";
import { makeModelDiscoveryError } from "../../internal/model-discovery-error.js";
import { probeCliRuntimeAsync } from "../../internal/probe.js";
import { CursorAcpLane, type CursorAcpProcessFactory } from "./acp-lane.js";
import { CURSOR_ACP_ARGS, probeCursorAcpCatalogWithResult } from "./catalog-probe.js";
import type { RuntimeReasoningCatalog } from "../../contract.js";
import { discoverCursorRecentContext } from "./recent-context.js";

export class CursorDriver implements BackendAdapter, CursorAcpProcessFactory {
  readonly id = "cursor";
  readonly modelCatalogOrigin = "native_report" as const;
  readonly instructionDelivery = { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] } as const;
  readonly execution = {
    lifetime: "session",
    transport: { kind: "stdio_rpc", protocol: "cursor.acp.v1" },
    wakeStart: "immediate",
    terminalOwnership: "transport_request",
  } as const;

  discoverRecentContext(request: Parameters<typeof discoverCursorRecentContext>[0]) {
    return discoverCursorRecentContext(request);
  }

  constructor(
    private readonly catalogProbe?: (command?: string) => Promise<RuntimeReasoningCatalog | undefined>,
  ) {}

  async probe(command?: string, includeModels = true): Promise<ProbeResult> {
    const result = await probeCliRuntimeAsync("cursor-agent", {}, command);
    if (result.status !== "healthy") return result;
    if (!includeModels) return result;
    if (!this.catalogProbe) {
      const catalog = await probeCursorAcpCatalogWithResult(command);
      return {
        ...result,
        reasoning: catalog.reasoning,
        ...(catalog.modelDiscoveryError ? { modelDiscoveryError: catalog.modelDiscoveryError } : {}),
      };
    }
    try {
      const reasoning = await this.catalogProbe(command);
      return {
        ...result,
        reasoning,
        ...(!reasoning ? { modelDiscoveryError: makeModelDiscoveryError("cursor_model", "parse_empty") } : {}),
      };
    } catch (error) {
      const isTimeout = error instanceof Error && /ETIMEDOUT|timeout/i.test(error.message);
      return {
        ...result,
        reasoning: undefined,
        modelDiscoveryError: makeModelDiscoveryError("cursor_model", isTimeout ? "timeout" : "probe_failed"),
      };
    }
  }

  async openLane(ctx: AdapterLaunchContext, options?: RuntimeLaneOpenOptions): Promise<RuntimeLane> {
    return new CursorAcpLane(this, ctx, { onRawStdoutLine: options?.onRawStdoutLine });
  }

  spawn(ctx: AdapterLaunchContext): Promise<SpawnedProcess> {
    return spawnAcpCliProcess(ctx, "cursor-agent", CURSOR_ACP_ARGS);
  }
}
