import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveCommandOnPath, type ProbeDeps } from "../../internal/probe.js";

interface CodexCommandDeps extends ProbeDeps {
  readonly applicationsDirectory?: string;
  readonly linuxApplicationDirectories?: readonly string[];
  readonly snapDirectory?: string;
}

export type CodexBackendId = "codex-app" | "codex-cli";

function isRunnableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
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
      if (isRunnableFile(userLocal)) return userLocal;
    }
    return undefined;
  }
  if (platform === "darwin") {
    const roots = [deps.applicationsDirectory ?? "/Applications", join(home, "Applications")];
    for (const app of ["Codex.app", "ChatGPT.app"]) {
      for (const root of roots) {
        for (const binary of [["codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"], ["codex"]]) {
          const candidate = join(root, app, "Contents", "Resources", ...binary);
          if (isRunnableFile(candidate)) return candidate;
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
          if (isRunnableFile(candidate)) return candidate;
        }
      }
    }
    for (const snapApp of ["codex", "chatgpt"]) {
      for (const binary of [["current", "resources", "codex"], ["current", "resources", "bin", "codex"]]) {
        const candidate = join(snapRoot, snapApp, ...binary);
        if (isRunnableFile(candidate)) return candidate;
      }
    }
    return undefined;
  }
  return undefined;
}
