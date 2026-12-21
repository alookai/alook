import type { ComputerCapabilities, ComputerEnv } from "../contract.js";
import type { NdjsonProcessHost, NdjsonProcessHostOptions } from "../host-process.js";
import {
  createScriptedNdjsonProvider,
  makeCapabilities,
  resolveScriptHelperPath,
  type HelperSpawnSpec,
} from "./ndjson-provider.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

const LINUX_RUNTIME_ASSET = "linux/runtime.py";

export function isLinuxWaylandSession(env: ComputerEnv = process.env): boolean {
  return Boolean(env.WAYLAND_DISPLAY?.trim());
}

export function linuxCapabilities(env: ComputerEnv = process.env): ComputerCapabilities {
  const x11 = !isLinuxWaylandSession(env);
  return makeCapabilities("linux", {
    actions: { typeText: x11, pressKey: x11, hotkey: x11, scroll: x11, secondaryAction: x11 },
  });
}

export function resolveLinuxPythonCommand(env: ComputerEnv = process.env): string {
  return env.PYTHON3_PATH?.trim() || "python3";
}

export function resolveLinuxHelperScriptPath(options: ComputerProviderOptions = {}): string {
  return resolveScriptHelperPath("linux", LINUX_RUNTIME_ASSET, options);
}

export function buildLinuxHelperSpawnSpec(options: ComputerProviderOptions = {}): HelperSpawnSpec {
  const scriptPath = resolveLinuxHelperScriptPath(options);
  return {
    command: resolveLinuxPythonCommand(options.env ?? process.env),
    args: ["-u", scriptPath, "--serve"],
    helperPath: scriptPath,
  };
}

interface LinuxProviderTestHooks {
  resolveSpawn?: () => HelperSpawnSpec;
  hostFactory?: (options: NdjsonProcessHostOptions) => NdjsonProcessHost;
}

export function createLinuxComputerProviderWithHooks(
  options: ComputerProviderOptions = {},
  hooks: LinuxProviderTestHooks = {},
): ComputerProvider {
  const env = options.env ?? process.env;
  return createScriptedNdjsonProvider({
    platform: "linux",
    assetPath: LINUX_RUNTIME_ASSET,
    capabilities: () => linuxCapabilities(env),
    buildSpawn: (scriptPath) => ({
      command: resolveLinuxPythonCommand(env),
      args: ["-u", scriptPath, "--serve"],
      helperPath: scriptPath,
    }),
    options,
    hooks,
  });
}

export function createLinuxComputerProvider(options: ComputerProviderOptions = {}): ComputerProvider {
  return createLinuxComputerProviderWithHooks(options);
}
