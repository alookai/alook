import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ComputerError, type ComputerCapabilities, type ComputerEnv } from "../contract.js";
import { resolveNativeAssetPath, type NdjsonProcessHost, type NdjsonProcessHostOptions } from "../host-process.js";
import { createNdjsonComputerProvider, type HelperSpawnSpec } from "./ndjson-provider.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

const WINDOWS_RUNTIME_ASSET = "windows/runtime.ps1";

export function windowsCapabilities(): ComputerCapabilities {
  return {
    platform: "windows",
    actions: {
      click: true,
      setValue: true,
      typeText: true,
      typeTextElement: true,
      pressKey: true,
      hotkey: true,
      scroll: true,
      launchApp: true,
      secondaryAction: true,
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

export function resolveWindowsPowerShellCommand(env: ComputerEnv = process.env): string {
  const configured = env.POWERSHELL_PATH?.trim() || env.PWSH_PATH?.trim();
  if (configured) return configured;
  return "powershell.exe";
}

export function resolveWindowsHelperScriptPath(options: ComputerProviderOptions = {}): string {
  const explicit = options.helperPaths?.windows?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    if (!existsSync(resolved)) {
      throw new ComputerError(
        "helper_unavailable",
        `Configured Windows helper script was not found: "${resolved}".`,
        "Check options.helperPaths.windows or omit it to use the bundled windows/runtime.ps1.",
      );
    }
    return resolved;
  }
  return resolveNativeAssetPath(WINDOWS_RUNTIME_ASSET, { assetsDir: options.assetsDir });
}

export function buildWindowsHelperSpawnSpec(options: ComputerProviderOptions = {}): HelperSpawnSpec {
  const scriptPath = resolveWindowsHelperScriptPath(options);
  const command = resolveWindowsPowerShellCommand(options.env ?? process.env);
  return {
    command,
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
  const peekHelperPath = (): string | undefined => {
    try {
      return hooks.resolveSpawn ? hooks.resolveSpawn().helperPath : resolveWindowsHelperScriptPath(options);
    } catch {
      return undefined;
    }
  };

  return createNdjsonComputerProvider({
    platform: "windows",
    capabilities: windowsCapabilities,
    resolveSpawn: hooks.resolveSpawn ?? (() => buildWindowsHelperSpawnSpec(options)),
    peekHelperPath,
    options,
    hostFactory: hooks.hostFactory,
  });
}

export function createWindowsComputerProvider(options: ComputerProviderOptions = {}): ComputerProvider {
  return createWindowsComputerProviderWithHooks(options);
}
