"use client"

import * as m from "#paraglide/messages"
import { isMobile } from "@alook/shared/mode"
import type { ReactNode } from "react"
import { CircleAlert, ExternalLink, LoaderCircle, ShieldCheck, Smartphone } from "lucide-react"
import { GradientBackground } from "@/components/brand/gradient-background"
import { Logo } from "@/components/brand/logo"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  type MobileClaimState, useMobileCodeSignIn, useMobileHandoffFragmentToken,
} from "@/hooks/use-mobile-sign-in-handoff"
import { useSession } from "@/lib/auth-client"
import { buildMobileAppTrampolineUrl, MOBILE_STORE_URLS } from "@/lib/mobile-handoff-client"
import { NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes"
import { publicTid } from "@/lib/public-testids"

const NOTICE = "flex w-full flex-col items-center gap-2 rounded-xl border border-border/80 bg-muted/30 p-5"
const BADGE = "inline-flex size-10 items-center justify-center rounded-full border border-border/70 bg-background"
const STORE_LINK = "inline-flex items-center gap-1 font-medium text-foreground hover:underline"
const PAGE = "app-safe-auth-page relative flex flex-col items-center justify-center px-4 py-8"

function isActiveHumanSession(session: ReturnType<typeof useSession>): boolean {
  const user = session.data?.user
  if (session.isPending || session.error || !user) return false
  return !("isBot" in user && user.isBot === true) && !("deletedAt" in user && user.deletedAt != null)
}

function NoticeBox({ icon, heading, desc }: { icon: ReactNode; heading: string; desc: string }) {
  return (
    <div className={NOTICE}>
      {icon}
      <h1 className="text-lg font-semibold tracking-tight text-foreground">{heading}</h1>
      <p className="text-sm text-muted-foreground">{desc}</p>
    </div>
  )
}

function StoreLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href} target="_blank" rel="noopener noreferrer" className={STORE_LINK}
      onClick={(e) => { void handleMessageExternalLinkClick(e, e.currentTarget.href) }}
    >
      <span>{label}</span><ExternalLink className="size-3" aria-hidden />
    </a>
  )
}

export default function MobileSignInClient({ previewMode, previewToken, previewClaimState }: {
  previewMode?: "already-signed-in" | "trampoline" | "invalid-link"
  previewToken?: string | null
  previewClaimState?: MobileClaimState
} = {}) {
  const session = useSession()
  const resolvedPreview = previewMode === "trampoline"
    ? (previewToken ?? "preview_qr_token_0123456789abcdef0123456789")
    : previewMode === "invalid-link" ? null : previewToken
  const { checked, token } = useMobileHandoffFragmentToken(resolvedPreview)
  const nativeMobile = previewMode === undefined && isMobile()
  const alreadySignedIn = previewMode === "already-signed-in"
    || (previewMode === undefined && isActiveHumanSession(session))
  const autoClaimQrToken = nativeMobile && !session.isPending && !alreadySignedIn ? token : null
  const { state, submitQrToken } = useMobileCodeSignIn({
    onAuthenticated: (path) => { globalThis.location.assign(path) },
    previewState: previewClaimState,
    autoClaimQrToken,
  })
  const waiting = previewMode === undefined && (session.isPending || !checked)
  const showWaitingNotice =
    state.phase === "waiting"
    || state.phase === "authenticated"
    || (autoClaimQrToken !== null && state.phase !== "terminal")

  return (
    <div data-slot="auth-page" className={`${PAGE} ${previewMode ? "w-full" : "min-h-svh"}`}>
      <GradientBackground />
      {waiting ? null : (
        <Card className="w-full max-w-sm rounded-xl bg-card p-0 shadow-xs ring-1 ring-foreground/10">
          <CardContent className="flex flex-col items-center gap-5 p-6 text-center">
            <Logo size="lg" iconOnly className="size-11 justify-center rounded-lg" />
            {alreadySignedIn ? (
              <div data-testid={publicTid.signInMobileAlreadySignedIn} className="flex w-full flex-col gap-4">
                <NoticeBox
                  icon={<ShieldCheck className="size-7 text-muted-foreground" aria-hidden />}
                  heading={m.auth_mobile_signed_in_heading()}
                  desc={m.auth_mobile_signed_in_desc()}
                />
                <Button nativeButton={false} className="h-11 w-full" render={<a href={NATIVE_APP_HOME_PATH} />}>
                  {m.auth_mobile_go_home()}
                </Button>
              </div>
            ) : showWaitingNotice ? (
              <NoticeBox
                icon={
                  <span className={BADGE}>
                    {state.phase === "authenticated"
                      ? <LoaderCircle className="size-5 animate-spin text-foreground" aria-hidden />
                      : <Smartphone className="size-5 text-foreground" aria-hidden />}
                  </span>
                }
                heading={m.auth_mobile_waiting_heading()}
                desc={m.auth_mobile_waiting_desc()}
              />
            ) : !token || state.phase === "terminal" ? (
              <div className="flex w-full flex-col gap-4">
                <NoticeBox
                  icon={<CircleAlert className="size-7 text-muted-foreground" aria-hidden />}
                  heading={state.phase === "terminal" && state.reason === "rejected"
                    ? m.auth_mobile_rejected_heading()
                    : m.auth_mobile_invalid_link_heading()}
                  desc={m.auth_mobile_invalid_link_desc()}
                />
                <Button variant="outline" nativeButton={false} className="h-11 w-full" render={<a href="/sign-in" />}>
                  {m.auth_mobile_back_sign_in()}
                </Button>
              </div>
            ) : (
              <div data-testid={publicTid.signInMobileTrampoline} className="flex w-full flex-col gap-4">
                <div className="flex flex-col gap-1.5">
                  <h1 className="text-xl font-semibold tracking-tight text-foreground">
                    {m.auth_mobile_trampoline_heading()}
                  </h1>
                  <p className="text-sm text-muted-foreground">{m.auth_mobile_trampoline_desc()}</p>
                </div>
                <div className="flex w-full flex-col gap-2.5">
                  <Button
                    nativeButton={false} className="h-11 w-full"
                    render={<a href={buildMobileAppTrampolineUrl(token)} />}
                  >
                    {m.common_open_alook()}
                  </Button>
                  <Button
                    type="button" variant="outline" className="h-11 w-full"
                    disabled={state.phase === "submitting"}
                    onClick={() => submitQrToken(token)}
                  >
                    {m.auth_mobile_continue_browser()}
                  </Button>
                </div>
                <div className="flex w-full flex-col items-center gap-2 border-t border-border/60 pt-4">
                  <p className="text-xs text-muted-foreground">{m.auth_mobile_get_app()}</p>
                  <div className="flex items-center justify-center gap-3 text-xs">
                    <StoreLink href={MOBILE_STORE_URLS.ios} label={m.download_store_app_store()} />
                    <span className="text-muted-foreground/50" aria-hidden>·</span>
                    <StoreLink href={MOBILE_STORE_URLS.android} label={m.download_store_google_play()} />
                  </div>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
