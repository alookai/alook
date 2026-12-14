import type { BuiltinBackendId } from "./contract.js";
import { resolveCodexCommand } from "./adapters/codex/command.js";
import { resolvePiSdkPackageDir } from "./adapters/pi/paths.js";
import {
  resolveClaudeCommand,
  resolveCommandOnPath,
  resolveUserLocalCliFallback,
  type ProbeDeps,
} from "./internal/probe.js";
import {
  detectRuntimeInstallProvenance,
  type RuntimeInstallProvenance,
  type RuntimeProvenanceDeps,
} from "./internal/runtime-provenance.js";

export {
  detectRuntimeInstallProvenance,
  type RuntimeInstallProvenance,
  type RuntimeProvenanceDeps,
} from "./internal/runtime-provenance.js";

export interface InspectRuntimeInstallOptions extends ProbeDeps, Omit<RuntimeProvenanceDeps, "homeDir" | "env"> {
  readonly command?: string;
}

export function resolveBuiltinBackendExecutablePath(
  backendId: BuiltinBackendId,
  options: InspectRuntimeInstallOptions = {},
): string | null {
  const explicit = options.command?.trim();
  const platform = options.platform ?? process.platform;
  switch (backendId) {
    case "claude":
      return explicit || resolveClaudeCommand(options);
    case "codex-cli":
      return resolveCodexCommand(explicit, options, platform, "codex-cli") ?? null;
    case "codex-app":
      return resolveCodexCommand(explicit, options, platform, "codex-app") ?? null;
    case "opencode":
      return explicit
        || resolveCommandOnPath("opencode", options)
        || resolveUserLocalCliFallback("opencode", options, platform);
    case "cursor":
      return explicit
        || resolveCommandOnPath("cursor-agent", options)
        || resolveUserLocalCliFallback("cursor-agent", options, platform);
    case "grok":
      return explicit || resolveCommandOnPath("grok", options);
    case "agy":
      return explicit || resolveCommandOnPath("agy", options);
    case "pi": {
      const binPath = resolveCommandOnPath("pi", options);
      if (!binPath) return null;
      return resolvePiSdkPackageDir(options) ? binPath : null;
    }
    case "qoder":
    case "copilot":
    case "cursor-sdk":
    case "pi-durable":
      return null;
  }
}

export function inspectBuiltinBackendInstallProvenance(
  backendId: BuiltinBackendId,
  options: InspectRuntimeInstallOptions = {},
): RuntimeInstallProvenance {
  const resolvedPath = resolveBuiltinBackendExecutablePath(backendId, options);
  return detectRuntimeInstallProvenance(backendId, resolvedPath, options);
}
