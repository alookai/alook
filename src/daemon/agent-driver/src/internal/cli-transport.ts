/**
 * Authentication is zero-trust. The host prepares the opaque credential-sensitive
 * layer; this transport merges it at the highest precedence. The real key must
 * not enter the child environment or require a credential-broker dependency.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { AdapterLaunchContext } from "./adapter.js";
import { resolveLaunchFieldsOrDefault } from "./config.js";
import { unlinkIfExists, writeCliLink, writeWindowsBashEnv } from "./cli-link.js";
import { mergeEnvLayers, type EnvLayer } from "./spawn-env.js";

interface PreparedCliTransport {
  /** Per-launch state directory created under the working directory. */
  stateDir: string;
  /**
   * Path to the credential file the child reads — the per-launch `vch_` voucher
   * (never the real key). The child sends it to the proxy, which swaps in the key.
   */
  tokenFile: string;
  spawnEnv: NodeJS.ProcessEnv;
  injectedEnv: Record<string, string>;
}

const INJECTED_ENV_LAYER_NAMES = new Set([
  "identityProtected",
  "platformProtected",
  "runtimeProtected",
  "networkProtected",
  "credentialSensitive",
]);

function readEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (env[name] !== undefined) return env[name];
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && value !== undefined) return value;
  }
  return undefined;
}

function deleteEnvCaseInsensitive(env: Record<string, string | undefined>, name: string): void {
  const target = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === target) delete env[key];
  }
}

