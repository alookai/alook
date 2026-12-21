export const PROVIDER_AUTHOR_CONTRACT_VERSION = 1 as const;

export * from "./contract.js";
export { createComputerDriverWithProvider } from "./driver.js";
export type { CreateComputerDriverWithProviderOptions } from "./driver.js";
export type { ComputerProvider, ComputerProviderActionMap, ComputerProviderOptions } from "./providers/types.js";
export {
  createNdjsonComputerProvider, createScriptedNdjsonProvider, makeCapabilities,
} from "./providers/ndjson-provider.js";
export type { HelperSpawnSpec, ScriptedNdjsonProviderConfig } from "./providers/ndjson-provider.js";
export { createBuiltinComputerProvider, resolveHostPlatform } from "./providers/registry.js";
export {
  createNdjsonProcessHost, DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_KILL_GRACE_MS,
  DEFAULT_MAX_BUFFER_BYTES, DEFAULT_REDACTED_ENV_PATTERNS, DEFAULT_REQUEST_TIMEOUT_MS,
  defaultCacheDir, ensureOwnedPrivateDir, getNativeAssetCandidates, isValidExternalPid,
  NdjsonProcessHost, resolveNativeAssetPath, resolvePrebuiltHelperPath,
  sanitizeChildEnv, verifyOwnedRegularFile,
} from "./host-process.js";
export type {
  NdjsonCallOptions, NdjsonProcessHostOptions, ResolveNativeAssetOptions,
  ResolvePrebuiltHelperOptions, SanitizeChildEnvOptions,
} from "./host-process.js";
export {
  assertAppAllowed, assertKeyComboAllowed, assertNotSecurityPrompt,
  isBlockedApp, isBlockedSystemShortcut, isSecurityPromptApp,
  maskSensitiveValue, normalizeKeyCombo, REDACTED_VALUE, stripControlAndFormatChars,
} from "./safety.js";
export type { AppBlockTarget } from "./safety.js";
export {
  ComputerTreeBaselines, DEFAULT_BASELINE_MAX_WINDOWS, DEFAULT_BASELINE_TTL_MS,
  filterTreeText, MAX_DIFF_TO_FULL_RATIO, NO_TREE_CHANGE_MESSAGE, parseTreeLines,
} from "./tree.js";
export type {
  ComputerTreeBaselinesOptions, FilteredTreeResult, FilterTreeOptions, ParsedTreeLine,
} from "./tree.js";
