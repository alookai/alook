import * as fs from "node:fs";
import * as path from "node:path";
import type {
  BackendInstallMethod,
  BackendUpdateCapability,
  BuiltinBackendId,
} from "../contract.js";
import { safeHomeDir } from "./probe.js";

export interface RuntimeInstallProvenance {
  readonly installMethod: BackendInstallMethod;
  readonly updateCapability: BackendUpdateCapability;
  /** Only populated when `installMethod === "native"` and `updateCapability === "supported"`. */
  readonly verifiedNativeExecutablePath?: string;
}

export interface RuntimeProvenanceDeps {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly nodePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly realpathSync?: (filePath: string) => string;
  readonly existsSync?: (filePath: string) => boolean;
  readonly readFileSync?: (filePath: string, encoding: "utf8") => string;
  readonly statSync?: (filePath: string) => { isFile(): boolean };
}

const APP_MANAGED_BACKENDS: ReadonlySet<BuiltinBackendId> = new Set([
  "codex-app",
  "agy",
  "cursor",
  "cursor-sdk",
]);

const OFFICIAL_NPM_PACKAGES: Partial<Readonly<Record<BuiltinBackendId, string>>> = {
  claude: "@anthropic-ai/claude-code",
  "codex-cli": "@openai/codex",
  opencode: "opencode-ai",
  pi: "@earendil-works/pi-coding-agent",
};

const MAX_PACKAGE_WALK_DEPTH = 8;
const MAX_SHIM_BYTES = 4_096;

function toSlash(value: string): string {
  return value.replace(/\\/g, "/");
}

function pathApiFor(filePath: string, platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === "win32" || /^[A-Za-z]:[\\/]/.test(filePath) || filePath.startsWith("\\\\")
    ? path.win32
    : path.posix;
}

function normalizeForPrefix(value: string, platform: NodeJS.Platform): string {
  const pathApi = pathApiFor(value, platform);
  const normalized = pathApi.normalize(value);
  const slashed = toSlash(normalized).replace(/\/+$/, "");
  return pathApi === path.win32 ? slashed.toLowerCase() : slashed;
}

function isPathInside(candidate: string, dir: string, platform: NodeJS.Platform): boolean {
  const normCandidate = normalizeForPrefix(candidate, platform);
  const normDir = normalizeForPrefix(dir, platform);
  if (!normDir) return false;
  return normCandidate === normDir || normCandidate.startsWith(`${normDir}/`);
}

function isAppBundlePath(filePath: string): boolean {
  return /\.app(?:\/|$)/i.test(toSlash(filePath));
}

function isHomebrewFormulaOrCaskPath(filePath: string): boolean {
  const normalized = toSlash(filePath).toLowerCase();
  return /(?:^|\/)(?:cellar|caskroom)\//.test(normalized);
}

function isHomebrewPrefixPath(filePath: string): boolean {
  const normalized = toSlash(filePath).toLowerCase();
  return /(?:^|\/)(?:opt\/homebrew|usr\/local\/cellar|usr\/local\/caskroom|home\/linuxbrew|\.linuxbrew|homebrew)\//.test(normalized);
}

function isVersionManagerPath(filePath: string): boolean {
  const normalized = toSlash(filePath).toLowerCase();
  return /(?:^|\/)(?:\.nvm|nvm|\.fnm|fnm|fnm_multishells|\.asdf|asdf|\.mise|mise|\.volta|volta|\.nodenv|nodenv|\.n\/versions|n\/versions|scoop\/shims)\//.test(normalized);
}

function isPnpmGlobalPath(
  filePath: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): boolean {
  const pnpmHome = env.PNPM_HOME?.trim();
  if (pnpmHome && isPathInside(filePath, pnpmHome, platform)) return true;
  const normalized = toSlash(filePath).toLowerCase();
  return /(?:^|\/)(?:pnpm\/global|pnpm-global|library\/pnpm|local\/share\/pnpm|appdata\/local\/pnpm)\//.test(normalized);
}

