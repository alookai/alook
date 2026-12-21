import {
  ComputerError, type ComputerCapabilities, type ComputerErrorCode,
  type ComputerPermissionState, type ComputerPlatform,
} from "../contract.js";
import type { ComputerProvider } from "./types.js";

export function emptyCapabilities(platform: ComputerPlatform): ComputerCapabilities {
  return {
    platform,
    actions: {
      click: false, setValue: false, typeText: false, typeTextElement: false,
      pressKey: false, hotkey: false, scroll: false, launchApp: false, secondaryAction: false,
    },
    observation: { accessibilityTree: false, treeDiff: false, screenshots: false, disabledState: false },
    background: { semanticActions: false, pointer: false, keyboard: false },
  };
}

export interface StubProviderConfig {
  code?: Extract<ComputerErrorCode, "unsupported_platform" | "helper_unavailable">;
  message?: string;
  hint?: string;
}

export function createStubComputerProvider(platform: ComputerPlatform, config: StubProviderConfig = {}): ComputerProvider {
  const code = config.code ?? "helper_unavailable";
  const message = config.message ?? `Native ${platform} provider is not available in this build.`;
  const hint = config.hint ?? `Install or configure the native ${platform} accessibility helper.`;
  const rejectUnavailable = () => Promise.reject(new ComputerError(code, message, hint));

  return {
    platform,
    capabilities: () => emptyCapabilities(platform),
    permissions: () =>
      Promise.resolve([
        { id: "accessibility", granted: false, status: "unsupported", hint },
        { id: "screenshots", granted: false, status: "unsupported", hint },
      ] satisfies ComputerPermissionState[]),
    listApps: rejectUnavailable,
    launchApp: rejectUnavailable,
    listWindows: rejectUnavailable,
    getAppState: rejectUnavailable,
    action: rejectUnavailable,
    dispose: () => Promise.resolve(),
  };
}
