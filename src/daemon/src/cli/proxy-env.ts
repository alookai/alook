import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";

export interface ProxyEnvCredentials {
  proxyUrl: string;
  baseUrl: string;
  tokenFile: string;
  voucher: string;
}

export type TryResolveProxyEnvResult =
  | { ok: true; credentials: ProxyEnvCredentials }
  | { ok: false; reason: "missing_env" | "unreadable_config" | "unreadable_voucher" | "empty_voucher" };

export function normalizeProxyBaseUrl(proxyUrl: string): string {
  return proxyUrl.replace(/\/+$/, "");
}

const MAX_PROXY_CONFIG_BYTES = 65_536;

function readProxyConfigFile(configPath: string): { proxyUrl: string; tokenFile: string } | null {
  let fd: number | undefined;
  try {
    const stat = lstatSync(configPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    fd = openSync(configPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || fstat.size > MAX_PROXY_CONFIG_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const { proxyUrl, tokenFile } = parsed as { proxyUrl?: unknown; tokenFile?: unknown };
    if (typeof proxyUrl !== "string" || typeof tokenFile !== "string") return null;
    const cleanUrl = proxyUrl.trim();
    const cleanTokenFile = tokenFile.trim();
    return cleanUrl && cleanTokenFile ? { proxyUrl: cleanUrl, tokenFile: cleanTokenFile } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

export function tryResolveProxyEnv(
  prefix = "ALOOK",
  env: NodeJS.ProcessEnv = process.env,
): TryResolveProxyEnvResult {
  let proxyUrl = env[`${prefix}_PROXY_URL`]?.trim();
  let tokenFile = env[`${prefix}_PROXY_TOKEN_FILE`]?.trim();
  if (!proxyUrl || !tokenFile) {
    const configPath = env[`${prefix}_PROXY_CONFIG`]?.trim();
    if (!configPath) return { ok: false, reason: "missing_env" };
    const config = readProxyConfigFile(configPath);
    if (!config) return { ok: false, reason: "unreadable_config" };
    proxyUrl = config.proxyUrl;
    tokenFile = config.tokenFile;
  }
  let voucher: string;
  try {
    voucher = readFileSync(tokenFile, "utf8").trim();
  } catch {
    return { ok: false, reason: "unreadable_voucher" };
  }
  if (!voucher) {
    return { ok: false, reason: "empty_voucher" };
  }
  return {
    ok: true,
    credentials: {
      proxyUrl,
      baseUrl: normalizeProxyBaseUrl(proxyUrl),
      tokenFile,
      voucher,
    },
  };
}

export function resolveProxyEnv(
  prefix = "ALOOK",
  env: NodeJS.ProcessEnv = process.env,
): ProxyEnvCredentials | null {
  const result = tryResolveProxyEnv(prefix, env);
  return result.ok ? result.credentials : null;
}

export function proxyAuthHeaders(
  voucher: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    authorization: `Bearer ${voucher}`,
    ...extra,
  };
}
