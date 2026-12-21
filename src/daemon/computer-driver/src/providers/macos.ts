import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync, chmodSync, closeSync, constants, lstatSync, mkdtempSync,
  openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { ComputerError, type ComputerCapabilities } from "../contract.js";
import {
  createNdjsonProcessHost, defaultCacheDir, ensureOwnedPrivateDir, isTrustedNoSymlinkPath,
  resolveNativeAssetPath, resolvePrebuiltHelperPath, sanitizeChildEnv, verifyOwnedRegularFile,
  type NdjsonProcessHostOptions,
} from "../host-process.js";
import { MacosUdsProcessHost } from "./macos-uds-host.js";
import { createNdjsonComputerProvider, makeCapabilities, type NdjsonTransport } from "./ndjson-provider.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

const MACOS_HELPER_ASSET_PATH = "macos/alook-computer-macos";
const MACOS_HELPER_SOURCE_PATH = "macos/main.swift";

const SWIFT_FRAMEWORKS = [
  "AppKit", "ApplicationServices", "CoreGraphics", "CoreImage",
  "CoreMedia", "CoreText", "ImageIO", "ScreenCaptureKit", "UniformTypeIdentifiers",
] as const;

function collectSwiftSources(mainSourcePath: string): string[] {
  const dir = dirname(mainSourcePath);
  try {
    const files = readdirSync(dir)
      .filter((name) => name.endsWith(".swift"))
      .sort()
      .map((name) => join(dir, name));
    if (files.length > 0 && files.includes(mainSourcePath)) return files;
  } catch {
    // Fallback to single main source path when directory enumeration fails.
  }
  return [mainSourcePath];
}

interface MacosHelperDeps {
  isExecutable?: (filePath: string) => boolean;
  readXcodeSelectPath?: () => string | null;
  compileSwift?: (swiftcPath: string, sourcePath: string, outPath: string) => void;
  resolvePrebuilt?: (relativePath: string, options: { explicitPath?: string; assetsDir?: string }) => string | undefined;
  resolveSource?: (relativePath: string, options: { assetsDir?: string }) => string;
  hostFactory?: (options: NdjsonProcessHostOptions) => NdjsonTransport;
}

const MACOS_ROOT_SYSTEM_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);

