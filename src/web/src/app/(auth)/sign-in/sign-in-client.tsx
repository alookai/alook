"use client"

import * as m from "#paraglide/messages"
import { captureProductAnalytics, clearUnboundFirstHumanMessageActivation, markAuthSignInStart } from "@/lib/product-analytics"
import { authFailureParams, oauthCallbackErrorMessage } from "@/lib/auth-failure"
import { resolveSignInEntrySource, takeLandingSignInCta } from "@/lib/landing-sign-in-cta"
import type { AuthEntrySource } from "@/lib/product-analytics-contract"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, type RefObject } from "react"
import { useSearchParams } from "next/navigation"
import { useAuthPageState } from "@/hooks/use-auth-page-state"
import { useCountdownSeconds } from "@/hooks/use-countdown-seconds"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useTurnstile } from "@/hooks/use-turnstile"
import { signIn, signUp, authClient } from "@/lib/auth-client"
import { normalizeLoginMethod, rememberLastLoginMethod, type LoginMethod } from "@/lib/last-login-method"
import { parseRetryAfterSeconds } from "@/lib/retry-after"
import { publicTid } from "@/lib/public-testids"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Field, FieldError, FieldGroup, FieldLabel, FieldSeparator } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Kbd } from "@/components/ui/kbd"
import { LazySignInOtpField, preloadSignInOtpField, SignInEmailField } from "./sign-in-fields"
import { SocialSignIn } from "./social-sign-in"
import { SignInTermsNotice } from "./sign-in-terms"
import { SignInMobileTypewriter } from "./sign-in-mobile-typewriter"
import { GradientBackground } from "@/components/brand/gradient-background"
import { Logo } from "@/components/brand/logo"
import { DEV_PASSWORD } from "@alook/shared/constants"
import { isTauri } from "@alook/shared/mode"
import type { NativeOauthProvider } from "@alook/shared/native-oauth"
import { ArrowLeft, ArrowRight, CircleCheck, Mail } from "lucide-react"

