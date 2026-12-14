import * as fs from "node:fs";
import { homedir } from "node:os";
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
  extractWindowsShimTargets,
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
import { scrubDriverError, stableErrorCode } from "./internal/errors.js";
import { isValidRecentContextTopK, sanitizeRecentContextData } from "./internal/recent-context.js";

export interface RuntimeInstallInfo {
  readonly installMethod: BackendInstallMethod;
  readonly updateCapability: BackendUpdateCapability;
  readonly executablePath?: string;
}

interface DetectInstallMethodOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly nodePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly realpathSync?: (filePath: string) => string;
  readonly readFileSync?: (filePath: string, enc: "utf8") => string;
}

const APP_MANAGED = new Set<BuiltinBackendId>(["codex-app", "agy", "cursor", "cursor-sdk"]);
const UPDATABLE_BIN: Partial<Record<BuiltinBackendId, string>> = {
  claude: "claude", "codex-cli": "codex", opencode: "opencode", pi: "pi",
};
const OFFICIAL_NPM_PACKAGE: Partial<Record<BuiltinBackendId, string>> = {
  claude: "@anthropic-ai/claude-code",
  "codex-cli": "@openai/codex",
  opencode: "opencode-ai",
  pi: "@earendil-works/pi-coding-agent",
};
const BREW_SUPPORTED = new Set<BuiltinBackendId>(["claude", "codex-cli", "opencode"]);
const NATIVE_HOME_SUBDIRS: Partial<Record<BuiltinBackendId, readonly string[]>> = {
  claude: [".local/bin", ".local/share/claude", ".claude/local"],
  opencode: [".opencode/bin", ".local/bin"],
};
const PNPM_GLOBAL_RE =
  /(?:^|\/)(?:pnpm\/global|pnpm-global|library\/pnpm|\.?local\/share\/pnpm|appdata\/local\/pnpm)\//i;
const YARN_BUN_GLOBAL_RE = /(?:^|\/)(?:\.bun|\.yarn|yarn\/global)\//i;

const toSlash = (v: string) => v.replace(/\\/g, "/");
const pathApiFor = (v: string, platform: NodeJS.Platform) =>
  platform === "win32" || /^[A-Za-z]:[\\/]/.test(v) || v.startsWith("\\\\") ? path.win32 : path.posix;

function isInside(candidate: string, dir: string, platform: NodeJS.Platform): boolean {
  const api = pathApiFor(dir, platform);
  const normDir = toSlash(api.normalize(dir)).replace(/\/+$/, "");
  if (!normDir) return false;
  const normCand = toSlash(api.normalize(candidate)).replace(/\/+$/, "");
  const [c, d] = api === path.win32 ? [normCand.toLowerCase(), normDir.toLowerCase()] : [normCand, normDir];
  return c === d || c.startsWith(`${d}/`);
}

function hasExpectedNpmPackage(filePath: string, expectedPkg: string): boolean {
  const normalized = toSlash(filePath).toLowerCase();
  const needle = `/node_modules/${expectedPkg.toLowerCase()}`;
  const idx = normalized.indexOf(needle);
  return idx !== -1 && (normalized[idx + needle.length] === undefined || normalized[idx + needle.length] === "/");
}

function extractPosixPnpmWrapperTargets(
  wrapperPath: string,
  readFileSyncFn?: (filePath: string, enc: "utf8") => string,
): string[] {
  let content: string;
  try {
    if (readFileSyncFn) {
      content = readFileSyncFn(wrapperPath, "utf8").slice(0, 4_096);
    } else {
      const stat = fs.statSync(wrapperPath);
      if (!stat.isFile() || stat.size > 32_768) return [];
      content = fs.readFileSync(wrapperPath, "utf8").slice(0, 4_096);
    }
  } catch {
    return [];
  }
  if (!content.startsWith("#!")) return [];
  const dir = path.posix.dirname(wrapperPath);
  const out = new Set<string>();
  const re = /"(?:\$basedir|\$\{basedir\})\/([^"]+)"|(?:\$basedir|\$\{basedir\})\/([^\s"';`]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const rel = (match[1] ?? match[2] ?? "").replace(/^\/+/, "");
    if (rel && /(?:^|\/)node_modules\//i.test(rel)) {
      out.add(path.posix.resolve(dir, rel));
    }
  }
  return [...out];
}

function getActiveNpmModuleRoots(
  nodePath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): string[] {
  const api = pathApiFor(nodePath, platform);
  const roots = new Set<string>();
  const addPrefix = (prefix: string) => {
    if (!prefix || !api.isAbsolute(prefix)) return;
    if (platform === "win32") {
      roots.add(api.join(prefix, "node_modules"));
    } else {
      roots.add(api.join(prefix, "lib", "node_modules"));
      roots.add(api.join(prefix, "node_modules"));
    }
  };

  const envPrefix = (env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX)?.trim();
  if (envPrefix && api.isAbsolute(envPrefix)) {
    addPrefix(envPrefix);
    return [...roots];
  }

  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || (home && api.isAbsolute(home) ? api.join(home, "AppData", "Roaming") : "");
    if (appData && api.isAbsolute(appData)) addPrefix(api.join(appData, "npm"));
  }
  const nodeDir = api.dirname(nodePath);
  const nodePrefix = api.basename(nodeDir).toLowerCase() === "bin" ? api.dirname(nodeDir) : nodeDir;
  addPrefix(nodePrefix);

  if (platform !== "win32") {
    const normNode = toSlash(nodePath);
    if (normNode.startsWith("/opt/homebrew/")) {
      addPrefix("/opt/homebrew");
    } else if (normNode.startsWith("/usr/local/Cellar/") || normNode.startsWith("/usr/local/opt/")) {
      addPrefix("/usr/local");
    } else if (normNode.startsWith("/home/linuxbrew/.linuxbrew/")) {
      addPrefix("/home/linuxbrew/.linuxbrew");
    }
  }
  return [...roots];
}

