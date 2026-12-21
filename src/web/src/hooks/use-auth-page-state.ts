"use client"

import { useEffect, useRef, useState } from "react"
import { useSession } from "@/lib/auth-client"
import {
  DEFAULT_AUTH_RUNTIME_CONFIG,
  fetchAuthRuntimeConfig,
  normalizeTurnstileSiteKey,
  type AuthRuntimeConfig,
} from "./use-deployment-config"

type UseAuthPageStateOptions = {
  postLoginUrl: string
  bypassRedirect: boolean
  initialIsProd?: boolean
  initialAppleEnabled?: boolean
  initialGithubEnabled?: boolean
  initialGoogleEnabled?: boolean
  initialTurnstileSiteKey?: string | null
  initialLocalPasswordRequired?: boolean
  initialSelfHosted?: boolean
}

type AuthPageState = {
  ready: boolean
  isProd: boolean
  appleEnabled: boolean
  githubEnabled: boolean
  googleEnabled: boolean
  turnstileSiteKey: string | null
  localPasswordRequired: boolean
  selfHosted: boolean
}

export function useAuthPageState({
  postLoginUrl,
  bypassRedirect,
  initialIsProd,
  initialAppleEnabled,
  initialGithubEnabled,
  initialGoogleEnabled,
  initialTurnstileSiteKey,
  initialLocalPasswordRequired,
  initialSelfHosted,
}: UseAuthPageStateOptions): AuthPageState {
  const session = useSession()
  const hasInitialConfig = initialIsProd !== undefined && initialAppleEnabled !== undefined
  const [fetchedConfig, setFetchedConfig] = useState<AuthRuntimeConfig | null>(null)
  const redirectedRef = useRef(false)

  useEffect(() => {
    if (hasInitialConfig) return
    const controller = new AbortController()
    void fetchAuthRuntimeConfig(controller.signal).then((resolved) => {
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
        githubEnabled: initialGithubEnabled ?? true,
        googleEnabled: initialGoogleEnabled ?? true,
        turnstileSiteKey: normalizeTurnstileSiteKey(initialTurnstileSiteKey),
        localPasswordRequired: initialLocalPasswordRequired === true,
        selfHosted: initialSelfHosted === true,
        billingEnabled: initialSelfHosted !== true,
      }
    : fetchedConfig

  const ready = resolvedConfig !== null && unlocked

  return {
    ready,
    isProd: resolvedConfig?.isProd ?? DEFAULT_AUTH_RUNTIME_CONFIG.isProd,
    appleEnabled: resolvedConfig?.appleEnabled ?? DEFAULT_AUTH_RUNTIME_CONFIG.appleEnabled,
    githubEnabled: resolvedConfig?.githubEnabled ?? DEFAULT_AUTH_RUNTIME_CONFIG.githubEnabled,
    googleEnabled: resolvedConfig?.googleEnabled ?? DEFAULT_AUTH_RUNTIME_CONFIG.googleEnabled,
    turnstileSiteKey: resolvedConfig?.turnstileSiteKey ?? DEFAULT_AUTH_RUNTIME_CONFIG.turnstileSiteKey,
    localPasswordRequired:
      resolvedConfig?.localPasswordRequired ?? DEFAULT_AUTH_RUNTIME_CONFIG.localPasswordRequired,
    selfHosted: resolvedConfig?.selfHosted ?? DEFAULT_AUTH_RUNTIME_CONFIG.selfHosted,
  }
}
