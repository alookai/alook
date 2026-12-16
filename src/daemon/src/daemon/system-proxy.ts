import { execFile } from "node:child_process";
import { isIPv6 } from "node:net";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SYSTEM_PROXY_LOOKUP_TIMEOUT_MS = 2_000;
const SYSTEM_PROXY_MAX_BUFFER_BYTES = 64 * 1024;
const WINDOWS_INTERNET_SETTINGS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const EXPLICIT_PROXY_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]);
const ALLOWED_PROXY_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);

type ExecCommandFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide?: boolean; signal?: AbortSignal },
) => Promise<{ stdout: string }>;

const defaultExecCommand: ExecCommandFn = async (file, args, options) => {
  const { stdout } = await execFileAsync(file, [...args], {
    encoding: "utf8",
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    ...(options.windowsHide ? { windowsHide: true } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return { stdout };
};

function hasControlOrWhitespace(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function formatHostPort(hostRaw: string | undefined, portRaw: string | undefined): string | null {
  const host = hostRaw?.trim() ?? "";
  const portStr = portRaw?.trim() ?? "";
  if (!host || !portStr || hasControlOrWhitespace(host)) return null;
  if (!/^\d+$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;

  let formattedHost: string;
  if (host.startsWith("[") && host.endsWith("]")) {
    const inner = host.slice(1, -1);
    if (!inner || !isIPv6(inner)) return null;
    formattedHost = `[${inner}]`;
  } else if (host.includes(":")) {
    if (!isIPv6(host)) return null;
    formattedHost = `[${host}]`;
  } else {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(host) || host.includes("..")) {
      return null;
    }
    formattedHost = host;
  }
  return `${formattedHost}:${port}`;
}

function parseEndpoint(raw: string, allowedSchemes: readonly string[]): string | null {
  let value = raw.trim();
  if (!value || hasControlOrWhitespace(value)) return null;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.+)$/.exec(value);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (!allowedSchemes.includes(scheme)) return null;
    value = schemeMatch[2]!;
  }
  if (value.startsWith("[")) {
    const bracketed = /^(\[[^\]]+\]):(\d+)$/.exec(value);
    return bracketed ? formatHostPort(bracketed[1], bracketed[2]) : null;
  }
  const split = /^([^:]+):(\d+)$/.exec(value);
  return split ? formatHostPort(split[1], split[2]) : null;
}

function buildNoProxy(rawEntries: readonly string[]): string {
  const seen = new Set<string>();
  const entries: string[] = [];
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || /^<local>$/i.test(trimmed) || trimmed.includes(",") || hasControlOrWhitespace(trimmed)) {
      return;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(trimmed);
  };
  for (const entry of rawEntries) add(entry);
  add("127.0.0.1");
  add("localhost");
  return entries.join(",");
}