export function detectInstallMethod(
  backendId: BuiltinBackendId,
  execPath: string | null,
  opts: DetectInstallMethodOptions = {},
): RuntimeInstallInfo {
  if (APP_MANAGED.has(backendId)) return { installMethod: "app_managed", updateCapability: "app_managed" };
  const expectedPkg = OFFICIAL_NPM_PACKAGE[backendId];
  if (!expectedPkg || !execPath) return { installMethod: "unknown", updateCapability: "manual" };

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const realpathFn = opts.realpathSync ?? fs.realpathSync;

  let resolved: string;
  try {
    resolved = realpathFn(execPath);
  } catch {
    return { installMethod: "unknown", updateCapability: "manual" };
  }

  const execSlash = toSlash(execPath);
  const resolvedSlash = toSlash(resolved);
  if (/\.app(?:\/|$)/i.test(execSlash) || /\.app(?:\/|$)/i.test(resolvedSlash)) {
    return { installMethod: "app_managed", updateCapability: "app_managed" };
  }
  if (/\/node_modules\/\.bin(?:\/|$)/i.test(execSlash)) {
    return { installMethod: "unknown", updateCapability: "manual" };
  }
  if (/(?:^|\/)(?:cellar|caskroom)\//i.test(resolvedSlash)) {
    return { installMethod: "brew", updateCapability: BREW_SUPPORTED.has(backendId) ? "supported" : "manual" };
  }

  const targets = [resolved];
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(resolved)) {
    for (const shimTarget of extractWindowsShimTargets(resolved, opts.readFileSync)) {
      try { targets.push(realpathFn(shimTarget)); } catch { /* ignore dangling shim target */ }
    }
  }
  if ([execPath, ...targets].some((p) => YARN_BUN_GLOBAL_RE.test(toSlash(p)))) {
    return { installMethod: "unknown", updateCapability: "manual" };
  }

  const pnpmHome = env.PNPM_HOME?.trim();
  const inPnpm =
    (Boolean(pnpmHome)
      && (isInside(execPath, pnpmHome!, platform) || targets.some((t) => isInside(t, pnpmHome!, platform))))
    || [execPath, ...targets].some((p) => PNPM_GLOBAL_RE.test(toSlash(p)));
  if (platform !== "win32" && inPnpm && !targets.some((t) => hasExpectedNpmPackage(t, expectedPkg))) {
    for (const wrapperTarget of extractPosixPnpmWrapperTargets(resolved, opts.readFileSync)) {
      try { targets.push(realpathFn(wrapperTarget)); } catch { /* ignore dangling wrapper target */ }
    }
  }
  const matchesExpectedPkg = targets.some((t) => hasExpectedNpmPackage(t, expectedPkg));

  if (inPnpm && matchesExpectedPkg) return { installMethod: "pnpm", updateCapability: "supported" };

  const home = opts.homeDir || (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
  if (matchesExpectedPkg) {
    const nodePath = opts.nodePath ?? process.execPath;
    const moduleRoots = getActiveNpmModuleRoots(nodePath, env, platform, home);
    const inActivePrefix = targets.some(
      (t) => hasExpectedNpmPackage(t, expectedPkg) && moduleRoots.some((root) => isInside(t, root, platform)),
    );
    return { installMethod: "npm", updateCapability: inActivePrefix ? "supported" : "manual" };
  }

  const nativeSubdirs = NATIVE_HOME_SUBDIRS[backendId];
  if (nativeSubdirs) {
    const api = pathApiFor(home, platform);
    const hasNodeModules = [execPath, ...targets].some((p) => /\/node_modules(?:\/|$)/i.test(toSlash(p)));
    const validWinBinary = platform !== "win32" || /\.exe$/i.test(resolved);
    if (home && api.isAbsolute(home) && !hasNodeModules && validWinBinary) {
      let realHome = home;
      try {
        const resolvedHome = realpathFn(home);
        if (resolvedHome && resolvedHome !== resolved && api.isAbsolute(resolvedHome)) {
          realHome = resolvedHome;
        }
      } catch {
        // Keep configured home when realpathSync fails on mock/unmounted paths.
      }
      const homeRoots = realHome === home ? [home] : [home, realHome];
      const allowedRoots = homeRoots.flatMap((root) =>
        nativeSubdirs.map((rel) => api.join(root, ...rel.split("/"))),
      );
      const execAllowed = allowedRoots.some((dir) => isInside(execPath, dir, platform));
      const resolvedAllowed = allowedRoots.some((dir) => isInside(resolved, dir, platform));
      if (execAllowed && resolvedAllowed) {
        return { installMethod: "native", updateCapability: "supported", executablePath: resolved };
      }
    }
  }

  return { installMethod: "unknown", updateCapability: "manual" };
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
  return detectInstallMethod(backendId, execPath, { ...opts, platform, env: opts.env ?? process.env });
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
