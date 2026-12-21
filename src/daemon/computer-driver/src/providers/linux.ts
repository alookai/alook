import { createStubComputerProvider } from "./stub.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

export function createLinuxComputerProvider(_options: ComputerProviderOptions = {}): ComputerProvider {
  return createStubComputerProvider("linux", {
    code: "helper_unavailable",
    message: "Linux AT-SPI2 accessibility helper is not yet wired.",
    hint: "Provide the Linux Python AT-SPI2 runtime or pass options.helperPaths.linux.",
  });
}
