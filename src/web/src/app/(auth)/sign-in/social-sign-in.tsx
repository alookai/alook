"use client"

import { auth_continue_apple } from "#paraglide/messages/auth_continue_apple"
import { auth_continue_github } from "#paraglide/messages/auth_continue_github"
import { auth_continue_google } from "#paraglide/messages/auth_continue_google"
import { auth_last_used } from "#paraglide/messages/auth_last_used"
import { auth_oauth_callback_access_denied } from "#paraglide/messages/auth_oauth_callback_access_denied"
import { auth_oauth_error_apple_update } from "#paraglide/messages/auth_oauth_error_apple_update"
import { auth_oauth_error_expired } from "#paraglide/messages/auth_oauth_error_expired"
import { auth_oauth_error_handoff_incomplete } from "#paraglide/messages/auth_oauth_error_handoff_incomplete"
import { auth_oauth_error_invalid_callback } from "#paraglide/messages/auth_oauth_error_invalid_callback"
import { auth_oauth_error_retry_required } from "#paraglide/messages/auth_oauth_error_retry_required"
import { auth_oauth_error_start_failed } from "#paraglide/messages/auth_oauth_error_start_failed"
import { auth_oauth_error_unavailable } from "#paraglide/messages/auth_oauth_error_unavailable"
import { auth_oauth_status_confirming } from "#paraglide/messages/auth_oauth_status_confirming"
import { auth_oauth_status_opening } from "#paraglide/messages/auth_oauth_status_opening"
import { auth_oauth_status_unsupported } from "#paraglide/messages/auth_oauth_status_unsupported"
import { auth_oauth_status_waiting } from "#paraglide/messages/auth_oauth_status_waiting"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import { captureProductAnalytics, markAuthSignInStart } from "@/lib/product-analytics"
import type { AuthEntrySource } from "@/lib/product-analytics-contract"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useRef } from "react"
import { safeNativeAppRedirectPath, safeRedirectPath } from "@/lib/safe-redirect"
import { NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes"
import { isTauri } from "@alook/shared/mode"
import type { NativeOauthProvider } from "@alook/shared/native-oauth"
import { SiApple, SiGithub, SiGoogle } from "@icons-pack/react-simple-icons"
import { Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field } from "@/components/ui/field"
import type { NativeOauthHandle } from "@/hooks/use-native-oauth"
import { signIn } from "@/lib/auth-client"
import { type LoginMethod } from "@/lib/last-login-method"
import {
  createNativeOauthController,
  nativeOauthBrowserDeps,
  type NativeOauthView,
} from "@/lib/native-oauth-client"

const messageGetters = {
  start_failed: auth_oauth_error_start_failed,
  expired: auth_oauth_error_expired,
  denied: auth_oauth_callback_access_denied,
  invalid_callback: auth_oauth_error_invalid_callback,
  handoff_incomplete: auth_oauth_error_handoff_incomplete,
  retry_required: auth_oauth_error_retry_required,
  unavailable: auth_oauth_error_unavailable,
  apple_update_required: auth_oauth_error_apple_update,
} as const

function buildOauthErrorCallbackUrl(provider: NativeOauthProvider, postLoginUrl: string): string {
  const params = new URLSearchParams({ oauth_provider: provider })
  const safeUrl = safeRedirectPath(postLoginUrl, NATIVE_APP_HOME_PATH)
  if (safeUrl !== NATIVE_APP_HOME_PATH) {
    params.set("redirect", safeUrl)
  }
  return `/sign-in?${params.toString()}`
}

export function SocialSignIn({
  postLoginUrl,
  appleEnabled = false,
  githubEnabled = true,
  googleEnabled = true,
  selfHosted = false,
  lastUsedMethod = null,
  nativeOauth,
  getEntrySource,
  onStart,
}: {
  postLoginUrl: string
  appleEnabled?: boolean
  githubEnabled?: boolean
  googleEnabled?: boolean
  selfHosted?: boolean
  lastUsedMethod?: LoginMethod | null
  nativeOauth?: NativeOauthHandle
  getEntrySource?: () => AuthEntrySource
  onStart?: () => void
}) {
  const controller = useRef<ReturnType<typeof createNativeOauthController> | null>(null)
  const [localNative, setLocalNative] = useAtom(useCreateAtom<NativeOauthView | null>(null))
  const browserState = useCreateAtom<{ provider: NativeOauthProvider | null; failed: boolean }>({ provider: null, failed: false })
  const [browser, setBrowser] = useAtom(browserState)
  const [localLastProvider, setLocalLastProvider] = useAtom(useCreateAtom<NativeOauthProvider>("github"))
  const native = nativeOauth ? nativeOauth.view : localNative
  const lastProvider = nativeOauth ? nativeOauth.lastProvider : localLastProvider

  useEffect(() => {
    if (isTauri()) return
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      setBrowser({ provider: null, failed: false })
    }
    window.addEventListener("pageshow", restore)
    return () => {
      window.removeEventListener("pageshow", restore)
      setBrowser({ provider: null, failed: false })
    }
  }, [setBrowser])

  useEffect(() => {
    if (!isTauri() || nativeOauth) return
    const instance = createNativeOauthController(nativeOauthBrowserDeps, (view) => {
      setLocalNative(view)
    })
    controller.current = instance
    void instance.connect()
    return () => {
      instance.dispose()
      if (controller.current === instance) controller.current = null
    }
  }, [nativeOauth, setLocalNative])

  const start = (provider: NativeOauthProvider) => {
    if (!isTauri() && browserState.get().provider) return
    markAuthSignInStart()
    if (!nativeOauth) setLocalLastProvider(provider)
    if (!isTauri()) {
      onStart?.()
      const pending = { provider, failed: false }
      setBrowser(pending)
      const failed = (error: unknown) => {
        if (browserState.get() === pending) setBrowser({ provider: null, failed: true })
        void captureProductAnalytics({
          event: "sign_in_failed",
          method: provider,
          failureStage: "social_start",
          error,
          ...(getEntrySource ? { entrySource: getEntrySource() } : {}),
        })
      }
      const callbackURL = safeRedirectPath(postLoginUrl, NATIVE_APP_HOME_PATH)
      void signIn.social({
        provider,
        callbackURL,
        errorCallbackURL: buildOauthErrorCallbackUrl(provider, callbackURL),
      }).then(
        (result) => {
          if (result.error) failed(result.error)
        },
        (error) => {
          failed(error)
        },
      )
      return
    }
    const redirectPath = safeNativeAppRedirectPath(postLoginUrl)
    if (nativeOauth) nativeOauth.start(provider, redirectPath)
    else if (controller.current) void controller.current.start(provider, redirectPath)
  }

  const busy =
    browser.provider !== null
    || native?.phase === "initializing"
    || native?.phase === "preparing"
    || native?.phase === "exchanging"
    || native?.phase === "checking_status"
  const pendingProvider = browser.provider ?? (
    native
    && ["preparing", "waiting", "exchanging", "checking_status"].includes(native.phase)
    && !(native.phase === "waiting" && native.message === "handoff_incomplete")
      ? native.phase === "preparing" ? lastProvider : native.attempt?.provider ?? lastProvider
      : null
  )
  const unsupported = native?.phase === "unsupported"
  const appleUpdateRequired = native?.message === "apple_update_required"
  const text = browser.failed
    ? messageGetters.start_failed()
    : unsupported
    ? auth_oauth_status_unsupported()
    : native?.message
    ? messageGetters[native.message]()
    : native?.phase === "preparing"
    ? auth_oauth_status_opening()
    : native?.phase === "exchanging" || native?.phase === "checking_status"
    ? auth_oauth_status_confirming()
    : native?.phase === "waiting"
    ? auth_oauth_status_waiting()
    : undefined

  const providers: {
    id: NativeOauthProvider
    label: string
    disabled: boolean
    icon: React.ReactNode
  }[] = [
    ...(!selfHosted || githubEnabled
      ? [
          {
            id: "github" as const,
            label: auth_continue_github(),
            disabled: busy || unsupported,
            icon: <SiGithub className="size-4" aria-hidden />,
          },
        ]
      : []),
    ...(!selfHosted || googleEnabled
      ? [
          {
            id: "google" as const,
            label: auth_continue_google(),
            disabled: busy || unsupported,
            icon: <SiGoogle className="size-4" aria-hidden />,
          },
        ]
      : []),
    ...(appleEnabled
      ? [
          {
            id: "apple" as const,
            label: auth_continue_apple(),
            disabled: busy || unsupported || appleUpdateRequired,
            icon: <SiApple className="size-4" aria-hidden />,
          },
        ]
      : []),
  ]

  if (providers.length === 0) return null

  return (
    <>
      <Field className="flex flex-col gap-3">
        {providers.map((provider) => {
          const pending = pendingProvider === provider.id
          const isLastUsed = lastUsedMethod === provider.id
          const badgeId = `last-used-${provider.id}-badge`
          return (
            <div key={provider.id} className="relative">
              <Button
                size="lg"
                type="button"
                disabled={provider.disabled}
                aria-busy={pending}
                aria-describedby={isLastUsed ? badgeId : undefined}
                className="peer h-11 w-full justify-start border-0 bg-apple-signin px-4 text-sm font-medium text-apple-signin-foreground hover:bg-apple-signin hover:opacity-90"
                data-testid={`native-oauth-${provider.id}`}
                onClick={() => start(provider.id)}
              >
                <span
                  className="flex min-w-0 items-center gap-2"
                  data-testid={`native-oauth-${provider.id}-content`}
                >
                  <span className="grid h-9 w-6 shrink-0 place-items-center" aria-hidden>
                    {pending ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden /> : provider.icon}
                  </span>
                  <span className="truncate">{provider.label}</span>
                </span>
              </Button>
              {isLastUsed ? (
                <span
                  id={badgeId}
                  data-testid={`last-used-${provider.id}`}
                  className={[
                    "pointer-events-none absolute -top-2 right-3 rounded-md border border-border",
                    "bg-background px-1.5 text-2xs leading-4 font-medium text-muted-foreground",
                    "peer-disabled:opacity-50",
                  ].join(" ")}
                >
                  {auth_last_used()}
                </span>
              ) : null}
            </div>
          )
        })}
      </Field>
      {text && (
        <p
          role={browser.failed || native?.phase === "error" || unsupported ? "alert" : "status"}
          className="text-center text-sm text-muted-foreground"
          data-testid="native-oauth-status"
        >
          {text}
        </p>
      )}
      {!unsupported
        && !appleUpdateRequired
        && native
        && (native.attempt || native.phase === "error" || native.phase === "preparing") && (
          <div className="flex justify-center gap-2">
            {(native.attempt || native.phase === "preparing") && (
              <Button
                type="button"
                variant="link"
                className="h-11 px-3 sm:h-8"
                data-testid="native-oauth-cancel"
                onClick={() => {
                  if (nativeOauth) nativeOauth.cancel()
                  else void controller.current?.cancel()
                }}
              >
                {common_action_cancel()}
              </Button>
            )}
            <Button
              type="button"
              variant="link"
              className="h-11 px-3 sm:h-8"
              disabled={busy}
              data-testid="native-oauth-retry"
              onClick={() => start(native.attempt?.provider ?? lastProvider)}
            >
              {common_action_try_again()}
            </Button>
          </div>
        )}
    </>
  )
}