export function parseMacScutilProxy(output: string): Record<string, string> {
  const fields = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  let skipDepth = 0;
  let sawRootDict = false;

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (skipDepth > 0) {
      if (trimmed.endsWith("{")) skipDepth += 1;
      else if (trimmed === "}") skipDepth -= 1;
      continue;
    }

    if (inExceptions) {
      if (trimmed === "}") {
        inExceptions = false;
        continue;
      }
      const item = /^\d+\s*:\s*(.+)$/.exec(trimmed);
      if (item) exceptions.push(item[1]!);
      continue;
    }

    if (!sawRootDict && /^<dictionary>\s*\{$/.test(trimmed)) {
      sawRootDict = true;
      continue;
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{$/.test(trimmed)) {
      inExceptions = true;
      continue;
    }
    if (trimmed.endsWith("{")) {
      skipDepth += 1;
      continue;
    }
    if (trimmed === "}") continue;

    const kv = /^([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(trimmed);
    if (kv) fields.set(kv[1]!, kv[2]!.trim());
  }

  const result: Record<string, string> = {};
  if (fields.get("HTTPEnable") === "1") {
    const hp = formatHostPort(fields.get("HTTPProxy"), fields.get("HTTPPort"));
    if (hp) result.HTTP_PROXY = `http://${hp}`;
  }
  if (fields.get("HTTPSEnable") === "1") {
    const hp = formatHostPort(fields.get("HTTPSProxy"), fields.get("HTTPSPort"));
    if (hp) result.HTTPS_PROXY = `http://${hp}`;
  }
  if (!result.HTTP_PROXY && !result.HTTPS_PROXY && fields.get("SOCKSEnable") === "1") {
    const hp = formatHostPort(fields.get("SOCKSProxy"), fields.get("SOCKSPort"));
    if (hp) result.ALL_PROXY = `socks5h://${hp}`;
  }
  if (!result.HTTP_PROXY && !result.HTTPS_PROXY && !result.ALL_PROXY) return {};

  result.NO_PROXY = buildNoProxy(exceptions);
  return result;
}

export function parseWindowsRegProxy(output: string): Record<string, string> {
  const fields = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_.-]+)\s+REG_[A-Z0-9_]+\s*(.*?)\s*$/.exec(line);
    if (match) fields.set(match[1]!.toLowerCase(), match[2]!);
  }

  const enableRaw = fields.get("proxyenable")?.trim() ?? "";
  const enabled =
    enableRaw === "1"
    || (/^0x[0-9a-f]+$/i.test(enableRaw) && Number.parseInt(enableRaw, 16) === 1);
  if (!enabled) return {};

  const serverRaw = fields.get("proxyserver")?.trim() ?? "";
  if (!serverRaw) return {};

  const result: Record<string, string> = {};
  if (serverRaw.includes("=")) {
    let socksHp: string | null = null;
    for (const segment of serverRaw.split(";")) {
      const trimmed = segment.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const scheme = trimmed.slice(0, eqIdx).trim().toLowerCase();
      const target = trimmed.slice(eqIdx + 1).trim();
      if (scheme === "http") {
        const hp = parseEndpoint(target, ["http"]);
        if (hp) result.HTTP_PROXY = `http://${hp}`;
      } else if (scheme === "https") {
        const hp = parseEndpoint(target, ["http", "https"]);
        if (hp) result.HTTPS_PROXY = `http://${hp}`;
      } else if (scheme === "socks") {
        const hp = parseEndpoint(target, ["socks", "socks5", "socks5h", "socks4"]);
        if (hp) socksHp = hp;
      }
    }
    if (!result.HTTP_PROXY && !result.HTTPS_PROXY && socksHp) {
      result.ALL_PROXY = `socks5h://${socksHp}`;
    }
  } else {
    const hp = parseEndpoint(serverRaw, ["http", "https"]);
    if (hp) {
      result.HTTP_PROXY = `http://${hp}`;
      result.HTTPS_PROXY = `http://${hp}`;
    }
  }

  if (!result.HTTP_PROXY && !result.HTTPS_PROXY && !result.ALL_PROXY) return {};

  const overrideRaw = fields.get("proxyoverride") ?? "";
  result.NO_PROXY = buildNoProxy(overrideRaw.split(/[;,]/));
  return result;
}

export async function detectSystemProxy(
  platform: NodeJS.Platform = process.platform,
  options: { signal?: AbortSignal; execCommand?: ExecCommandFn } = {},
): Promise<Record<string, string>> {
  if (options.signal?.aborted) return {};
  const run = options.execCommand ?? defaultExecCommand;
  try {
    if (platform === "darwin") {
      const { stdout } = await run("scutil", ["--proxy"], {
        timeout: SYSTEM_PROXY_LOOKUP_TIMEOUT_MS,
        maxBuffer: SYSTEM_PROXY_MAX_BUFFER_BYTES,
        signal: options.signal,
      });
      return parseMacScutilProxy(stdout);
    }
    if (platform === "win32") {
      const { stdout } = await run("reg", ["query", WINDOWS_INTERNET_SETTINGS_KEY], {
        timeout: SYSTEM_PROXY_LOOKUP_TIMEOUT_MS,
        maxBuffer: SYSTEM_PROXY_MAX_BUFFER_BYTES,
        windowsHide: true,
        signal: options.signal,
      });
      return parseWindowsRegProxy(stdout);
    }
    return {};
  } catch {
    return {};
  }
}

function hasNonEmptyEnvKey(env: NodeJS.ProcessEnv, targetUpper: string): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === targetUpper && value !== undefined && value.trim() !== "") {
      return true;
    }
  }
  return false;
}

export function hasExplicitProxyEnv(env: NodeJS.ProcessEnv): boolean {
  for (const key of EXPLICIT_PROXY_KEYS) {
    if (hasNonEmptyEnvKey(env, key)) return true;
  }
  return false;
}

export function applySystemProxyEnv(
  env: NodeJS.ProcessEnv,
  proxyEnv: Record<string, string>,
): void {
  for (const [key, rawValue] of Object.entries(proxyEnv)) {
    const upper = key.toUpperCase();
    const value = rawValue.trim();
    if (!ALLOWED_PROXY_KEYS.has(upper) || !value || hasNonEmptyEnvKey(env, upper)) continue;
    for (const existingKey of Object.keys(env)) {
      if (existingKey.toUpperCase() === upper) delete env[existingKey];
    }
    env[upper] = value;
  }
}
