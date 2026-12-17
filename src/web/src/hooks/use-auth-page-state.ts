"use client"

import { useEffect, useRef, useState } from "react"
import { useSession } from "@/lib/auth-client"

type AuthPageConfig = {
  isProd: boolean
  appleEnabled: boolean
  turnstileSiteKey: string | null
}

type UseAuthPageStateOptions = {
  postLoginUrl: string
  bypassRedirect: boolean
  initialIsProd?: boolean
  initialAppleEnabled?: boolean
  initialTurnstileSiteKey?: string | null
}

type AuthPageState = {
  ready: boolean
  isProd: boolean
  appleEnabled: boolean
  turnstileSiteKey: string | null
}

const FALLBACK_AUTH_PAGE_CONFIG: AuthPageConfig = {
  isProd: true,
  appleEnabled: false,
  turnstileSiteKey: null,
}

function normalizeSiteKey(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed || null
}

function parseAuthPageConfig(value: unknown): AuthPageConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.isProd !== "boolean" || typeof record.appleEnabled !== "boolean") {
    return null
  }
  if (
    record.turnstileSiteKey !== undefined
    && record.turnstileSiteKey !== null
    && typeof record.turnstileSiteKey !== "string"
  ) {
    return null
  }
  return {
    isProd: record.isProd,
    appleEnabled: record.appleEnabled,
    turnstileSiteKey: normalizeSiteKey(record.turnstileSiteKey),
  }
}

export function useAuthPageState({
  postLoginUrl,
  bypassRedirect,
  initialIsProd,
  initialAppleEnabled,
  initialTurnstileSiteKey,
}: UseAuthPageStateOptions): AuthPageState {
  const session = useSession()
  const hasInitialConfig = initialIsProd !== undefined && initialAppleEnabled !== undefined
  const [fetchedConfig, setFetchedConfig] = useState<AuthPageConfig | null>(null)
  const redirectedRef = useRef(false)

  useEffect(() => {
    if (hasInitialConfig) return
    const controller = new AbortController()
    void fetch("/api/auth/config", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return FALLBACK_AUTH_PAGE_CONFIG
        return parseAuthPageConfig(await response.json()) ?? FALLBACK_AUTH_PAGE_CONFIG
      })
      .catch(() => FALLBACK_AUTH_PAGE_CONFIG)
      .then((resolved) => {
        if (!controller.signal.aborted) setFetchedConfig(resolved)
      })
    return () => {
      controller.abort()
    }
  }, [hasInitialConfig])

  const user = session.data?.user
  const invalidUser = Boolean(
    user && (
      ("isBot" in user && user.isBot === true)
      || ("deletedAt" in user && user.deletedAt != null)
    ),
  )
  const signedIn = !bypassRedirect
    && !session.isPending
    && !session.error
    && Boolean(user)
    && !invalidUser

  const [entryUnlocked, setEntryUnlocked] = useState(
    () => bypassRedirect || (!session.isPending && !signedIn),
  )
  const shouldUnlockNow = !entryUnlocked && (bypassRedirect || (!session.isPending && !signedIn))
  if (shouldUnlockNow) {
    setEntryUnlocked(true)
  }
  const unlocked = entryUnlocked || shouldUnlockNow

  useEffect(() => {
    if (!signedIn || unlocked || redirectedRef.current) return
    redirectedRef.current = true
    globalThis.location.replace(postLoginUrl)
  }, [postLoginUrl, signedIn, unlocked])

  const resolvedConfig = hasInitialConfig
    ? {
        isProd: initialIsProd,
        appleEnabled: initialAppleEnabled,
        turnstileSiteKey: normalizeSiteKey(initialTurnstileSiteKey),
      }
    : fetchedConfig

  const ready = resolvedConfig !== null && unlocked

  return {
    ready,
    isProd: resolvedConfig?.isProd ?? FALLBACK_AUTH_PAGE_CONFIG.isProd,
    appleEnabled: resolvedConfig?.appleEnabled ?? FALLBACK_AUTH_PAGE_CONFIG.appleEnabled,
    turnstileSiteKey: resolvedConfig?.turnstileSiteKey ?? FALLBACK_AUTH_PAGE_CONFIG.turnstileSiteKey,
  }
}
