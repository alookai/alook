import { ComputerError, type ComputerPlatform } from "../contract.js";
import { createLinuxComputerProvider } from "./linux.js";
import { createMacosComputerProvider } from "./macos.js";
import { createWindowsComputerProvider } from "./windows.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

export function resolveHostPlatform(nodePlatform: string = process.platform): ComputerPlatform {
  if (nodePlatform === "darwin") return "macos";
  if (nodePlatform === "win32") return "windows";
  if (nodePlatform === "linux") return "linux";
  throw new ComputerError(
    "unsupported_platform",
    `Unsupported operating system platform "${nodePlatform}".`,
    "Supported platforms are macOS (darwin), Windows (win32), and Linux (linux).",
  );
}

export function createBuiltinComputerProvider(options: ComputerProviderOptions = {}): ComputerProvider {
  const platform = options.platform ?? resolveHostPlatform();
  switch (platform) {
    case "macos":
      return createMacosComputerProvider(options);
    case "windows":
      return createWindowsComputerProvider(options);
    case "linux":
      return createLinuxComputerProvider(options);
  }
}
