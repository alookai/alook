import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ComputerDriver, ComputerDriverOptions } from "@alook/computer-driver";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { scrubStrictChildEnv } from "../util/security.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const ASSET_REL_CANDIDATES = [
  "../assets/computer-driver",
  "./assets/computer-driver",
  "../../computer-driver/assets",
] as const;
const MACOS_HELPER_APP_NAME = "Alook Computer Use.app";
const MACOS_HELPER_BIN_NAME = "Alook Computer Use";
const MACOS_HELPER_STAMP_NAME = "Alook Computer Use.app.stamp";
const MACOS_HELPER_LOCK_NAME = ".stage.lock";
const STAGE_LOCK_WAIT_MS = 5_000;
const STAGE_LOCK_STALE_MS = 30_000;
const STAGE_LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const ZERO_BYTE = Buffer.from([0]);
const MACOS_HELPER_BIN_SEGMENTS = [
  "Alook.app", "Contents", "Helpers", MACOS_HELPER_APP_NAME, "Contents", "MacOS", MACOS_HELPER_BIN_NAME,
] as const;
const MACOS_HELPER_PLIST_SEGMENTS = [
  "Alook.app", "Contents", "Helpers", MACOS_HELPER_APP_NAME, "Contents", "Info.plist",
] as const;
const STAGED_HELPER_BIN_SEGMENTS = [
  MACOS_HELPER_APP_NAME, "Contents", "MacOS", MACOS_HELPER_BIN_NAME,
] as const;
const STAGED_HELPER_PLIST_SEGMENTS = [
  MACOS_HELPER_APP_NAME, "Contents", "Info.plist",
] as const;

function walkTrustedSegments(
  root: string,
  segments: readonly string[],
  requireExec: boolean,
  allowRoot = true,
): string | null {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const uidOk = (ownerUid: number) => uid === undefined || ownerUid === uid || (allowRoot && ownerUid === 0);
  try {
    const rootSt = lstatSync(root);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory() || !uidOk(rootSt.uid)) return null;
    let cur = root;
    for (let i = 0; i < segments.length; i += 1) {
      cur = join(cur, segments[i]!);
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !uidOk(st.uid)) return null;
      if (i < segments.length - 1) {
        if (!st.isDirectory()) return null;
      } else {
        if (!st.isFile()) return null;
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

function readRegularFile(filePath: string, optional: boolean, allowRoot: boolean): Buffer | null {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (uid !== undefined && st.uid !== uid && (!allowRoot || st.uid !== 0)) return null;
    return readFileSync(filePath);
  } catch (err) {
    if (optional && (err as NodeJS.ErrnoException)?.code === "ENOENT") return Buffer.alloc(0);
    return null;
  }
}

function computeMacosHelperStamp(bundleDir: string, allowRoot: boolean): string | null {
  const contents = join(bundleDir, "Contents");
  const plist = readRegularFile(join(contents, "Info.plist"), false, allowRoot);
  const binary = readRegularFile(join(contents, "MacOS", MACOS_HELPER_BIN_NAME), false, allowRoot);
  const codeRes = readRegularFile(join(contents, "_CodeSignature", "CodeResources"), true, allowRoot);
  const icon = readRegularFile(join(contents, "Resources", "icon.icns"), true, allowRoot);
  if (!plist || !binary || !codeRes || !icon) return null;
  const hasher = createHash("sha256");
  hasher.update(plist);
  hasher.update(ZERO_BYTE);
  hasher.update(binary);
  hasher.update(ZERO_BYTE);
  hasher.update(codeRes);
  hasher.update(ZERO_BYTE);
  hasher.update(icon);
  return hasher.digest("hex");
}

function verifyStagedHelperBundle(stageRoot: string): string | null {
  if (!walkTrustedSegments(stageRoot, STAGED_HELPER_PLIST_SEGMENTS, false, false)) return null;
  return walkTrustedSegments(stageRoot, STAGED_HELPER_BIN_SEGMENTS, true, false);
}

function stagedHelperMatches(
  stageRoot: string,
  stagedApp: string,
  stampPath: string,
  expectedStamp: string,
): string | null {
  const saved = readRegularFile(stampPath, false, false);
  if (!saved || saved.toString("utf8").trim() !== expectedStamp) return null;
  const existingBin = verifyStagedHelperBundle(stageRoot);
  if (!existingBin || computeMacosHelperStamp(stagedApp, false) !== expectedStamp) return null;
  return existingBin;
}

interface StageDirLock {
  path: string;
  ino: number;
}

function acquireStageLock(
  stageRoot: string,
  waitMs = STAGE_LOCK_WAIT_MS,
  staleMs = STAGE_LOCK_STALE_MS,
): StageDirLock | null {
  const lockPath = join(stageRoot, MACOS_HELPER_LOCK_NAME);
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      return { path: lockPath, ino: lstatSync(lockPath).ino };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return null;
      let reclaimed = false;
      try {
        const st = lstatSync(lockPath);
        if (Date.now() - st.mtimeMs >= staleMs) {
          const staleDest = join(
            stageRoot,
            `${MACOS_HELPER_LOCK_NAME}.stale-${process.pid}-${randomBytes(8).toString("hex")}`,
          );
          renameSync(lockPath, staleDest);
          rmSync(staleDest, { recursive: true, force: true });
          reclaimed = true;
        }
      } catch {
        // Lock disappeared, lost atomic rename race, or unreadable -> respect deadline below.
      }
      if (Date.now() >= deadline) return null;
      if (!reclaimed) Atomics.wait(STAGE_LOCK_SLEEP_BUF, 0, 0, 25);
    }
  }
}

