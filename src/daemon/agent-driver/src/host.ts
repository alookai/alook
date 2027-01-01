/** Stable host-integration boundary for daemon/runtime embedders. */
export type * from "./public-contract.js";
export { createAgentDriverSdk as createBuiltinAgentDriverSdk } from "./sdk.js";
export { createDefaultAgentDriverHost } from "./host/default-host.js";
export {
  claudeKeychainServiceName,
  createBuiltinProviderQuotaReader,
  decodeMacKeychainSecret,
  readBuiltinProviderQuota,
  readCodexQuota,
  supportsBuiltinQuotaPolling,
  UNAUTHORIZED_QUOTA_BACKOFF_MS,
  type BuiltinProviderQuotaReader,
  type CodexQuotaReadOptions,
} from "./provider-quota.js";
export type { QuotaReadOptions } from "./internal/quota-reader.js";
export {
  redactPemPrivateKeys,
  scrubDriverErrorMessage as scrubAgentDriverDiagnosticText,
} from "./internal/errors.js";
export { killProcessTree, spawnAgentProcess } from "./internal/kill-tree.js";
export {
  assertSafeWindowsShellArgs,
  collectBoundedChildOutput,
  quoteWindowsShimCommand,
  resolveClaudeCommand,
  resolveCliBinary,
  resolveSpawnSpec,
  scrubbedProbeEnv,
  type BoundedChildOutputOptions,
  type BoundedChildOutputResult,
} from "./internal/probe.js";
export { resolveCodexCommand } from "./adapters/codex/command.js";
export { resolveCodexHomeRootFromEnv } from "./adapters/codex/home.js";
export { getObservedCodexAccountEmail } from "./adapters/codex/normalizer.js";
export { readEnvCaseInsensitive } from "./internal/utils.js";
export { writeCliLink } from "./internal/cli-link.js";
export { applyNonInteractiveGitEnv } from "./internal/spawn-env.js";
export { agySpawnSpec } from "./adapters/agy/probe.js";
export { agyAppDataDir, agyConfiguredGeminiDir, isAgyVersionAtLeast } from "./adapters/agy/execution.js";
export { classifyDevinRateLimitError } from "./adapters/devin/rate-limit.js";
export {
  classifyClaudeError,
  parseClaudeRateLimitEvent,
  parseClaudeResetTime,
  type ClaudeErrorClassification,
  type ClaudeRateLimitHint,
} from "./adapters/claude/rate-limit.js";
export { detectInstallMethod, detectRuntimeInstallInfo, type RuntimeInstallInfo } from "./sdk.js";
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
