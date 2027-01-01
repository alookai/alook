"use client"

import * as m from "#paraglide/messages"
import { community_channels_dm_mention_creating } from "#paraglide/messages/community_channels_dm_mention_creating"
import { community_settings_create_server_submit } from "#paraglide/messages/community_settings_create_server_submit"
import { community_social_email_status_declined } from "#paraglide/messages/community_social_email_status_declined"
import { community_social_request_approved } from "#paraglide/messages/community_social_request_approved"
import { community_social_request_decline } from "#paraglide/messages/community_social_request_decline"
import { community_social_request_declining } from "#paraglide/messages/community_social_request_declining"
import { community_social_server_setup_proposal } from "#paraglide/messages/community_social_server_setup_proposal"
import { tools_mcp_server_trigger } from "#paraglide/messages/tools_mcp_server_trigger"
import {
  community_social_server_setup_invited_members_aria,
} from "#paraglide/messages/community_social_server_setup_invited_members_aria"
import { community_social_server_setup_open } from "#paraglide/messages/community_social_server_setup_open"
import { community_social_server_setup_request_aria } from "#paraglide/messages/community_social_server_setup_request_aria"
import { community_social_waiting_bot_owner_approval } from "#paraglide/messages/community_social_waiting_bot_owner_approval"
import { formatApprovalSafeText } from "@alook/shared/approval-safe-text"
import { ArrowUpRight, Check, X } from "@/components/icons/lucide"
import type { ServerSetupMemberPreview, ServerSetupPayload } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { ScrollArea as OverlayScrollArea } from "@/components/ui/scroll-area"
import { ProfileAvatar } from "@/components/avatar"
import { ServerIcon } from "@/components/community/server-icon"
import { useServerSetupDecision } from "@/hooks/community/mutations/server-setup"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { avatarInitial } from "@/lib/community/media/avatar"
import { isAbortError } from "@/lib/errors"
import { tid } from "@/lib/community/testids"
import { useUiHandlers } from "@/stores/community"
import {
  ApprovalHiddenCharsNotice,
  createApprovalTextFormatter,
} from "./approval-hidden-chars-notice"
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

  const avatarEl = (
    <ProfileAvatar label={safeName} seed={member.userId} src={avatar} size={24} />
  )

  if (onOpenProfile) {
    return (
      <button
        type="button"
        title={handle}
        aria-label={handle}
        onClick={(event) => onOpenProfile(name, event, discriminator, member.userId)}
        className="relative rounded-full ring-2 ring-card transition-transform hover:z-10 hover:scale-105 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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
  const safeHandle = request.createdServer
    ? safe.format(request.createdServer.handle)
    : safeName
  const safeDescription = request.description ? safe.format(request.description) : ""
  const safeReason = safe.format(request.reason)
  for (const member of request.members) {
    safe.inspect(member.name)
  }

  const submit = (decision: "approve" | "decline") => {
    if (decide.isPending) return
    decide.mutate({ requestId: request.requestId, messageId, decision })
  }

  return (
    <section
      className="flex w-full max-w-100 min-w-0 flex-col gap-2"
      aria-label={community_social_server_setup_request_aria()}
      data-testid={tid.serverSetupRequestCard}
      data-request-status={request.status}
      data-message-interactive-surface=""
    >
      <article
        className="relative flex w-full min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-3"
        aria-label={safeName}
      >
        <div className="flex items-start gap-2.5">
          <ServerIcon
            id={seed}
            name={safeName}
            initial={avatarInitial(safeName)}
            icon={null}
            size={36}
            className="shrink-0 rounded-lg"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {pending
                  ? community_social_server_setup_proposal()
                  : tools_mcp_server_trigger()}
              </span>
              {!pending && (
                <Badge
                  variant="secondary"
                  className={request.status === "approved" ? "gap-1 text-approval-pass" : "gap-1 text-destructive"}
                >
                  {request.status === "approved"
                    ? <Check aria-hidden className="size-3" />
                    : <X aria-hidden className="size-3" />}
                  <span>
                    {request.status === "approved"
                      ? community_social_request_approved()
                      : community_social_email_status_declined()}
                  </span>
                </Badge>
              )}
            </div>
            <p
              title={safeHandle}
              className="flex min-w-0 items-baseline text-sm font-semibold leading-snug tracking-tight text-foreground"
            >
              <span className="min-w-0 truncate">{safeName}</span>
              {request.createdServer && (
                <span className="ml-1.5 shrink-0 text-xs font-normal tracking-wide text-muted-foreground">
                  #{request.createdServer.discriminator}
                </span>
              )}
            </p>
            {safeDescription && (
              <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">
                {safeDescription}
              </p>
            )}
          </div>
        </div>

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
              aria-label={community_social_server_setup_invited_members_aria()}
              className="flex items-center -space-x-1.5"
            >
              {visibleMembers.map((member) => (
                <MemberAvatarChip key={member.userId} member={member} onOpenProfile={onOpenProfile} />
              ))}
              {overflowCount > 0 && (
                <span
                  className="relative grid size-6 place-items-center rounded-full bg-secondary text-xs font-semibold tabular-nums text-secondary-foreground ring-2 ring-card"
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
              onClick={() => uiHandlers.navigate?.(request.createdServer!.id, request.createdServer!.defaultChannelId)}
            >
              <span>{community_social_server_setup_open()}</span>
              <ArrowUpRight aria-hidden className="size-3.5" />
            </Button>
          )}
        </div>
      </article>

      {actionable ? (
        <div className="flex flex-col gap-2">
          {error && (
            <p role="alert" className="wrap-anywhere text-sm text-destructive">
              {error.message}
            </p>
          )}
          <div className="flex justify-start gap-2" aria-busy={decide.isPending}>
            <Button
              size="default"
              disabled={decide.isPending}
              data-testid={tid.serverSetupApprove}
              onClick={() => submit("approve")}
            >
              {decide.isPending && decide.variables?.decision === "approve"
                ? community_channels_dm_mention_creating()
                : community_settings_create_server_submit()}
            </Button>
            <Button
              size="default"
              variant="ghost"
              disabled={decide.isPending}
              data-testid={tid.serverSetupDecline}
              onClick={() => submit("decline")}
            >
              {decide.isPending && decide.variables?.decision === "decline"
                ? community_social_request_declining()
                : community_social_request_decline()}
            </Button>
          </div>
        </div>
      ) : !pending ? null : (
        <p role="status" className="text-xs font-medium text-muted-foreground">
          {community_social_waiting_bot_owner_approval()}
        </p>
      )}
    </section>
  )
}
