import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  ComputerError,
  isComputerError,
  isComputerErrorCode,
  type ComputerActionCommitment,
  type ComputerActionKind,
  type ComputerActionResult,
  type ComputerAppInfo,
  type CaptureDisplayParams,
  type ComputerCapabilities,
  type ComputerClipboardReadResult,
  type ComputerClipboardWriteResult,
  type ComputerDisplayCaptureResult,
  type ComputerPermissionState,
  type ComputerPlatform,
  type ComputerSnapshot,
  type ComputerWindowInfo,
  type LaunchAppParams,
  type ListWindowsParams,
  type ObserveParams,
  type ReadClipboardParams,
  type WriteClipboardParams,
} from "../contract.js";
import {
  createNdjsonProcessHost,
  DEFAULT_IDLE_TIMEOUT_MS,
  resolveNativeAssetPath,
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

interface CapabilitiesOverrides {
  actions?: Partial<ComputerCapabilities["actions"]>;
  observation?: Partial<ComputerCapabilities["observation"]>;
  background?: Partial<ComputerCapabilities["background"]>;
}

export function makeCapabilities(
  platform: ComputerPlatform,
  overrides: CapabilitiesOverrides = {},
): ComputerCapabilities {
  return {
    platform,
    actions: {
      click: true, setValue: true, typeText: true, typeTextElement: true,
      pressKey: true, hotkey: true, scroll: true, hover: true, drag: true,
      clipboard: true, windowAction: true, launchApp: true, secondaryAction: true,
      ...overrides.actions,
    },
    observation: {
      accessibilityTree: true, treeDiff: true, screenshots: true, disabledState: true,
      ...overrides.observation,
    },
    background: {
      semanticActions: true, pointer: false, keyboard: false,
      ...overrides.background,
    },
  };
}

export interface NdjsonTransport {
  readonly isRunning: boolean;
  readonly pid: number | undefined;
  call<TReq, TRes = unknown>(request: TReq, options?: { replayable?: boolean; timeoutMs?: number }): Promise<TRes>;
  dispose(): Promise<void>;
}

interface NdjsonComputerProviderConfig {
  platform: ComputerPlatform;
  capabilities: () => ComputerCapabilities;
  resolveSpawn: () => HelperSpawnSpec;
  peekHelperPath: () => string | undefined;
  options: ComputerProviderOptions;
  hostFactory?: (options: NdjsonProcessHostOptions) => NdjsonTransport;
}

export interface ScriptedNdjsonProviderConfig {
  platform: ComputerPlatform;
  assetPath: string;
  capabilities: () => ComputerCapabilities;
  buildSpawn: (scriptPath: string) => HelperSpawnSpec;
  options: ComputerProviderOptions;
  hooks?: {
    resolveSpawn?: () => HelperSpawnSpec;
    hostFactory?: (options: NdjsonProcessHostOptions) => NdjsonProcessHost;
  };
}

export function resolveScriptHelperPath(
  platform: ComputerPlatform,
  assetPath: string,
  options: ComputerProviderOptions = {},
): string {
  const explicit = options.helperPaths?.[platform]?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    if (!existsSync(resolved)) {
      throw new ComputerError(
        "helper_unavailable",
        `Configured ${platform} helper script was not found: "${resolved}".`,
        `Check options.helperPaths.${platform} or omit it to use the bundled ${assetPath}.`,
      );
    }
    return resolved;
  }
  return resolveNativeAssetPath(assetPath, { assetsDir: options.assetsDir });
}

export function createScriptedNdjsonProvider(config: ScriptedNdjsonProviderConfig): ComputerProvider {
  const resolveSpawn = config.hooks?.resolveSpawn ?? (() => config.buildSpawn(resolveScriptHelperPath(config.platform, config.assetPath, config.options)));
  const peekHelperPath = (): string | undefined => {
    try {
      return config.hooks?.resolveSpawn
        ? config.hooks.resolveSpawn().helperPath
        : resolveScriptHelperPath(config.platform, config.assetPath, config.options);
    } catch {
      return undefined;
    }
  };
  return createNdjsonComputerProvider({
    platform: config.platform,
    capabilities: config.capabilities,
    resolveSpawn,
    peekHelperPath,
    options: config.options,
    hostFactory: config.hooks?.hostFactory,
  });
}

interface HelperEnvelope {
  ok?: unknown;
  result?: unknown;
  error?: unknown;
  code?: unknown;
  hint?: unknown;
  details?: unknown;
}

const VALID_COMMITMENTS = new Set<string>(["committed", "not_committed", "unproven"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unwrapHelperResponse<T>(raw: unknown, operation: string): T {
  if (!isPlainRecord(raw)) {
    throw new ComputerError("helper_unavailable", `Helper returned non-object response for "${operation}".`);
  }
  const envelope = raw as HelperEnvelope;
  if (envelope.ok === true) return envelope.result as T;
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
  const { committed: rawCommitted, ...rest } = result;
  const validCommitted = typeof rawCommitted === "string" && VALID_COMMITMENTS.has(rawCommitted)
    ? (rawCommitted as ComputerActionCommitment)
    : undefined;
  return {
    ...rest,
    action: kind,
    delivery,
    effect,
    ...(validCommitted !== undefined ? { committed: validCommitted } : {}),
  };
}

export function createNdjsonComputerProvider(config: NdjsonComputerProviderConfig): ComputerProvider {
  let host: NdjsonTransport | null = null;
  const createHost = config.hostFactory ?? createNdjsonProcessHost;

  const ensureHost = (): NdjsonTransport => {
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

  const invoke = async <T>(operation: string, payload: Record<string, unknown>, replayable: boolean): Promise<T> => {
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
    action: async <K extends ComputerActionKind>(kind: K, params: ComputerProviderActionMap[K]): Promise<ComputerActionResult> =>
      normalizeActionResult(kind, await invoke<ComputerActionResult>(kind, { op: "action", kind, params }, false)),
    readClipboard: (params?: ReadClipboardParams) =>
      invoke<ComputerClipboardReadResult>("readClipboard", { op: "readClipboard", params: params ?? {} }, true),
    writeClipboard: (params: WriteClipboardParams) =>
      invoke<ComputerClipboardWriteResult>("writeClipboard", { op: "writeClipboard", params }, false),
    captureDisplay: (params?: CaptureDisplayParams) =>
      invoke<ComputerDisplayCaptureResult>("captureDisplay", { op: "captureDisplay", params: params ?? {} }, true),
    dispose: async (): Promise<void> => {
      const current = host;
      host = null;
      if (current) await current.dispose();
    },
  };
}
