import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve, win32 } from "node:path";
import type { ComputerCapabilities, ComputerEnv } from "../contract.js";
import {
  defaultCacheDir,
  ensureOwnedPrivateDir,
  type NdjsonProcessHost,
  type NdjsonProcessHostOptions,
} from "../host-process.js";
import {
  createScriptedNdjsonProvider,
  makeCapabilities,
  resolveScriptHelperPath,
  type HelperSpawnSpec,
} from "./ndjson-provider.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

const WINDOWS_RUNTIME_ASSET = "windows/runtime.ps1";

export function windowsCapabilities(): ComputerCapabilities {
  return makeCapabilities("windows");
}

function readEnvCaseInsensitive(env: ComputerEnv, key: string): string | undefined {
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function hasUnsafeCachePath(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) < 0x20) return true;
  }
  return /(?:^|[\\/])\.\.(?:$|[\\/])/.test(raw)
    || raw.startsWith("\\\\")
    || raw.startsWith("//");
}

export function resolveDefaultWindowsCacheRoot(
  env: ComputerEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const localAppData = readEnvCaseInsensitive(env, "LOCALAPPDATA");
    if (localAppData && /^[A-Za-z]:[\\/]/.test(localAppData) && !hasUnsafeCachePath(localAppData)) {
      return win32.join(localAppData, "computer-driver-cache");
    }
    const userProfile = readEnvCaseInsensitive(env, "USERPROFILE");
    if (userProfile && /^[A-Za-z]:[\\/]/.test(userProfile) && !hasUnsafeCachePath(userProfile)) {
      return win32.join(userProfile, "AppData", "Local", "computer-driver-cache");
    }
  }
  return defaultCacheDir();
}

export function resolveWindowsPowerShellCommand(env: ComputerEnv = process.env): string {
  return readEnvCaseInsensitive(env, "POWERSHELL_PATH")
    || readEnvCaseInsensitive(env, "PWSH_PATH")
    || "powershell.exe";
}

export function resolveWindowsHelperScriptPath(options: ComputerProviderOptions = {}): string {
  return resolveScriptHelperPath("windows", WINDOWS_RUNTIME_ASSET, options);
}

function resolveWindowsPowerShellTag(psCommand: string): string {
  const base = basename(psCommand.replaceAll("\\", "/")).toLowerCase().replace(/\.exe$/, "");
  return base.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "powershell";
}

function computeWindowsHelperHash(scriptPath: string): string | null {
  try {
    const hasher = createHash("sha256");
    hasher.update(basename(scriptPath));
    hasher.update("\0");
    hasher.update(readFileSync(scriptPath));
    const primPath = join(dirname(scriptPath), "primitives.cs");
    try {
      const primBytes = readFileSync(primPath);
      hasher.update("primitives.cs\0");
      hasher.update(primBytes);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    }
    return hasher.digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

export function resolveWindowsHelperCacheDllPath(
  scriptPath: string,
  options: ComputerProviderOptions = {},
  psCommand?: string,
): string | undefined {
  const hash = computeWindowsHelperHash(scriptPath);
  if (!hash) return undefined;
  try {
    const env = options.env ?? process.env;
    const rawCacheDir = options.cacheDir?.trim() || resolveDefaultWindowsCacheRoot(env);
    if (hasUnsafeCachePath(rawCacheDir)) return undefined;
    const cacheRoot = resolve(rawCacheDir);
    if (cacheRoot.startsWith("\\\\")) return undefined;
    ensureOwnedPrivateDir(cacheRoot);
    const winCacheDir = join(cacheRoot, "windows");
    ensureOwnedPrivateDir(winCacheDir);
    const psTag = resolveWindowsPowerShellTag(psCommand ?? resolveWindowsPowerShellCommand(env));
    return join(winCacheDir, `alook-win-driver-${process.arch}-${psTag}-${hash}.dll`);
  } catch {
    return undefined;
  }
}

function buildWindowsSpawnForPath(
  scriptPath: string,
  env: ComputerEnv,
  options: ComputerProviderOptions,
): HelperSpawnSpec {
  const command = resolveWindowsPowerShellCommand(env);
  const cacheDllPath = resolveWindowsHelperCacheDllPath(scriptPath, { ...options, env }, command);
  return {
    command,
    args: [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", scriptPath, "-Serve",
      ...(cacheDllPath ? ["-CacheDllPath", cacheDllPath] : []),
    ],
    helperPath: scriptPath,
  };
}

export function buildWindowsHelperSpawnSpec(options: ComputerProviderOptions = {}): HelperSpawnSpec {
  return buildWindowsSpawnForPath(resolveWindowsHelperScriptPath(options), options.env ?? process.env, options);
}

interface WindowsProviderTestHooks {
  resolveSpawn?: () => HelperSpawnSpec;
  hostFactory?: (options: NdjsonProcessHostOptions) => NdjsonProcessHost;
}

export function createWindowsComputerProviderWithHooks(
  options: ComputerProviderOptions = {},
  hooks: WindowsProviderTestHooks = {},
): ComputerProvider {
  const env = options.env ?? process.env;
  return createScriptedNdjsonProvider({
    platform: "windows",
    assetPath: WINDOWS_RUNTIME_ASSET,
    capabilities: windowsCapabilities,
    buildSpawn: (scriptPath) => buildWindowsSpawnForPath(scriptPath, env, options),
    options,
    hooks,
  });
}

export function createWindowsComputerProvider(options: ComputerProviderOptions = {}): ComputerProvider {
  return createWindowsComputerProviderWithHooks(options);
}
