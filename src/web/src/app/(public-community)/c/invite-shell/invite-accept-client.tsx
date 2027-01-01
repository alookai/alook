"use client"

import "@/app/community-utilities.css"
import { createStore } from "@tanstack/react-store";
import { useCallback, useEffect, useState } from "react"
import { community_shell_invite_ask_sender } from "#paraglide/messages/community_shell_invite_ask_sender"
import { community_shell_invite_err_banned } from "#paraglide/messages/community_shell_invite_err_banned"
import { community_shell_invite_expired } from "#paraglide/messages/community_shell_invite_expired"
import { community_shell_invite_join_server } from "#paraglide/messages/community_shell_invite_join_server"
import { community_social_invite_joining } from "#paraglide/messages/community_social_invite_joining"
import { community_shell_invite_not_working } from "#paraglide/messages/community_shell_invite_not_working"
import * as m from "#paraglide/messages"
import { useQuery, useMutation } from "@tanstack/react-query"
import { z } from "zod"
import { useAutoReloadBlocker, useAutoReloadCleanlinessProbe } from "@/hooks/use-auto-reload-blocker"
import { PublicQueryProvider, applicationKey, runApplicationRequest } from "@/lib/application-owner"
import { useBrandCjkFont } from "@/hooks/use-brand-cjk-font"
import { useApplicationViewSource } from "@/hooks/use-application-view-source"
import { useRouter, useSearchParams } from "next/navigation"
import { toast } from "sonner"
import { CircleAlert, RefreshCw } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { avatarInitial } from "@/lib/community/media/avatar"
import { webSdk } from "@/lib/alook-sdk"
import { InviteLoadingSkeleton, InviteShellFrame } from "./invite-shell-frame"
import { CommunityInviteJoinTargetSchema } from "@alook/shared"
import { formatApiError, toastApiError } from "@/lib/api/client"
import { CommunityResourceError, ApiError, type FeatureErrorMap } from "@/lib/errors"
import { ServerIcon } from "@/components/community/server-icon"
import { Avatar } from "@/components/community/community-avatar"
import { captureProductAnalytics } from "@/lib/product-analytics"
import { tid } from "@/lib/community/testids"
import { getThemeScopeDomProps } from "@/lib/theme/pack-contract"
import { hydratePartnerThemeTokenCache } from "@/lib/theme/partner-theme-token-cache"
import { useThemePackDecorations } from "@/lib/theme/pack-decorations"
import { useScopedThemeHost } from "@/lib/theme/theme-context"
import {
  ThemeScopeProvider,
  resolveServerThemeScope,
  useHydratedThemeScope,
  useShellThemeScope,
} from "@/lib/theme/theme-scope"

if (typeof window !== "undefined") {
  hydratePartnerThemeTokenCache()
}

const INVITE_JOIN_ERROR_MAP: FeatureErrorMap = {
  server_banned: () => community_shell_invite_err_banned(),
}

const inviteInfoSchema = z.object({
  serverId: z.string().min(1),
  serverName: z.string(),
  serverIcon: z.string().nullable(),
  serverDescription: z.string(),
  serverTheme: z.string().nullable().optional(),
  memberCount: z.number().int().nonnegative(),
  memberPreview: z.array(z.object({
    id: z.string(),
    avatar: z.string(),
    avatarVersion: z.number().optional(),
  })),
  inviter: z.object({
    id: z.string(),
    name: z.string(),
    avatar: z.string(),
    avatarVersion: z.number().optional(),
  }).nullable(),
})

// The invite is dead (revoked / expired / used up) vs. merely unreachable. A
// 404/410 is a definitively-gone link — worth its own "this has expired" copy
// so the user asks for a fresh one instead of retrying; anything else is a
// generic failure.
function isDeadInvite(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 410)
}

function formatInviteError(err: unknown, fallback: string) {
  return formatApiError(err, fallback)
}

/**
 * Client-side invite acceptance flow.
 * Fetches invite info, displays server preview, and joins on button click.
 */
export function InviteAcceptClient({ token }: { token: string }) {
  const [intentByToken, setIntentByToken] = useState(() => ({ token, store: createStore(false) }))
  const autojoinIntent = intentByToken.token === token ? intentByToken.store : createStore(false)
  if (intentByToken.token !== token) setIntentByToken({ token, store: autojoinIntent })
  return <PublicQueryProvider><InviteAcceptInner token={token} autojoinIntent={autojoinIntent} /></PublicQueryProvider>
}

