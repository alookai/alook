"use client"

import { auth_mobile_error_generic } from "#paraglide/messages/auth_mobile_error_generic"
import { auth_mobile_error_rate_limited } from "#paraglide/messages/auth_mobile_error_rate_limited"
import { auth_mobile_expires_in } from "#paraglide/messages/auth_mobile_expires_in"
import { auth_mobile_invalid_link_heading } from "#paraglide/messages/auth_mobile_invalid_link_heading"
import { auth_mobile_rejected_heading } from "#paraglide/messages/auth_mobile_rejected_heading"
import { auth_qr_action_confirm } from "#paraglide/messages/auth_qr_action_confirm"
import { auth_qr_action_confirming } from "#paraglide/messages/auth_qr_action_confirming"
import { auth_qr_approved_desc } from "#paraglide/messages/auth_qr_approved_desc"
import { auth_qr_approved_heading } from "#paraglide/messages/auth_qr_approved_heading"
import { auth_qr_blocked_desc } from "#paraglide/messages/auth_qr_blocked_desc"
import { auth_qr_blocked_heading } from "#paraglide/messages/auth_qr_blocked_heading"
import { auth_qr_caution } from "#paraglide/messages/auth_qr_caution"
import { auth_qr_confirm_heading } from "#paraglide/messages/auth_qr_confirm_heading"
import { auth_qr_different_location } from "#paraglide/messages/auth_qr_different_location"
import { auth_qr_expired_desc } from "#paraglide/messages/auth_qr_expired_desc"
import { auth_qr_number_match_mobile_desc } from "#paraglide/messages/auth_qr_number_match_mobile_desc"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_done } from "#paraglide/messages/common_action_done"
import { CircleAlert, CircleCheck, Monitor, ShieldAlert } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { type QrSignInApprovalState, useQrSignInApproval } from "@/hooks/use-qr-sign-in"
import { NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes"
import { publicTid } from "@/lib/public-testids"

const NOTICE = "flex w-full flex-col items-center gap-2 rounded-xl bg-muted/40 p-5 text-center"
const BADGE = "inline-flex size-10 items-center justify-center rounded-full border border-border/70 bg-background"
const ALERT_PILL =
  "inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-3 py-1 "
  + "text-xs font-medium text-foreground"

export function QrSignInApproval({
  token,
  previewState,
}: {
  token: string | null
  previewState?: QrSignInApprovalState
}) {
  const { state, confirm, reject } = useQrSignInApproval({
    token,
    enabled: Boolean(token),
    previewState,
  })

  if (state.phase === "scanning") {
    return (
      <div
        data-testid={publicTid.signInMobileQrApproval}
        className="flex w-full flex-col items-center gap-4 py-2"
        role="status"
      >
        <Skeleton className="w-full rounded-xl" style={{ height: 112 }} />
        <Skeleton className="h-11 w-full rounded-lg" />
      </div>
    )
  }

  if (state.phase === "confirm") {
    const contextLine = state.locationHint
      ? `${state.deviceHint} · ${state.locationHint}`
      : state.deviceHint
    const showNumberChoices =
      state.requireNumberMatch && Array.isArray(state.numberChoices) && state.numberChoices.length === 3

    return (
      <div data-testid={publicTid.signInMobileQrApproval} className="flex w-full flex-col gap-4">
        <div className={NOTICE}>
          {showNumberChoices ? (
            <span className={ALERT_PILL}>
              <ShieldAlert className="size-3.5 text-destructive" aria-hidden />
              <span>{auth_qr_different_location()}</span>
            </span>
          ) : (
            <span className={BADGE}>
              <Monitor className="size-5 text-foreground" aria-hidden />
            </span>
          )}
          <h1 className="text-lg font-semibold tracking-tight text-foreground">
            {auth_qr_confirm_heading()}
          </h1>
          <p className="text-sm font-medium text-foreground">{contextLine}</p>
          {showNumberChoices ? (
            <p className="text-xs text-muted-foreground">{auth_qr_number_match_mobile_desc()}</p>
          ) : null}
          <p className="text-xs tabular-nums text-muted-foreground">
            {auth_mobile_expires_in({ seconds: String(state.remainingSec) })}
          </p>
        </div>

        {showNumberChoices ? (
          <div className="flex w-full flex-col gap-2.5">
            <div className="flex w-full gap-2.5">
              {state.numberChoices!.map((choice) => (
                <Button
                  key={choice}
                  type="button"
                  variant="outline"
                  disabled={state.submitting}
                  data-testid={publicTid.signInMobileQrChoice(choice)}
                  className="h-12 flex-1 font-mono text-lg font-semibold tabular-nums"
                  onClick={() => confirm(choice)}
                >
                  {choice}
                </Button>
              ))}
            </div>
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={state.submitting}
              data-testid={publicTid.signInMobileQrCancel}
              className="h-11 w-full"
              onClick={reject}
            >
              {common_action_cancel()}
            </Button>
          </div>
        ) : (
          <div className="flex w-full gap-2.5">
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={state.submitting}
              data-testid={publicTid.signInMobileQrCancel}
              className="h-11 flex-1"
              onClick={reject}
            >
              {common_action_cancel()}
            </Button>
            <Button
              type="button"
              size="lg"
              disabled={state.submitting}
              data-testid={publicTid.signInMobileQrConfirm}
              className="h-11 flex-1"
              onClick={() => confirm()}
            >
              {state.submitting ? auth_qr_action_confirming() : auth_qr_action_confirm()}
            </Button>
          </div>
        )}

        <p className="text-xs text-muted-foreground">{auth_qr_caution()}</p>
      </div>
    )
  }

  const terminalConfig = (() => {
    if (state.phase === "approved") {
      return {
        icon: <CircleCheck className="size-7 text-primary" aria-hidden />,
        heading: auth_qr_approved_heading(),
        desc: auth_qr_approved_desc(),
      }
    }
    if (state.phase === "killed") {
      return {
        icon: <CircleAlert className="size-7 text-destructive" aria-hidden />,
        heading: auth_qr_blocked_heading(),
        desc: auth_qr_blocked_desc(),
      }
    }
    if (state.phase === "rejected") {
      return {
        icon: <CircleAlert className="size-7 text-muted-foreground" aria-hidden />,
        heading: auth_mobile_rejected_heading(),
        desc: null,
      }
    }
    if (state.phase === "expired") {
      return {
        icon: <CircleAlert className="size-7 text-muted-foreground" aria-hidden />,
        heading: auth_mobile_invalid_link_heading(),
        desc: auth_qr_expired_desc(),
      }
    }
    return {
      icon: <CircleAlert className="size-7 text-muted-foreground" aria-hidden />,
      heading: state.code === "rate_limited"
        ? auth_mobile_error_rate_limited()
        : auth_mobile_error_generic(),
      desc: null,
    }
  })()

  return (
    <div data-testid={publicTid.signInMobileQrApproval} className="flex w-full flex-col gap-4">
      <div className={NOTICE}>
        {terminalConfig.icon}
        <h1 className="text-lg font-semibold tracking-tight text-foreground">
          {terminalConfig.heading}
        </h1>
        {terminalConfig.desc ? (
          <p className="text-sm text-muted-foreground">{terminalConfig.desc}</p>
        ) : null}
      </div>
      <Button size="lg" nativeButton={false} className="h-11 w-full" render={<a href={NATIVE_APP_HOME_PATH} />}>
        {common_action_done()}
      </Button>
    </div>
  )
}
