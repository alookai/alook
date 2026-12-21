"use client"

import { useQuery } from "@tanstack/react-query"

export type AuthRuntimeConfig = {
  isProd: boolean
  appleEnabled: boolean
  githubEnabled: boolean
  googleEnabled: boolean
  turnstileSiteKey: string | null
  localPasswordRequired: boolean
  selfHosted: boolean
  billingEnabled: boolean
}

export const DEFAULT_AUTH_RUNTIME_CONFIG: AuthRuntimeConfig = {
  isProd: true,
  appleEnabled: false,
  githubEnabled: true,
  googleEnabled: true,
  turnstileSiteKey: null,
  localPasswordRequired: false,
  selfHosted: false,
  billingEnabled: true,
}

export function normalizeTurnstileSiteKey(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function parseBool(value: unknown, fallback: boolean): boolean | null {
  return value === undefined ? fallback : typeof value === "boolean" ? value : null
}

function parseAuthRuntimeConfig(value: unknown): AuthRuntimeConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const r = value as Record<string, unknown>
  if (typeof r.isProd !== "boolean" || typeof r.appleEnabled !== "boolean") return null
  if (r.turnstileSiteKey !== undefined && r.turnstileSiteKey !== null && typeof r.turnstileSiteKey !== "string") return null
  const localPasswordRequired = parseBool(r.localPasswordRequired, false)
  const selfHosted = parseBool(r.selfHosted, false)
  const billingEnabled = parseBool(r.billingEnabled, selfHosted !== true)
  const githubEnabled = parseBool(r.githubEnabled, true)
  const googleEnabled = parseBool(r.googleEnabled, true)
  if ([localPasswordRequired, selfHosted, billingEnabled, githubEnabled, googleEnabled].includes(null)) return null
  return {
    isProd: r.isProd,
    appleEnabled: r.appleEnabled,
    githubEnabled: githubEnabled!,
    googleEnabled: googleEnabled!,
    turnstileSiteKey: normalizeTurnstileSiteKey(r.turnstileSiteKey),
    localPasswordRequired: localPasswordRequired!,
    selfHosted: selfHosted!,
    billingEnabled: billingEnabled!,
  }
}

export async function fetchAuthRuntimeConfig(signal?: AbortSignal): Promise<AuthRuntimeConfig> {
  if (typeof fetch !== "function") return DEFAULT_AUTH_RUNTIME_CONFIG
  try {
    const response = await fetch("/api/auth/config", { signal })
    if (!response.ok) return DEFAULT_AUTH_RUNTIME_CONFIG
    return parseAuthRuntimeConfig(await response.json()) ?? DEFAULT_AUTH_RUNTIME_CONFIG
  } catch {
    return DEFAULT_AUTH_RUNTIME_CONFIG
  }
}

export function useDeploymentConfig(enabled = true): Pick<AuthRuntimeConfig, "selfHosted" | "billingEnabled"> {
  const { data } = useQuery({
    queryKey: ["auth", "deployment-config"] as const,
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: ({ signal }) => fetchAuthRuntimeConfig(signal),
  })
  return {
    selfHosted: data?.selfHosted ?? false,
    billingEnabled: data?.billingEnabled ?? true,
  }
}
