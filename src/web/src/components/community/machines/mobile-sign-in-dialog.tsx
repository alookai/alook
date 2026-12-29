"use client"

import * as m from "#paraglide/messages"
import type { ReactNode } from "react"
import { Check, CircleAlert, CircleCheck, Copy, RefreshCw, Smartphone } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { type DesktopHandoffState, useDesktopMobileSignIn } from "@/hooks/use-mobile-sign-in-handoff"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { encodeQrCode } from "@/lib/community/qr-code"
import { tid } from "@/lib/community/testids"
import { formatSixDigitCode } from "@/lib/mobile-handoff-client"

const QR_SIZE = 192
const QR_WRAP = "inline-flex items-center justify-center rounded-xl border border-border/70 bg-white p-3.5 shadow-xs"
const CARD = "flex flex-col items-center gap-2 rounded-xl border border-border/80 bg-muted/30 p-5 text-center"
const CODE_PILL =
  "rounded-lg border border-border/70 bg-muted/40 px-4 py-1.5 font-mono text-lg "
  + "font-semibold tracking-widest text-foreground"
const BADGE = "inline-flex size-10 items-center justify-center rounded-full border border-border/70 bg-background"

function StatusCard({ icon, title, detail, extra }: {
  icon: ReactNode; title: string; detail?: string | null; extra?: string | null
}) {
  return (
    <div className={CARD}>
      {icon}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
      {extra ? <p className="text-xs text-muted-foreground">{extra}</p> : null}
    </div>
  )
}

export function MobileSignInDialogBody({ state, onRefresh, onApprove, onReject, onClose }: {
  state: DesktopHandoffState
  onRefresh: () => void; onApprove: () => void; onReject: () => void; onClose: () => void
}) {
  const [copied, setCopied] = useTransientState<boolean>(2000)

  const handleCopy = async (url: string) => {
    try {
      await copyTextToClipboard(url)
      setCopied(true)
    } catch {
      // Clipboard unavailable — stay quiet without stacked toasts.
    }
  }

  if (state.phase === "loading") {
    return (
      <div className="flex flex-col items-center gap-4 py-3" role="status">
        <Skeleton className="size-55 rounded-xl" />
        <Skeleton className="h-9 w-36 rounded-lg" />
        <Skeleton className="h-4 w-24 rounded-md" />
      </div>
    )
  }

  if (state.phase === "waiting") {
    let qrMatrix: ReturnType<typeof encodeQrCode> | null = null
    try { qrMatrix = encodeQrCode(state.qrUrl) } catch { qrMatrix = null }
    return (
      <div className="flex flex-col items-center gap-4 py-2">
        <div className={QR_WRAP}>
          {qrMatrix ? (
            <svg
              data-testid={tid.machineMobileSignInQr} role="img" aria-label={m.auth_mobile_qr_aria()}
              viewBox={`0 0 ${qrMatrix.size} ${qrMatrix.size}`} width={QR_SIZE} height={QR_SIZE}
              shapeRendering="crispEdges" className="text-black"
            >
              <rect width={qrMatrix.size} height={qrMatrix.size} className="fill-white" />
              <path d={qrMatrix.pathData} fill="currentColor" />
            </svg>
          ) : (
            <div className="flex size-48 items-center justify-center text-center text-xs text-black/70">
              {m.auth_mobile_error_generic()}
            </div>
          )}
        </div>
        <div className="flex flex-col items-center gap-1.5">
          <div data-testid={tid.machineMobileSignInCode} className={CODE_PILL}>{formatSixDigitCode(state.code)}</div>
          <p className="text-xs text-muted-foreground">
            {m.auth_mobile_expires_in({ seconds: String(state.remainingSec) })}
          </p>
        </div>
        <Button
          type="button" variant="outline" size="sm" className="h-9 gap-1.5 px-3"
          onClick={() => { void handleCopy(state.qrUrl) }}
        >
          {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
          <span>{copied ? m.common_state_copied() : m.auth_mobile_copy_link()}</span>
        </Button>
      </div>
    )
  }

  if (state.phase === "confirm") {
    return (
      <div className="space-y-4">
        <StatusCard
          icon={<span className={BADGE}><Smartphone className="size-5 text-foreground" aria-hidden /></span>}
          title={m.auth_mobile_confirm_heading({ device: state.deviceHint })}
          detail={m.auth_mobile_confirm_desc()}
          extra={m.auth_mobile_expires_in({ seconds: String(state.remainingSec) })}
        />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={state.approving} onClick={onReject}>
            {m.common_action_cancel()}
          </Button>
          <Button type="button" disabled={state.approving} onClick={onApprove}>
            {state.approving ? m.auth_mobile_action_approving() : m.auth_mobile_action_approve()}
          </Button>
        </DialogFooter>
      </div>
    )
  }

  if (state.phase === "approved") {
    return (
      <div className="space-y-4">
        <StatusCard
          icon={<CircleCheck className="size-8 text-status-online" aria-hidden />}
          title={m.auth_mobile_success_heading()} detail={m.auth_mobile_success_desc()}
        />
        <DialogFooter>
          <Button type="button" onClick={onClose}>{m.common_action_done()}</Button>
        </DialogFooter>
      </div>
    )
  }

  const heading = state.reason === "expired"
    ? m.auth_mobile_expired_heading()
    : state.reason === "rejected" ? m.auth_mobile_rejected_heading() : m.auth_mobile_error_heading()
  const detail = state.reason === "error"
    ? state.code === "rate_limited" ? m.auth_mobile_error_rate_limited() : m.auth_mobile_error_generic()
    : null

  return (
    <div className="space-y-4">
      <StatusCard
        icon={<CircleAlert className="size-8 text-muted-foreground" aria-hidden />}
        title={heading} detail={detail}
      />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>{m.common_action_cancel()}</Button>
        <Button type="button" className="gap-1.5" onClick={onRefresh}>
          <RefreshCw className="size-3.5" aria-hidden />
          <span>{m.auth_mobile_action_new_code()}</span>
        </Button>
      </DialogFooter>
    </div>
  )
}

export function MobileSignInDialog({ open, onOpenChange, previewState }: {
  open: boolean; onOpenChange: (open: boolean) => void; previewState?: DesktopHandoffState
}) {
  const { state, refresh, approve, reject } = useDesktopMobileSignIn(open, previewState)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm" data-testid={tid.machineMobileSignInDialog}>
        <DialogHeader>
          <DialogTitle>{m.auth_mobile_dialog_title()}</DialogTitle>
          <DialogDescription className={state.phase === "waiting" ? undefined : "sr-only"}>
            {m.auth_mobile_dialog_desc()}
          </DialogDescription>
        </DialogHeader>
        <MobileSignInDialogBody
          state={state} onRefresh={refresh} onApprove={approve} onReject={reject}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  )
}