const LazySignInProductGallery = lazy(() =>
  import("./sign-in-gallery").then((module) => ({
    default: module.SignInProductGallery,
  })),
)
import Image from "next/image"
import { useNativeOauth } from "@/hooks/use-native-oauth"
import { safeNativeAppRedirectPath, safeRedirectPath } from "@/lib/safe-redirect"
import { NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes"
import { cn } from "@/lib/utils"

// Default post-login landing when no explicit `?redirect=` is present. Points
// at the community home (/c/me); the old `/workspaces` target was the legacy
// (v0) workspace surface being retired.
const DEFAULT_POST_LOGIN = NATIVE_APP_HOME_PATH

function safeRedirectUrl(redirect: string | null): string {
  return isTauri()
    ? safeNativeAppRedirectPath(redirect, DEFAULT_POST_LOGIN)
    : safeRedirectPath(redirect, DEFAULT_POST_LOGIN)
}

function readClientLastLoginMethod(): LoginMethod | null {
  const getter = (authClient as { getLastUsedLoginMethod?: () => string | null })
    .getLastUsedLoginMethod
  return normalizeLoginMethod(getter?.())
}

type StepViewState =
  | "methods"
  | "email"
  | "prepare-from-methods"
  | "sliding-from-methods"
  | "prepare-to-methods"
  | "sliding-to-methods"
  | "prepare-to-code"
  | "sliding-to-code"
  | "code"
  | "prepare-to-email"
  | "sliding-to-email"

const STEP_SLIDE_FALLBACK_MS = 560
const SIGN_IN_STEPS = [
  { step: "1", label: m.auth_step_create_room() },
  { step: "2", label: m.auth_step_connect_ai() },
  { step: "3", label: m.auth_step_invite_chat() },
] as const

function SignInSteps() {
  return (
    <ol aria-label={m.auth_steps_aria()} className="flex w-full items-center justify-between gap-1 text-xs text-muted-foreground">
      {SIGN_IN_STEPS.map((item, index) => (
        <Fragment key={item.step}>
          {index > 0 ? (
            <li aria-hidden="true" className="shrink-0 text-muted-foreground/50">
              <ArrowRight className="size-3" />
            </li>
          ) : null}
          <li className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap">
            <Kbd className="h-5 min-w-5 px-1.5 font-mono text-xs font-semibold text-foreground">{item.step}</Kbd>
            <span className="font-medium text-foreground">{item.label}</span>
          </li>
        </Fragment>
      ))}
    </ol>
  )
}

function normalizeOauthProvider(value: string | null): NativeOauthProvider | null {
  return value === "github" || value === "google" || value === "apple" ? value : null
}

function TurnstileSlot({ containerRef, interactive, failed, onRetry, testId, className }: {
  containerRef: RefObject<HTMLDivElement | null>
  interactive: boolean
  failed: boolean
  onRetry: () => void
  testId: string
  className: string
}) {
  return (
    <div className={interactive || failed ? className : undefined}>
      <div ref={containerRef} data-testid={testId} className={cn("w-full", interactive && "min-h-16.25")} />
      {failed ? (
        <div className={cn("flex items-center justify-between gap-2", interactive && "mt-1")}>
          <FieldError>{m.auth_error_turnstile_failed()}</FieldError>
          <Button variant="ghost" size="sm" type="button" className="h-7 shrink-0 px-2 text-xs" onClick={onRetry}>
            {m.common_action_retry()}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function SignInForm({
  postLoginUrl,
  isProd,
  localPasswordRequired,
  logoutEntry = false,
  accountDeleted,
  accountDeletionPending,
  appleEnabled,
  githubEnabled = true,
  googleEnabled = true,
  selfHosted = false,
  turnstileSiteKey,
  initialLastUsedMethod = null,
  oauthError = null,
  oauthProvider = null,
}: {
  postLoginUrl: string
  isProd: boolean
  localPasswordRequired: boolean
  logoutEntry?: boolean
  accountDeleted: boolean
  accountDeletionPending: boolean
  appleEnabled: boolean
  githubEnabled?: boolean
  googleEnabled?: boolean
  selfHosted?: boolean
  turnstileSiteKey: string
  initialLastUsedMethod?: LoginMethod | null
  oauthError?: string | null
  oauthProvider?: NativeOauthProvider | null
}) {
  const hydrated = useHydratedClient()
  const entrySourceRef = useRef<AuthEntrySource>(
    isTauri() ? "desktop" : postLoginUrl.startsWith("/c/invite/") ? "invite" : "web_direct",
  )
  const loginViewTrackedRef = useRef(false)

  useEffect(() => {
    if (loginViewTrackedRef.current) return
    loginViewTrackedRef.current = true
    const cta = takeLandingSignInCta()
    if (cta) void captureProductAnalytics({ event: "landing_cta_clicked", ...cta })
    const resetStored = logoutEntry || accountDeleted || accountDeletionPending
    if (resetStored) clearUnboundFirstHumanMessageActivation()
    const entrySource = resolveSignInEntrySource({
      postLoginUrl,
      hasLandingCta: Boolean(cta),
      resetStored,
    })
    entrySourceRef.current = entrySource
    void captureProductAnalytics({ event: "login_page_view", entrySource })
  }, [accountDeleted, accountDeletionPending, logoutEntry, postLoginUrl])

  const failed = (failureStage: "send_code" | "verify_code", error: unknown) => {
    void captureProductAnalytics({
      event: "sign_in_failed",
      method: "email_otp",
      failureStage,
      error,
      entrySource: entrySourceRef.current,
    })
  }

  const trackRef = useRef<HTMLDivElement>(null)
  const codePaneRef = useRef<HTMLDivElement>(null)
  const handledOauthErrorRef = useRef<string | null>(null)
  const turnstileFlowRef = useRef({
    email: { pendingEmail: null as string | null, inFlight: false, consumedToken: null as string | null, session: 0 },
    resend: { autoSubmit: false, inFlight: false, consumedToken: null as string | null, session: 0 },
  })
  const [oauthCallbackError, setOauthCallbackError] = useAtom(useCreateAtom(""))
  const [email, setEmail] = useAtom(useCreateAtom(""))
  const [password, setPassword] = useAtom(useCreateAtom(""))
  const [emailError, setEmailError] = useAtom(useCreateAtom(""))
  const [otpError, setOtpError] = useAtom(useCreateAtom(""))
  const [loading, setLoading] = useAtom(useCreateAtom(false))
  const [emailTurnstileActivated, setEmailTurnstileActivated] = useAtom(useCreateAtom(false))
  const [emailVerifying, setEmailVerifying] = useAtom(useCreateAtom(false))
  const [resending, setResending] = useAtom(useCreateAtom(false))
  const [resendChallengeOpen, setResendChallengeOpen] = useAtom(useCreateAtom(false))
  const [code, setCode] = useAtom(useCreateAtom(""))
  const [viewState, setViewState] = useAtom(useCreateAtom<StepViewState>("methods"))
  const emailOnlySelfHosted = selfHosted && !githubEnabled && !googleEnabled && !appleEnabled
  useEffect(() => {
    if (emailOnlySelfHosted && viewState === "methods") setViewState("email")
  }, [emailOnlySelfHosted, setViewState, viewState])
  const [retryAfter, setRetryAfter] = useAtom(useCreateAtom<number | null>(null))
  const [resendCooldown, setResendCooldown] = useAtom(useCreateAtom<number | null>(null))
  const [lastUsedMethod, setLastUsedMethod] = useAtom(useCreateAtom<LoginMethod | null>(initialLastUsedMethod))
  const nativeOauth = useNativeOauth(isTauri())

  const finishSlide = useCallback((target: "methods" | "email" | "code") => setViewState(target), [setViewState])

  const shouldAnimateSlide = () =>
    typeof window !== "undefined" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches

  const slideTo = (target: "methods" | "email" | "code", prepare: StepViewState) => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    setViewState(shouldAnimateSlide() ? prepare : target)
  }

  const clearPendingEmailSubmit = () => {
    turnstileFlowRef.current.email.pendingEmail = null
    setEmailVerifying(false)
  }

  const resetEmailTurnstile = () => {
    const flow = turnstileFlowRef.current.email
    flow.session += 1
    flow.pendingEmail = null
    flow.consumedToken = null
    setEmailVerifying(false)
    setEmailTurnstileActivated(false)
  }

  const resetResendChallenge = () => {
    const flow = turnstileFlowRef.current.resend
    flow.session += 1
    flow.autoSubmit = false
    flow.consumedToken = null
    setResendChallengeOpen(false)
  }

  const switchMethodsStep = (target: "methods" | "email") => {
    if (isTransitioning) return
    if (target === "email") setOauthCallbackError("")
    else resetEmailTurnstile()
    slideTo(target, target === "email" ? "prepare-from-methods" : "prepare-to-methods")
  }

  const enterCodeStep = () => {
    resetEmailTurnstile()
    resetResendChallenge()
    slideTo("code", "prepare-to-code")
  }

  const returnToEmailStep = () => {
    resetResendChallenge()
    setCode("")
    setOtpError("")
    setEmailError("")
    setResendCooldown(null)
    slideTo("email", "prepare-to-email")
  }

  useEffect(() => {
    const stored = readClientLastLoginMethod()
    if (stored) setLastUsedMethod(stored)
  }, [setLastUsedMethod])

  useEffect(() => {
    if (!oauthError || isTauri()) return
    const key = `${oauthProvider ?? ""}:${oauthError}`
    if (handledOauthErrorRef.current === key) return
    handledOauthErrorRef.current = key

    const normalized = authFailureParams({ code: oauthError })
    setOauthCallbackError(oauthCallbackErrorMessage(normalized.error_code))
    void captureProductAnalytics({
      event: "sign_in_failed",
      method: oauthProvider ?? "",
      failureStage: "provider_callback",
      error: { code: oauthError },
      entrySource: entrySourceRef.current,
    })

    if (typeof window !== "undefined") {
      const url = new URL(window.location.href)
      url.searchParams.delete("error")
      url.searchParams.delete("error_description")
      url.searchParams.delete("oauth_provider")
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`)
    }
  }, [oauthError, oauthProvider, setOauthCallbackError])

  useCountdownSeconds(retryAfter, setRetryAfter)
  useCountdownSeconds(resendCooldown, setResendCooldown)

  useEffect(() => {
    if (!viewState.startsWith("prepare-")) return
    void trackRef.current?.getBoundingClientRect()
    const rafId = window.requestAnimationFrame(() => {
      setViewState(viewState.replace("prepare-", "sliding-") as StepViewState)
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [setViewState, viewState])

  useEffect(() => {
    if (!viewState.startsWith("sliding-")) return
    const target = viewState === "sliding-to-code" ? "code" : viewState === "sliding-to-methods" ? "methods" : "email"
    const timerId = window.setTimeout(() => finishSlide(target), STEP_SLIDE_FALLBACK_MS)
    return () => window.clearTimeout(timerId)
  }, [finishSlide, viewState])

  useEffect(() => {
    if (!isProd || viewState !== "code" || loading) return
    const focusOtp = () => {
      const otpInput = codePaneRef.current?.querySelector<HTMLInputElement>(`input[aria-label="${m.auth_otp_aria()}"]`)
      if (otpInput && document.activeElement !== otpInput) otpInput.focus()
    }
    focusOtp()
    const rafId = window.requestAnimationFrame(focusOtp)
    return () => window.cancelAnimationFrame(rafId)
  }, [isProd, loading, viewState])

  function handleEmailSubmit(e: React.SubmitEvent<HTMLFormElement>) {
    e.preventDefault()
    const emailFlow = turnstileFlowRef.current.email
    if (loading || emailVerifying || emailFlow.inFlight || isTransitioning) return
    const form = e.currentTarget
    if (!form.reportValidity()) return
    const emailInput = form.elements.namedItem("email")
    if (!(emailInput instanceof HTMLInputElement)) return
    const targetEmail = emailInput.value
    if (!isProd) {
      void (localPasswordRequired ? localPasswordSignIn(targetEmail, password) : devSignIn(targetEmail))
      return
    }
    if (retryAfter != null) return
    if (!turnstileEnabled) {
      void sendCode(targetEmail)
      return
    }
    const readyToken = emailTurnstile.token && emailTurnstile.token !== emailFlow.consumedToken
      ? emailTurnstile.token
      : null
    if (readyToken) {
      void sendCode(targetEmail, { turnstileToken: readyToken })
      return
    }
    if (emailTurnstileActive && emailTurnstile.failed) return
    setEmail(targetEmail)
    setEmailError("")
    emailFlow.pendingEmail = targetEmail
    setEmailVerifying(true)
    setEmailTurnstileActivated(true)
  }

  async function sendCode(
    targetEmail: string,
    options?: { resend?: boolean; turnstileToken?: string },
  ) {
    const isResend = options?.resend === true
    const flow = isResend ? turnstileFlowRef.current.resend : turnstileFlowRef.current.email
    if (retryAfter != null || flow.inFlight || (isResend && resendCooldown != null)) return
    const activeTurnstile = isResend ? resendTurnstile : emailTurnstile
    const turnstileToken = turnstileEnabled ? (options?.turnstileToken ?? activeTurnstile.token) : null
    if (turnstileEnabled && (!turnstileToken || flow.consumedToken === turnstileToken)) return

    const flowSession = flow.session
    const setStageError = (message: string) => {
      if (!isResend) setEmailError(message)
      else if (flow.session === flowSession) setOtpError(message)
    }
    flow.inFlight = true
    if (turnstileToken) flow.consumedToken = turnstileToken
    if (isResend) setResending(true)
    setStageError("")
    setRetryAfter(null)
    setLoading(true)
    markAuthSignInStart()
    let parsedRetryAfter: number | null = null
    let succeeded = false
    try {
      const { error } = await authClient.emailOtp.sendVerificationOtp({
        email: targetEmail,
        type: "sign-in",
        fetchOptions: {
          ...(turnstileToken ? { headers: { "X-Turnstile-Token": turnstileToken } } : {}),
          onError: (ctx: { response: Response }) => {
            if (ctx.response.status === 429) {
              setStageError("")
              const seconds = parseRetryAfterSeconds(ctx.response.headers)
              if (seconds != null) {
                parsedRetryAfter = seconds
                setRetryAfter(seconds)
              }
            }
          },
        },
      })
      if (error) {
        failed("send_code", error)
        const trimmed = error.message?.trim()
        if (error.status !== 429) {
          setStageError(
            !trimmed || trimmed === "Failed to send code" ? m.auth_error_send_code() : trimmed,
          )
        } else if (parsedRetryAfter == null) {
          setStageError(trimmed || m.auth_error_rate_limited())
        }
      } else {
        succeeded = true
        if (isResend) {
          if (flow.session === flowSession) {
            setOtpError("")
            setResendCooldown(30)
          }
        } else {
          setEmail(targetEmail)
          setEmailError("")
          setOtpError("")
          enterCodeStep()
        }
      }
    } catch (error) {
      failed("send_code", error)
      setStageError(m.auth_error_send_code())
    } finally {
      flow.inFlight = false
      if (isResend) setResending(false)
      if (isResend && (succeeded || parsedRetryAfter != null)) {
        setResendChallengeOpen(false)
      } else if (turnstileEnabled && !succeeded && flow.session === flowSession) {
        activeTurnstile.reset()
      }
    }
    setLoading(false)
  }

  async function handleVerifyCode(value: string) {
    setCode(value)
    setOtpError("")
    if (value.length !== 6) return
    await verifyCode(value)
  }

  async function verifyCode(value: string) {
    resetResendChallenge()
    markAuthSignInStart()
    setLoading(true)
    try {
      const { error } = await authClient.signIn.emailOtp({ email, otp: value })
      if (error) {
        failed("verify_code", error)
        const trimmed = error.message?.trim()
        setOtpError(
          !trimmed || trimmed === "Invalid code" ? m.auth_error_invalid_code() : trimmed,
        )
        setCode("")
      } else {
        rememberLastLoginMethod("email")
        setLastUsedMethod("email")
        setOtpError("")
        window.location.href = postLoginUrl
        return
      }
    } catch (error) {
      failed("verify_code", error)
      setOtpError(m.auth_error_invalid_code())
      setCode("")
    }
    setLoading(false)
  }

  async function runEmailSignIn(run: () => Promise<string | null>) {
    setEmailError("")
    markAuthSignInStart()
    setLoading(true)
    const errorMessage = await run()
    if (errorMessage) {
      setEmailError(errorMessage)
      setLoading(false)
      return
    }
    rememberLastLoginMethod("email")
    setLastUsedMethod("email")
    window.location.href = postLoginUrl
  }

  const localPasswordSignIn = (targetEmail: string, targetPassword: string) =>
    runEmailSignIn(async () => {
      const { error } = await signIn.email({ email: targetEmail, password: targetPassword }, { onError: () => {} })
      return error ? (error.message ?? m.auth_error_invalid_credentials()) : null
    })

  const devSignIn = (targetEmail: string) =>
    runEmailSignIn(async () => {
      const { error: signInErr } = await signIn.email({ email: targetEmail, password: DEV_PASSWORD }, { onError: () => {} })
      if (!signInErr) return null
      if (signInErr.code === "ACCOUNT_DELETED") {
        return signInErr.message ?? m.auth_error_account_deleted()
      }
      const { error: signUpErr } = await signUp.email(
        { name: targetEmail.split("@")[0], email: targetEmail, password: DEV_PASSWORD },
        { onError: () => {} },
      )
      return signUpErr ? (signUpErr.message ?? m.auth_error_failed_sign_in()) : null
    })

  const isCoolingDown = retryAfter != null
  const emailFeedback = isCoolingDown
    ? m.auth_error_rate_limited_countdown({ seconds: String(retryAfter) })
    : emailError
  const sendLabel = loading ? m.auth_state_sending()
    : emailVerifying ? m.auth_state_verifying()
    : isCoolingDown ? m.auth_action_wait_seconds({ seconds: String(retryAfter) })
    : m.common_action_continue()
  const isEmailLastUsed = lastUsedMethod === "email"
  const methodsTransition = viewState.endsWith("methods") && viewState !== "methods"
  const isTransitioning = viewState.startsWith("prepare-") || viewState.startsWith("sliding-")
  const showMethodsPane = viewState === "methods" || methodsTransition
  const showEmailPane = viewState === "email" || isTransitioning
  const showCodePane = isProd && (viewState === "code" || (isTransitioning && !methodsTransition))
  const turnstileEnabled = isProd && Boolean(turnstileSiteKey)
  const emailTurnstileActive =
    turnstileEnabled && showEmailPane && (emailTurnstileActivated || Boolean(email.trim()))
  const resendTurnstileActive = turnstileEnabled && resendChallengeOpen
  const handleEmailTurnstileToken = (nextToken: string) => {
    const flow = turnstileFlowRef.current.email
    const pendingEmail = flow.pendingEmail
    if (!pendingEmail || loading || flow.inFlight || flow.consumedToken === nextToken) return
    flow.pendingEmail = null
    setEmailVerifying(false)
    void sendCode(pendingEmail, { turnstileToken: nextToken })
  }
  const emailTurnstile = useTurnstile({
    siteKey: turnstileSiteKey,
    enabled: emailTurnstileActive,
    action: "email-otp-send",
    onToken: handleEmailTurnstileToken,
    onFailed: clearPendingEmailSubmit,
  })
  const handleResendTurnstileToken = (nextToken: string) => {
    const flow = turnstileFlowRef.current.resend
    if (loading || !flow.autoSubmit || flow.inFlight || flow.consumedToken === nextToken) return
    flow.autoSubmit = false
    void sendCode(email, { resend: true, turnstileToken: nextToken })
  }
  const resendTurnstile = useTurnstile({
    siteKey: turnstileSiteKey,
    enabled: resendTurnstileActive && showCodePane,
    action: "email-otp-resend",
    onToken: handleResendTurnstileToken,
  })
  const hasResendToken = Boolean(resendTurnstile.token)
  const resendButtonDisabled =
    loading || isTransitioning || retryAfter != null || resendCooldown != null
    || (resendTurnstileActive && !hasResendToken)
  const resendButtonLabel = (retryAfter ?? resendCooldown) != null
    ? m.auth_action_resend_countdown({ seconds: String(retryAfter ?? resendCooldown) })
    : resending ? m.auth_state_sending()
    : resendTurnstileActive && !resendTurnstile.failed && !hasResendToken ? m.auth_state_verifying()
    : m.auth_action_resend_code()
  const handleResendClick = () => {
    if (loading || isTransitioning || retryAfter != null || resendCooldown != null) return
    if (!turnstileEnabled || resendChallengeOpen) {
      void sendCode(email, { resend: true })
      return
    }
    setOtpError("")
    turnstileFlowRef.current.resend.autoSubmit = true
    setResendChallengeOpen(true)
  }
  const isSliding = viewState.startsWith("sliding-")
  const isExitingEmail = viewState === "prepare-to-code" || viewState === "sliding-to-code"
    || viewState === "prepare-to-methods" || viewState === "sliding-to-methods"
  const isExitingCode = viewState === "prepare-to-email" || viewState === "sliding-to-email"
  const deferOtpFocus = isTransitioning
  const trackTransform = isTransitioning
    ? viewState === "sliding-to-code" || viewState === "prepare-to-email"
      || viewState === "sliding-from-methods" || viewState === "prepare-to-methods"
      ? "translate3d(-100%, 0, 0)"
      : "translate3d(0%, 0, 0)"
    : undefined

  const handleTrackTransitionEnd = (event: React.TransitionEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.propertyName !== "transform") return
    if (viewState === "sliding-to-code") finishSlide("code")
    else if (viewState === "sliding-to-methods") finishSlide("methods")
    else if (viewState === "sliding-to-email" || viewState === "sliding-from-methods") finishSlide("email")
  }

  return (
    <div className="app-auth-form-viewport scrollbar-none relative flex min-h-0 w-full flex-1 overflow-x-clip">
      <div
        ref={trackRef}
        data-testid={publicTid.signInStepTrack}
        data-step-view={viewState}
        onTransitionEnd={handleTrackTransitionEnd}
        style={trackTransform ? { transform: trackTransform } : undefined}
        className={cn(
          "flex min-h-0 w-full flex-1",
          isSliding
            && "transition-transform duration-500 ease-in-out will-change-transform motion-reduce:transition-none",
        )}
      >
        {showMethodsPane ? (
          <div aria-hidden={isTransitioning || undefined} inert={isTransitioning || undefined} className="flex min-h-(--app-auth-available-height) w-full shrink-0 flex-col justify-center gap-4 pt-2 pb-4 sm:min-h-0 sm:p-8">
            <SignInMobileTypewriter />
            <div className="mx-auto w-full max-w-88 px-4 sm:px-0">
              <FieldGroup className="gap-4">
                  {accountDeleted || accountDeletionPending ? (
                    <div
                      className="flex gap-3 rounded-xl bg-muted/70 p-4 text-left"
                      role="status"
                      data-testid={publicTid.accountDeletionComplete}
                    >
                      <CircleCheck
                        className="mt-0.5 size-5 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                      <div>
                        <div className="text-sm font-medium">
                          {accountDeletionPending
                            ? m.auth_account_deletion_requested()
                            : m.auth_account_deleted()}
                        </div>
                        <p className="mt-0.5 text-sm text-muted-foreground">
                          {accountDeletionPending
                            ? m.auth_account_deletion_pending_desc()
                            : m.auth_account_deleted_desc()}
                        </p>
                      </div>
                    </div>
                  ) : null}

                  <h1
                    aria-label={m.auth_welcome_aria()}
                    className="mb-0 flex w-full items-center justify-start gap-2 text-left text-[1.375rem] leading-7 font-semibold tracking-tight whitespace-nowrap sm:mb-4 sm:text-2xl sm:leading-8 [@media(min-height:740px)]:mb-4"
                  >
                    <span>{m.auth_welcome_prefix()}</span>
                    <Image
                      src="/alook.svg"
                      alt=""
                      width={24}
                      height={24}
                      preload
                      className="size-5.5 shrink-0 sm:size-6"
                    />
                    <span className="font-brand text-[1.5625rem] leading-none font-bold tracking-tight sm:text-[1.6875rem]">
                      {m.brand_name()}
                    </span>
                  </h1>

                  <SocialSignIn
                    postLoginUrl={postLoginUrl}
                    appleEnabled={appleEnabled}
                    githubEnabled={githubEnabled}
                    googleEnabled={googleEnabled}
                    selfHosted={selfHosted}
                    lastUsedMethod={lastUsedMethod}
                    nativeOauth={nativeOauth}
                    getEntrySource={() => entrySourceRef.current}
                    onStart={() => setOauthCallbackError("")}
                  />
                  {oauthCallbackError ? (
                    <FieldError className="text-center" data-testid="oauth-callback-error">
                      {oauthCallbackError}
                    </FieldError>
                  ) : null}

                  {(!selfHosted || githubEnabled || googleEnabled || appleEnabled) ? (
                    <FieldSeparator className="*:data-[slot=field-separator-content]:text-xs">
                      {m.common_or()}
                    </FieldSeparator>
                  ) : null}

                <div className="relative">
                  <Button
                    variant="outline" size="lg" type="button" disabled={!hydrated}
                    aria-describedby={isEmailLastUsed ? "last-used-email-badge" : undefined}
                    className="h-11 w-full justify-start px-4 text-sm font-medium"
                    onClick={() => {
                      if (isProd) preloadSignInOtpField()
                      switchMethodsStep("email")
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <span className="grid h-9 w-6 place-items-center"><Mail className="size-4" aria-hidden /></span>
                      {m.auth_continue_email()}
                    </span>
                  </Button>
                  {isEmailLastUsed ? (
                    <span id="last-used-email-badge" data-testid="last-used-email" className={cn(
                      "pointer-events-none absolute -top-2 right-3 rounded-md border border-border",
                      "bg-background px-1.5 text-2xs leading-4 font-medium text-muted-foreground",
                    )}>{m.auth_last_used()}</span>
                  ) : null}
                </div>
                {!selfHosted ? (
                  <p className="pt-1 text-left text-xs leading-relaxed text-muted-foreground">
                    {m.auth_free_start_note()}
                  </p>
                ) : null}
                <SignInSteps />
                <SignInTermsNotice />
              </FieldGroup>
            </div>
          </div>
        ) : null}
        {showEmailPane ? (
          <div
            key="email-pane"
            data-testid="sign-in-email-pane"
            aria-hidden={isExitingEmail || undefined}
            inert={isTransitioning || undefined}
            className="flex min-h-(--app-auth-available-height) w-full shrink-0 flex-col justify-center px-4 py-6 sm:min-h-0 sm:p-8"
          >
            <div className="mx-auto w-full max-w-80 sm:max-w-88">
              <FieldGroup className="gap-4">
                {!emailOnlySelfHosted ? (
                  <Button variant="ghost" type="button" className="h-11 w-fit gap-2" disabled={loading || isTransitioning} onClick={() => switchMethodsStep("methods")}>
                    <ArrowLeft className="size-4" aria-hidden />
                    {m.common_action_back()}
                  </Button>
                ) : null}
                <h1 className="text-2xl font-semibold tracking-tight">{m.auth_continue_email()}</h1>
                <p className="text-sm text-muted-foreground">
                  {!isProd && localPasswordRequired
                    ? m.auth_email_subline_password()
                    : m.auth_email_subline_code()}
                </p>
                  <form noValidate onSubmit={handleEmailSubmit}>
                    <fieldset disabled={isTransitioning} className="block min-w-0 space-y-2">
                      <SignInEmailField
                        email={email}
                        error={isProd ? emailFeedback : emailError}
                        onFocus={() => {
                          if (isProd) preloadSignInOtpField()
                          if (turnstileEnabled) setEmailTurnstileActivated(true)
                        }}
                        onChange={(event) => {
                          const nextValue = event.target.value
                          setEmail(nextValue)
                          setEmailError("")
                          clearPendingEmailSubmit()
                          if (turnstileEnabled && nextValue.trim()) setEmailTurnstileActivated(true)
                        }}
                      />
                      {!isProd && localPasswordRequired ? (
                        <Field>
                          <FieldLabel htmlFor="password" className="sr-only">
                            {m.auth_password()}
                          </FieldLabel>
                          <Input
                            id="password"
                            name="password"
                            type="password"
                            autoComplete="current-password"
                            placeholder={m.auth_password()}
                            className="h-11 px-4"
                            aria-invalid={Boolean(emailError) || undefined}
                            value={password}
                            onChange={(event) => {
                              setPassword(event.target.value)
                              setEmailError("")
                            }}
                            required
                          />
                        </Field>
                      ) : null}
                      <div className="flex flex-col">
                        {emailTurnstileActive ? (
                          <TurnstileSlot
                            containerRef={emailTurnstile.containerRef}
                            interactive={emailTurnstile.interactive}
                            failed={emailTurnstile.failed}
                            onRetry={emailTurnstile.retry}
                            testId="sign-in-turnstile"
                            className="pt-1 pb-2"
                          />
                        ) : null}
                        <div className="relative">
                          <Button
                            variant="default"
                            size="lg"
                            type="submit"
                            disabled={
                              loading || emailVerifying || isTransitioning
                              || (isProd && isCoolingDown) || (emailTurnstileActive && emailTurnstile.failed)
                            }
                            className="h-11 w-full justify-center px-4 text-sm font-medium"
                          >
                            {isProd ? sendLabel : loading ? m.auth_action_signing_in() : m.auth_action_sign_in()}
                          </Button>
                        </div>
                      </div>
                    </fieldset>
                  </form>
              </FieldGroup>
            </div>
          </div>
        ) : null}

        {showCodePane ? (
          <div
            key="code-pane"
            ref={codePaneRef}
            data-testid="sign-in-code-pane"
            aria-hidden={isExitingCode || undefined}
            inert={isTransitioning || undefined}
            className="flex min-h-(--app-auth-available-height) w-full shrink-0 flex-col justify-center px-4 py-6 sm:min-h-0 sm:p-8"
          >
            <div className="mx-auto w-full max-w-80 sm:max-w-88">
              <FieldGroup className="gap-4">
                <div className="mb-4 flex flex-col items-center gap-2 text-center sm:mb-0 [@media(max-height:579px)]:mb-0">
                  <Logo size="lg" iconOnly className="size-11 justify-center rounded-lg" />
                  <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
                    {m.auth_code_heading()}
                  </h1>
                  <p className="max-w-full wrap-break-word text-sm text-muted-foreground">
                    {m.auth_code_sent_prefix()}
                    <strong className="font-medium text-foreground">{email}</strong>
                  </p>
                </div>
                <LazySignInOtpField
                  code={code}
                  error={otpError}
                  loading={loading || isTransitioning}
                  autoFocus={!deferOtpFocus}
                  onChange={handleVerifyCode}
                />
                <p className="text-center text-xs text-muted-foreground">
                  {m.auth_code_spam_hint()}
                </p>
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-col">
                    {resendTurnstileActive ? (
                      <TurnstileSlot
                        containerRef={resendTurnstile.containerRef}
                        interactive={resendTurnstile.interactive}
                        failed={resendTurnstile.failed}
                        onRetry={resendTurnstile.retry}
                        testId="sign-in-resend-turnstile"
                        className="pb-2.5"
                      />
                    ) : null}
                    <Button
                      variant="outline"
                      type="button"
                      className="h-11 w-full sm:h-9"
                      disabled={resendButtonDisabled}
                      onClick={handleResendClick}
                    >
                      {resendButtonLabel}
                    </Button>
                  </div>
                  <Button
                    variant="ghost"
                    type="button"
                    className="h-11 w-full sm:h-9"
                    disabled={isTransitioning}
                    onClick={returnToEmailStep}
                  >
                    {m.auth_action_use_different_email()}
                  </Button>
                </div>
              </FieldGroup>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function ProductGallery() {
  const [enabled, setEnabled] = useAtom(useCreateAtom(false))

  useEffect(() => {
    const viewport = window.matchMedia("(min-width: 640px)")
    const sync = () => setEnabled(viewport.matches)
    sync()
    viewport.addEventListener("change", sync)
    return () => viewport.removeEventListener("change", sync)
  }, [setEnabled])

  if (!enabled) return null

  return (
    <Suspense fallback={null}>
      <LazySignInProductGallery />
    </Suspense>
  )
}

export default function SignInPageClient({
  isProd: initialIsProd,
  appleEnabled: initialAppleEnabled,
  githubEnabled: initialGithubEnabled,
  googleEnabled: initialGoogleEnabled,
  initialLastUsedMethod = null,
  turnstileSiteKey,
  localPasswordRequired: initialLocalPasswordRequired,
  selfHosted: initialSelfHosted,
}: {
  isProd?: boolean
  appleEnabled?: boolean
  githubEnabled?: boolean
  googleEnabled?: boolean
  initialLastUsedMethod?: LoginMethod | null
  turnstileSiteKey?: string
  localPasswordRequired?: boolean
  selfHosted?: boolean
} = {}) {
  const searchParams = useSearchParams()
  const postLoginUrl = safeRedirectUrl(searchParams.get("redirect"))
  const logoutEntry = searchParams.get("logout") === "1"
  const accountDeleted = searchParams.get("account_deleted") === "1"
  const accountDeletionPending = searchParams.get("account_deleted") === "pending"
  const oauthError = searchParams.get("error")?.trim() || null
  const oauthProvider = normalizeOauthProvider(searchParams.get("oauth_provider"))
  const {
    ready,
    isProd,
    appleEnabled,
    githubEnabled,
    googleEnabled,
    turnstileSiteKey: configTurnstileSiteKey,
    localPasswordRequired,
    selfHosted,
  } = useAuthPageState({
    postLoginUrl,
    bypassRedirect: logoutEntry || accountDeleted || accountDeletionPending,
    initialIsProd,
    initialAppleEnabled,
    initialGithubEnabled,
    initialGoogleEnabled,
    initialTurnstileSiteKey: turnstileSiteKey,
    initialLocalPasswordRequired,
    initialSelfHosted,
  })
  const resolvedTurnstileSiteKey = (
    turnstileSiteKey ?? configTurnstileSiteKey ?? process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? ""
  ).trim()

  return (
    <div
      data-slot="auth-page"
      className="app-safe-auth-page relative flex min-h-svh flex-col sm:items-center sm:justify-center"
    >
      <GradientBackground />
      {ready ? (
        <div className="flex min-h-0 w-full flex-1 flex-col sm:max-w-5xl sm:flex-none">
          <Card className="min-h-0 flex-1 overflow-visible rounded-none bg-transparent p-0 shadow-none ring-0 sm:flex-none sm:overflow-hidden sm:rounded-xl sm:bg-card sm:ring-1 sm:ring-foreground/10">
            <CardContent className="flex min-h-0 flex-1 flex-col p-0 sm:grid sm:flex-none sm:grid-cols-[minmax(352px,0.88fr)_minmax(0,1.25fr)]">
              <SignInForm
                postLoginUrl={postLoginUrl}
                isProd={isProd}
                localPasswordRequired={localPasswordRequired}
                logoutEntry={logoutEntry}
                accountDeleted={accountDeleted}
                accountDeletionPending={accountDeletionPending}
                appleEnabled={appleEnabled}
                githubEnabled={githubEnabled}
                googleEnabled={googleEnabled}
                selfHosted={selfHosted}
                turnstileSiteKey={resolvedTurnstileSiteKey}
                initialLastUsedMethod={initialLastUsedMethod}
                oauthError={oauthError}
                oauthProvider={oauthProvider}
              />
              <div className="relative hidden min-h-124 overflow-hidden bg-muted sm:block">
                <ProductGallery />
              </div>
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  )
}
