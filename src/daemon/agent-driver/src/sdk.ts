import * as fs from "node:fs";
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
import { resolveClaudeCommand, resolveCommandOnPath, type ProbeDeps } from "./internal/probe.js";
import { createDefaultAgentDriverHost } from "./host/default-host.js";
import {
  assertAdapterCompatibility,
  assertRegistrationShape,
  BUILTIN_BACKEND_IDS,
  createBuiltinAgentDriverRegistry,
  type AgentDriverRegistry,
} from "./registry.js";
import { LogicalAgentSession } from "./controller/logical-session.js";

export interface RuntimeInstallInfo { readonly installMethod: BackendInstallMethod; readonly updateCapability: BackendUpdateCapability; readonly executablePath?: string }
const APP_MANAGED = new Set<BuiltinBackendId>(["codex-app", "agy", "cursor", "cursor-sdk"]);
const UPDATABLE_BIN: Partial<Record<BuiltinBackendId, string>> = { claude: "claude", "codex-cli": "codex", opencode: "opencode", pi: "pi" };
const BREW_SUPPORTED = new Set<BuiltinBackendId>(["claude", "codex-cli", "opencode"]);

export function detectInstallMethod(backendId: BuiltinBackendId, execPath: string | null, opts: { env?: NodeJS.ProcessEnv; realpathSync?: (p: string) => string } = {}): RuntimeInstallInfo {
  if (APP_MANAGED.has(backendId)) return { installMethod: "app_managed", updateCapability: "app_managed" };
  if (!UPDATABLE_BIN[backendId] || !execPath) return { installMethod: "unknown", updateCapability: "manual" };
  let resolved = execPath;
  try { resolved = (opts.realpathSync ?? fs.realpathSync)(execPath); } catch { /* keep */ }
  const norm = `${execPath}\0${resolved}`.replace(/\\/g, "/").toLowerCase();
  if (/\.app(?:\/|$)/.test(norm)) return { installMethod: "app_managed", updateCapability: "app_managed" };
  if (/(?:^|\/|\0)(?:cellar|caskroom|opt\/homebrew|usr\/local\/cellar|home\/linuxbrew|\.linuxbrew|homebrew)\//.test(norm)) {
    return { installMethod: "brew", updateCapability: BREW_SUPPORTED.has(backendId) ? "supported" : "manual" };
  }
  const pnpmHome = opts.env?.PNPM_HOME?.trim().replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  if ((pnpmHome && norm.split("\0").some((p) => p === pnpmHome || p.startsWith(`${pnpmHome}/`))) || /(?:^|\/|\0)(?:pnpm\/global|pnpm-global|library\/pnpm|local\/share\/pnpm|appdata\/local\/pnpm)\//.test(norm)) {
    return { installMethod: "pnpm", updateCapability: "supported" };
  }
  if ((backendId === "claude" && /(?:^|\/|\0)(?:\.local\/bin|\.local\/share\/claude|\.claude\/local)\//.test(norm)) || (backendId === "opencode" && /(?:^|\/|\0)(?:\.opencode\/bin|\.local\/bin)\//.test(norm))) {
    return { installMethod: "native", updateCapability: "supported", executablePath: resolved };
  }
  return { installMethod: "npm", updateCapability: "supported" };
}

export function detectRuntimeInstallInfo(backendId: BuiltinBackendId, opts: ProbeDeps & { command?: string; realpathSync?: (p: string) => string } = {}): RuntimeInstallInfo {
  if (APP_MANAGED.has(backendId)) return { installMethod: "app_managed", updateCapability: "app_managed" };
  const bin = UPDATABLE_BIN[backendId];
  if (!bin) return { installMethod: "unknown", updateCapability: "manual" };
  const execPath = opts.command?.trim() || (backendId === "claude" ? resolveClaudeCommand(opts) : resolveCommandOnPath(bin, opts));
  return detectInstallMethod(backendId, execPath, { env: opts.env ?? process.env, realpathSync: opts.realpathSync });
}
import { scrubDriverError, stableErrorCode } from "./internal/errors.js";
import { isValidRecentContextTopK, sanitizeRecentContextData } from "./internal/recent-context.js";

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
        const result = input.includeModels === false
          ? await adapter.probe(command, false)
          : await adapter.probe(command);
        if (result.status === "healthy") {
          const install = result.installMethod === undefined && result.updateCapability === undefined
            && (BUILTIN_BACKEND_IDS as readonly string[]).includes(String(input.backend))
            ? detectRuntimeInstallInfo(
                input.backend as (typeof BUILTIN_BACKEND_IDS)[number],
                command ? { command } : undefined,
              )
            : undefined;
          const installMethod = result.installMethod ?? install?.installMethod;
          const updateCapability = result.updateCapability ?? install?.updateCapability;
          return {
            status: "healthy",
            version: result.version,
            capabilities,
            reasoning: result.reasoning && adapter.modelCatalogOrigin ? { ...result.reasoning, catalogOrigin: adapter.modelCatalogOrigin } : result.reasoning,
            ...(installMethod !== undefined ? { installMethod } : {}),
            ...(updateCapability !== undefined ? { updateCapability } : {}),
          };
        }
        const unhealthyProvenance = result.installMethod === undefined && result.updateCapability === undefined
          && (input.backend === "agy" || input.backend === "cursor" || input.backend === "codex-app" || input.backend === "cursor-sdk")
          ? { installMethod: "app_managed" as const, updateCapability: "app_managed" as const }
          : undefined;
        const unhealthyInstallMethod = result.installMethod ?? unhealthyProvenance?.installMethod;
        const unhealthyUpdateCapability = result.updateCapability ?? unhealthyProvenance?.updateCapability;
        return {
          status: "unhealthy",
          error: {
            category: "runtime_unavailable",
            code: stableErrorCode(result.lastError, "probe_failed"),
            message: `Backend ${input.backend} is unavailable`,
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