function releaseStageLock(lock: StageDirLock): void {
  try {
    const st = lstatSync(lock.path);
    if (!st.isSymbolicLink() && st.isDirectory() && st.ino === lock.ino) {
      rmSync(lock.path, { recursive: true, force: true });
    }
  } catch {
    // Lock already gone.
  }
}

function defaultCopyBundle(srcBundle: string, destApp: string): void {
  execFileSync("/usr/bin/ditto", [srcBundle, destApp], {
    stdio: "ignore",
    timeout: 10_000,
    env: sanitizeChildEnv(scrubStrictChildEnv(process.env)),
  });
}

function stageDaemonMacosHelper(
  bundledBin: string,
  stageRoot: string,
  opts: {
    copyBundle?: (srcBundle: string, destApp: string) => void;
    stageLockWaitMs?: number;
    stageLockStaleMs?: number;
  } = {},
): string | null {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const srcBundle = dirname(dirname(dirname(bundledBin)));
  const expectedStamp = computeMacosHelperStamp(srcBundle, true);
  if (!expectedStamp) return null;

  try {
    mkdirSync(dirname(stageRoot), { recursive: true });
    try {
      mkdirSync(stageRoot, { mode: 0o700 });
      chmodSync(stageRoot, 0o700);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return null;
    }
    const rootSt = lstatSync(stageRoot);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory() || (rootSt.mode & 0o022) !== 0) return null;
    if (uid !== undefined && rootSt.uid !== uid) return null;

    const stagedApp = join(stageRoot, MACOS_HELPER_APP_NAME);
    const stampPath = join(stageRoot, MACOS_HELPER_STAMP_NAME);
    const fastHit = stagedHelperMatches(stageRoot, stagedApp, stampPath, expectedStamp);
    if (fastHit) return fastHit;

    const lock = acquireStageLock(stageRoot, opts.stageLockWaitMs, opts.stageLockStaleMs);
    if (!lock) return null;
    try {
      const postLockHit = stagedHelperMatches(stageRoot, stagedApp, stampPath, expectedStamp);
      if (postLockHit) return postLockHit;

      const nonce = `${process.pid}-${randomBytes(8).toString("hex")}`;
      const tmpDir = join(stageRoot, `.stage-${nonce}`);
      const oldApp = join(stageRoot, `.old-${nonce}`);
      const tmpApp = join(tmpDir, MACOS_HELPER_APP_NAME);
      const tmpStamp = join(stageRoot, `.stamp-${nonce}`);
      try {
        mkdirSync(tmpDir, { mode: 0o700 });
        (opts.copyBundle ?? defaultCopyBundle)(srcBundle, tmpApp);
        if (computeMacosHelperStamp(tmpApp, false) !== expectedStamp) return null;

        let existingSt: ReturnType<typeof lstatSync> | null = null;
        try {
          existingSt = lstatSync(stagedApp);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
        }
        let movedOld = false;
        if (existingSt) {
          if (existingSt.isSymbolicLink() || !existingSt.isDirectory()) {
            rmSync(stagedApp, { force: true });
          } else {
            renameSync(stagedApp, oldApp);
            movedOld = true;
          }
        }

        try {
          renameSync(tmpApp, stagedApp);
        } catch {
          if (movedOld) renameSync(oldApp, stagedApp);
          return null;
        }

        try {
          const stampSt = lstatSync(stampPath);
          if (stampSt.isDirectory() && !stampSt.isSymbolicLink()) {
            rmSync(stampPath, { recursive: true, force: true });
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
        }
        writeFileSync(tmpStamp, `${expectedStamp}\n`, { mode: 0o600 });
        renameSync(tmpStamp, stampPath);
        return verifyStagedHelperBundle(stageRoot);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
        rmSync(tmpStamp, { force: true });
        rmSync(oldApp, { recursive: true, force: true });
      }
    } finally {
      releaseStageLock(lock);
    }
  } catch {
    return null;
  }
}