function InviteAcceptInner({ token, autojoinIntent }: { token: string; autojoinIntent: ReturnType<typeof createStore<boolean>> }) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const source = useApplicationViewSource(`community-invite:${token}`)
  const { owner } = source
  const canJoin = owner.userId !== "__pending__"
  useAutoReloadCleanlinessProbe()
  useEffect(() => { void captureProductAnalytics({ event: "invitation_link_visit", token }) }, [token])
  const encodedToken = encodeURIComponent(token)
  const query = useQuery({ queryKey: applicationKey(owner, "community-invite", token), retry: false,
    queryFn: ({ signal }) => runApplicationRequest(owner, async (options) => {
      const raw = await webSdk.invites.getInfo(token, {
        ...options, onUnauthorized: async () => { options.assertActive?.(); return false },
      })
      const parsed = inviteInfoSchema.safeParse(raw)
      if (!parsed.success) throw new CommunityResourceError(parsed.error, 200)
      return parsed.data
    }, signal),
  })
  const info = query.data
  const loading = query.isPending
  const formattedLoadError = query.error
    ? formatInviteError(
        query.error,
        m.community_shell_invite_load_failed(),
      )
    : null
  const error = formattedLoadError
    ? {
        message: formattedLoadError.message,
        retryable: formattedLoadError.retryable,
        dead: isDeadInvite(query.error),
      }
    : null
  const shellScope = useShellThemeScope()
  const previewThemeParam = searchParams.get("serverTheme")?.trim() || null
  const rawServerTheme = previewThemeParam ?? info?.serverTheme ?? null
  const resolvedInviteScope = rawServerTheme
    ? resolveServerThemeScope({
      serverId: info?.serverId ?? `invite:${token}`,
      serverThemeRaw: rawServerTheme,
      allowPolarityFlip: true,
      shellPackId: shellScope.packId,
      shellMode: shellScope.mode,
    })
    : null
  const inviteScope = resolvedInviteScope && (
    resolvedInviteScope.packId !== shellScope.packId
    || resolvedInviteScope.mode !== shellScope.mode
    || Boolean(resolvedInviteScope.inlineStyle)
  )
    ? resolvedInviteScope
    : null
  useScopedThemeHost(Boolean(inviteScope))
  const command = useMutation({ mutationKey: applicationKey(owner, "community-invite", token, "join"),
    scope: { id: JSON.stringify(applicationKey(owner, "community-invite", token, "join")) },
    mutationFn: async (original: ReturnType<typeof source.capture>) => {
      original.assert()
      let unauthorized = false
      let body: unknown
      try {
        body = await webSdk.invites.join(token, {
          signal: original.signal,
          onUnauthorized: async () => {
            unauthorized = true
            return false
          },
        })
      } catch (error) {
        original.assert()
        if (unauthorized) return { kind: "sign-in" as const }
        throw error
      }
      original.assert()
      const parsed = CommunityInviteJoinTargetSchema.safeParse(body)
      if (!parsed.success) throw new CommunityResourceError(parsed.error, 200)
      return { kind: "joined" as const, serverId: parsed.data.serverId }
    },
  })
  const joining = command.isPending
  useAutoReloadBlocker(() => joining)
  const mutateJoin = command.mutateAsync
  const handleJoin = useCallback(async () => {
    if (!canJoin) return
    const original = source.capture()
    autojoinIntent.setState(() => true)
    try {
      const result = await mutateJoin(original)
      original.assert()
      if (result.kind === "sign-in") {
        const returnTo = `/c/invite/${encodedToken}?autojoin=1`
        router.push(`/sign-in?redirect=${encodeURIComponent(returnTo)}`)
        return
      }
      toast(m.community_shell_invite_joined())
      router.push(`/c/channels/${result.serverId}`)
    } catch (error) {
      try { original.assert() } catch { return }
      toastApiError(error, m.community_shell_invite_join_failed(), {
        assertActive: original.assert,
        map: INVITE_JOIN_ERROR_MAP,
      })
    }
  }, [source, mutateJoin, router, encodedToken, canJoin, autojoinIntent])
  const autojoin = searchParams.get("autojoin") === "1"
  useBrandCjkFont(info?.serverName)
  useEffect(() => {
    if (autojoin && info && canJoin && !autojoinIntent.get()) {
      void handleJoin()
    }
  }, [autojoin, info, canJoin, handleJoin, autojoinIntent])

  if (loading) {
    return (
      <Shell scope={inviteScope}>
        <InviteLoadingSkeleton />
      </Shell>
    )
  }

  if (error) {
    return (
      <Shell scope={inviteScope}>
        <div className="grid size-16 place-items-center rounded-full bg-muted text-muted-foreground">
          <CircleAlert aria-hidden className="size-7" />
        </div>
        <h1 data-testid={error.dead ? tid.inviteExpiredTitle : undefined} className="mt-5 text-2xl font-semibold">
          <span>
            {error.dead ? community_shell_invite_expired() : community_shell_invite_not_working()}
          </span>
        </h1>
        <p role="alert" className="mt-2 text-sm text-muted-foreground">
          <span>
            {error.dead
              ? community_shell_invite_ask_sender()
              : error.message}
          </span>
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          {!error.dead && error.retryable ? (
            <Button
              type="button"
              disabled={query.isFetching}
              onClick={() => { void query.refetch() }}
            >
              <RefreshCw aria-hidden className="size-4" />
              <span>{m.common_action_try_again()}</span>
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => router.push("/c/me")}>
            {m.community_social_invite_back_alook()}
          </Button>
        </div>
      </Shell>
    )
  }

  return (
    <Shell scope={inviteScope}>
      {info && (
        <div
          data-testid={tid.serverIcon(info.serverId)}
          data-alook="invite-landing-icon"
          className="cursor-default select-none"
        >
          <ServerIcon
            id={info.serverId}
            name={info.serverName}
            initial={avatarInitial(info.serverName)}
            icon={info.serverIcon}
            size={84}
            className="rounded-2xl"
          />
        </div>
      )}

      <p data-alook="invite-landing-eyebrow" className="mt-5 text-xs font-medium text-muted-foreground">
        {m.community_social_invite_eyebrow()}
      </p>
      <h1 data-alook="invite-landing-title" className="mt-1 font-brand text-4xl leading-tight font-bold">{info?.serverName}</h1>

      {info?.serverDescription && (
        <p className="mt-3 max-w-xs text-sm leading-relaxed text-muted-foreground">{info.serverDescription}</p>
      )}

      {info?.inviter && (
        <div className="mt-4 flex items-center gap-1.5 text-sm text-muted-foreground">
          <span>{m.community_social_invite_by()}</span>
          <Avatar label={info.inviter.avatar} seed={info.inviter.id} size={20} />
          <span className="font-medium text-foreground">{info.inviter.name}</span>
        </div>
      )}

      <Button
        size="lg"
        className="mt-6 h-11 w-full rounded-xl text-base"
        onClick={handleJoin}
        disabled={!canJoin || joining}
      >
        {joining ? community_social_invite_joining() : community_shell_invite_join_server()}
      </Button>

      {/* Members footer — avatar strip + count below the CTA as a quiet
          "who's already here" footer (no divider), then the reassurance line. */}
      {info && info.memberCount > 0 && (
        <div className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
          {info.memberPreview.length > 0 && (
            <div className="flex items-center -space-x-1.5">
              {info.memberPreview.map((member) => (
                <Avatar
                  key={member.id}
                  label={member.avatar}
                  seed={member.id}
                  size={20}
                  ringColor="var(--background)"
                />
              ))}
              {info.memberCount > info.memberPreview.length && (
                <span className="z-10 grid h-5 min-w-5 place-items-center rounded-full bg-muted px-1 pb-1 text-[0.825rem] font-bold leading-none text-muted-foreground ring-2 ring-background">
                  …
                </span>
              )}
            </div>
          )}
          <span>
            {`${info.memberCount} ${info.memberCount === 1 ? "member" : "members"}`}
          </span>
        </div>
      )}

      <p className="mt-3 text-xs text-muted-foreground">{m.community_social_invite_reassurance()}</p>
    </Shell>
  )
}

// Frameless landing shell — full-screen centered content, no floating card
// (the old bordered `bg-card` box). Everything the flow renders (loading /
// error / ready) shares this frame so the layout doesn't shift between states.
function Shell({
  scope,
  children,
}: {
  scope?: ReturnType<typeof resolveServerThemeScope> | null
  children: React.ReactNode
}) {
  const hydratedScope = useHydratedThemeScope(scope ?? null)
  const scopeDomProps = hydratedScope ? getThemeScopeDomProps(hydratedScope) : null
  const InviteBackdrop = useThemePackDecorations(hydratedScope?.packId)?.inviteBackdrop
  return (
    <ThemeScopeProvider scope={hydratedScope} mountPortalHost>
      <InviteShellFrame
        scopeDomProps={scopeDomProps}
        backdrop={InviteBackdrop && hydratedScope ? <InviteBackdrop mode={hydratedScope.mode} /> : null}
      >
        {children}
      </InviteShellFrame>
    </ThemeScopeProvider>
  )
}
