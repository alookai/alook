import { readFileSync } from "node:fs";

export interface ProxyEnvCredentials {
  proxyUrl: string;
  baseUrl: string;
  tokenFile: string;
  voucher: string;
}

export type TryResolveProxyEnvResult =
  | { ok: true; credentials: ProxyEnvCredentials }
  | { ok: false; reason: "missing_env" | "unreadable_voucher" | "empty_voucher" };

export function normalizeProxyBaseUrl(proxyUrl: string): string {
  return proxyUrl.replace(/\/+$/, "");
}

export function tryResolveProxyEnv(
  prefix = "ALOOK",
  env: NodeJS.ProcessEnv = process.env,
): TryResolveProxyEnvResult {
  const proxyUrl = env[`${prefix}_PROXY_URL`];
  const tokenFile = env[`${prefix}_PROXY_TOKEN_FILE`];
  if (!proxyUrl || !tokenFile) {
    return { ok: false, reason: "missing_env" };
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
  const proxyUrl = env[`${prefix}_PROXY_URL`];
  const tokenFile = env[`${prefix}_PROXY_TOKEN_FILE`];
  if (!proxyUrl || !tokenFile) return null;
  const voucher = readFileSync(tokenFile, "utf8").trim();
  return {
    proxyUrl,
    baseUrl: normalizeProxyBaseUrl(proxyUrl),
    tokenFile,
    voucher,
  };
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
