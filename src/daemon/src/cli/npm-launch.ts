import * as fs from "node:fs";
import * as path from "node:path";
import { readPathEnv } from "@alook/shared/child-env";

const MAX_SHIM_BYTES = 8 * 1024;
const WIN_SHELL_META_RE = /[\x00-\x1f"&|<>^]/;
const WIN_SHIM_DIR_PREFIXES = ["%~dp0\\", "%~dp0/", "%~dp0", "%dp0%\\", "%dp0%/", "%dp0%", "$basedir/", "${basedir}/", ".\\", "./"] as const;

export interface NpmLaunchCommand {
  file: string;
  prefixArgs: string[];
}

export interface NpmLaunchFileProbe {
  isFile(filePath: string): boolean;
  isExecutable(filePath: string): boolean;
  readFileText?(filePath: string, maxBytes: number): string | null;
  realpath?(filePath: string): string | null;
}

export function readBoundedShimText(filePath: string, maxBytes: number = MAX_SHIM_BYTES): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

const defaultNpmLaunchFileProbe: NpmLaunchFileProbe = {
  isFile(filePath) {
    try { return fs.statSync(filePath).isFile(); } catch { return false; }
  },
  isExecutable(filePath) {
    try { fs.accessSync(filePath, fs.constants.X_OK); return true; } catch { return false; }
  },
  readFileText: readBoundedShimText,
  realpath(filePath) {
    try { return fs.realpathSync(filePath); } catch { return null; }
  },
};

function readEnvCaseInsensitive(env: Readonly<NodeJS.ProcessEnv>, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

function pathEnvironmentKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}

function unquoteEntry(raw: string, platform: NodeJS.Platform): string {
  const trimmed = raw.trim();
  return platform === "win32" ? trimmed.replace(/^"(.*)"$/, "$1").trim() : trimmed;
}

function isSafeLaunchPath(filePath: string, platform: NodeJS.Platform): boolean {
  if (!filePath || filePath.includes("\0") || /[\r\n]/.test(filePath)) return false;
  if (platform !== "win32") return path.posix.isAbsolute(filePath);
  if (filePath.startsWith("\\\\") || filePath.startsWith("//")) return false;
  return /^[A-Za-z]:[\\/]/.test(filePath) && !WIN_SHELL_META_RE.test(filePath);
}

function normalizePathEntry(value: string, platform: NodeJS.Platform): string {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const normalized = pathApi.normalize(unquoteEntry(value, platform));
  const root = pathApi.parse(normalized).root;
  const trimmed = normalized === root ? normalized : normalized.replace(/[\\/]+$/, "");
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function envWithNodeDirOnPath(
  env: NodeJS.ProcessEnv = process.env,
  nodePath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(nodePath)) return { ...env };
  const nodeDir = pathApi.dirname(nodePath);
  if (!nodeDir) return { ...env };

  const key = pathEnvironmentKey(env, platform);
  const existing = env[key];
  const entries = existing ? existing.split(pathApi.delimiter).filter((entry) => entry.length > 0) : [];
  const target = normalizePathEntry(nodeDir, platform);
  if (entries[0] && normalizePathEntry(entries[0], platform) === target) return { ...env };
  const nextEntries = [nodeDir, ...entries.filter((entry) => normalizePathEntry(entry, platform) !== target)];
  return { ...env, [key]: nextEntries.join(pathApi.delimiter) };
}

function tokenizeShimText(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)) {
    const token = match[1] ?? match[2] ?? match[3];
    if (token) tokens.push(token);
  }
  return tokens;
}

function isVerifiedWinNpmCli(candidate: string, probe: NpmLaunchFileProbe): string | null {
  if (!isSafeLaunchPath(candidate, "win32") || candidate.includes("%")) return null;
  const normalized = path.win32.normalize(candidate);
  if (!isSafeLaunchPath(normalized, "win32") || path.win32.basename(normalized).toLowerCase() !== "npm-cli.js") return null;
  return probe.isFile(normalized) ? normalized : null;
}

