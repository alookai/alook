import { createRequire } from "module";
import { existsSync, readdirSync, readFileSync, realpathSync } from "fs";
import { homedir } from "os";
import * as path from "path";
import { resolveCommandOnPath, type BinaryProbeFs, type ProbeDeps } from "../../internal/probe.js";
import { findWindowsShimTargetPaths } from "../../internal/runtime-provenance.js";

const PI_SDK_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

function parsePiSdkPackageJson(
  pkgJsonPath: string,
  existsSyncFn: (p: string) => boolean = existsSync,
  readFileSyncFn: (p: string, enc: "utf8") => string = (p, enc) => readFileSync(p, enc),
): { version?: string } | null {
  if (!existsSyncFn(pkgJsonPath)) return null;
  try {
    const pkg = JSON.parse(readFileSyncFn(pkgJsonPath, "utf8")) as { name?: unknown; version?: unknown };
    if (pkg.name === PI_SDK_PACKAGE_NAME) {
      return { version: typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : undefined };
    }
  } catch {
    // ignore unreadable or invalid package.json
  }
  return null;
}

type PiPathsFs = Pick<BinaryProbeFs, "existsSync" | "readFileSync" | "realpathSync">;

export function resolvePiSdkPackageDirFromBin(
  binPath: string,
  platform: NodeJS.Platform = process.platform,
  fsApi: PiPathsFs = {},
): string | undefined {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const realpathSyncFn = fsApi.realpathSync ?? ((p) => realpathSync(p));
  const existsSyncFn = fsApi.existsSync ?? existsSync;
  const readFileSyncFn = fsApi.readFileSync ?? ((p, enc) => readFileSync(p, enc));

  const walkFrom = (target: string): string | undefined => {
    let start = target;
    try { start = realpathSyncFn(target); } catch { /* keep target */ }
    let dir = pathApi.dirname(start);
    for (let i = 0; i < 8; i++) {
      if (parsePiSdkPackageJson(pathApi.join(dir, "package.json"), existsSyncFn, readFileSyncFn)) return dir;
      const siblingDir = pathApi.join(dir, "node_modules", ...PI_SDK_PACKAGE_NAME.split("/"));
      if (parsePiSdkPackageJson(pathApi.join(siblingDir, "package.json"), existsSyncFn, readFileSyncFn)) return siblingDir;
      const parent = pathApi.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return undefined;
  };

  const direct = walkFrom(binPath);
  if (direct) return direct;
  if (platform === "win32") {
    for (const shimTarget of findWindowsShimTargetPaths(binPath, readFileSyncFn)) {
      const hit = walkFrom(shimTarget);
      if (hit) return hit;
    }
  }
  return undefined;
}

export function resolvePiSdkPackageDir(deps: ProbeDeps = {}): string | undefined {
  const binPath = resolveCommandOnPath("pi", deps);
  return binPath ? resolvePiSdkPackageDirFromBin(binPath) : undefined;
}

/**
 * Pure-JS fresh disk read of `@earendil-works/pi-coding-agent` version (no subprocesses,
 * bypasses `require.cache`). Checks `binPath` ancestors + sibling `node_modules`, then
 * falls back to in-process `createRequire().resolve(...)`.
 */
export function readPiSdkVersionFresh(
  binPath: string | null,
  platform: NodeJS.Platform = process.platform,
  fsApi: PiPathsFs = {},
): string | undefined {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const existsSyncFn = fsApi.existsSync ?? existsSync;
  const readFileSyncFn = fsApi.readFileSync ?? ((p, enc) => readFileSync(p, enc));
  if (binPath) {
    const dir = resolvePiSdkPackageDirFromBin(binPath, platform, fsApi);
    if (dir) {
      const version = parsePiSdkPackageJson(pathApi.join(dir, "package.json"), existsSyncFn, readFileSyncFn)?.version;
      if (version) return version;
    }
  }
  try {
    const resolvedPkg = createRequire(import.meta.url).resolve(`${PI_SDK_PACKAGE_NAME}/package.json`);
    return parsePiSdkPackageJson(resolvedPkg, existsSyncFn, readFileSyncFn)?.version;
  } catch {
    return undefined;
  }
}

export function findPiSessionFile(sessionDir: string, sessionId: string): string | null {
  let entries: string[];
  try {
    entries = readdirSync(sessionDir);
  } catch {
    return null;
  }
  const suffix = `_${sessionId}.jsonl`;
  const match = entries.find((entry) => entry.endsWith(suffix));
  return match ? path.join(sessionDir, match) : null;
}

/**
 * Resolve the Pi SDK's session directory for `cwd`.
 *
 * Prefers the SDK's own `getDefaultSessionDir`. That function is NOT on the
 * vendor barrel (it enumerates re-exports by name and omits this one), so
 * calling it unconditionally throws `sdk.getDefaultSessionDir is not a
 * function` and takes down every Pi resume — `withSessionDirHelper` in
 * `sessionDeps.ts` grafts it on from the deep `core/session-manager.js` module,
 * which is why it's usually present here despite the barrel gap.
 *
 * The fallback reproduces the SDK's rule (`core/session-manager.js`):
 * `<agentDir>/sessions/--<cwd with the leading separator stripped and
 * remaining separators/colons turned into dashes>--`, rooted at the exported
 * `getAgentDir()` (or `~/.pi/agent`). `getAgentDir` is the very function
 * `session-manager.js` itself imports as `getDefaultAgentDir`, so the two
 * paths agree today. This copy is the layer that can rot if the vendor
 * changes its encoding — see the drift note in the plan.
 *
 * Unlike the SDK helper this does not create the directory. That's fine:
 * `SessionManager` mkdirs on its first write, and `findPiSessionFile` treats
 * a missing dir as "no match" rather than an error.
 */
export function resolvePiSessionDir(
  sdk: { getDefaultSessionDir?: (cwd: string) => string; getAgentDir?: () => string },
  cwd: string,
): string {
  if (typeof sdk.getDefaultSessionDir === "function") return sdk.getDefaultSessionDir(cwd);
  const agentDir = typeof sdk.getAgentDir === "function"
    ? sdk.getAgentDir()
    : path.join(homedir(), ".pi", "agent");
  const encoded = `--${path.resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return path.join(agentDir, "sessions", encoded);
}

export function resolvePiSdkVersionFromPath(deps: ProbeDeps = {}): string | undefined {
  const dir = resolvePiSdkPackageDir(deps);
  return dir ? parsePiSdkPackageJson(path.join(dir, "package.json"))?.version : undefined;
}

export function readPiSdkVersion(): string | undefined {
  try {
    const resolvedPkg = createRequire(import.meta.url).resolve(`${PI_SDK_PACKAGE_NAME}/package.json`);
    const version = parsePiSdkPackageJson(resolvedPkg)?.version;
    if (version) return version;
  } catch {
    // fall back to PATH lookup
  }
  return resolvePiSdkVersionFromPath();
}

