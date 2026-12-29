"use client"

import * as m from "#paraglide/messages"
import { useState } from "react"
import { ArrowLeft, CircleAlert, LoaderCircle, Smartphone } from "lucide-react"
import { Logo } from "@/components/brand/logo"
import { Button } from "@/components/ui/button"
import { FieldGroup } from "@/components/ui/field"
import { type MobileClaimState, useMobileCodeSignIn } from "@/hooks/use-mobile-sign-in-handoff"
import { publicTid } from "@/lib/public-testids"
import { LazySignInOtpField } from "./sign-in-fields"

const PANE =
  "flex min-h-(--app-auth-available-height) w-full shrink-0 flex-col justify-center px-4 py-6 sm:min-h-0 sm:p-8"
const BOX = "flex flex-col items-center gap-3 rounded-xl border border-border/80 bg-muted/30 p-6 text-center"
const BADGE = "inline-flex size-11 items-center justify-center rounded-full border border-border/70 bg-background"

function resolveErrorText(error?: "invalid_code" | "rate_limited" | "generic"): string | undefined {
  if (error === "rate_limited") return m.auth_mobile_error_rate_limited()
  if (error === "invalid_code") return m.auth_mobile_invalid_code()
  return error === "generic" ? m.auth_mobile_error_generic() : undefined
}

export function SignInMobileCode({ onBack, onAuthenticated, previewState }: {
  onBack: () => void
  onAuthenticated?: (redirectPath: string) => void
  previewState?: MobileClaimState
}) {
  const [code, setCode] = useState("")
  const { state, submitCode, reset } = useMobileCodeSignIn({
    onAuthenticated: onAuthenticated ?? ((path) => { globalThis.location.assign(path) }),
    previewState,
  })

  const handleCodeChange = (next: string) => {
    const digits = next.replace(/\D/g, "").slice(0, 6)
    setCode(digits)
    if (digits.length === 6) submitCode(digits)
  }

  const handleRetry = () => {
    setCode("")
    reset()
  }

  return (
    <div data-testid={publicTid.signInMobileCodePane} className={PANE}>
      <div className="mx-auto w-full max-w-80 sm:max-w-88">
        <FieldGroup className="gap-4">
          <Button variant="ghost" type="button" className="h-11 w-fit gap-2" onClick={onBack}>
            <ArrowLeft className="size-4" aria-hidden />
            {m.common_action_back()}
          </Button>
          {state.phase === "idle" || state.phase === "submitting" ? (
            <>
              <div className="flex flex-col items-center gap-2 text-center">
                <Logo size="lg" iconOnly className="size-11 justify-center rounded-lg" />
                <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{m.auth_mobile_code_heading()}</h1>
                <p className="text-sm text-muted-foreground">{m.auth_mobile_code_desc()}</p>
              </div>
              <LazySignInOtpField
                code={code}
                error={state.phase === "idle" ? resolveErrorText(state.error) : undefined}
                loading={state.phase === "submitting"}
                autoFocus={previewState === undefined}
                onChange={handleCodeChange}
              />
            </>
          ) : state.phase === "waiting" || state.phase === "authenticated" ? (
            <div className={BOX}>
              <span className={BADGE}>
                {state.phase === "authenticated"
                  ? <LoaderCircle className="size-5 animate-spin text-foreground" aria-hidden />
                  : <Smartphone className="size-5 text-foreground" aria-hidden />}
              </span>
              <h1 className="text-lg font-semibold tracking-tight text-foreground">
                {m.auth_mobile_waiting_heading()}
              </h1>
              <p className="text-sm text-muted-foreground">{m.auth_mobile_waiting_desc()}</p>
              <Button type="button" variant="outline" size="sm" className="mt-1 h-9" onClick={handleRetry}>
                {m.common_action_cancel()}
              </Button>
            </div>
          ) : (
            <div className={BOX}>
              <CircleAlert className="size-8 text-muted-foreground" aria-hidden />
              <h1 className="text-lg font-semibold tracking-tight text-foreground">
                {state.reason === "expired"
                  ? m.auth_mobile_expired_heading()
                  : state.reason === "rejected" ? m.auth_mobile_rejected_heading() : m.auth_mobile_error_generic()}
              </h1>
              <Button type="button" variant="outline" size="sm" className="mt-1 h-9" onClick={handleRetry}>
                {m.common_action_try_again()}
              </Button>
            </div>
          )}
        </FieldGroup>
      </div>
    </div>
  )
}
