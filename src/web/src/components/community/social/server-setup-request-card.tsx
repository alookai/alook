"use client"

import { ArrowUpRight } from "@/components/icons/lucide"
import type { ServerSetupMemberPreview, ServerSetupPayload } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { ScrollArea as OverlayScrollArea } from "@/components/ui/scroll-area"
import { ProfileAvatar, SeededBackdrop } from "@/components/avatar"
import { useServerSetupDecision } from "@/hooks/community/mutations/server-setup"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { isAbortError } from "@/lib/errors"
import { tid } from "@/lib/community/testids"
import { useUiHandlers } from "@/stores/community"
import type { OpenProfile } from "./profile-types"
import styles from "./bot-creation-request-card.module.css"

const MAX_VISIBLE_AVATARS = 5

function serverMonogram(name: string): string {
  const words = name.trim().split(/[\s_-]+/).filter(Boolean)
  if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase()
  return (words[0]?.slice(0, 2) || "S").toUpperCase()
}

function MemberAvatarChip({
  member,
  onOpenProfile,
}: {
  member: ServerSetupMemberPreview
  onOpenProfile?: OpenProfile
}) {
  const canonical = useCanonicalCommunityProfile(member.userId)
  const name = canonical?.name ?? member.name
  const discriminator = canonical?.discriminator ?? member.discriminator
  const avatar = canonical ? canonical.avatar : member.image
  const handle = `${name}#${discriminator}`

  const avatarEl = (
    <ProfileAvatar label={name} seed={member.userId} src={avatar} size={28} />
  )

  if (onOpenProfile) {
    return (
      <button
        type="button"
        title={handle}
        aria-label={handle}
        onClick={(event) => onOpenProfile(name, event, discriminator, member.userId)}
        className="relative rounded-full ring-2 ring-popover transition-transform hover:z-10 hover:scale-105 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {avatarEl}
      </button>
    )
  }

  return (
    <span title={handle} aria-label={handle} className="relative rounded-full ring-2 ring-popover">
      {avatarEl}
    </span>
  )
}

