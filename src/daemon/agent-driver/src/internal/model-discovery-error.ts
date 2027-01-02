import type { ModelDiscoveryError, ModelDiscoveryFailureReason } from "../contract.js";
import { DiscoveryProcessError } from "./discovery-process.js";

/** Dedicated POSIX budget for `includeModels: true` probes (fits inside Web 15s cap). */
export const MODEL_DISCOVERY_PROBE_TIMEOUT_MS = 12_000;
/** Direct-spawn Windows budget for `includeModels: true` (`opencode`/`claude`). */
export const WINDOWS_DIRECT_MODEL_DISCOVERY_PROBE_TIMEOUT_MS = 15_000;
const MIN_REMAINING_MODEL_DISCOVERY_TIMEOUT_MS = 1_000;

const SPAWN_ERRNO_PREFIX_RE =
  /^(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ENOEXEC|EINVAL|EAGAIN|EMFILE|ENFILE|ENOMEM|UNKNOWN(?:_|$))/;

const MODEL_DISCOVERY_ERROR_MESSAGES: Readonly<Record<ModelDiscoveryFailureReason, string>> = {
  timeout: "Model discovery timed out; retry the request.",
  exit_nonzero: "Model discovery command exited with an error.",
  spawn_error: "Model discovery command could not be started.",
  output_limit: "Model discovery output exceeded the size limit.",
  parse_empty: "No models were returned by the runtime.",
  protocol_error: "Model discovery received an invalid runtime response.",
  auth_required: "Runtime authentication is required before loading models.",
  probe_failed: "Couldn't load models for this AI agent.",
};

export function computeRemainingModelDiscoveryTimeoutMs(
  startedAtMs: number,
  platform: NodeJS.Platform = process.platform,
  nowMs: number = Date.now(),
): number {
  const budget = platform === "win32"
    ? WINDOWS_DIRECT_MODEL_DISCOVERY_PROBE_TIMEOUT_MS
    : MODEL_DISCOVERY_PROBE_TIMEOUT_MS;
  const elapsed = Math.max(0, nowMs - startedAtMs);
  return Math.max(MIN_REMAINING_MODEL_DISCOVERY_TIMEOUT_MS, budget - elapsed);
}

export function makeModelDiscoveryError(
  prefix: string,
  reason: ModelDiscoveryFailureReason,
): ModelDiscoveryError {
  const normalized = prefix
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const safePrefix = normalized || "model";
  const code = reason === "parse_empty"
    ? `${safePrefix}_catalog_empty`
    : reason === "probe_failed"
      ? `${safePrefix}_probe_failed`
      : `${safePrefix}_probe_${reason}`;
  return {
    reason,
    code,
    message: MODEL_DISCOVERY_ERROR_MESSAGES[reason],
  };
}

export function classifyCommandOutputProbeError(
  prefix: string,
  rawError: string,
): ModelDiscoveryError {
  let reason: ModelDiscoveryFailureReason;
  if (rawError === "ETIMEDOUT") {
    reason = "timeout";
  } else if (rawError === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    reason = "output_limit";
  } else if (/^\d+$/.test(rawError) || /^SIG[A-Z0-9]+$/.test(rawError)) {
    reason = "exit_nonzero";
  } else if (rawError === "unsafe_windows_shell_args" || SPAWN_ERRNO_PREFIX_RE.test(rawError)) {
    reason = "spawn_error";
  } else {
    reason = "probe_failed";
  }
  return makeModelDiscoveryError(prefix, reason);
}

export function classifyDiscoveryProcessError(
  prefix: string,
  error: unknown,
): ModelDiscoveryError {
  const code = error instanceof DiscoveryProcessError ? error.code : undefined;
  let reason: ModelDiscoveryFailureReason;
  if (code === "timeout") {
    reason = "timeout";
  } else if (code === "output_limit") {
    reason = "output_limit";
  } else if (
    code === "transport_unavailable"
    || code === "write_failed"
    || code === "transport_failed"
    || code === "process_failed"
    || code === "request_failed"
  ) {
    reason = "protocol_error";
  } else {
    reason = "probe_failed";
  }
  return makeModelDiscoveryError(prefix, reason);
}