function writePrivateProxyConfig(filePath: string, payload: string): void {
  const parentDir = path.dirname(filePath);
  if (fs.lstatSync(parentDir).isSymbolicLink()) {
    throw new Error(`Refusing to write proxy config inside symlinked directory: ${parentDir}`);
  }
  try {
    const existing = fs.lstatSync(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular proxy config path: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const tmpPath = path.join(parentDir, `.proxy-config.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export interface CliTransportConfig {
  /** Stable command name the agent invokes (the link's filename). */
  cliName: string;
  /** Prefix for injected env vars, e.g. "ALOOK" → ALOOK_ID, ALOOK_PROXY_TOKEN_FILE. */
  envPrefix: string;
  /** Name of the per-launch state directory under the working directory. */
  stateDirName: string;
  /**
   * Absolute path to the host's real agent CLI entrypoint the link points at.
   * Decoupled from `cliName`. On POSIX it MUST be a self-executable entrypoint
   * (shebang + executable bit — an npm `bin` symlink satisfies this); a host that
   * needs an interpreter prefix (`node script.js`) must ship its own self-exec
   * wrapper and pass that here. When omitted (the mock), no link is created and
   * `cliName` won't resolve.
   */
  hostCliPath?: string;
  /** Extra static env vars the host wants every runtime to see. */
  extraEnv?: Record<string, string>;
}

const DEFAULT_CLI_CONFIG: CliTransportConfig = {
  cliName: "alook",
  envPrefix: "ALOOK",
  stateDirName: ".alook",
};

/**
 * Prepare the launch transport for a runtime child process.
 *
 * Creates a per-launch state dir + token file + a `bin/<cliName>` link (POSIX
 * symlink / Windows `.cmd` shim) prepended to PATH, so the agent always invokes
 * the stable `cliName` while the host's real `hostCliPath` stays decoupled behind
 * it. `spawnEnv` is assembled from explicit, precedence-ordered layers (see
 * `spawnEnv.ts`): base → host static → user env → driver → platform contract →
 * runtime context → network → provider-protected → credential (sensitive).
 *
 * @param ctx        launch context (agent id, working dir, config, …)
 * @param extraEnv   runtime-specific extra env (e.g. `{ NO_COLOR: "1" }`)
 * @param cli        CLI transport config (defaults to the Alook mock config)
 * @param platform   override for testing; defaults to process.platform
 */
export function resolveTransportStateDir(
  ctx: AdapterLaunchContext,
  cli: CliTransportConfig = DEFAULT_CLI_CONFIG,
): string {
  const tokenFilePath = readEnvCaseInsensitive(
    ctx.prepared.environmentLayers.credentialSensitive,
    `${cli.envPrefix}_PROXY_TOKEN_FILE`,
  );
  if (ctx.instructionDelivery !== "append_only") return path.join(ctx.workingDirectory, cli.stateDirName);
  return tokenFilePath
    ? path.join(path.dirname(tokenFilePath), cli.stateDirName)
    : path.join(os.tmpdir(), `alook-work-cli-${ctx.launchId}`);
}

export async function prepareCliTransport(
  ctx: AdapterLaunchContext,
  extraEnv: NodeJS.ProcessEnv = {},
  cli: CliTransportConfig = DEFAULT_CLI_CONFIG,
  platform: NodeJS.Platform = process.platform,
): Promise<PreparedCliTransport> {
  const stateDir = resolveTransportStateDir(ctx, cli);
  await fs.promises.mkdir(stateDir, { recursive: true });
  const hostCliPath = cli.hostCliPath ?? ctx.prepared.executablePath;
  const resource = ctx.prepared.environmentLayers;
  const proxyUrl = (
    readEnvCaseInsensitive(resource.credentialSensitive, `${cli.envPrefix}_PROXY_URL`)
    ?? readEnvCaseInsensitive(resource.networkProtected, `${cli.envPrefix}_PROXY_URL`)
  )?.trim();
  const tokenFile = readEnvCaseInsensitive(resource.credentialSensitive, `${cli.envPrefix}_PROXY_TOKEN_FILE`)?.trim() ?? "";
  const proxyConfigPath = path.join(stateDir, "proxy-config.json");
  const useProxyConfig = Boolean(hostCliPath && proxyUrl && tokenFile);
  if (useProxyConfig) {
    writePrivateProxyConfig(proxyConfigPath, JSON.stringify({ proxyUrl, tokenFile }) + "\n");
  } else {
    unlinkIfExists(proxyConfigPath);
  }
  const binDir = writeCliLink(
    stateDir,
    cli.cliName,
    hostCliPath,
    platform,
    useProxyConfig ? { proxyConfigPath, envPrefix: cli.envPrefix } : undefined,
  );
  const resolved = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig);
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const networkPath = readEnvCaseInsensitive(resource.networkProtected, "PATH");
  const basePath = readEnvCaseInsensitive(resource.base, "PATH");
  const pathParts = [binDir];
  if (networkPath) pathParts.push(networkPath);
  if (basePath && basePath !== networkPath) pathParts.push(basePath);
  const pathValue = pathParts.join(pathDelimiter);
  const networkVars: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(resource.networkProtected)) {
    if (key.toUpperCase() === "PATH") continue;
    networkVars[key] = value;
  }
  networkVars.PATH = pathValue;
  const cliWrapperOverride = hostCliPath
    ? platform === "win32"
      ? { [`${cli.envPrefix}_CLI`]: path.join(binDir, `${cli.cliName}.cmd`).replaceAll("\\", "/") }
      : useProxyConfig
        ? { [`${cli.envPrefix}_CLI`]: path.join(binDir, cli.cliName) }
        : {}
    : {};
  const layers: EnvLayer[] = [
    {
      name: "hostStatic",
      precedence: 10,
      vars: { ...resource.hostStatic, ...(cli.extraEnv ?? {}) },
    },
    { name: "userEnv", precedence: 20, vars: resolved.envVars },
    { name: "driver", precedence: 30, vars: extraEnv as Record<string, string | undefined> },
    { name: "identityProtected", precedence: 35, vars: resource.identityProtected },
    {
      name: "platformProtected",
      precedence: 40,
      vars: {
        ...resource.platformProtected,
        ...cliWrapperOverride,
        FORCE_COLOR: "0",
        NO_COLOR: "1",
      },
    },
    { name: "runtimeProtected", precedence: 50, vars: resource.runtimeProtected },
    {
      name: "networkProtected",
      precedence: 60,
      vars: networkVars,
    },
    { name: "providerProtected", precedence: 70, vars: resolved.providerEnv },
    {
      name: "credentialSensitive",
      precedence: 100,
      sensitive: true,
      vars: resource.credentialSensitive,
    },
  ];
  const spawnEnv = mergeEnvLayers(resource.base, layers);
  if (platform === "win32") {
    for (const key of Object.keys(spawnEnv)) {
      if (key !== "PATH" && key.toUpperCase() === "PATH") delete spawnEnv[key];
    }
  }
  const injectedEnv = mergeEnvLayers(
    {},
    layers.filter((layer) => INJECTED_ENV_LAYER_NAMES.has(layer.name)),
  ) as Record<string, string>;
  const strippedProxyKeys = useProxyConfig
    ? [`${cli.envPrefix}_PROXY_URL`, `${cli.envPrefix}_PROXY_TOKEN_FILE`, `${cli.envPrefix}_PROXY_CONFIG`]
    : [`${cli.envPrefix}_PROXY_CONFIG`];
  for (const key of strippedProxyKeys) {
    deleteEnvCaseInsensitive(spawnEnv, key);
    deleteEnvCaseInsensitive(injectedEnv, key);
  }
  if (platform === "win32" && hostCliPath) {
    const bashEnv = writeWindowsBashEnv(binDir, cli.cliName, cli.envPrefix, spawnEnv.BASH_ENV);
    spawnEnv.BASH_ENV = bashEnv;
    injectedEnv.BASH_ENV = bashEnv;
  }
  return { stateDir, tokenFile, spawnEnv, injectedEnv };
}
