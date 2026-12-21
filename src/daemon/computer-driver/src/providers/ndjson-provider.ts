import {
  ComputerError,
  isComputerError,
  isComputerErrorCode,
  type ComputerActionKind,
  type ComputerActionResult,
  type ComputerAppInfo,
  type ComputerCapabilities,
  type ComputerPermissionState,
  type ComputerPlatform,
  type ComputerSnapshot,
  type ComputerWindowInfo,
  type LaunchAppParams,
  type ListWindowsParams,
  type ObserveParams,
} from "../contract.js";
import {
  createNdjsonProcessHost,
  DEFAULT_IDLE_TIMEOUT_MS,
  type NdjsonProcessHost,
  type NdjsonProcessHostOptions,
} from "../host-process.js";
import type { ComputerProvider, ComputerProviderActionMap, ComputerProviderOptions } from "./types.js";

export interface HelperSpawnSpec {
  command: string;
  args: readonly string[];
  helperPath: string;
  envOverrides?: Readonly<Record<string, string | undefined>>;
}

interface NdjsonComputerProviderConfig {
  platform: ComputerPlatform;
  capabilities: () => ComputerCapabilities;
  resolveSpawn: () => HelperSpawnSpec;
  peekHelperPath: () => string | undefined;
  options: ComputerProviderOptions;
  hostFactory?: (options: NdjsonProcessHostOptions) => NdjsonProcessHost;
}

interface HelperEnvelope {
  ok?: unknown;
  result?: unknown;
  error?: unknown;
  code?: unknown;
  hint?: unknown;
  details?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unwrapHelperResponse<T>(raw: unknown, operation: string): T {
  if (!isPlainRecord(raw)) {
    throw new ComputerError("helper_unavailable", `Helper returned non-object response for "${operation}".`);
  }
  const envelope = raw as HelperEnvelope;
  if (envelope.ok === true) {
    return envelope.result as T;
  }
  const code = isComputerErrorCode(envelope.code) ? envelope.code : "accessibility_error";
  const message =
    typeof envelope.error === "string" && envelope.error.trim().length > 0
      ? envelope.error
      : `Native helper failed during "${operation}".`;
  const hint = typeof envelope.hint === "string" && envelope.hint.trim().length > 0 ? envelope.hint : undefined;
  const details = isPlainRecord(envelope.details) ? envelope.details : undefined;
  throw new ComputerError(code, message, hint, details);
}

function normalizeActionResult(kind: ComputerActionKind, result: ComputerActionResult): ComputerActionResult {
  const delivery =
    result.delivery === "background" || result.delivery === "foreground" || result.delivery === "not_applicable"
      ? result.delivery
      : "foreground";
  const effect =
    result.effect === "confirmed" || result.effect === "partial" || result.effect === "unverifiable" || result.effect === "suspected_noop"
      ? result.effect
      : "unverifiable";
  return {
    ...result,
    action: kind,
    delivery,
    effect,
  };
}

export function createNdjsonComputerProvider(config: NdjsonComputerProviderConfig): ComputerProvider {
  let host: NdjsonProcessHost | null = null;
  const createHost = config.hostFactory ?? createNdjsonProcessHost;

  const ensureHost = (): NdjsonProcessHost => {
    if (host) return host;
    const spec = config.resolveSpawn();
    host = createHost({
      command: spec.command,
      args: spec.args,
      env: config.options.env,
      envOverrides: spec.envOverrides,
      redactEnvPatterns: config.options.redactEnvPatterns,
      idleTimeoutMs: config.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      requestTimeoutMs: config.options.requestTimeoutMs,
    });
    return host;
  };

  const invoke = async <T>(
    operation: string,
    payload: Record<string, unknown>,
    replayable: boolean,
  ): Promise<T> => {
    const raw = await ensureHost().call<Record<string, unknown>, unknown>(payload, { replayable });
    return unwrapHelperResponse<T>(raw, operation);
  };

  return {
    platform: config.platform,
    capabilities: config.capabilities,
    helperPath: config.peekHelperPath,
    permissions: async (): Promise<ComputerPermissionState[]> => {
      try {
        return await invoke<ComputerPermissionState[]>("permissions", { op: "permissions" }, true);
      } catch (err) {
        if (isComputerError(err) && (err.code === "helper_unavailable" || err.code === "unsupported_platform")) {
          const hint = err.hint ?? err.message;
          return [
            { id: "accessibility", granted: false, status: "unsupported", hint },
            { id: "screenshots", granted: false, status: "unsupported", hint },
          ];
        }
        throw err;
      }
    },
    listApps: () => invoke<ComputerAppInfo[]>("listApps", { op: "listApps" }, true),
    launchApp: (params: LaunchAppParams) => invoke<ComputerAppInfo>("launchApp", { op: "launchApp", params }, false),
    listWindows: (params: ListWindowsParams) => invoke<ComputerWindowInfo[]>("listWindows", { op: "listWindows", params }, true),
    getAppState: (params: ObserveParams) => invoke<ComputerSnapshot>("getAppState", { op: "getAppState", params }, true),
    action: async <K extends ComputerActionKind>(
      kind: K,
      params: ComputerProviderActionMap[K],
    ): Promise<ComputerActionResult> => {
      const result = await invoke<ComputerActionResult>(kind, { op: "action", kind, params }, false);
      return normalizeActionResult(kind, result);
    },
    dispose: async (): Promise<void> => {
      const current = host;
      host = null;
      if (current) await current.dispose();
    },
  };
}