function hasSymlinkAncestor(targetPath: string): boolean {
  const resolved = resolve(targetPath);
  const { root } = parse(resolved);
  const parts = resolved.slice(root.length).split(sep).filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() && !MACOS_ROOT_SYSTEM_SYMLINKS.has(cur)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function isVerifiedAppBundle(bundlePath: string, executableName: string, checkExec: (filePath: string) => boolean): boolean {
  if (hasSymlinkAncestor(bundlePath)) return false;
  if (!isTrustedNoSymlinkPath(bundlePath, ["Contents", "Info.plist"], { allowRootOwner: true })) return false;
  if (!isTrustedNoSymlinkPath(bundlePath, ["Contents", "MacOS", executableName], { requireExecutable: true, allowRootOwner: true })) {
    return false;
  }
  return checkExec(join(bundlePath, "Contents", "MacOS", executableName));
}

export function resolveMacosAppBundle(
  targetPath: string,
  checkExec: (filePath: string) => boolean = isExecutableFile,
): { bundlePath: string; executablePath: string } | null {
  const resolved = resolve(targetPath);
  const normalized = resolved.replaceAll("\\", "/");
  const innerMatch = /^(.*\.app)\/Contents\/MacOS\/([^/]+)$/i.exec(normalized);
  if (innerMatch) {
    const bundlePath = resolve(innerMatch[1]!);
    const execName = innerMatch[2]!;
    if (isVerifiedAppBundle(bundlePath, execName, checkExec)) {
      return { bundlePath, executablePath: join(bundlePath, "Contents", "MacOS", execName) };
    }
    return null;
  }
  if (/\.app$/i.test(normalized)) {
    if (hasSymlinkAncestor(resolved)) return null;
    if (!isTrustedNoSymlinkPath(resolved, ["Contents", "MacOS"], { expectDir: true })) return null;
    const defaultName = basename(resolved).replace(/\.app$/i, "");
    if (isVerifiedAppBundle(resolved, defaultName, checkExec)) {
      return { bundlePath: resolved, executablePath: join(resolved, "Contents", "MacOS", defaultName) };
    }
    try {
      const macosDir = join(resolved, "Contents", "MacOS");
      const found = readdirSync(macosDir).find((entry) => isVerifiedAppBundle(resolved, entry, checkExec));
      if (found) return { bundlePath: resolved, executablePath: join(macosDir, found) };
    } catch { /* ignore */ }
  }
  return null;
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readSystemXcodeSelectPath(options: ComputerProviderOptions): string | null {
  try {
    const out = execFileSync("xcode-select", ["-p"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
      env: sanitizeChildEnv(options.env ?? process.env, { redactPatterns: options.redactEnvPatterns }),
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function macosDevRoots(devDir: string | null): string[] {
  return [...new Set([devDir, "/Library/Developer/CommandLineTools", "/Applications/Xcode.app/Contents/Developer"].filter((v): v is string => Boolean(v)))];
}

export function findInstalledSwiftc(options: ComputerProviderOptions = {}, deps: MacosHelperDeps = {}): string | null {
  const checkExec = deps.isExecutable ?? isExecutableFile;
  const devDir = deps.readXcodeSelectPath ? deps.readXcodeSelectPath() : readSystemXcodeSelectPath(options);
  const candidates = macosDevRoots(devDir).flatMap((root) => [
    join(root, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin", "swiftc"),
    join(root, "usr", "bin", "swiftc"),
  ]);
  return candidates.find((candidate) => checkExec(candidate)) ?? null;
}

function findMacosSdkPath(devDir: string | null): string | null {
  const candidates = macosDevRoots(devDir).flatMap((root) => [
    join(root, "Platforms", "MacOSX.platform", "Developer", "SDKs", "MacOSX.sdk"),
    join(root, "SDKs", "MacOSX.sdk"),
  ]);
  return candidates.find((p) => {
    try { return statSync(p).isDirectory(); } catch { return false; }
  }) ?? null;
}

function compileSwiftSource(
  swiftcPath: string,
  sourcePaths: readonly string[],
  outPath: string,
  options: ComputerProviderOptions,
  devDir: string | null,
): void {
  const arch = process.arch === "x64" ? "x86_64" : "arm64";
  const sdkPath = findMacosSdkPath(devDir);
  const args = [
    "-O",
    "-target", `${arch}-apple-macos13.4`,
    ...(sdkPath ? ["-sdk", sdkPath] : []),
    ...SWIFT_FRAMEWORKS.flatMap((fw) => ["-framework", fw]),
    ...sourcePaths,
    "-o",
    outPath,
  ];
  try {
    execFileSync(swiftcPath, args, {
      encoding: "utf8",
      timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: sanitizeChildEnv(options.env ?? process.env, { redactPatterns: options.redactEnvPatterns }),
    });
  } catch (err) {
    const stderr = (err as { stderr?: string } | undefined)?.stderr?.trim();
    throw new ComputerError(
      "helper_unavailable",
      `Failed compiling macOS Swift helper: ${err instanceof Error ? err.message : String(err)}`,
      stderr ? `swiftc stderr: ${stderr.slice(0, 600)}` : undefined,
    );
  }
}

function materializeCachedBinary(
  cacheRoot: string,
  keyDirName: string,
  expectedSha256: string | null,
  checkExec: (filePath: string) => boolean,
  produce: (stagePath: string) => void,
): string {
  ensureOwnedPrivateDir(cacheRoot);
  const macosDir = join(cacheRoot, "macos");
  ensureOwnedPrivateDir(macosDir);
  const targetDir = join(macosDir, keyDirName);
  ensureOwnedPrivateDir(targetDir);

  const cachedPath = join(targetDir, "alook-computer-macos");
  if (verifyOwnedRegularFile(cachedPath) && checkExec(cachedPath)) {
    if (!expectedSha256 || sha256Hex(readFileSync(cachedPath)) === expectedSha256) {
      return cachedPath;
    }
    rmSync(cachedPath, { force: true });
  } else {
    try {
      const st = lstatSync(cachedPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new ComputerError("helper_unavailable", `Cached helper path "${cachedPath}" is an untrusted symlink or non-file.`);
      }
    } catch (err) {
      if (err instanceof ComputerError) throw err;
    }
  }

  const stageDir = mkdtempSync(join(targetDir, ".stage-"));
  if (process.platform !== "win32") chmodSync(stageDir, 0o700);
  const stagePath = join(stageDir, `alook-computer-macos-${randomBytes(8).toString("hex")}`);
  try {
    produce(stagePath);
    if (!verifyOwnedRegularFile(stagePath)) {
      throw new ComputerError("helper_unavailable", "Staged macOS helper binary failed ownership verification.");
    }
    chmodSync(stagePath, 0o700);
    renameSync(stagePath, cachedPath);
    return cachedPath;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function writePrivateExecutable(filePath: string, bytes: Buffer): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags, 0o700);
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

export function resolveMacosHelperBinary(options: ComputerProviderOptions = {}, deps: MacosHelperDeps = {}): string {
  const checkExec = deps.isExecutable ?? isExecutableFile;
  const cacheRoot = options.cacheDir ?? defaultCacheDir();
  const explicit = options.helperPaths?.macos?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    const appBundle = resolveMacosAppBundle(resolved, checkExec);
    if (appBundle) return appBundle.executablePath;
    if (!checkExec(resolved)) {
      throw new ComputerError(
        "helper_unavailable",
        `Configured macOS helper binary is missing or not executable: "${resolved}".`,
        "Verify options.helperPaths.macos points to an executable binary or .app bundle.",
      );
    }
    return resolved;
  }

  const prebuilt = deps.resolvePrebuilt
    ? deps.resolvePrebuilt(MACOS_HELPER_ASSET_PATH, { assetsDir: options.assetsDir })
    : resolvePrebuiltHelperPath(MACOS_HELPER_ASSET_PATH, { assetsDir: options.assetsDir });
  if (prebuilt) {
    if (checkExec(prebuilt)) return prebuilt;
    if (verifyOwnedRegularFile(prebuilt)) {
      try {
        chmodSync(prebuilt, 0o755);
        if (checkExec(prebuilt)) return prebuilt;
      } catch {
        // Fall through to cached binary materialization for read-only install roots.
      }
    }
    try {
      const bytes = readFileSync(prebuilt);
      const digest = sha256Hex(bytes);
      return materializeCachedBinary(cacheRoot, `prebuilt-${digest.slice(0, 16)}`, digest, checkExec, (stagePath) => {
        writePrivateExecutable(stagePath, bytes);
      });
    } catch (err) {
      if (err instanceof ComputerError) throw err;
    }
  }

  const devDir = deps.readXcodeSelectPath ? deps.readXcodeSelectPath() : readSystemXcodeSelectPath(options);
  const swiftcPath = findInstalledSwiftc(options, { ...deps, readXcodeSelectPath: () => devDir });
  if (!swiftcPath) {
    throw new ComputerError(
      "helper_unavailable",
      "Prebuilt macOS helper is not installed and Xcode Command Line Tools are unavailable.",
      "Install the packaged prebuilt macOS helper binary or install Xcode Command Line Tools (`xcode-select --install`).",
    );
  }

  const sourcePath = deps.resolveSource
    ? deps.resolveSource(MACOS_HELPER_SOURCE_PATH, { assetsDir: options.assetsDir })
    : resolveNativeAssetPath(MACOS_HELPER_SOURCE_PATH, { assetsDir: options.assetsDir });
  const sourcePaths = collectSwiftSources(sourcePath);
  const hasher = createHash("sha256");
  for (const file of sourcePaths) {
    hasher.update(file.slice(file.lastIndexOf("/") + 1));
    hasher.update("\0");
    hasher.update(readFileSync(file));
  }
  const hash = hasher.digest("hex").slice(0, 16);
  const keyDirName = `swift-${process.arch}-${hash}`;
  return materializeCachedBinary(cacheRoot, keyDirName, null, checkExec, (stagePath) => {
    if (deps.compileSwift) deps.compileSwift(swiftcPath, sourcePath, stagePath);
    else compileSwiftSource(swiftcPath, sourcePaths, stagePath, options, devDir);
  });
}

export function macosCapabilities(): ComputerCapabilities {
  return makeCapabilities("macos");
}

export function createMacosComputerProvider(
  options: ComputerProviderOptions = {},
  deps: MacosHelperDeps = {},
): ComputerProvider {
  let resolvedBinary: string | undefined;
  const checkExec = deps.isExecutable ?? isExecutableFile;
  const defaultHostFactory = (hostOpts: NdjsonProcessHostOptions): NdjsonTransport => {
    const appBundle = resolveMacosAppBundle(hostOpts.command, checkExec);
    if (appBundle) {
      return new MacosUdsProcessHost({
        bundlePath: appBundle.bundlePath,
        env: hostOpts.env,
        redactEnvPatterns: hostOpts.redactEnvPatterns,
        idleTimeoutMs: hostOpts.idleTimeoutMs,
        requestTimeoutMs: hostOpts.requestTimeoutMs,
      });
    }
    return createNdjsonProcessHost(hostOpts);
  };

  return createNdjsonComputerProvider({
    platform: "macos",
    capabilities: macosCapabilities,
    options,
    hostFactory: deps.hostFactory ?? defaultHostFactory,
    resolveSpawn: () => {
      const binary = resolvedBinary ?? resolveMacosHelperBinary(options, deps);
      resolvedBinary = binary;
      return { command: binary, args: ["--serve"], helperPath: binary };
    },
    peekHelperPath: () => {
      if (resolvedBinary) return resolvedBinary;
      const explicit = options.helperPaths?.macos?.trim();
      if (explicit) {
        const resolved = resolve(explicit);
        const appBundle = resolveMacosAppBundle(resolved, checkExec);
        if (appBundle) return appBundle.executablePath;
        if (checkExec(resolved)) return resolved;
      }
      const prebuilt = deps.resolvePrebuilt
        ? deps.resolvePrebuilt(MACOS_HELPER_ASSET_PATH, { assetsDir: options.assetsDir })
        : resolvePrebuiltHelperPath(MACOS_HELPER_ASSET_PATH, { assetsDir: options.assetsDir });
      return prebuilt && checkExec(prebuilt) ? prebuilt : undefined;
    },
  });
}
