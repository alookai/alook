import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ComputerDriver, ComputerDriverOptions, ComputerHelperPaths } from "@alook/computer-driver";

const DEFAULT_COMPUTER_IDLE_TIMEOUT_MS = 120_000;

export function resolveDaemonComputerAssetsDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.ALOOK_COMPUTER_ASSETS_DIR?.trim();
  if (explicit) return resolve(explicit);

  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, "../assets/computer-driver"),
    resolve(moduleDir, "./assets/computer-driver"),
    resolve(moduleDir, "../../assets/computer-driver"),
    resolve(moduleDir, "../../computer-driver/assets"),
    resolve(moduleDir, "../../../computer-driver/assets"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

export function resolveDaemonComputerCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ALOOK_COMPUTER_CACHE_DIR?.trim();
  if (explicit) return resolve(explicit);
  try {
    const home = homedir();
    if (home) return join(home, ".alook", "cache", "computer-driver");
  } catch {
    // Fallback to OS temp directory when home cannot be resolved.
  }
  return join(tmpdir(), "alook-computer-driver-cache");
}

export function resolveDaemonComputerHelperPaths(env: NodeJS.ProcessEnv = process.env): ComputerHelperPaths {
  const macos = env.ALOOK_COMPUTER_MACOS_HELPER?.trim();
  const windows = env.ALOOK_COMPUTER_WINDOWS_HELPER?.trim();
  const linux = env.ALOOK_COMPUTER_LINUX_HELPER?.trim();
  return {
    ...(macos ? { macos } : {}),
    ...(windows ? { windows } : {}),
    ...(linux ? { linux } : {}),
  };
}

export async function createDaemonComputerDriver(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<ComputerDriverOptions> = {},
): Promise<ComputerDriver> {
  const { createComputerDriver } = await import("@alook/computer-driver");
  const assetsDir = overrides.assetsDir ?? resolveDaemonComputerAssetsDir(env);
  const cacheDir = overrides.cacheDir ?? resolveDaemonComputerCacheDir(env);
  const helperPaths = {
    ...resolveDaemonComputerHelperPaths(env),
    ...overrides.helperPaths,
  };
  return createComputerDriver({
    ...(assetsDir ? { assetsDir } : {}),
    cacheDir,
    helperPaths,
    redactEnvPatterns: [/^ALOOK_/i],
    idleTimeoutMs: DEFAULT_COMPUTER_IDLE_TIMEOUT_MS,
    ...overrides,
  });
}
