"use client"

import { auth_mobile_error_generic } from "#paraglide/messages/auth_mobile_error_generic"
import { auth_mobile_error_rate_limited } from "#paraglide/messages/auth_mobile_error_rate_limited"
import { auth_mobile_expires_in } from "#paraglide/messages/auth_mobile_expires_in"
import { auth_mobile_rejected_heading } from "#paraglide/messages/auth_mobile_rejected_heading"
import { auth_qr_approved_heading } from "#paraglide/messages/auth_qr_approved_heading"
import { auth_qr_blocked_heading } from "#paraglide/messages/auth_qr_blocked_heading"
import { auth_qr_code_aria } from "#paraglide/messages/auth_qr_code_aria"
import { auth_qr_expired_heading } from "#paraglide/messages/auth_qr_expired_heading"
import { auth_qr_number_match_desktop_desc } from "#paraglide/messages/auth_qr_number_match_desktop_desc"
import { auth_qr_pane_desc } from "#paraglide/messages/auth_qr_pane_desc"
import { auth_qr_pane_heading } from "#paraglide/messages/auth_qr_pane_heading"
import { auth_qr_scanned_desc } from "#paraglide/messages/auth_qr_scanned_desc"
import { auth_qr_scanned_heading } from "#paraglide/messages/auth_qr_scanned_heading"
import { common_action_back } from "#paraglide/messages/common_action_back"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_onboarding_no_agents_refresh } from "#paraglide/messages/community_onboarding_no_agents_refresh"
import { ArrowLeft, CircleAlert, LoaderCircle, RefreshCw, Smartphone } from "lucide-react"
import { QrCodeSvg } from "@/components/auth/qr-code-svg"
import { Logo } from "@/components/brand/logo"
import { Button } from "@/components/ui/button"
import { FieldGroup } from "@/components/ui/field"
import { Skeleton } from "@/components/ui/skeleton"
import { type QrSignInRequesterState, useQrSignIn } from "@/hooks/use-qr-sign-in"
import { publicTid } from "@/lib/public-testids"

const PANE =
  "flex min-h-(--app-auth-available-height) w-full shrink-0 flex-col justify-center px-4 py-6 sm:min-h-0 sm:p-8"
const BOX = "flex flex-col items-center gap-3 rounded-xl border border-border/80 bg-muted/30 p-6 text-center"
const BADGE = "inline-flex size-11 items-center justify-center rounded-full border border-border/70 bg-background"
const CHALLENGE_PILL =
  "rounded-lg border border-border/70 bg-background px-5 py-2 font-mono text-3xl "
  + "font-semibold tracking-widest tabular-nums text-foreground"

function resolveTerminalHeading(state: Extract<QrSignInRequesterState, { phase: "terminal" }>): string {
  if (state.reason === "expired") return auth_qr_expired_heading()
  if (state.reason === "rejected") return auth_mobile_rejected_heading()
  if (state.reason === "failed") return auth_qr_blocked_heading()
  return auth_mobile_error_generic()
}

export function SignInPhoneQr({
  postLoginUrl,
  onBack,
  onAuthenticated,
  previewState,
}: {
  postLoginUrl?: string
  onBack: () => void
  onAuthenticated?: (redirectPath: string) => void
  previewState?: QrSignInRequesterState
}) {
  const { state, refresh, cancel } = useQrSignIn({
    redirectPath: postLoginUrl,
    onAuthenticated: onAuthenticated ?? ((path) => { globalThis.location.assign(path) }),
    previewState,
  })

  const handleBack = () => {
    cancel()
    onBack()
  }

  return (
    <div data-testid={publicTid.signInPhoneQrPane} className={PANE}>
      <div className="mx-auto w-full max-w-80 sm:max-w-88">
        <FieldGroup className="gap-4">
          <Button variant="ghost" type="button" className="h-11 w-fit gap-2" onClick={handleBack}>
            <ArrowLeft className="size-4" aria-hidden />
            {common_action_back()}
          </Button>

          {state.phase === "loading" ? (
            <div className="flex flex-col items-center gap-4 py-3" role="status">
              <Skeleton className="rounded-xl" style={{ width: 220, height: 220 }} />
              <Skeleton className="h-4 w-24 rounded-md" />
            </div>
          ) : state.phase === "waiting" ? (
            <div className="flex flex-col items-center gap-4 text-center">
              <div className="flex flex-col items-center gap-1.5">
                <Logo size="lg" iconOnly className="size-11 justify-center rounded-lg" />
                <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
                  {auth_qr_pane_heading()}
                </h1>
                <p className="text-sm text-muted-foreground">{auth_qr_pane_desc()}</p>
              </div>
              <QrCodeSvg
                value={state.qrUrl}
                ariaLabel={auth_qr_code_aria()}
                errorLabel={auth_mobile_error_generic()}
                testId={publicTid.signInPhoneQrSvg}
              />
              <p className="text-xs tabular-nums text-muted-foreground">
                {auth_mobile_expires_in({ seconds: String(state.remainingSec) })}
              </p>
            </div>
          ) : state.phase === "scanned" ? (
            <div className={BOX}>
              {state.requireNumberMatch && state.challengeCode ? (
                <div data-testid={publicTid.signInPhoneQrChallenge} className={CHALLENGE_PILL}>
                  {state.challengeCode}
                </div>
              ) : (
                <span className={BADGE}>
                  <Smartphone className="size-5 text-foreground" aria-hidden />
                </span>
              )}
              <h1 className="text-lg font-semibold tracking-tight text-foreground">
                {auth_qr_scanned_heading()}
              </h1>
              <p className="text-sm text-muted-foreground">
                {state.requireNumberMatch && state.challengeCode
                  ? auth_qr_number_match_desktop_desc()
                  : auth_qr_scanned_desc()}
              </p>
              <p className="text-xs tabular-nums text-muted-foreground">
                {auth_mobile_expires_in({ seconds: String(state.remainingSec) })}
              </p>
              <Button type="button" variant="outline" size="sm" className="mt-1 h-9" onClick={handleBack}>
                {common_action_cancel()}
              </Button>
            </div>
          ) : state.phase === "authenticated" ? (
            <div className={BOX}>
              <span className={BADGE}>
                <LoaderCircle className="size-5 animate-spin text-foreground" aria-hidden />
              </span>
              <h1 className="text-lg font-semibold tracking-tight text-foreground">
                {auth_qr_approved_heading()}
              </h1>
            </div>
          ) : (
            <div className={BOX}>
              <CircleAlert className="size-8 text-muted-foreground" aria-hidden />
              <h1 className="text-lg font-semibold tracking-tight text-foreground">
                {resolveTerminalHeading(state)}
              </h1>
              {state.reason === "error" && state.code === "rate_limited" ? (
                <p className="text-xs text-muted-foreground">{auth_mobile_error_rate_limited()}</p>
              ) : null}
              <Button type="button" variant="outline" size="sm" className="mt-1 h-9 gap-1.5" onClick={refresh}>
                <RefreshCw className="size-3.5" aria-hidden />
                <span>{community_onboarding_no_agents_refresh()}</span>
              </Button>
            </div>
          )}
        </FieldGroup>
      </div>
    </div>
  )
}
