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
  RuntimeLane,
  RuntimeLaneOpenOptions,
  SpawnedProcess,
} from "../../internal/adapter.js";
import { prepareCliTransport } from "../../internal/cli-transport.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { spawnAgentProcess } from "../../internal/kill-tree.js";
import {
  probeCliRuntimeAsync,
  resolveSpawnSpec,
} from "../../internal/probe.js";
import { CursorAcpLane, type CursorAcpProcessFactory } from "./acp-lane.js";
import { CURSOR_ACP_ARGS, probeCursorAcpCatalog } from "./catalog-probe.js";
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
    private readonly catalogProbe: (command?: string) => Promise<RuntimeReasoningCatalog | undefined> = probeCursorAcpCatalog,
  ) {}

  async probe(command?: string, includeModels = true) {
    const result = await probeCliRuntimeAsync("cursor-agent", {}, command);
    if (result.status !== "healthy") return result;
    if (!includeModels) return result;
    let reasoning: RuntimeReasoningCatalog | undefined;
    try {
      reasoning = await this.catalogProbe(command);
    } catch {
      reasoning = undefined;
    }
    return {
      ...result,
      reasoning,
    };
  }

  async openLane(ctx: AdapterLaunchContext, options?: RuntimeLaneOpenOptions): Promise<RuntimeLane> {
    return new CursorAcpLane(this, ctx, { onRawStdoutLine: options?.onRawStdoutLine });
  }

  async spawn(ctx: AdapterLaunchContext): Promise<SpawnedProcess> {
    const { spawnEnv } = await prepareCliTransport(ctx);
    const override = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig).command;
    const spec = resolveSpawnSpec("cursor-agent", [...CURSOR_ACP_ARGS], override);
    return {
      process: spawnAgentProcess(spec.command, spec.args, {
        cwd: ctx.workingDirectory,
        env: spawnEnv,
        shell: spec.shell,
      }),
    };
  }
}
