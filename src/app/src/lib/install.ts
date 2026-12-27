import { chmodSync, cpSync, existsSync, lstatSync, readdirSync, rmSync } from "fs";
import { dirname, join, relative } from "path";
import { fileURLToPath } from "url";
import { SELF_HOSTED_DIR } from "./constants.js";
import { ensurePrivateDir } from "./secrets.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const STALE_ASSET_PURGE_PATHS = [
  "web/out",
  "web/src",
  "web/shared-runtime",
  "web/custom-worker.ts",
  "web/tsconfig.json",
  "api/migrations",
] as const;

export function normalizeInstallFilePath(path: string): string {
  return path.replaceAll("\\", "/");
}

function bundledDir(): string {
  const candidate = join(__dirname, "..", "..", "bundled");
  if (existsSync(candidate)) return candidate;
  const npmCandidate = join(__dirname, "..", "bundled");
  if (existsSync(npmCandidate)) return npmCandidate;
  throw new Error("Cannot find bundled directory. Package may be corrupted.");
}

function bundledFiles(rootDir: string, currentDir = rootDir): string[] {
  return readdirSync(currentDir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(currentDir, entry.name);
    return entry.isDirectory()
      ? bundledFiles(rootDir, path)
      : [normalizeInstallFilePath(relative(rootDir, path))];
  });
}

function isInstalledFile(path: string): boolean {
  try {
    return !lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function resolveSafePurgeTarget(installDir: string, relativePath: string): string {
  const parts = relativePath.split("/");
  let current = installDir;
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = join(current, parts[index]!);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Refusing non-directory self-hosted path: ${current}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return join(installDir, ...parts);
      }
      throw err;
    }
  }
  return join(installDir, ...parts);
}

function purgeStaleBundledAssets(installDir: string): void {
  for (const rel of STALE_ASSET_PURGE_PATHS) {
    const target = resolveSafePurgeTarget(installDir, rel);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked self-hosted asset path: ${target}`);
    }
    rmSync(target, { recursive: true, force: true });
  }
}

export function isInstalled(sourceDir = bundledDir(), installDir = SELF_HOSTED_DIR): boolean {
  return getMissingInstallFiles(sourceDir, installDir).length === 0;
}

export function getMissingInstallFiles(
  sourceDir = bundledDir(),
  installDir = SELF_HOSTED_DIR,
): string[] {
  return bundledFiles(sourceDir)
    .filter((file) => !isInstalledFile(join(installDir, file)))
    .sort();
}

export function assertInstallationComplete(
  sourceDir = bundledDir(),
  installDir = SELF_HOSTED_DIR,
): void {
  const missingFiles = getMissingInstallFiles(sourceDir, installDir);
  if (missingFiles.length === 0) return;

  const preview = missingFiles.slice(0, 10).join(", ");
  const remainder = missingFiles.length > 10
    ? `, and ${missingFiles.length - 10} more`
    : "";
  throw new Error(
    `Alook installation is incomplete after installing bundled assets. Missing required files: ${preview}${remainder}. Reinstall @alook/app and try again.`,
  );
}

function tightenInstalledDirectories(sourceDir: string, installDir: string): void {
  if (process.platform === "win32") return;
  const walk = (srcCurrent: string, dstCurrent: string): void => {
    for (const entry of readdirSync(srcCurrent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dstPath = join(dstCurrent, entry.name);
      const stat = lstatSync(dstPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Refusing non-directory self-hosted path: ${dstPath}`);
      }
      chmodSync(dstPath, 0o700);
      walk(join(srcCurrent, entry.name), dstPath);
    }
  };
  walk(sourceDir, installDir);
}

export function installBundled(
  sourceDir = bundledDir(),
  installDir = SELF_HOSTED_DIR,
): void {
  ensurePrivateDir(installDir);
  purgeStaleBundledAssets(installDir);
  cpSync(sourceDir, installDir, { recursive: true });
  tightenInstalledDirectories(sourceDir, installDir);
  console.log(`Installed to ${installDir}`);
}