function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.HOME?.trim();
  if (fromEnv) return isAbsolute(fromEnv) ? fromEnv : undefined;
  try {
    const fallback = homedir();
    return fallback && isAbsolute(fallback) ? fallback : undefined;
  } catch {
    return undefined;
  }
}

function defaultMacosHelperStageRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = resolveHomeDir(env);
  return home ? join(home, "Library", "Application Support", "Alook") : undefined;
}

export function resolveDaemonMacosHelperPath(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    platform?: NodeJS.Platform;
    searchRoots?: readonly string[];
    stageRoot?: string | null;
    copyBundle?: (srcBundle: string, destApp: string) => void;
    stageLockWaitMs?: number;
    stageLockStaleMs?: number;
  } = {},
): string | undefined {
  if (isComputerHelperDisabled(env)) return undefined;
  const explicit = readEnvCaseInsensitive(env, "ALOOK_COMPUTER_MACOS_HELPER");
  if (explicit) return explicit;
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const roots = options.searchRoots ?? (() => {
    const list = ["/Applications"];
    const home = resolveHomeDir(env);
    if (home) list.push(join(home, "Applications"));
    return list;
  })();
  const stageRoot = options.stageRoot !== undefined
    ? options.stageRoot
    : options.searchRoots
      ? null
      : (defaultMacosHelperStageRoot(env) ?? null);
  for (const root of roots) {
    if (!walkTrustedSegments(root, MACOS_HELPER_PLIST_SEGMENTS, false, true)) continue;
    const candidate = walkTrustedSegments(root, MACOS_HELPER_BIN_SEGMENTS, true, true);
    if (candidate) {
      if (stageRoot) {
        const staged = stageDaemonMacosHelper(candidate, stageRoot, options);
        if (staged) return staged;
      }
      return candidate;
    }
  }
  return undefined;
}

function resolveDaemonComputerAssetsDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.ALOOK_COMPUTER_ASSETS_DIR?.trim();
  if (explicit) return resolve(explicit);
  return ASSET_REL_CANDIDATES.map((rel) => resolve(MODULE_DIR, rel)).find((candidate) => existsSync(candidate));
}

function resolveDaemonComputerCacheDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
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
