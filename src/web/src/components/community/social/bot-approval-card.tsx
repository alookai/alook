"use client"

import * as m from "#paraglide/messages"
import { auth_mobile_action_approve } from "#paraglide/messages/auth_mobile_action_approve"
import { community_social_bot_approval_denied } from "#paraglide/messages/community_social_bot_approval_denied"
import { community_social_bot_approval_deny } from "#paraglide/messages/community_social_bot_approval_deny"
import { community_social_bot_approval_prompt } from "#paraglide/messages/community_social_bot_approval_prompt"
import { community_social_request_approved } from "#paraglide/messages/community_social_request_approved"
import { toast } from "sonner"
import type { FriendApprovalPayload } from "@alook/shared"
import { Check, X } from "@/components/icons/lucide"
import { useOwnerDecision } from "@/hooks/community/mutations/friends"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ProfileAvatar } from "@/components/avatar"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { FRIENDS_ERROR_MAP } from "@/lib/community/social/social-error-map"
import { getErrorMessage } from "@/lib/errors"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import {
  ApprovalHiddenCharsNotice,
  createApprovalTextFormatter,
} from "./approval-hidden-chars-notice"

/**
 * Inline friend-approval card, rendered in a bot owner's DM with their bot when
 * a message carries an `approval` payload. States are driven by the per-viewer
 * projection (`status` × `waitingOn`). Only the actionable state
 * (`pending, waitingOn='you'`) shows Approve/Deny; everything else is a chip.
 */
export function BotApprovalCard({ approval, readOnly }: { approval: FriendApprovalPayload; readOnly?: boolean }) {
  const decide = useOwnerDecision()
  const { status, waitingOn, otherProfile, botProfile, waitingOnProfile } = approval
  const other = readCommunityProfile(
    useCanonicalCommunityProfile(otherProfile.id),
    otherProfile.id,
  )
  const bot = readCommunityProfile(
    useCanonicalCommunityProfile(botProfile.id),
    botProfile.id,
  )
  const waiting = readCommunityProfile(
    useCanonicalCommunityProfile(waitingOnProfile?.id),
    waitingOnProfile?.id ?? "",
  )
  const safe = createApprovalTextFormatter()
  safe.inspect(otherProfile.name)
  safe.inspect(botProfile.name)
  safe.inspect(waitingOnProfile?.name)
  const safeOtherName = safe.format(other.name)
  const safeBotName = safe.format(bot.name)
  const safeWaitingName = waitingOnProfile ? safe.format(waiting.name) : ""
  const otherHandle = `${safeOtherName}#${other.discriminator}`

  const onDecide = async (decision: "approve" | "deny") => {
    try {
      await decide.mutateAsync({ friendshipId: approval.friendshipId, decision })
      triggerMobileHaptic(decision === "approve" ? "success" : "warning")
    } catch (err) {
      toast(getErrorMessage(err, m.community_social_bot_approval_error(), FRIENDS_ERROR_MAP))
    }
  }

  const cardBase =
    "flex w-full max-w-100 min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-3"

  const resolvedBadge =
    status === "approved" ? (
      <Badge variant="secondary" className="shrink-0 gap-1 text-approval-pass">
        <Check aria-hidden className="size-3" />
        <span>{community_social_request_approved()}</span>
      </Badge>
    ) : status === "denied" ? (
      <Badge variant="secondary" className="shrink-0 gap-1 text-destructive">
        <X aria-hidden className="size-3" />
        <span>{community_social_bot_approval_denied()}</span>
      </Badge>
    ) : null

  // Header — who wants to friend whom. Symmetric wording; no isBot leak.
  const header = (
    <div className="flex items-start gap-2.5">
      <ProfileAvatar
        label={safeOtherName}
        seed={other.id}
        src={other.avatar}
        size={36}
        data-testid="bot-approval-avatar"
      />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center justify-between gap-2">
          <div className="truncate text-sm font-semibold leading-snug tracking-tight text-foreground">
            {otherHandle}
          </div>
          {resolvedBadge}
        </div>
        <div className="text-xs leading-5 text-muted-foreground">
          {community_social_bot_approval_prompt({
            otherName: safeOtherName,
            botName: safeBotName,
          })}
        </div>
      </div>
    </div>
  )

  const notice = <ApprovalHiddenCharsNotice visible={safe.hasHiddenChars} />

  const chip = (label: string, dim = false) => (
    <div
      className={cardBase}
      data-testid="bot-approval-card"
      data-approval-status={status}
      data-message-interactive-surface=""
    >
      {header}
      {notice}
      <div className={`text-xs font-medium ${dim ? "text-muted-foreground italic" : "text-muted-foreground"}`}>
        {label}
      </div>
    </div>
  )

  if (status === "approved" || status === "denied") {
    return (
      <div
        className={cardBase}
        data-testid="bot-approval-card"
        data-approval-status={status}
        data-message-interactive-surface=""
      >
        {header}
        {notice}
      </div>
    )
  }
  if (status === "superseded") return chip(m.community_social_bot_approval_superseded(), true)
  if (status === "cancelled") {
    return chip(m.community_social_bot_approval_cancelled({ name: safeOtherName }), true)
  }

  if (waitingOn === "addressee" || waitingOn === "other-owner") {
    return chip(
      waitingOnProfile
        ? m.community_social_bot_approval_waiting_named({ name: safeWaitingName })
        : m.community_social_bot_approval_waiting_other(),
    )
  }

  if (readOnly) return chip(m.community_social_bot_approval_awaiting())

  return (
    <div
      className={cardBase}
      data-testid="bot-approval-card"
      data-approval-status={status}
      data-message-interactive-surface=""
    >
      {header}
      {notice}
      <div className="flex gap-2">
        <Button
          size="default"
          className="flex-1"
          onClick={() => onDecide("approve")}
          disabled={decide.isPending}
        >
          {auth_mobile_action_approve()}
        </Button>
        <Button
          size="default"
          variant="destructive"
          className="flex-1"
          onClick={() => onDecide("deny")}
          disabled={decide.isPending}
        >
          {community_social_bot_approval_deny()}
        </Button>
      </div>
    </div>
  )
}