export function ServerSetupRequestCard({
  request,
  messageId,
  viewerUserId,
  onOpenProfile,
}: {
  request: ServerSetupPayload
  messageId: string
  viewerUserId?: string
  onOpenProfile?: OpenProfile
}) {
  const decide = useServerSetupDecision()
  const uiHandlers = useUiHandlers()
  const pending = request.status === "pending"
  const actionable = pending && viewerUserId === request.ownerUserId
  const error = actionable && !isAbortError(decide.error) ? decide.error : null
  const seed = request.createdServer?.id ?? request.requestId
  const visibleMembers = request.members.slice(0, MAX_VISIBLE_AVATARS)
  const overflowCount = Math.max(0, request.members.length - MAX_VISIBLE_AVATARS)

  const submit = (decision: "approve" | "decline") => {
    if (decide.isPending) return
    decide.mutate({ requestId: request.requestId, messageId, decision })
  }

  return (
    <section
      className="flex w-full max-w-80 min-w-0 flex-col gap-2"
      aria-label="Server setup request"
      data-testid={tid.serverSetupRequestCard}
      data-request-status={request.status}
    >
      <article
        className={`${styles.card} relative flex w-full min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-popover p-2`}
        aria-label={request.name}
      >
        {!pending && (
          <span
            role="img"
            aria-label={request.status === "approved" ? "Approved" : "Declined"}
            className={`pointer-events-none absolute right-3 top-3 z-10 -rotate-8 px-3 py-2 text-xl font-black leading-none tracking-wide ${request.status === "approved" ? "text-approval-pass" : "text-destructive"}`}
          >
            <svg
              aria-hidden="true"
              focusable="false"
              viewBox="0 0 144 48"
              preserveAspectRatio="none"
              className="absolute inset-0 size-full fill-none stroke-current"
            >
              <path
                d="M8 3 19 2.5 29 3.4 40 2.5 53 3.2 66 2.4 80 3.3 95 2.6 110 3.4 124 2.5 136 3 Q141 3 141 8 L140.4 15 141.3 22 140.5 30 141 38 Q142 44 136 44.5 L122 43.8 109 45 94 44 80 44.8 65 43.9 50 44.8 37 44 22 45 8 44.5 Q3 44 3.5 39 L2.7 30 3.5 23 2.6 15 3.4 8 Q3 3 8 3Z"
                strokeWidth="2.5"
                strokeDasharray="49 1.2 22 0.8 67 1.8 31 0.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M9 8 34 7.5 62 8.2 91 7.6 117 8.3 135 8 135.5 21 135 39.5 110 39 83 40 57 39.4 31 40 9 39.5 8.5 25Z"
                strokeWidth="1"
                strokeDasharray="20 1 45 2 12 0.8 35 1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {request.status === "approved" ? "APPROVED" : "DECLINED"}
          </span>
        )}
        <div className="relative -m-2 mb-0 h-12 shrink-0 overflow-hidden rounded-t-lg">
          <SeededBackdrop seed={seed} />
        </div>
        <div className="relative -mt-6 mb-2 flex shrink-0 items-end justify-between gap-2 px-2">
          <div
            aria-hidden="true"
            className="grid size-13 shrink-0 place-items-center rounded-2xl border border-border/60 bg-card text-lg font-bold tracking-tight text-foreground ring-4 ring-popover"
          >
            {serverMonogram(request.name)}
          </div>
          <div
            role="group"
            aria-label="Invited members"
            className="flex items-center -space-x-1.5 pb-0.5"
          >
            {visibleMembers.map((member) => (
              <MemberAvatarChip key={member.userId} member={member} onOpenProfile={onOpenProfile} />
            ))}
            {overflowCount > 0 && (
              <span
                className="relative grid size-7 place-items-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground ring-2 ring-popover"
                title={`${overflowCount} more`}
              >
                +{overflowCount}
              </span>
            )}
          </div>
        </div>
        <div className="mx-1 mb-1 flex min-h-0 flex-1 flex-col rounded-lg bg-card p-3">
          <p
            title={request.createdServer ? request.createdServer.handle : request.name}
            className="flex min-w-0 shrink-0 items-baseline text-lg font-semibold leading-tight tracking-tight"
          >
            <span className="min-w-0 truncate">{request.name}</span>
            {request.createdServer && (
              <span className="ml-1.5 shrink-0 text-sm font-normal tracking-wide text-muted-foreground">
                #{request.createdServer.discriminator}
              </span>
            )}
          </p>
          {request.description && (
            <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{request.description}</p>
          )}
          <OverlayScrollArea
            className="mt-2 flex min-h-0 flex-1 flex-col"
            viewportProps={{ tabIndex: 0, "aria-label": `${request.name} reason` }}
            viewportClassName="max-h-28 min-h-0 flex-1 overscroll-y-contain rounded-sm pr-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <p className="wrap-anywhere whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">
              {request.reason}
            </p>
          </OverlayScrollArea>
        </div>
      </article>

      {actionable ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            Approving creates this server with {request.members.length === 1 ? "you" : `${request.members.length} members`}.
          </p>
          {error && (
            <p role="alert" className="wrap-anywhere text-sm text-destructive">
              {error.message}
            </p>
          )}
          <div className="flex justify-start gap-2" aria-busy={decide.isPending}>
            <Button
              size="sm"
              className="h-11 sm:h-9"
              disabled={decide.isPending}
              data-testid={tid.serverSetupApprove}
              onClick={() => submit("approve")}
            >
              {decide.isPending && decide.variables?.decision === "approve" ? "Creating…" : "Create server"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-11 sm:h-9"
              disabled={decide.isPending}
              data-testid={tid.serverSetupDecline}
              onClick={() => submit("decline")}
            >
              {decide.isPending && decide.variables?.decision === "decline" ? "Declining…" : "Decline"}
            </Button>
          </div>
        </div>
      ) : request.status === "approved" && request.createdServer ? (
        <div className="flex justify-start">
          <Button
            size="sm"
            variant="outline"
            className="h-11 gap-1.5 sm:h-9"
            data-testid={tid.serverSetupOpen}
            onClick={() => uiHandlers.navigate?.(request.createdServer!.id, request.createdServer!.defaultChannelId)}
          >
            Open server
            <ArrowUpRight aria-hidden className="size-3.5" />
          </Button>
        </div>
      ) : !pending ? null : (
        <p role="status" className="text-xs font-medium text-muted-foreground">
          Waiting for your owner’s decision
        </p>
      )}
    </section>
  )
}
