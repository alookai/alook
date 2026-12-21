import { createStubComputerProvider } from "./stub.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

export function createMacosComputerProvider(_options: ComputerProviderOptions = {}): ComputerProvider {
  return createStubComputerProvider("macos", {
    code: "helper_unavailable",
    message: "macOS native accessibility helper is not yet wired.",
    hint: "Provide the macOS Swift helper or pass options.helperPaths.macos.",
  });
}
