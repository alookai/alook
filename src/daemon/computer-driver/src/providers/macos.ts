import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ComputerError, type ComputerCapabilities } from "../contract.js";
import {
  defaultCacheDir,
  resolveNativeAssetPath,
  resolvePrebuiltHelperPath,
  sanitizeChildEnv,
  type NdjsonProcessHost,
  type NdjsonProcessHostOptions,
} from "../host-process.js";
import { createNdjsonComputerProvider } from "./ndjson-provider.js";
import type { ComputerProvider, ComputerProviderOptions } from "./types.js";

const MACOS_HELPER_ASSET_PATH = "macos/alook-computer-macos";
const MACOS_HELPER_SOURCE_PATH = "macos/main.swift";

const SWIFT_FRAMEWORKS = [
  "AppKit", "ApplicationServices", "CoreGraphics", "CoreImage",
  "CoreMedia", "ImageIO", "ScreenCaptureKit", "UniformTypeIdentifiers",
] as const;

interface MacosHelperDeps {
  isExecutable?: (filePath: string) => boolean;
  readXcodeSelectPath?: () => string | null;
  compileSwift?: (swiftcPath: string, sourcePath: string, outPath: string) => void;
  resolvePrebuilt?: (relativePath: string, options: { explicitPath?: string; assetsDir?: string }) => string | undefined;
  resolveSource?: (relativePath: string, options: { assetsDir?: string }) => string;
  hostFactory?: (options: NdjsonProcessHostOptions) => NdjsonProcessHost;
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function ensureExecutablePrebuilt(
  prebuiltPath: string,
  options: ComputerProviderOptions,
  checkExec: (p: string) => boolean,
): string | null {
  if (checkExec(prebuiltPath)) return prebuiltPath;
  if (!isRegularFile(prebuiltPath)) return null;
  try {
    chmodSync(prebuiltPath, 0o755);
    if (checkExec(prebuiltPath)) return prebuiltPath;
  } catch {
    // Fall back to a writable cached copy for read-only install roots.
  }
  const hash = createHash("sha256").update(readFileSync(prebuiltPath)).digest("hex").slice(0, 16);
  const cachedPath = join(options.cacheDir ?? defaultCacheDir(), "macos", `prebuilt-${hash}`, "alook-computer-macos");
  if (checkExec(cachedPath)) return cachedPath;
  mkdirSync(dirname(cachedPath), { recursive: true });
  const tmpPath = `${cachedPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    copyFileSync(prebuiltPath, tmpPath);
    chmodSync(tmpPath, 0o755);
    renameSync(tmpPath, cachedPath);
    return checkExec(cachedPath) ? cachedPath : null;
  } catch {
    rmSync(tmpPath, { force: true });
    return null;
  }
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

export function findInstalledSwiftc(options: ComputerProviderOptions = {}, deps: MacosHelperDeps = {}): string | null {
  const checkExec = deps.isExecutable ?? isExecutableFile;
  const devDir = deps.readXcodeSelectPath ? deps.readXcodeSelectPath() : readSystemXcodeSelectPath(options);
  const candidates: string[] = [];
  if (devDir) {
    candidates.push(
      join(devDir, "Toolchains", "XcodeDefault.xctoolchain", "usr", "bin", "swiftc"),
      join(devDir, "usr", "bin", "swiftc"),
    );
  }
  candidates.push(
    "/Library/Developer/CommandLineTools/usr/bin/swiftc",
    "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc",
  );
  return candidates.find((candidate) => checkExec(candidate)) ?? null;
}

function findMacosSdkPath(devDir: string | null): string | null {
  const candidates = [
    ...(devDir
      ? [
          join(devDir, "Platforms", "MacOSX.platform", "Developer", "SDKs", "MacOSX.sdk"),
          join(devDir, "SDKs", "MacOSX.sdk"),
        ]
      : []),
    "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk",
    "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk",
  ];
  return candidates.find((p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  }) ?? null;
}

function compileSwiftSource(
  swiftcPath: string,
  sourcePath: string,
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
    sourcePath,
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
    const message = err instanceof Error ? err.message : String(err);
    throw new ComputerError(
      "helper_unavailable",
      `Failed compiling macOS Swift helper: ${message}`,
      stderr ? `swiftc stderr: ${stderr.slice(0, 600)}` : undefined,
    );
  }
}

export function resolveMacosHelperBinary(options: ComputerProviderOptions = {}, deps: MacosHelperDeps = {}): string {
  const checkExec = deps.isExecutable ?? isExecutableFile;
  const explicit = options.helperPaths?.macos?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    if (!checkExec(resolved)) {
      throw new ComputerError(
        "helper_unavailable",
        `Configured macOS helper binary is missing or not executable: "${resolved}".`,
        "Verify options.helperPaths.macos points to an executable binary.",
      );
    }
    return resolved;
  }

  const prebuilt = deps.resolvePrebuilt
    ? deps.resolvePrebuilt(MACOS_HELPER_ASSET_PATH, { assetsDir: options.assetsDir })
    : resolvePrebuiltHelperPath(MACOS_HELPER_ASSET_PATH, { assetsDir: options.assetsDir });
  if (prebuilt) {
    const runnable = ensureExecutablePrebuilt(prebuilt, options, checkExec);
    if (runnable) return runnable;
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
  const hash = createHash("sha256").update(readFileSync(sourcePath)).digest("hex").slice(0, 16);
  const cachedPath = join(options.cacheDir ?? defaultCacheDir(), "macos", hash, "alook-computer-macos");
  if (checkExec(cachedPath)) return cachedPath;

  mkdirSync(dirname(cachedPath), { recursive: true });
  const tmpPath = `${cachedPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    if (deps.compileSwift) deps.compileSwift(swiftcPath, sourcePath, tmpPath);
    else compileSwiftSource(swiftcPath, sourcePath, tmpPath, options, devDir);
    chmodSync(tmpPath, 0o755);
    renameSync(tmpPath, cachedPath);
    return cachedPath;
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function macosCapabilities(): ComputerCapabilities {
  return {
    platform: "macos",
    actions: {
      click: true, setValue: true, typeText: true, typeTextElement: true,
      pressKey: true, hotkey: true, scroll: true, launchApp: true, secondaryAction: true,
    },
    observation: {
      accessibilityTree: true, treeDiff: true, screenshots: true, disabledState: true,
    },
    background: {
      semanticActions: true, pointer: false, keyboard: false,
    },
  };
}

export function createMacosComputerProvider(
  options: ComputerProviderOptions = {},
  deps: MacosHelperDeps = {},
): ComputerProvider {
  let resolvedBinary: string | undefined;

  return createNdjsonComputerProvider({
    platform: "macos",
    capabilities: macosCapabilities,
    options,
    hostFactory: deps.hostFactory,
    resolveSpawn: () => {
      const binary = resolvedBinary ?? resolveMacosHelperBinary(options, deps);
      resolvedBinary = binary;
      return { command: binary, args: ["--serve"], helperPath: binary };
    },
    peekHelperPath: () => {
      if (resolvedBinary) return resolvedBinary;
      const checkExec = deps.isExecutable ?? isExecutableFile;
      const explicit = options.helperPaths?.macos?.trim();
      if (explicit && checkExec(resolve(explicit))) return resolve(explicit);
      const prebuilt = deps.resolvePrebuilt
        ? deps.resolvePrebuilt(MACOS_HELPER_ASSET_PATH, { assetsDir: options.assetsDir })
        : resolvePrebuiltHelperPath(MACOS_HELPER_ASSET_PATH, { assetsDir: options.assetsDir });
      return prebuilt && checkExec(prebuilt) ? prebuilt : undefined;
    },
  });
}
