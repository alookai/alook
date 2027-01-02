import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AgentDriverSdk,
  BackendId,
  BackendInstallMethod,
  BackendProbe,
  BackendUpdateCapability,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  CapabilitiesOf,
  CreateAgentDriverSdkOptions,
  OpenSessionInput,
  OpenSessionResult,
  ProbeInput,
  RecentContextDiscoveryInput,
  RecentContextDiscoveryResult,
} from "./contract.js";
import {
  resolveCommandOnPath,
  resolveUserLocalCliFallback,
  type ProbeDeps,
} from "./internal/probe.js";
import { createDefaultAgentDriverHost } from "./host/default-host.js";
import {
  assertAdapterCompatibility,
  assertRegistrationShape,
  BUILTIN_BACKEND_IDS,
  createBuiltinAgentDriverRegistry,
  type AgentDriverRegistry,
} from "./registry.js";
import { LogicalAgentSession } from "./controller/logical-session.js";
import { scrubDriverError, scrubDriverErrorMessage, stableErrorCode } from "./internal/errors.js";
import { isValidRecentContextTopK, sanitizeRecentContextData } from "./internal/recent-context.js";

export interface RuntimeInstallInfo {
  readonly installMethod: BackendInstallMethod;
  readonly updateCapability: BackendUpdateCapability;
  readonly executablePath?: string;
}

interface DetectInstallMethodOptions {
  readonly platform?: NodeJS.Platform;
  readonly version?: string;
  readonly realpathSync?: (filePath: string) => string;
}

const APP_MANAGED = new Set<BuiltinBackendId>(["codex-app", "cursor-sdk"]);
const UPDATABLE_BIN: Partial<Record<BuiltinBackendId, string>> = {
  claude: "claude",
  "codex-cli": "codex",
  opencode: "opencode",
  pi: "pi",
  agy: "agy",
  grok: "grok",
  cursor: "cursor-agent",
  devin: "devin",
};
const SELF_UPDATABLE = new Set<BuiltinBackendId>([
  "claude",
  "codex-cli",
  "opencode",
  "agy",
  "grok",
  "cursor",
]);
const CODEX_MIN_SELF_UPDATE_VERSION = [0, 126, 0] as const;

function meetsMinVersion(version: string | undefined, min: readonly [number, number, number]): boolean {
  const m = version?.match(/(?:^|\D)(\d{1,15})\.(\d{1,15})\.(\d{1,15})(-[0-9A-Za-z.-]+)?/);
  if (!m) return false;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) {
    if (parts[i]! !== min[i]!) return parts[i]! > min[i]!;
  }
  return !m[4];
}

export function detectInstallMethod(
  backendId: BuiltinBackendId,
  execPath: string | null,
  opts: DetectInstallMethodOptions = {},
): RuntimeInstallInfo {
  if (APP_MANAGED.has(backendId)) return { installMethod: "app_managed", updateCapability: "app_managed" };
  if (!UPDATABLE_BIN[backendId] || !execPath) return { installMethod: "unknown", updateCapability: "manual" };

  const platform = opts.platform ?? process.platform;
  const realpathFn = opts.realpathSync ?? fs.realpathSync;
  let resolved: string;
  try {
    resolved = realpathFn(execPath);
  } catch {
    return { installMethod: "unknown", updateCapability: "manual" };
  }

  const execSlash = execPath.replace(/\\/g, "/");
  const resolvedSlash = resolved.replace(/\\/g, "/");
  if (/\.app(?:\/|$)/i.test(execSlash) || /\.app(?:\/|$)/i.test(resolvedSlash)) {
    return { installMethod: "app_managed", updateCapability: "app_managed" };
  }
  if (
    /\/node_modules\/\.bin(?:\/|$)/i.test(execSlash)
    || /^\/mnt\/[a-z]\//i.test(execSlash)
    || /^\/mnt\/[a-z]\//i.test(resolvedSlash)
  ) {
    return { installMethod: "unknown", updateCapability: "manual" };
  }
  if (/(?:^|\/)(?:Caskroom|Cellar)\//i.test(resolvedSlash) || /(?:^|\/)(?:Caskroom|Cellar)\//i.test(execSlash)) {
    return { installMethod: "brew", updateCapability: "manual" };
  }
  if (/Microsoft[/\\]WinGet[/\\]Packages[/\\]/i.test(resolved) || /Microsoft[/\\]WinGet[/\\]Packages[/\\]/i.test(execPath)) {
    return { installMethod: "unknown", updateCapability: "manual" };
  }

  const isNpm = /(?:^|\/)node_modules\//i.test(resolvedSlash);
  const isAbs = platform === "win32" ? path.win32.isAbsolute : path.posix.isAbsolute;
  const winRunnable =
    platform !== "win32"
    || (/\.exe$/i.test(resolved) && /\.exe$/i.test(execPath) && !/\.(?:cmd|bat|ps1)$/i.test(execPath));
  const versionOk = backendId !== "codex-cli" || meetsMinVersion(opts.version, CODEX_MIN_SELF_UPDATE_VERSION);
  if (SELF_UPDATABLE.has(backendId) && versionOk && isAbs(execPath) && isAbs(resolved) && winRunnable) {
    return { installMethod: isNpm ? "npm" : "native", updateCapability: "supported", executablePath: execPath };
  }
  return { installMethod: isNpm ? "npm" : "unknown", updateCapability: "manual" };
}

