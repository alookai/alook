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
const MACOS_DESKTOP_HELPER_SUBPATH = join(
  "Alook.app",
  "Contents",
  "Helpers",
  "Alook Computer Use.app",
  "Contents",
  "MacOS",
  "Alook Computer Use",
);

function isTrustedExecutableFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDaemonMacosHelperPath(
  env: NodeJS.ProcessEnv = process.env,
  options: { platform?: NodeJS.Platform; searchRoots?: readonly string[] } = {},
): string | undefined {
  const explicit = env.ALOOK_COMPUTER_MACOS_HELPER?.trim();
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
    const candidate = join(root, MACOS_DESKTOP_HELPER_SUBPATH);
    if (isTrustedExecutableFile(candidate)) return candidate;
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
  const { createComputerDriver } = await import("@alook/computer-driver");
  const assetsDir = overrides.assetsDir ?? resolveDaemonComputerAssetsDir(env);
  const cacheDir = overrides.cacheDir ?? resolveDaemonComputerCacheDir(env);
  const macosHelper = resolveDaemonMacosHelperPath(env);
  const helperPaths = {
    ...(macosHelper ? { macos: macosHelper } : {}),
    ...(env.ALOOK_COMPUTER_WINDOWS_HELPER?.trim() ? { windows: env.ALOOK_COMPUTER_WINDOWS_HELPER.trim() } : {}),
    ...(env.ALOOK_COMPUTER_LINUX_HELPER?.trim() ? { linux: env.ALOOK_COMPUTER_LINUX_HELPER.trim() } : {}),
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
