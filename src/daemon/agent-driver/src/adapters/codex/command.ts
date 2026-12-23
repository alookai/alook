import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveCommandOnPath, type ProbeDeps } from "../../internal/probe.js";

interface CodexCommandDeps extends ProbeDeps {
  readonly applicationsDirectory?: string;
  readonly linuxApplicationDirectories?: readonly string[];
  readonly snapDirectory?: string;
  readonly windowsAppsDirectories?: readonly string[];
  readonly windowsProgramDirectories?: readonly string[];
}

export type CodexBackendId = "codex-app" | "codex-cli";

const WINDOWS_MSIX_PREFIXES = [
  "openai.codex_",
  "openai.chatgpt_",
  "openai.chatgpt-desktop_",
] as const;
const WINDOWS_MSIX_RELATIVE_BINARIES = [
  ["app", "resources", "codex.exe"],
  ["resources", "codex.exe"],
  ["resources", "bin", "codex.exe"],
  ["resources", "codex-cli", "codex.exe"],
] as const;
const WINDOWS_PROGRAM_APP_NAMES = ["Codex", "ChatGPT"] as const;
const WINDOWS_PROGRAM_RELATIVE_BINARIES = [
  ["resources", "codex.exe"],
  ["resources", "bin", "codex.exe"],
  ["resources", "codex-cli", "codex.exe"],
] as const;

function isRunnableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (platform !== "win32") accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value?.trim()) return value.trim();
  }
  return undefined;
}

function parseMsixVersionTuple(dirName: string): number[] {
  const match = /_(\d+(?:\.\d+)*)(?:_|$)/.exec(dirName);
  if (!match) return [];
  return match[1]!.split(".").map((part) => Number.parseInt(part, 10) || 0);
}

function compareMsixPackagesDescending(left: string, right: string): number {
  const leftVer = parseMsixVersionTuple(left);
  const rightVer = parseMsixVersionTuple(right);
  const maxLen = Math.max(leftVer.length, rightVer.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (rightVer[i] ?? 0) - (leftVer[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return right.localeCompare(left);
}

function resolveWindowsCodexApp(deps: CodexCommandDeps, home: string): string | undefined {
  const env = deps.env ?? process.env;
  const programFiles = readEnvCaseInsensitive(env, "ProgramFiles") ?? "C:\\Program Files";
  const localAppData = readEnvCaseInsensitive(env, "LOCALAPPDATA") ?? join(home, "AppData", "Local");
  const msixRoots = deps.windowsAppsDirectories ?? [
    join(programFiles, "WindowsApps"),
    join(localAppData, "Microsoft", "WindowsApps"),
  ];
  const matchedPackages: Array<{ priority: number; name: string; fullPath: string }> = [];
  for (const root of msixRoots) {
    if (!root) continue;
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      const priority = WINDOWS_MSIX_PREFIXES.findIndex((prefix) => lower.startsWith(prefix));
      if (priority === -1) continue;
      matchedPackages.push({ priority, name: entry.name, fullPath: join(root, entry.name) });
    }
  }
  matchedPackages.sort((a, b) => a.priority - b.priority || compareMsixPackagesDescending(a.name, b.name));
  for (const pkg of matchedPackages) {
    for (const binary of WINDOWS_MSIX_RELATIVE_BINARIES) {
      const candidate = join(pkg.fullPath, ...binary);
      if (isRunnableFile(candidate, "win32")) return candidate;
    }
  }

  const programRoots = deps.windowsProgramDirectories ?? [
    join(localAppData, "Programs"),
    programFiles,
  ];
  for (const app of WINDOWS_PROGRAM_APP_NAMES) {
    for (const root of programRoots) {
      if (!root) continue;
      for (const binary of WINDOWS_PROGRAM_RELATIVE_BINARIES) {
        const candidate = join(root, app, ...binary);
        if (isRunnableFile(candidate, "win32")) return candidate;
      }
    }
  }
  return undefined;
}

export function resolveCodexCommand(
  command?: string,
  deps: CodexCommandDeps = {},
  platform: NodeJS.Platform = process.platform,
  backend: CodexBackendId = "codex-cli",
): string | undefined {
  const explicit = command?.trim();
  if (explicit) return explicit;
  const home = deps.homeDir ?? homedir();
  if (backend === "codex-cli") {
    const onPath = resolveCommandOnPath("codex", deps);
    if (onPath) return onPath;
    if (platform !== "win32") {
      const userLocal = join(home, ".local", "bin", "codex");
      if (isRunnableFile(userLocal, platform)) return userLocal;
    }
    return undefined;
  }
  if (platform === "darwin") {
    const roots = [deps.applicationsDirectory ?? "/Applications", join(home, "Applications")];
    for (const app of ["Codex.app", "ChatGPT.app"]) {
      for (const root of roots) {
        for (const binary of [["codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"], ["codex"]]) {
          const candidate = join(root, app, "Contents", "Resources", ...binary);
          if (isRunnableFile(candidate, platform)) return candidate;
        }
      }
    }
    return undefined;
  }
  if (platform === "linux") {
    const systemRoots = deps.linuxApplicationDirectories ?? ["/usr/lib", "/opt", "/usr/share"];
    const userRoots = [join(home, ".local", "share"), join(home, ".local", "opt"), join(home, "Applications")];
    const snapRoot = deps.snapDirectory ?? "/snap";
    const appNames = ["codex", "Codex", "codex-desktop", "chatgpt", "ChatGPT"];
    const relativeBinaries = [
      ["resources", "codex"],
      ["resources", "bin", "codex"],
      ["resources", "codex-cli", "codex"],
    ];
    for (const app of appNames) {
      for (const root of [...systemRoots, ...userRoots]) {
        for (const binary of relativeBinaries) {
          const candidate = join(root, app, ...binary);
          if (isRunnableFile(candidate, platform)) return candidate;
        }
      }
    }
    for (const snapApp of ["codex", "chatgpt"]) {
      for (const binary of [["current", "resources", "codex"], ["current", "resources", "bin", "codex"]]) {
        const candidate = join(snapRoot, snapApp, ...binary);
        if (isRunnableFile(candidate, platform)) return candidate;
      }
    }
    return undefined;
  }
  if (platform === "win32") {
    return resolveWindowsCodexApp(deps, home);
  }
  return undefined;
}
