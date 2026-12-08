"use client"

import { createStore } from "@tanstack/react-store";
import { useCallback, useEffect, useState } from "react"
import { useQuery, useMutation } from "@tanstack/react-query"
import { PublicQueryProvider, applicationKey, runApplicationRequest } from "@/lib/application-owner"
import { useApplicationViewSource } from "@/hooks/use-application-view-source"
import { useRouter, useSearchParams } from "next/navigation"
import { toast } from "sonner"
import { CircleAlert } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { avatarInitial } from "@/lib/community/avatar"
import { Skeleton } from "@/components/ui/skeleton"
import { apiFetch } from "@/lib/api/client"
import { COMMUNITY_CONTRACT_HEADER, BUSINESS_SCHEMA_VERSION, CommunityReadErrorSchema, CommunityInviteJoinTargetSchema } from "@alook/shared"
import { requestBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { isAbortError } from "@/lib/errors"
import { CommunityResourceError, ApiError } from "@/lib/errors"
import { ServerIcon } from "@/components/community/server-icon"
import { Avatar } from "@/components/community/avatar"
import { captureProductAnalytics } from "@/lib/product-analytics"
import { tid } from "@/lib/community/testids"

type InviteAgentPreview = {
  id: string
  name: string
  avatar: string
  avatarVersion?: number | null
  bio?: string
  online?: boolean
}

type InviteInfo = {
  serverId: string
  serverName: string
  serverIcon: string | null
  serverDescription: string
  memberCount: number
  memberPreview: { id: string; avatar: string }[]
  agents?: InviteAgentPreview[]
  inviter: { id: string; name: string; avatar: string } | null
}

// The invite is dead (revoked / expired / used up) vs. merely unreachable. A
// 404/410 is a definitively-gone link — worth its own "this has expired" copy
// so the user asks for a fresh one instead of retrying; anything else is a
// generic failure.
function isDeadInvite(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 410)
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
  useEffect(() => { void captureProductAnalytics({ event: "invitation_link_visit", token }) }, [token])
  const query = useQuery({ queryKey: applicationKey(owner, "community-invite", token), retry: false,
    queryFn: ({ signal }) => runApplicationRequest(owner, (options) => apiFetch<InviteInfo>(`/api/community/invites/${token}/info`, {
      ...options, onUnauthorized: async () => { options.assertActive?.(); return false },
    }), signal),
  })
  const info = query.data
  const loading = query.isPending
  const error = query.error ? { message: query.error instanceof Error ? query.error.message : "This invite is no longer valid", dead: isDeadInvite(query.error) } : null
  const command = useMutation({ mutationKey: applicationKey(owner, "community-invite", token, "join"),
    scope: { id: JSON.stringify(applicationKey(owner, "community-invite", token, "join")) },
    mutationFn: async (original: ReturnType<typeof source.capture>) => {
      original.assert()
      try {
        const res = await fetch(`/api/community/invites/${token}/join`, {
          signal: original.signal,
          method: "POST", credentials: "include", headers: { "Content-Type": "application/json", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
        })
        original.assert()
        if (res.status === 401) return { kind: "sign-in" as const }
        if (res.headers.get(COMMUNITY_CONTRACT_HEADER) !== String(BUSINESS_SCHEMA_VERSION)) {
          const version = Number(res.headers.get(COMMUNITY_CONTRACT_HEADER))
          if (Number.isSafeInteger(version) && version > 0 && version !== BUSINESS_SCHEMA_VERSION) throw requestBusinessSchemaUpdate(version)
          throw new CommunityResourceError(new Error("Community response protocol confirmation missing"), res.status)
        }
        let body: unknown
        try {
          body = await res.json()
          original.assert()
          if (res.ok) {
            const result = CommunityInviteJoinTargetSchema.parse(body)
            return { kind: "joined" as const, serverId: result.serverId }
          }
          const error = CommunityReadErrorSchema.parse(body)
          throw new ApiError(error.error.message, res.status, error.error.details)
        } catch (error) {
          original.assert()
          if (isAbortError(error) || error instanceof ApiError) throw error
          throw new CommunityResourceError(error, res.status)
        }
      } catch (error) { original.assert(); throw error }
    },
  })
  const joining = command.isPending
  const mutateJoin = command.mutateAsync
  const handleJoin = useCallback(async () => {
    if (!canJoin) return
    const original = source.capture()
    autojoinIntent.setState(() => true)
    try {
      const result = await mutateJoin(original)
      original.assert()
      if (result.kind === "sign-in") {
        const returnTo = `/c/invite/${token}?autojoin=1`
        router.push(`/sign-in?redirect=${encodeURIComponent(returnTo)}`)
        return
      }
      toast("Joined server")
      router.push(`/c/channels/${result.serverId}`)
    } catch (error) {
      try { original.assert() } catch { return }
      if (!(error instanceof DOMException && error.name === "AbortError")) toast(error instanceof Error ? error.message : "Couldn't join the server — try the invite again")
    }
  }, [source, mutateJoin, router, token, canJoin, autojoinIntent])
  const autojoin = searchParams.get("autojoin") === "1"
  useEffect(() => {
    if (autojoin && info && canJoin && !autojoinIntent.get()) {
      void handleJoin()
    }
  }, [autojoin, info, canJoin, handleJoin, autojoinIntent])

  if (loading) {
    return (
      <Shell>
        <Skeleton className="size-21 rounded-2xl" />
        <Skeleton className="mt-5 h-3 w-28 rounded" />
        <Skeleton className="mt-1 h-10 w-56 rounded" />
        <div className="mt-3 flex w-full max-w-xs flex-col items-center gap-1.5">
          <Skeleton className="h-3.5 w-64 max-w-full rounded" />
          <Skeleton className="h-3.5 w-48 max-w-full rounded" />
        </div>
        <div className="mt-4 flex h-5 items-center gap-1.5">
          <Skeleton className="h-3.5 w-16 rounded" />
          <Skeleton className="size-5 rounded-full" />
          <Skeleton className="h-3.5 w-20 rounded" />
        </div>
        <Skeleton className="mt-6 h-11 w-full rounded-xl" />
        <div className="mt-4 flex h-5 items-center gap-2">
          <div className="flex -space-x-1.5">
            <Skeleton className="size-5 rounded-full ring-2 ring-background" />
            <Skeleton className="size-5 rounded-full ring-2 ring-background" />
            <Skeleton className="size-5 rounded-full ring-2 ring-background" />
          </div>
          <Skeleton className="h-3 w-20 rounded" />
        </div>
        <Skeleton className="mt-3 h-3 w-32 rounded" />
      </Shell>
    )
  }

  if (error) {
    return (
      <Shell>
        <div className="grid size-16 place-items-center rounded-full bg-destructive/10 text-destructive">
          <CircleAlert className="size-7" />
        </div>
        <h1 data-testid={error.dead ? tid.inviteExpiredTitle : undefined} className="mt-5 text-2xl font-semibold">
          {error.dead ? "This invite has expired" : "This invite isn't working"}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {error.dead
            ? "Invite links can run out or be turned off. Ask whoever shared it for a fresh one."
            : error.message}
        </p>
        <Button className="mt-6" variant="secondary" onClick={() => router.push("/c/me")}>
          Back to Alook
        </Button>
      </Shell>
    )
  }

  return (
    <Shell>
      {info && (
        <div data-testid={tid.serverIcon(info.serverId)} className="cursor-default select-none">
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

      <p className="mt-5 text-xs font-medium text-muted-foreground">You&apos;re invited to join</p>
      <h1 className="mt-1 font-brand text-4xl leading-tight font-bold">{info?.serverName}</h1>

      {info?.serverDescription && (
        <p className="mt-3 max-w-xs text-sm leading-relaxed text-muted-foreground">{info.serverDescription}</p>
      )}

      {info?.inviter && (
        <div className="mt-4 flex items-center gap-1.5 text-sm text-muted-foreground">
          <span>Invited by</span>
          <Avatar label={info.inviter.avatar} seed={info.inviter.id} size={20} />
          <span className="font-medium text-foreground">{info.inviter.name}</span>
        </div>
      )}

      {info?.agents && info.agents.length > 0 && (
        <section
          aria-label="AI agents in this space"
          className="mt-5 w-full rounded-xl border border-border/60 bg-card/70 p-3 text-left"
        >
          <div className="flex items-center justify-between gap-2 pb-2">
            <span className="text-xs font-medium text-muted-foreground">AI agents in this space</span>
            {(() => {
              const onlineCount = info.agents.filter((agent) => agent.online).length
              return onlineCount > 0 ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-approval-pass dark:text-status-online">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-status-online" />
                  {onlineCount} online
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {info.agents.length} {info.agents.length === 1 ? "agent" : "agents"}
                </span>
              )
            })()}
          </div>
          <ul className="flex flex-col divide-y divide-border/50">
            {info.agents.map((agent) => (
              <li key={agent.id} className="flex items-center gap-2.5 py-2 first:pt-0 last:pb-0">
                <div className="relative shrink-0">
                  <Avatar label={agent.avatar} seed={agent.id} size={28} />
                  <span
                    aria-hidden="true"
                    className={
                      agent.online
                        ? "absolute right-0 bottom-0 size-2 rounded-full bg-status-online ring-2 ring-card"
                        : "absolute right-0 bottom-0 size-2 rounded-full bg-status-offline ring-2 ring-card"
                    }
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-foreground">@{agent.name}</span>
                    <span
                      className={
                        agent.online
                          ? "shrink-0 text-xs text-approval-pass dark:text-status-online"
                          : "shrink-0 text-xs text-muted-foreground"
                      }
                    >
                      {agent.online ? "Online" : "Offline"}
                    </span>
                  </div>
                  {agent.bio ? (
                    <p className="truncate text-xs text-muted-foreground">{agent.bio}</p>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Button className="mt-6 h-11 w-full rounded-xl text-base" onClick={handleJoin} disabled={!canJoin || joining}>
        {joining ? "Joining…" : "Join server"}
      </Button>

      {/* Members footer — avatar strip + count below the CTA as a quiet
          "who's already here" footer (no divider), then the reassurance line. */}
      {info && info.memberCount > 0 && (
        <div className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
          {info.memberPreview.length > 0 && (
            <div className="flex items-center -space-x-1.5">
              {info.memberPreview.map((m) => (
                <Avatar key={m.id} label={m.avatar} seed={m.id} size={20} ringColor="var(--background)" />
              ))}
              {info.memberCount > info.memberPreview.length && (
                <span className="z-10 grid h-5 min-w-5 place-items-center rounded-full bg-muted px-1 pb-1 text-[0.825rem] font-bold leading-none text-muted-foreground ring-2 ring-background">
                  …
                </span>
              )}
            </div>
          )}
          <span>
            {info.memberCount} {info.memberCount === 1 ? "member" : "members"}
          </span>
        </div>
      )}

      <p className="mt-3 text-xs text-muted-foreground">Free to join · leave anytime</p>
    </Shell>
  )
}

// Frameless landing shell — full-screen centered content, no floating card
// (the old bordered `bg-card` box). Everything the flow renders (loading /
// error / ready) shares this frame so the layout doesn't shift between states.
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-6 text-center">
      <div className="flex w-full max-w-sm flex-col items-center">{children}</div>
    </div>
  )
}