function adjacentWinNpmCli(dir: string, probe: NpmLaunchFileProbe): string | null {
  return isVerifiedWinNpmCli(path.win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js"), probe);
}

function stripWinShimPrefix(token: string): string | null {
  const lower = token.toLowerCase();
  for (const prefix of WIN_SHIM_DIR_PREFIXES) {
    if (lower.startsWith(prefix)) return token.slice(prefix.length);
  }
  return null;
}

function resolveWinCmdShimToNpmCli(cmdPath: string, probe: NpmLaunchFileProbe): string | null {
  const dirs = [path.win32.dirname(cmdPath)];
  const real = probe.realpath?.(cmdPath);
  if (real && isSafeLaunchPath(real, "win32")) {
    const realDir = path.win32.dirname(real);
    if (realDir.toLowerCase() !== dirs[0]!.toLowerCase()) dirs.push(realDir);
  }
  for (const dir of dirs) {
    const direct = adjacentWinNpmCli(dir, probe);
    if (direct) return direct;
  }

  const text = probe.readFileText?.(cmdPath, MAX_SHIM_BYTES);
  if (!text) return null;
  for (const rawToken of tokenizeShimText(text)) {
    const token = rawToken.trim();
    if (!token || WIN_SHELL_META_RE.test(token)) continue;
    const relativeTail = stripWinShimPrefix(token);
    const candidates = relativeTail !== null ? dirs.map((dir) => path.win32.resolve(dir, relativeTail)) : [token];
    for (const candidate of candidates) {
      const cli = isVerifiedWinNpmCli(candidate, probe);
      if (cli) return cli;
      if (isSafeLaunchPath(candidate, "win32") && !candidate.includes("%")) {
        const ext = path.win32.extname(candidate).toLowerCase();
        if (ext === ".cmd" || ext === ".bat") {
          const hop = adjacentWinNpmCli(path.win32.dirname(path.win32.normalize(candidate)), probe);
          if (hop) return hop;
        }
      }
    }
  }
  return null;
}

function siblingNpmCandidates(nodePath: string, platform: NodeJS.Platform, probe: NpmLaunchFileProbe): string[] {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const nodePaths: string[] = [];
  for (const p of [nodePath, probe.realpath?.(nodePath)]) {
    if (!p || !isSafeLaunchPath(p, platform)) continue;
    const key = normalizePathEntry(p, platform);
    if (!nodePaths.some((existing) => normalizePathEntry(existing, platform) === key)) nodePaths.push(p);
  }
  const out: string[] = [];
  for (const resolvedNode of nodePaths) {
    const nodeDir = pathApi.dirname(resolvedNode);
    if (!nodeDir) continue;
    if (platform === "win32") {
      out.push(
        pathApi.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
        pathApi.join(nodeDir, "npm.exe"),
        pathApi.join(nodeDir, "npm.cmd"),
        pathApi.join(nodeDir, "npm.bat"),
      );
    } else {
      out.push(
        pathApi.resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
        pathApi.join(nodeDir, "npm"),
      );
    }
  }
  return out;
}

function launchFromNpmPath(args: {
  npmPath: string;
  platform: NodeJS.Platform;
  nodePath: string;
  probe: NpmLaunchFileProbe;
  requireExecutable: boolean;
}): NpmLaunchCommand | null {
  const pathApi = args.platform === "win32" ? path.win32 : path.posix;
  const cleaned = unquoteEntry(args.npmPath, args.platform);
  if (!isSafeLaunchPath(cleaned, args.platform) || !args.probe.isFile(cleaned)) return null;
  const extension = pathApi.extname(cleaned).toLowerCase();
  if ([".js", ".cjs", ".mjs"].includes(extension)) return { file: args.nodePath, prefixArgs: [cleaned] };
  if (args.platform === "win32") {
    if (extension === ".exe") return { file: cleaned, prefixArgs: [] };
    if (extension === ".cmd" || extension === ".bat") {
      const cliPath = resolveWinCmdShimToNpmCli(cleaned, args.probe);
      return cliPath ? { file: args.nodePath, prefixArgs: [cliPath] } : null;
    }
    return null;
  }
  if (args.requireExecutable && !args.probe.isExecutable(cleaned)) return null;
  return { file: cleaned, prefixArgs: [] };
}

function windowsFallbackNpmDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  for (const [envKey, segments] of [
    ["ProgramFiles", ["nodejs"]],
    ["LOCALAPPDATA", ["Programs", "nodejs"]],
    ["APPDATA", ["npm"]],
  ] as const) {
    const raw = readEnvCaseInsensitive(env, envKey);
    if (!raw) continue;
    const base = unquoteEntry(raw, "win32");
    if (isSafeLaunchPath(base, "win32")) dirs.push(path.win32.join(base, ...segments));
  }
  return dirs;
}

export function resolveNpmLaunchCommand(options: {
  npmExecPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodePath?: string;
  probe?: NpmLaunchFileProbe;
} = {}): NpmLaunchCommand {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nodePath = options.nodePath ?? process.execPath;
  const probe = options.probe ?? defaultNpmLaunchFileProbe;
  const tryCandidate = (npmPath: string): NpmLaunchCommand | null => launchFromNpmPath({
    npmPath, platform, nodePath, probe, requireExecutable: platform !== "win32",
  });

  const inherited = options.npmExecPath ?? (
    platform === "win32" ? readEnvCaseInsensitive(env, "npm_execpath") : env.npm_execpath
  );
  if (inherited) {
    const launch = tryCandidate(inherited);
    if (launch) return launch;
  }

  for (const candidate of siblingNpmCandidates(nodePath, platform, probe)) {
    const launch = tryCandidate(candidate);
    if (launch) return launch;
  }

  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const names = platform === "win32" ? ["npm.exe", "npm.cmd", "npm.bat"] : ["npm"];
  const pathValue = platform === "win32" ? readPathEnv(env) : env[pathEnvironmentKey(env, platform)];
  for (const rawDir of pathValue?.split(pathApi.delimiter) ?? []) {
    const directory = unquoteEntry(rawDir, platform);
    if (!isSafeLaunchPath(directory, platform)) continue;
    for (const name of names) {
      const launch = tryCandidate(pathApi.join(directory, name));
      if (launch) return launch;
    }
  }

  if (platform === "win32") {
    for (const directory of windowsFallbackNpmDirs(env)) {
      for (const rel of [path.win32.join("node_modules", "npm", "bin", "npm-cli.js"), "npm.exe", "npm.cmd", "npm.bat"]) {
        const launch = tryCandidate(path.win32.join(directory, rel));
        if (launch) return launch;
      }
    }
  }

  throw new Error("npm launch context unavailable and no safe npm executable was found on PATH or beside Node; daemon remains online");
}
