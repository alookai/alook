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

function buildWindowsSpawnForPath(scriptPath: string, env: ComputerEnv): HelperSpawnSpec {
  return {
    command: resolveWindowsPowerShellCommand(env),
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Serve"],
    helperPath: scriptPath,
  };
}

export function buildWindowsHelperSpawnSpec(options: ComputerProviderOptions = {}): HelperSpawnSpec {
  return buildWindowsSpawnForPath(resolveWindowsHelperScriptPath(options), options.env ?? process.env);
}

interface WindowsProviderTestHooks {
  resolveSpawn?: () => HelperSpawnSpec;
  hostFactory?: (options: NdjsonProcessHostOptions) => NdjsonProcessHost;
}

export function createWindowsComputerProviderWithHooks(
  options: ComputerProviderOptions = {},
  hooks: WindowsProviderTestHooks = {},
): ComputerProvider {
  const env = options.env ?? process.env;
  return createScriptedNdjsonProvider({
    platform: "windows",
    assetPath: WINDOWS_RUNTIME_ASSET,
    capabilities: windowsCapabilities,
    buildSpawn: (scriptPath) => buildWindowsSpawnForPath(scriptPath, env),
    options,
    hooks,
  });
}

export function createWindowsComputerProvider(options: ComputerProviderOptions = {}): ComputerProvider {
  return createWindowsComputerProviderWithHooks(options);
}