export function detectRuntimeInstallInfo(
  backendId: BuiltinBackendId,
  opts: ProbeDeps & DetectInstallMethodOptions & { readonly command?: string } = {},
): RuntimeInstallInfo {
  if (APP_MANAGED.has(backendId)) return { installMethod: "app_managed", updateCapability: "app_managed" };
  const bin = UPDATABLE_BIN[backendId];
  if (!bin) return { installMethod: "unknown", updateCapability: "manual" };
  const platform = opts.platform ?? process.platform;
  const execPath =
    opts.command?.trim()
    || resolveCommandOnPath(bin, opts)
    || resolveUserLocalCliFallback(bin, opts, platform);
  return detectInstallMethod(backendId, execPath, { ...opts, platform });
}

export function createAgentDriverSdk(
  options: CreateAgentDriverSdkOptions = {},
): AgentDriverSdk<BuiltinBackendSpecs> {
  return createAgentDriverSdkWithRegistry({ ...options, registry: createBuiltinAgentDriverRegistry() });
}

export function createAgentDriverSdkWithRegistry<Specs>(
  options: CreateAgentDriverSdkOptions & { readonly registry: AgentDriverRegistry<Specs> },
): AgentDriverSdk<Specs> {
  const host = options.host ?? createDefaultAgentDriverHost();
  const hostReleaseTimeoutMs = options.hostReleaseTimeoutMs ?? 5_000;
  const registry = options.registry;
  return {
    backendIds: registry.backendIds,
    async discoverRecentContext<Id extends BackendId<Specs>>(
      input: RecentContextDiscoveryInput<Specs, Id>,
    ): Promise<RecentContextDiscoveryResult> {
      if (
        !isValidRecentContextTopK(input.recentSessionFilesTopK)
        || !isValidRecentContextTopK(input.recentProjectsTopK)
      ) {
        return {
          ok: false,
          error: {
            category: "configuration",
            code: "invalid_recent_context_top_k",
            message: "Recent-context Top-K values must be non-negative safe integers",
            retryable: false,
          },
        };
      }
      const registration = registry.get(input.backend);
      try {
        assertRegistrationShape(registration);
        const adapter = registration.createAdapter();
        assertAdapterCompatibility(String(registration.id), registration.capabilities, adapter);
        if (!adapter.discoverRecentContext) {
          return {
            ok: false,
            error: {
              category: "configuration",
              code: "recent_context_discovery_unsupported",
              message: `Backend ${input.backend} does not support recent-context discovery`,
              retryable: false,
            },
          };
        }
        const command = (registration.capabilities as { readonly commandOverride: boolean }).commandOverride
          ? input.command
          : undefined;
        const discovered = await adapter.discoverRecentContext({
          recentSessionFilesTopK: input.recentSessionFilesTopK,
          recentProjectsTopK: input.recentProjectsTopK,
          ...(command ? { command } : {}),
        });
        const sanitized = sanitizeRecentContextData(discovered, input);
        if (!sanitized) throw new Error(`Adapter ${input.backend} returned invalid recent-context data`);
        return { ok: true, ...sanitized };
      } catch (error) {
        const contractInvalid = error instanceof Error && (
          error.message.startsWith("Adapter ")
          || error.message.startsWith("Agent backend registration ")
        );
        return {
          ok: false,
          error: {
            category: contractInvalid ? "internal" : "runtime_unavailable",
            code: contractInvalid ? "adapter_contract_invalid" : "recent_context_discovery_failed",
            message: contractInvalid
              ? `Backend ${input.backend} adapter contract is invalid`
              : `Backend ${input.backend} recent-context discovery failed`,
            retryable: !contractInvalid,
          },
        };
      }
    },
    async probe<Id extends BackendId<Specs>>(
      input: ProbeInput<Specs, Id>,
    ): Promise<BackendProbe<CapabilitiesOf<Specs, Id>>> {
      const registration = registry.get(input.backend);
      const capabilities = registration.capabilities;
      try {
        assertRegistrationShape(registration);
        const adapter = registration.createAdapter();
        assertAdapterCompatibility(String(registration.id), registration.capabilities, adapter);
        const command = (capabilities as { readonly commandOverride: boolean }).commandOverride
          ? input.command
          : undefined;
        const probeOpts = input.env ? { env: input.env } : undefined;
        const result = input.includeModels === false
          ? (probeOpts ? await adapter.probe(command, false, probeOpts) : await adapter.probe(command, false))
          : (probeOpts ? await adapter.probe(command, undefined, probeOpts) : await adapter.probe(command));
        if (result.status === "healthy") {
          const install = result.installMethod === undefined && result.updateCapability === undefined
            && (BUILTIN_BACKEND_IDS as readonly string[]).includes(String(input.backend))
            ? detectRuntimeInstallInfo(
                input.backend as (typeof BUILTIN_BACKEND_IDS)[number],
                {
                  ...(command ? { command } : {}),
                  ...(result.version ? { version: result.version } : {}),
                },
              )
            : undefined;
          const installMethod = result.installMethod ?? install?.installMethod;
          const updateCapability = result.updateCapability ?? install?.updateCapability;
          const modelDiscoveryError = result.modelDiscoveryError
            ? {
                reason: result.modelDiscoveryError.reason,
                code: stableErrorCode(result.modelDiscoveryError.code, "model_discovery_failed"),
                message: scrubDriverErrorMessage(
                  result.modelDiscoveryError.message,
                  "Couldn't load models for this AI agent.",
                ),
              }
            : undefined;
          return {
            status: "healthy",
            version: result.version,
            capabilities,
            reasoning: result.reasoning && adapter.modelCatalogOrigin
              ? { ...result.reasoning, catalogOrigin: adapter.modelCatalogOrigin }
              : result.reasoning,
            ...(modelDiscoveryError ? { modelDiscoveryError } : {}),
            ...(installMethod !== undefined ? { installMethod } : {}),
            ...(updateCapability !== undefined ? { updateCapability } : {}),
          };
        }
        const unhealthyProvenance = result.installMethod === undefined && result.updateCapability === undefined
          && APP_MANAGED.has(input.backend as BuiltinBackendId)
          ? { installMethod: "app_managed" as const, updateCapability: "app_managed" as const }
          : undefined;
        const unhealthyInstallMethod = result.installMethod ?? unhealthyProvenance?.installMethod;
        const unhealthyUpdateCapability = result.updateCapability ?? unhealthyProvenance?.updateCapability;
        return {
          status: "unhealthy",
          error: {
            category: "runtime_unavailable",
            code: stableErrorCode(result.lastError, "probe_failed"),
            message: result.lastErrorDetail
              ? scrubDriverErrorMessage(result.lastErrorDetail, `Backend ${input.backend} is unavailable`)
              : `Backend ${input.backend} is unavailable`,
            retryable: true,
          },
          capabilities,
          reasoning: result.reasoning && adapter.modelCatalogOrigin ? { ...result.reasoning, catalogOrigin: adapter.modelCatalogOrigin } : result.reasoning,
          ...(unhealthyInstallMethod !== undefined ? { installMethod: unhealthyInstallMethod } : {}),
          ...(unhealthyUpdateCapability !== undefined ? { updateCapability: unhealthyUpdateCapability } : {}),
        };
      } catch (error) {
        const contractInvalid = error instanceof Error && (
          error.message.startsWith("Adapter ")
          || error.message.startsWith("Agent backend registration ")
        );
        return {
          status: "unhealthy",
          error: {
            category: contractInvalid ? "internal" : "runtime_unavailable",
            code: contractInvalid ? "adapter_contract_invalid" : "probe_threw",
            message: contractInvalid
              ? `Backend ${input.backend} adapter contract is invalid`
              : `Backend ${input.backend} probe failed`,
            retryable: !contractInvalid,
          },
          capabilities,
        };
      }
    },
    async open<Id extends BackendId<Specs>>(
      input: OpenSessionInput<Specs, Id>,
    ): Promise<OpenSessionResult<Specs, Id>> {
      const registration = registry.get(input.backend);
      let adapter;
      try {
        assertRegistrationShape(registration);
        adapter = registration.createAdapter();
        assertAdapterCompatibility(String(registration.id), registration.capabilities, adapter);
      } catch {
        return {
          ok: false,
          error: {
            category: "internal",
            code: "adapter_contract_invalid",
            message: `Backend ${input.backend} adapter contract is invalid`,
            retryable: false,
          },
        };
      }
      const prepared = await host.prepareExecution({
        backend: input.backend,
        launchId: input.launch.launchId,
        workingDirectory: input.launch.workingDirectory,
      });
      if (!prepared.ok) return { ok: false, error: scrubDriverError(prepared.error) };
      const session = new LogicalAgentSession<Specs, Id>(
        input.backend,
        input.config,
        {
          workingDirectory: input.launch.workingDirectory,
          instructions: input.launch.instructions.content,
          instructionDelivery: input.launch.instructions.delivery,
          resumeSessionId: input.launch.resumeSessionId,
          launchId: input.launch.launchId,
          streamDeltas: input.launch.streamDeltas,
          interactivePermissions: input.launch.interactivePermissions,
        },
        adapter,
        registration.capabilities,
        host,
        prepared.resource,
        hostReleaseTimeoutMs,
      );
      return { ok: true, session, capabilities: registration.capabilities };
    },
  };
}
