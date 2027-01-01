"use client"

import * as m from "#paraglide/messages"
import { formatApprovalSafeText } from "@alook/shared/approval-safe-text"
import { ArrowUpRight } from "@/components/icons/lucide"
import type { ServerSetupMemberPreview, ServerSetupPayload } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { ScrollArea as OverlayScrollArea } from "@/components/ui/scroll-area"
import { ProfileAvatar } from "@/components/avatar"
import { ServerIcon } from "@/components/community/server-icon"
import { useServerSetupDecision } from "@/hooks/community/mutations/server-setup"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { avatarInitial } from "@/lib/community/media/avatar"
import { isAbortError } from "@/lib/errors"
import { tid } from "@/lib/community/testids"
import { useUiHandlers } from "@/stores/community"
import { ApprovalHiddenCharsNotice, createApprovalTextFormatter } from "./approval-hidden-chars-notice"
import { OwnerApprovalCardHeader, OwnerApprovalCardShell } from "./owner-approval-card-shell"
import type { OpenProfile } from "./profile-types"

const MAX_VISIBLE_AVATARS = 6

function MemberAvatarChip({
  member,
  onOpenProfile,
}: {
  member: ServerSetupMemberPreview
  onOpenProfile?: OpenProfile
}) {
  const canonical = useCanonicalCommunityProfile(member.userId)
  const name = canonical?.name ?? member.name
  const safeName = formatApprovalSafeText(name).text
  const discriminator = canonical?.discriminator ?? member.discriminator
  const avatar = canonical ? canonical.avatar : member.image
  const handle = `${safeName}#${discriminator}`
  const avatarEl = <ProfileAvatar label={safeName} seed={member.userId} src={avatar} size={24} />

  if (onOpenProfile) {
    return (
      <button
        type="button"
        title={handle}
        aria-label={handle}
        onClick={(event) => onOpenProfile(name, event, discriminator, member.userId)}
        className={
          "relative rounded-full ring-2 ring-card transition-transform hover:z-10 hover:scale-105 " +
          "focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        }
      >
        {avatarEl}
      </button>
    )
  }

  return (
    <span title={handle} aria-label={handle} className="relative rounded-full ring-2 ring-card">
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
  const safe = createApprovalTextFormatter()
  const safeName = safe.format(request.name)
  const safeHandle = request.createdServer ? safe.format(request.createdServer.handle) : safeName
  const safeDescription = request.description ? safe.format(request.description) : ""
  const safeReason = safe.format(request.reason)
  for (const member of request.members) safe.inspect(member.name)

  const submit = (decision: "approve" | "decline") => {
    if (decide.isPending) return
    decide.mutate({ requestId: request.requestId, messageId, decision })
  }

  return (
    <OwnerApprovalCardShell
      ariaLabel={m.community_social_server_setup_request_aria()}
      cardAriaLabel={safeName}
      testId={tid.serverSetupRequestCard}
      requestStatus={request.status}
      pending={pending}
      actionable={actionable}
      error={error?.message ?? null}
      actionBar={{
        busy: decide.isPending,
        declining: decide.isPending && decide.variables?.decision === "decline",
        approveLabel:
          decide.isPending && decide.variables?.decision === "approve"
            ? m.community_channels_dm_mention_creating()
            : m.community_settings_create_server_submit(),
        approveTestId: tid.serverSetupApprove,
        onApprove: () => submit("approve"),
        declineTestId: tid.serverSetupDecline,
        onDecline: () => submit("decline"),
      }}
    >
      <OwnerApprovalCardHeader
        icon={
          <ServerIcon
            id={seed}
            name={safeName}
            initial={avatarInitial(safeName)}
            icon={null}
            size={36}
            className="shrink-0 rounded-lg"
          />
        }
        eyebrow={pending ? m.community_social_server_setup_proposal() : m.tools_mcp_server_trigger()}
        status={request.status}
        title={safeName}
        titleTooltip={safeHandle}
        titleSuffix={
          request.createdServer ? (
            <span className="ml-1.5 shrink-0 text-xs font-normal tracking-wide text-muted-foreground">
              #{request.createdServer.discriminator}
            </span>
          ) : undefined
        }
        subtitle={
          safeDescription ? (
            <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">{safeDescription}</p>
          ) : undefined
        }
      />

      <OverlayScrollArea
        className="flex min-h-0 flex-col"
        viewportProps={{ tabIndex: 0, "aria-label": `${safeName} reason` }}
        viewportClassName={
          "max-h-20 overscroll-y-contain rounded-sm pr-1 outline-none " +
          "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        }
      >
        <p
          className={
            pending
              ? "wrap-anywhere whitespace-pre-wrap text-xs leading-5 text-muted-foreground"
              : "line-clamp-2 wrap-anywhere whitespace-pre-wrap text-xs leading-5 text-muted-foreground"
          }
        >
          {safeReason}
        </p>
      </OverlayScrollArea>

      <ApprovalHiddenCharsNotice visible={safe.hasHiddenChars} />

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <div
            role="group"
            aria-label={m.community_social_server_setup_invited_members_aria()}
            className="flex items-center -space-x-1.5"
          >
            {visibleMembers.map((member) => (
              <MemberAvatarChip key={member.userId} member={member} onOpenProfile={onOpenProfile} />
            ))}
            {overflowCount > 0 && (
              <span
                className={
                  "relative grid size-6 place-items-center rounded-full bg-secondary " +
                  "text-xs font-semibold tabular-nums text-secondary-foreground ring-2 ring-card"
                }
                title={m.community_social_invite_more_count({ count: overflowCount })}
              >
                +{overflowCount}
              </span>
            )}
          </div>
          <span className="text-xs tabular-nums text-muted-foreground">
            {request.members.length === 1
              ? m.community_social_invite_member_count_one()
              : m.community_social_invite_member_count_many({ count: request.members.length })}
          </span>
        </div>

        {request.status === "approved" && request.createdServer && (
          <Button
            size="sm"
            variant="outline"
            className="h-8 gap-1.5"
            data-testid={tid.serverSetupOpen}
            onClick={() =>
              uiHandlers.navigate?.(request.createdServer!.id, request.createdServer!.defaultChannelId)
            }
          >
            <span>{m.community_social_server_setup_open()}</span>
            <ArrowUpRight aria-hidden className="size-3.5" />
          </Button>
        )}
      </div>
    </OwnerApprovalCardShell>
  )
}
