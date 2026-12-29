import type { AdapterLaunchContext, BackendAdapter, RuntimeLaneOpenOptions, SpawnedProcess } from "../../internal/adapter.js";
import { prepareCliTransport } from "../../internal/cli-transport.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { spawnAgentProcess } from "../../internal/kill-tree.js";
import { agyAppDataDir, agyStateHome } from "./execution.js";
import { AgyAcpLane } from "./acp-lane.js";
import { agySpawnSpec, probeAgy } from "./probe.js";

export class AgyDriver implements BackendAdapter<"agy"> {
  readonly id = "agy";
  readonly modelCatalogOrigin = "native_report" as const;
  readonly instructionDelivery = { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] } as const;
  readonly execution = {
    lifetime: "session", transport: { kind: "stdio_rpc", protocol: "agy.acp.v1" },
    wakeStart: "immediate", terminalOwnership: "transport_request",
  } as const;

  probe(command?: string, includeModels = true, options?: { readonly env?: NodeJS.ProcessEnv }) {
    return probeAgy(command, includeModels, options);
  }

  async openLane(ctx: AdapterLaunchContext<"agy">, options?: RuntimeLaneOpenOptions) {
    return new AgyAcpLane(this, ctx, { onRawStdoutLine: options?.onRawStdoutLine });
  }

  async spawn(ctx: AdapterLaunchContext): Promise<SpawnedProcess & { stateHome: string; appDataDir: string }> {
    const { spawnEnv } = await prepareCliTransport(ctx);
    const spec = agySpawnSpec(resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig).command);
    const stateHome = agyStateHome(spawnEnv, ctx.workingDirectory);
    const appDataDir = agyAppDataDir(spawnEnv);
    const args = [
      ...spec.args,
      "acp",
      "--process-per-session",
      "--gemini-dir",
      stateHome,
      "--app-data-dir",
      appDataDir,
    ];
    return {
      stateHome,
      appDataDir,
      process: spawnAgentProcess(spec.command, args, {
        cwd: ctx.workingDirectory,
        env: { ...spawnEnv, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
        shell: spec.shell,
      }),
    };
  }
}
