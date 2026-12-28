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

export interface LocalProxyJsonRequestOptions {
  commandLabel: string;
  endpointPath: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  timeoutMs: number;
  missingProxyMessage?: string;
  alwaysSendJsonHeader?: boolean;
  nonJsonErrorMode?: "throw" | "null";
  errorMessageFrom?: "error" | "code";
  fallbackCode?: string;
  extractDetails?: (obj: Record<string, unknown>) => Record<string, unknown> | undefined;
}

export async function requestLocalProxyJson(opts: LocalProxyJsonRequestOptions): Promise<unknown> {
  const proxyEnv = resolveProxyEnv();
  if (!proxyEnv) {
    throw new Error(
      opts.missingProxyMessage ?? `${opts.commandLabel} commands require the running bot's local daemon proxy`,
    );
  }
  const jsonHeader = opts.body !== undefined || opts.alwaysSendJsonHeader
    ? { "content-type": "application/json" }
    : undefined;
  const response = await fetch(`${proxyEnv.baseUrl}${opts.endpointPath}`, {
    method: opts.method,
    headers: proxyAuthHeaders(proxyEnv.voucher, jsonHeader),
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    if (opts.nonJsonErrorMode === "null") {
      parsed = null;
    } else {
      throw new Error(`${opts.commandLabel} ${opts.method.toLowerCase()} returned non-JSON (${response.status})`);
    }
  }
  if (!response.ok) {
    const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
    const rawCode = typeof obj?.code === "string" && obj.code ? obj.code : undefined;
    const code = rawCode ?? opts.fallbackCode;
    const hint = typeof obj?.hint === "string" && obj.hint ? obj.hint : undefined;
    const msg = opts.errorMessageFrom === "code"
      ? (code ?? `${opts.commandLabel} ${opts.method.toLowerCase()} failed (${response.status})`)
      : (typeof obj?.error === "string"
        ? obj.error
        : `${opts.commandLabel} ${opts.method.toLowerCase()} failed (${response.status})`);
    const details = obj ? opts.extractDetails?.(obj) : undefined;
    throw Object.assign(
      new Error(msg),
      code ? { code } : {},
      hint ? { hint } : {},
      details && Object.keys(details).length > 0 ? { platformDetails: details } : {},
    );
  }
  return parsed;
}