function readPackageName(
  pkgDir: string,
  existsSyncFn: (p: string) => boolean,
  readFileSyncFn: (p: string, enc: "utf8") => string,
  pathApi: typeof path.posix | typeof path.win32,
): string | null {
  const pkgJsonPath = pathApi.join(pkgDir, "package.json");
  if (!existsSyncFn(pkgJsonPath)) return null;
  try {
    const parsed = JSON.parse(readFileSyncFn(pkgJsonPath, "utf8")) as { name?: unknown };
    return typeof parsed.name === "string" ? parsed.name : null;
  } catch {
    return null;
  }
}

export function findWindowsShimTargetPaths(
  shimPath: string,
  readFileSyncFn: (p: string, enc: "utf8") => string = (p, enc) => fs.readFileSync(p, enc),
): string[] {
  if (!/\.(cmd|bat|ps1)$/i.test(shimPath)) return [];
  const shimDir = path.win32.dirname(shimPath);
  try {
    const content = readFileSyncFn(shimPath, "utf8").slice(0, MAX_SHIM_BYTES);
    const relMatches = content.match(/(?:global[\\/][^"'\s\r\n]+?[\\/])?node_modules[\\/][^"'\s\r\n]+/gi) ?? [];
    return relMatches.map((rel) => path.win32.resolve(shimDir, rel));
  } catch {
    return [];
  }
}

function findNodeModulesPackageDir(
  startPath: string,
  expectedPackageName: string,
  platform: NodeJS.Platform,
  existsSyncFn: (p: string) => boolean,
  readFileSyncFn: (p: string, enc: "utf8") => string,
): string | null {
  const pathApi = pathApiFor(startPath, platform);

  const inspectDir = (candidateDir: string): string | null => {
    const normalized = toSlash(candidateDir).toLowerCase();
    if (!normalized.includes("/node_modules/")) return null;
    return readPackageName(candidateDir, existsSyncFn, readFileSyncFn, pathApi) === expectedPackageName
      ? candidateDir
      : null;
  };

  let current = pathApi.dirname(startPath);
  for (let i = 0; i < MAX_PACKAGE_WALK_DEPTH; i += 1) {
    const direct = inspectDir(current);
    if (direct) return direct;

    const parent = pathApi.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (platform === "win32") {
    for (const joined of findWindowsShimTargetPaths(startPath, readFileSyncFn)) {
      let dir = pathApi.dirname(joined);
      for (let depth = 0; depth < 6; depth += 1) {
        const hit = inspectDir(dir);
        if (hit) return hit;
        const parent = pathApi.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  }

  return null;
}

function readNpmConfigPrefix(env: NodeJS.ProcessEnv): string | undefined {
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "npm_config_prefix" && value?.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function isStandardGlobalNpmPackageDir(
  pkgDir: string,
  binPath: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  nodePath: string,
  realpathSyncFn: (p: string) => string,
  existsSyncFn: (p: string) => boolean,
): boolean {
  const pathApi = pathApiFor(pkgDir, platform);
  const normalizedBin = toSlash(binPath).toLowerCase();
  if (normalizedBin.includes("/node_modules/.bin/")) return false;

  const pkgSegments = toSlash(pathApi.normalize(pkgDir)).split("/");
  const nmIdx = pkgSegments.lastIndexOf("node_modules");
  if (nmIdx <= 0) return false;
  const nmParent = pkgSegments.slice(0, nmIdx).join("/") || "/";

  if (existsSyncFn(pathApi.join(nmParent, "package.json"))) {
    return false;
  }

  const normNmParent = normalizeForPrefix(nmParent, platform);

  // If npm_config_prefix (any case — npm normalizes npm_config_* keys case-insensitively) is set,
  // npm -g will ONLY install into that prefix; matching another prefix would cause shadow installs.
  const npmPrefix = readNpmConfigPrefix(env);
  if (npmPrefix) {
    const expectedLib = platform === "win32" ? npmPrefix : pathApi.join(npmPrefix, "lib");
    return normNmParent === normalizeForPrefix(expectedLib, platform);
  }

  if (platform === "win32") {
    const allowedWinRoots: string[] = [];
    if (env.APPDATA?.trim()) {
      allowedWinRoots.push(path.win32.join(env.APPDATA.trim(), "npm"));
    }
    if (nodePath) {
      allowedWinRoots.push(path.win32.dirname(nodePath));
    }
    if (allowedWinRoots.some((root) => normNmParent === normalizeForPrefix(root, platform))) {
      return true;
    }
    return /(?:^|\/)(?:appdata\/roaming\/npm|program files\/nodejs)$/i.test(normNmParent);
  }

  if (pathApi.basename(nmParent) !== "lib") {
    return false;
  }

  const allowedPosixLibRoots = new Set<string>();
  const addNodePrefix = (candidateNodePath: string) => {
    if (!candidateNodePath) return;
    const nodePathApi = pathApiFor(candidateNodePath, platform);
    const prefixLib = nodePathApi.resolve(nodePathApi.dirname(candidateNodePath), "..", "lib");
    allowedPosixLibRoots.add(normalizeForPrefix(prefixLib, platform));
    const normNode = normalizeForPrefix(candidateNodePath, platform);
    if (normNode.startsWith("/opt/homebrew/")) allowedPosixLibRoots.add("/opt/homebrew/lib");
    if (normNode.startsWith("/usr/local/")) allowedPosixLibRoots.add("/usr/local/lib");
    if (normNode.startsWith("/home/linuxbrew/.linuxbrew/")) {
      allowedPosixLibRoots.add("/home/linuxbrew/.linuxbrew/lib");
    }
    if (normNode.startsWith("/usr/bin/") || normNode === "/usr/bin/node") {
      allowedPosixLibRoots.add("/usr/lib");
      allowedPosixLibRoots.add("/usr/local/lib");
    }
  };

  addNodePrefix(nodePath);
  try {
    addNodePrefix(realpathSyncFn(nodePath));
  } catch {
    try {
      const nodePathApi = pathApiFor(nodePath, platform);
      const realNodeDir = realpathSyncFn(nodePathApi.dirname(nodePath));
      addNodePrefix(nodePathApi.join(realNodeDir, nodePathApi.basename(nodePath)));
    } catch {
      // Ignore unresolvable nodePath symlink; rely on raw nodePath prefix.
    }
  }

  return allowedPosixLibRoots.has(normNmParent);
}

function isVerifiedNativeInstall(
  backendId: BuiltinBackendId,
  binPath: string,
  realPath: string,
  platform: NodeJS.Platform,
  home: string,
  realpathSyncFn: (p: string) => string,
  statSyncFn: (p: string) => { isFile(): boolean },
): boolean {
  if (backendId !== "claude" && backendId !== "opencode") return false;
  if (!home) return false;
  if (platform === "win32" && !/\.exe$/i.test(realPath)) return false;

  const pathApi = pathApiFor(home, platform);
  if (toSlash(realPath).toLowerCase().includes("/node_modules/")) return false;
  try {
    if (!statSyncFn(realPath).isFile()) return false;
  } catch {
    return false;
  }

  let realHome = home;
  try {
    realHome = realpathSyncFn(home);
  } catch {
    realHome = home;
  }
  const homes = realHome === home ? [home] : [home, realHome];

  const allowedRoots = homes.flatMap((h) => (
    backendId === "claude"
      ? [
          pathApi.join(h, ".local", "bin"),
          pathApi.join(h, ".local", "share", "claude"),
          pathApi.join(h, ".claude", "local"),
        ]
      : [
          pathApi.join(h, ".opencode", "bin"),
          pathApi.join(h, ".local", "bin"),
        ]
  ));

  const binInAllowed = allowedRoots.some((root) => isPathInside(binPath, root, platform));
  const realInAllowed = allowedRoots.some((root) => isPathInside(realPath, root, platform));
  return binInAllowed && realInAllowed;
}

export function detectRuntimeInstallProvenance(
  backendId: BuiltinBackendId,
  resolvedExecutablePath: string | null | undefined,
  deps: RuntimeProvenanceDeps = {},
): RuntimeInstallProvenance {
  if (APP_MANAGED_BACKENDS.has(backendId)) {
    return { installMethod: "app_managed", updateCapability: "app_managed" };
  }

  const trimmed = resolvedExecutablePath?.trim();
  if (!trimmed) {
    return { installMethod: "unknown", updateCapability: "manual" };
  }

  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const nodePath = deps.nodePath ?? process.execPath;
  const home = safeHomeDir(platform, env, deps.homeDir);
  const realpathSyncFn = deps.realpathSync ?? ((p) => fs.realpathSync(p));
  const existsSyncFn = deps.existsSync ?? ((p) => fs.existsSync(p));
  const readFileSyncFn = deps.readFileSync ?? ((p, enc) => fs.readFileSync(p, enc));
  const statSyncFn = deps.statSync ?? ((p) => fs.statSync(p));

  let realPath: string;
  try {
    realPath = realpathSyncFn(trimmed);
  } catch {
    return { installMethod: "unknown", updateCapability: "manual" };
  }

  if (isAppBundlePath(trimmed) || isAppBundlePath(realPath)) {
    return { installMethod: "app_managed", updateCapability: "app_managed" };
  }

  // Real Homebrew formulas and casks live inside Cellar/Caskroom — fail closed before npm checks
  // even if a brew formula bundles internal node_modules.
  if (isHomebrewFormulaOrCaskPath(trimmed) || isHomebrewFormulaOrCaskPath(realPath)) {
    return { installMethod: "brew", updateCapability: "manual" };
  }

  const inVersionManager = isVersionManagerPath(trimmed) || isVersionManagerPath(realPath);
  const expectedPkg = OFFICIAL_NPM_PACKAGES[backendId];

  if (expectedPkg) {
    const pkgDir = findNodeModulesPackageDir(
      realPath,
      expectedPkg,
      platform,
      existsSyncFn,
      readFileSyncFn,
    ) ?? (
      realPath !== trimmed
        ? findNodeModulesPackageDir(trimmed, expectedPkg, platform, existsSyncFn, readFileSyncFn)
        : null
    );

    if (pkgDir) {
      if (
        !toSlash(trimmed).toLowerCase().includes("/node_modules/.bin/")
        && (isPnpmGlobalPath(pkgDir, platform, env) || isPnpmGlobalPath(trimmed, platform, env))
      ) {
        return {
          installMethod: "pnpm",
          updateCapability: inVersionManager ? "manual" : "supported",
        };
      }
      if (inVersionManager) {
        const pathApi = pathApiFor(pkgDir, platform);
        const pkgSegments = toSlash(pathApi.normalize(pkgDir)).split("/");
        const nmIdx = pkgSegments.lastIndexOf("node_modules");
        const nmParent = nmIdx > 0 ? pkgSegments.slice(0, nmIdx).join("/") : "";
        const isLocalProject = toSlash(trimmed).toLowerCase().includes("/node_modules/.bin/")
          || (nmParent !== "" && existsSyncFn(pathApi.join(nmParent, "package.json")));
        return isLocalProject
          ? { installMethod: "unknown", updateCapability: "manual" }
          : { installMethod: "npm", updateCapability: "manual" };
      }
      if (isStandardGlobalNpmPackageDir(pkgDir, trimmed, platform, env, nodePath, realpathSyncFn, existsSyncFn)) {
        return {
          installMethod: "npm",
          updateCapability: "supported",
        };
      }
      return { installMethod: "unknown", updateCapability: "manual" };
    }
  }

  // Non-npm binaries under Homebrew prefixes (/opt/homebrew/..., /home/linuxbrew/...) remain brew + manual.
  if (isHomebrewPrefixPath(trimmed) || isHomebrewPrefixPath(realPath)) {
    return { installMethod: "brew", updateCapability: "manual" };
  }

  if (inVersionManager) {
    return { installMethod: "unknown", updateCapability: "manual" };
  }

  if (isVerifiedNativeInstall(backendId, trimmed, realPath, platform, home, realpathSyncFn, statSyncFn)) {
    return {
      installMethod: "native",
      updateCapability: "supported",
      verifiedNativeExecutablePath: realPath,
    };
  }

  return { installMethod: "unknown", updateCapability: "manual" };
}
