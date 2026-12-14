/** Stable host-integration boundary for daemon/runtime embedders. */
export type * from "./public-contract.js";
export { createAgentDriverSdk as createBuiltinAgentDriverSdk } from "./sdk.js";
export { createDefaultAgentDriverHost } from "./host/default-host.js";
export {
  readBuiltinProviderQuota,
  supportsBuiltinQuotaPolling,
  UNAUTHORIZED_QUOTA_BACKOFF_MS,
  type BuiltinProviderQuotaReader,
} from "./provider-quota.js";
export { scrubDriverErrorMessage as scrubAgentDriverDiagnosticText } from "./internal/errors.js";
export {
  captureBuiltinBackendBinaryFingerprint,
  computeBinaryFingerprint,
  detectRuntimeInstallProvenance,
  inspectBuiltinBackendInstallProvenance,
  isLightweightProbeableBackend,
  probeBuiltinBackendLightweightAsync,
  resolveBuiltinBackendExecutableNoSubprocess,
  resolveBuiltinBackendExecutablePath,
  type BinaryFingerprintSnapshot,
  type BinaryProbeFs,
  type InspectRuntimeInstallOptions,
  type RuntimeInstallProvenance,
  type RuntimeProvenanceDeps,
} from "./runtime-install.js";
export type {
  AgentDriverHost,
  CreateAgentDriverSdkOptions,
  DefaultAgentDriverHostOptions,
  DeliveryBatchPreparationContext,
  PrepareExecutionInput,
  PrepareExecutionResult,
  PreparedExecutionResource,
  RawOutputEvent,
} from "./contract.js";
