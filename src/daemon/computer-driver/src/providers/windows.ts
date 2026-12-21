import type { ComputerCapabilities, ComputerEnv } from "../contract.js";
import type { NdjsonProcessHost, NdjsonProcessHostOptions } from "../host-process.js";
import {
  createScriptedNdjsonProvider,
  makeCapabilities,
  resolveScriptHelperPath,
  type HelperSpawnSpec,
} from "./ndjson-provider.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

const WINDOWS_RUNTIME_ASSET = "windows/runtime.ps1";

export function windowsCapabilities(): ComputerCapabilities {
  return makeCapabilities("windows");
}

export function resolveWindowsPowerShellCommand(env: ComputerEnv = process.env): string {
  return env.POWERSHELL_PATH?.trim() || env.PWSH_PATH?.trim() || "powershell.exe";
}

export function resolveWindowsHelperScriptPath(options: ComputerProviderOptions = {}): string {
  return resolveScriptHelperPath("windows", WINDOWS_RUNTIME_ASSET, options);
}

export function buildWindowsHelperSpawnSpec(options: ComputerProviderOptions = {}): HelperSpawnSpec {
  const scriptPath = resolveWindowsHelperScriptPath(options);
  return {
    command: resolveWindowsPowerShellCommand(options.env ?? process.env),
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Serve"],
    helperPath: scriptPath,
  };
}

interface WindowsProviderTestHooks {
  resolveSpawn?: () => HelperSpawnSpec;
  hostFactory?: (options: NdjsonProcessHostOptions) => NdjsonProcessHost;
}

export function createWindowsComputerProviderWithHooks(
  options: ComputerProviderOptions = {},
  hooks: WindowsProviderTestHooks = {},
): ComputerProvider {
  return createScriptedNdjsonProvider({
    platform: "windows",
    assetPath: WINDOWS_RUNTIME_ASSET,
    capabilities: windowsCapabilities,
    buildSpawn: (scriptPath) => ({
      command: resolveWindowsPowerShellCommand(options.env ?? process.env),
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Serve"],
      helperPath: scriptPath,
    }),
    options,
    hooks,
  });
}

export function createWindowsComputerProvider(options: ComputerProviderOptions = {}): ComputerProvider {
  return createWindowsComputerProviderWithHooks(options);
}
