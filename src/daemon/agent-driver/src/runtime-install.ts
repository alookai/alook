import * as fs from "node:fs";
import type { BackendCapabilities, BackendProbe, BuiltinBackendId } from "./contract.js";
import { capabilitiesFor as getBuiltinBackendCapabilities } from "./registry.js";
import { resolveCodexCommand } from "./adapters/codex/command.js";
import { resolveOpenCodeCompatibility } from "./adapters/opencode/compatibility.js";
import { readPiSdkVersionFresh, resolvePiSdkPackageDirFromBin } from "./adapters/pi/paths.js";
import {
  probeCommandVersionAsync,
  resolveCommandOnPath,
  resolveUserLocalCliFallback,
  safeHomeDir,
  scanCommandOnPath,
  type BinaryProbeFs,
  type ProbeDeps,
} from "./internal/probe.js";
import {
  detectRuntimeInstallProvenance,
  findWindowsShimTargetPaths,
  type RuntimeInstallProvenance,
  type RuntimeProvenanceDeps,
} from "./internal/runtime-provenance.js";

export type { BinaryProbeFs } from "./internal/probe.js";
export {
  detectRuntimeInstallProvenance,
  type RuntimeInstallProvenance,
  type RuntimeProvenanceDeps,
} from "./internal/runtime-provenance.js";

const RUNTIME_VERSION_MAX = 64;

const BUILTIN_CLI_BINARY_NAME: Partial<Readonly<Record<BuiltinBackendId, string>>> = {
  claude: "claude",
  "codex-cli": "codex",
  opencode: "opencode",
  pi: "pi",
  agy: "agy",
  cursor: "cursor-agent",
  grok: "grok",
};

export interface InspectRuntimeInstallOptions extends ProbeDeps, Omit<RuntimeProvenanceDeps, "homeDir" | "env"> {
  readonly command?: string;
}

export interface BinaryFingerprintSnapshot {
  readonly execPath: string | null;
  readonly shimTargetPath: string | null;
  readonly fingerprint: string;
}

export function isLightweightProbeableBackend(backendId: BuiltinBackendId): boolean {
  return BUILTIN_CLI_BINARY_NAME[backendId] !== undefined;
}

export function resolveBuiltinBackendExecutablePath(
  backendId: BuiltinBackendId,
  options: InspectRuntimeInstallOptions = {},
): string | null {
  const explicit = options.command?.trim();
  const platform = options.platform ?? process.platform;
  if (backendId === "codex-cli" || backendId === "codex-app") {
    return resolveCodexCommand(explicit, options, platform, backendId) ?? null;
  }
  if (backendId === "pi") {
    const binPath = resolveCommandOnPath("pi", options);
    return binPath && resolvePiSdkPackageDirFromBin(binPath, platform, options) ? binPath : null;
  }
  const binary = BUILTIN_CLI_BINARY_NAME[backendId];
  if (!binary) return null;
  return explicit || resolveCommandOnPath(binary, options) || resolveUserLocalCliFallback(binary, options, platform, options);
}

/** Pure-JS executable lookup across PATH + user-local fallbacks (zero subprocesses). */
export function resolveBuiltinBackendExecutableNoSubprocess(
  backendId: BuiltinBackendId,
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; homeDir?: string; fs?: BinaryProbeFs } = {},
): string | null {
  const binary = BUILTIN_CLI_BINARY_NAME[backendId];
  if (!binary) return null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  return (
    scanCommandOnPath(binary, { platform, env, fs: options.fs })
    ?? resolveUserLocalCliFallback(binary, { env, homeDir: options.homeDir }, platform, options.fs)
  );
}

function statPart(targetPath: string | null, fsApi: BinaryProbeFs): string {
  if (!targetPath) return "none";
  const realpathSyncFn = fsApi.realpathSync ?? ((p) => fs.realpathSync(p));
  const statSyncFn = fsApi.statSync ?? ((p) => fs.statSync(p));
  try {
    const realPath = realpathSyncFn(targetPath);
    const stat = statSyncFn(realPath);
    return `${realPath}\0${stat.mtimeMs}\0${stat.size}`;
  } catch {
    return "missing";
  }
}

/** Hot-path `<0.2ms` `realpathSync` + `statSync` fingerprint (zero subprocesses, zero file reads). */
export function computeBinaryFingerprint(
  execPath: string | null,
  shimTargetPath: string | null,
  fsApi: BinaryProbeFs = {},
): string {
  if (!execPath) return "missing";
  const primary = statPart(execPath, fsApi);
  if (primary === "missing") return "missing";
  return shimTargetPath ? `${primary}\u0001${statPart(shimTargetPath, fsApi)}` : primary;
}

