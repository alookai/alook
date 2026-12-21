import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ComputerError, type ComputerCapabilities, type ComputerEnv } from "../contract.js";
import { resolveNativeAssetPath, type NdjsonProcessHost, type NdjsonProcessHostOptions } from "../host-process.js";
import { createNdjsonComputerProvider, type HelperSpawnSpec } from "./ndjson-provider.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

const LINUX_RUNTIME_ASSET = "linux/runtime.py";

export function isLinuxWaylandSession(env: ComputerEnv = process.env): boolean {
  return Boolean(env.WAYLAND_DISPLAY?.trim());
}

export function linuxCapabilities(env: ComputerEnv = process.env): ComputerCapabilities {
  const wayland = isLinuxWaylandSession(env);
  return {
    platform: "linux",
    actions: {
      click: true,
      setValue: true,
      typeText: !wayland,
      typeTextElement: true,
      pressKey: !wayland,
      hotkey: !wayland,
      scroll: !wayland,
      launchApp: true,
      secondaryAction: !wayland,
    },
    observation: {
      accessibilityTree: true,
      treeDiff: true,
      screenshots: true,
      disabledState: true,
    },
    background: {
      semanticActions: true,
      pointer: false,
      keyboard: false,
    },
  };
}

export function resolveLinuxPythonCommand(env: ComputerEnv = process.env): string {
  const configured = env.PYTHON3_PATH?.trim();
  if (configured) return configured;
  return "python3";
}

export function resolveLinuxHelperScriptPath(options: ComputerProviderOptions = {}): string {
  const explicit = options.helperPaths?.linux?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    if (!existsSync(resolved)) {
      throw new ComputerError(
        "helper_unavailable",
        `Configured Linux helper script was not found: "${resolved}".`,
        "Check options.helperPaths.linux or omit it to use the bundled linux/runtime.py.",
      );
    }
    return resolved;
  }
  return resolveNativeAssetPath(LINUX_RUNTIME_ASSET, { assetsDir: options.assetsDir });
}

export function buildLinuxHelperSpawnSpec(options: ComputerProviderOptions = {}): HelperSpawnSpec {
  const scriptPath = resolveLinuxHelperScriptPath(options);
  const command = resolveLinuxPythonCommand(options.env ?? process.env);
  return {
    command,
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
  const peekHelperPath = (): string | undefined => {
    try {
      return hooks.resolveSpawn ? hooks.resolveSpawn().helperPath : resolveLinuxHelperScriptPath(options);
    } catch {
      return undefined;
    }
  };

  return createNdjsonComputerProvider({
    platform: "linux",
    capabilities: () => linuxCapabilities(env),
    resolveSpawn: hooks.resolveSpawn ?? (() => buildLinuxHelperSpawnSpec(options)),
    peekHelperPath,
    options,
    hostFactory: hooks.hostFactory,
  });
}

export function createLinuxComputerProvider(options: ComputerProviderOptions = {}): ComputerProvider {
  return createLinuxComputerProviderWithHooks(options);
}
