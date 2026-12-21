import { createStubComputerProvider } from "./stub.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

export function createWindowsComputerProvider(_options: ComputerProviderOptions = {}): ComputerProvider {
  return createStubComputerProvider("windows", {
    code: "helper_unavailable",
    message: "Windows UI Automation helper is not yet wired.",
    hint: "Provide the Windows PowerShell UIA runtime or pass options.helperPaths.windows.",
  });
}