export function captureBuiltinBackendBinaryFingerprint(
  backendId: BuiltinBackendId,
  options: { execPath?: string | null; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; homeDir?: string; fs?: BinaryProbeFs } = {},
): BinaryFingerprintSnapshot {
  const platform = options.platform ?? process.platform;
  const fsApi = options.fs ?? {};
  const execPath = options.execPath !== undefined
    ? options.execPath
    : resolveBuiltinBackendExecutableNoSubprocess(backendId, options);
  const existsSyncFn = fsApi.existsSync ?? ((p) => fs.existsSync(p));
  const shimTargetPath =
    execPath && platform === "win32" && /\.(cmd|bat)$/i.test(execPath)
      ? (findWindowsShimTargetPaths(execPath, fsApi.readFileSync).find((p) => { try { return existsSyncFn(p); } catch { return false; } }) ?? null)
      : null;
  return { execPath, shimTargetPath, fingerprint: computeBinaryFingerprint(execPath, shimTargetPath, fsApi) };
}

export function inspectBuiltinBackendInstallProvenance(
  backendId: BuiltinBackendId,
  options: InspectRuntimeInstallOptions = {},
): RuntimeInstallProvenance {
  return detectRuntimeInstallProvenance(backendId, resolveBuiltinBackendExecutablePath(backendId, options), options);
}

/** Non-blocking async lightweight probe reusing single-source `probeCommandVersionAsync`, OpenCode compat, Pi SDK read, and provenance. */
export async function probeBuiltinBackendLightweightAsync(
  backendId: BuiltinBackendId,
  options: {
    execPath: string | null;
    shimTargetPath: string | null;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    stopSignal?: AbortSignal;
    fs?: BinaryProbeFs;
  },
): Promise<BackendProbe<BackendCapabilities>> {
  const capabilities = getBuiltinBackendCapabilities(backendId);
  const platform = options.platform ?? process.platform;
  const baseEnv = options.env ?? process.env;
  const provenanceDeps: RuntimeProvenanceDeps = {
    platform,
    env: baseEnv,
    homeDir: safeHomeDir(platform, baseEnv, options.homeDir) || undefined,
    ...(options.fs?.realpathSync ? { realpathSync: options.fs.realpathSync } : {}),
    ...(options.fs?.existsSync ? { existsSync: options.fs.existsSync } : {}),
    ...(options.fs?.readFileSync ? { readFileSync: options.fs.readFileSync } : {}),
    ...(options.fs?.statSync ? { statSync: options.fs.statSync } : {}),
  };
  const provenance = detectRuntimeInstallProvenance(backendId, options.execPath, provenanceDeps);
  const appManaged = provenance.installMethod === "app_managed"
    ? { installMethod: provenance.installMethod, updateCapability: provenance.updateCapability }
    : {};
  const fail = (code: string, message: string, retryable = true, extra: Partial<BackendProbe<BackendCapabilities>> = {}): BackendProbe<BackendCapabilities> => ({
    status: "unhealthy",
    error: { category: "runtime_unavailable", code, message, retryable },
    capabilities,
    ...extra,
  });

  if (backendId === "pi") {
    const version = readPiSdkVersionFresh(options.shimTargetPath ?? options.execPath, platform, options.fs);
    if (!version) return fail("sdk_not_installed", "Backend pi SDK package not found");
    return { status: "healthy", version: version.slice(0, RUNTIME_VERSION_MAX), capabilities, installMethod: provenance.installMethod, updateCapability: provenance.updateCapability };
  }
  if (!options.execPath) return fail("not_found", `Backend ${backendId} is unavailable`, true, appManaged);

  const versionResult = await probeCommandVersionAsync(options.execPath, [], {
    platform,
    env: backendId === "agy" ? { ...baseEnv, AGY_CLI_DISABLE_AUTO_UPDATE: "true" } : baseEnv,
    shimTargetPath: options.shimTargetPath,
    stopSignal: options.stopSignal,
    maxVersionLength: RUNTIME_VERSION_MAX,
  });
  if (!versionResult.ok) return fail(versionResult.error, `Backend ${backendId} version probe failed`, true, appManaged);
  if (backendId === "opencode") {
    try { resolveOpenCodeCompatibility(versionResult.version); }
    catch { return fail("unsupported_opencode_cli_version", `Unsupported OpenCode CLI version: ${versionResult.version}`, false); }
  }
  return { status: "healthy", version: versionResult.version, capabilities, installMethod: provenance.installMethod, updateCapability: provenance.updateCapability };
}
