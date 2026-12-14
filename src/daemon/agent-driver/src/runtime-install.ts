import * as fs from "node:fs";
import type { BackendInstallMethod, BackendUpdateCapability, BuiltinBackendId } from "./contract.js";
import { resolveClaudeCommand, resolveCommandOnPath, type ProbeDeps } from "./internal/probe.js";

export interface RuntimeInstallInfo {
  readonly installMethod: BackendInstallMethod;
  readonly updateCapability: BackendUpdateCapability;
  readonly executablePath?: string;
}

const APP_MANAGED = new Set<BuiltinBackendId>(["codex-app", "agy", "cursor", "cursor-sdk"]);
const UPDATABLE_BIN: Partial<Readonly<Record<BuiltinBackendId, string>>> = {
  claude: "claude",
  "codex-cli": "codex",
  opencode: "opencode",
  pi: "pi",
};
const BREW_SUPPORTED = new Set<BuiltinBackendId>(["claude", "codex-cli", "opencode"]);

export function detectInstallMethod(
  backendId: BuiltinBackendId,
  execPath: string | null,
  options: { env?: NodeJS.ProcessEnv; realpathSync?: (filePath: string) => string } = {},
): RuntimeInstallInfo {
  if (APP_MANAGED.has(backendId)) return { installMethod: "app_managed", updateCapability: "app_managed" };
  if (!UPDATABLE_BIN[backendId] || !execPath) return { installMethod: "unknown", updateCapability: "manual" };

  let resolved = execPath;
  try { resolved = (options.realpathSync ?? fs.realpathSync)(execPath); } catch { /* keep execPath */ }
  const norm = `${execPath}\0${resolved}`.replace(/\\/g, "/").toLowerCase();

  if (/\.app(?:\/|$)/.test(norm)) return { installMethod: "app_managed", updateCapability: "app_managed" };
  if (/(?:^|\/|\0)(?:cellar|caskroom|opt\/homebrew|usr\/local\/cellar|home\/linuxbrew|\.linuxbrew|homebrew)\//.test(norm)) {
    return { installMethod: "brew", updateCapability: BREW_SUPPORTED.has(backendId) ? "supported" : "manual" };
  }
  const pnpmHome = options.env?.PNPM_HOME?.trim().replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  if (
    (pnpmHome && norm.split("\0").some((p) => p === pnpmHome || p.startsWith(`${pnpmHome}/`)))
    || /(?:^|\/|\0)(?:pnpm\/global|pnpm-global|library\/pnpm|local\/share\/pnpm|appdata\/local\/pnpm)\//.test(norm)
  ) {
    return { installMethod: "pnpm", updateCapability: "supported" };
  }
  if (
    (backendId === "claude" && /(?:^|\/|\0)(?:\.local\/bin|\.local\/share\/claude|\.claude\/local)\//.test(norm))
    || (backendId === "opencode" && /(?:^|\/|\0)(?:\.opencode\/bin|\.local\/bin)\//.test(norm))
  ) {
    return { installMethod: "native", updateCapability: "supported", executablePath: resolved };
  }
  return { installMethod: "npm", updateCapability: "supported" };
}

export function detectRuntimeInstallInfo(
  backendId: BuiltinBackendId,
  options: ProbeDeps & { command?: string; realpathSync?: (filePath: string) => string } = {},
): RuntimeInstallInfo {
  if (APP_MANAGED.has(backendId)) return { installMethod: "app_managed", updateCapability: "app_managed" };
  const bin = UPDATABLE_BIN[backendId];
  if (!bin) return { installMethod: "unknown", updateCapability: "manual" };
  const execPath = options.command?.trim()
    || (backendId === "claude" ? resolveClaudeCommand(options) : resolveCommandOnPath(bin, options));
  return detectInstallMethod(backendId, execPath, { env: options.env ?? process.env, realpathSync: options.realpathSync });
}
