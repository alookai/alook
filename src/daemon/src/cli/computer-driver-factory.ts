import { accessSync, constants, existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ComputerDriver, ComputerDriverOptions } from "@alook/computer-driver";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const ASSET_REL_CANDIDATES = [
  "../assets/computer-driver",
  "./assets/computer-driver",
  "../../computer-driver/assets",
] as const;
const MACOS_HELPER_BIN_SEGMENTS = [
  "Alook.app", "Contents", "Helpers", "Alook Computer Use.app", "Contents", "MacOS", "Alook Computer Use",
] as const;
const MACOS_HELPER_PLIST_SEGMENTS = [
  "Alook.app", "Contents", "Helpers", "Alook Computer Use.app", "Contents", "Info.plist",
] as const;

function walkTrustedSegments(root: string, segments: readonly string[], requireExec: boolean): string | null {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  try {
    const rootSt = lstatSync(root);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return null;
    let cur = root;
    for (let i = 0; i < segments.length; i += 1) {
      cur = join(cur, segments[i]!);
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return null;
      if (i < segments.length - 1) {
        if (!st.isDirectory()) return null;
      } else {
        if (!st.isFile()) return null;
        if (uid !== undefined && st.uid !== uid && st.uid !== 0) return null;
        if (requireExec && process.platform !== "win32") {
          if ((st.mode & 0o111) === 0) return null;
          accessSync(cur, constants.X_OK);
        }
      }
    }
    return cur;
  } catch {
    return null;
  }
}

const MANAGED_HELPER_EXACT_ENV_KEYS = new Set([
  "ALOOK_COMPUTER_MACOS_HELPER",
  "ALOOK_COMPUTER_WINDOWS_HELPER",
  "ALOOK_COMPUTER_LINUX_HELPER",
]);

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetUpper: string): string | undefined {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== targetUpper) continue;
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function isComputerHelperDisabled(env: NodeJS.ProcessEnv): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== "ALOOK_COMPUTER_HELPER_DISABLED") continue;
    const normalized = value?.trim().toLowerCase();
    if (normalized === "1" || normalized === "true") return true;
  }
  return false;
}

export function applyManagedComputerHelperEnv(
  targetEnv: NodeJS.ProcessEnv,
  currentEnv: NodeJS.ProcessEnv = process.env,
  options: { platform?: NodeJS.Platform } = {},
): NodeJS.ProcessEnv {
  for (const key of Object.keys(targetEnv)) {
    const upper = key.toUpperCase();
    if (upper.startsWith("ALOOK_COMPUTER_HELPER") || MANAGED_HELPER_EXACT_ENV_KEYS.has(upper)) {
      delete targetEnv[key];
    }
  }
  const disabled = isComputerHelperDisabled(currentEnv);
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    const trustedMacosHelper = !disabled
      ? readEnvCaseInsensitive(currentEnv, "ALOOK_COMPUTER_MACOS_HELPER")
      : undefined;
    if (trustedMacosHelper) {
      targetEnv.ALOOK_COMPUTER_MACOS_HELPER = trustedMacosHelper;
    } else {
      targetEnv.ALOOK_COMPUTER_HELPER_DISABLED = "1";
    }
  } else if (disabled) {
    targetEnv.ALOOK_COMPUTER_HELPER_DISABLED = "1";
  }
  return targetEnv;
}

export function resolveDaemonMacosHelperPath(
  env: NodeJS.ProcessEnv = process.env,
  options: { platform?: NodeJS.Platform; searchRoots?: readonly string[] } = {},
): string | undefined {
  if (isComputerHelperDisabled(env)) return undefined;
  const explicit = readEnvCaseInsensitive(env, "ALOOK_COMPUTER_MACOS_HELPER");
  if (explicit) return explicit;
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const roots = options.searchRoots ?? (() => {
    const list = ["/Applications"];
    try {
      const home = homedir();
      if (home) list.push(join(home, "Applications"));
    } catch { /* ignore */ }
    return list;
  })();
  for (const root of roots) {
    if (!walkTrustedSegments(root, MACOS_HELPER_PLIST_SEGMENTS, false)) continue;
    const candidate = walkTrustedSegments(root, MACOS_HELPER_BIN_SEGMENTS, true);
    if (candidate) return candidate;
  }
  return undefined;
}

export function resolveDaemonComputerAssetsDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.ALOOK_COMPUTER_ASSETS_DIR?.trim();
  if (explicit) return resolve(explicit);
  return ASSET_REL_CANDIDATES.map((rel) => resolve(MODULE_DIR, rel)).find((candidate) => existsSync(candidate));
}

export function resolveDaemonComputerCacheDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.ALOOK_COMPUTER_CACHE_DIR?.trim();
  if (explicit) return resolve(explicit);
  try {
    const home = homedir();
    if (home) return join(home, ".alook", "cache", "computer-driver");
  } catch {
    // Fall back to @alook/computer-driver UID-isolated defaultCacheDir().
  }
  return undefined;
}

export async function createDaemonComputerDriver(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<ComputerDriverOptions> = {},
): Promise<ComputerDriver> {
  const isMacosTarget = overrides.platform
    ? overrides.platform === "macos"
    : process.platform === "darwin";
  if (isMacosTarget && isComputerHelperDisabled(env)) {
    const { ComputerError } = await import("@alook/computer-driver");
    throw new ComputerError(
      "helper_unavailable",
      "macOS Computer Use helper is disabled for this daemon session.",
      "Re-launch Alook Desktop from a signed application bundle so the verified helper can be enabled.",
    );
  }
  const { createComputerDriver } = await import("@alook/computer-driver");
  const assetsDir = overrides.assetsDir ?? resolveDaemonComputerAssetsDir(env);
  const cacheDir = overrides.cacheDir ?? resolveDaemonComputerCacheDir(env);
  const macosHelper = resolveDaemonMacosHelperPath(env, { platform: isMacosTarget ? "darwin" : "linux" });
  const windowsHelper = readEnvCaseInsensitive(env, "ALOOK_COMPUTER_WINDOWS_HELPER");
  const linuxHelper = readEnvCaseInsensitive(env, "ALOOK_COMPUTER_LINUX_HELPER");
  const helperPaths = {
    ...(macosHelper ? { macos: macosHelper } : {}),
    ...(windowsHelper ? { windows: windowsHelper } : {}),
    ...(linuxHelper ? { linux: linuxHelper } : {}),
    ...overrides.helperPaths,
  };
  return createComputerDriver({
    ...(assetsDir ? { assetsDir } : {}),
    ...(cacheDir ? { cacheDir } : {}),
    helperPaths,
    redactEnvPatterns: [/^ALOOK_/i],
    idleTimeoutMs: 120_000,
    ...overrides,
  });
}
