"use client"

import { auth_mobile_action_approve } from "#paraglide/messages/auth_mobile_action_approve"
import { community_social_bot_approval_deny } from "#paraglide/messages/community_social_bot_approval_deny"
import { community_social_bot_approval_prompt } from "#paraglide/messages/community_social_bot_approval_prompt"
import { toast } from "sonner"
import type { FriendApprovalPayload } from "@alook/shared"
import { useOwnerDecision } from "@/hooks/community/mutations/friends"
import { Button } from "@/components/ui/button"
import { ProfileAvatar } from "@/components/avatar"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"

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
  const otherHandle = `${other.name}#${other.discriminator}`

  const onDecide = async (decision: "approve" | "deny") => {
    try {
      await decide.mutateAsync({ friendshipId: approval.friendshipId, decision })
      triggerMobileHaptic(decision === "approve" ? "success" : "warning")
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Couldn't record your decision — try again"
      toast(msg)
    }
  }

  const cardBase =
    "flex max-w-100 flex-col gap-3 rounded-md border border-border bg-card p-3"

  // Header — who wants to friend whom. Symmetric wording; no isBot leak.
  const header = (
    <div className="flex items-center gap-3">
      <ProfileAvatar
        label={other.name}
        seed={other.id}
        src={other.avatar}
        size={40}
        data-testid="bot-approval-avatar"
      />
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{otherHandle}</div>
        <div className="text-xs text-muted-foreground">
          {community_social_bot_approval_prompt({ otherName: other.name, botName: bot.name })}
        </div>
      </div>
    </div>
  )

  const chip = (label: string, dim = false) => (
    <div className={cardBase} data-testid="bot-approval-card" data-approval-status={status} data-message-interactive-surface="">
      {header}
      <div className={`text-xs font-medium ${dim ? "text-muted-foreground italic" : "text-muted-foreground"}`}>
        {label}
      </div>
    </div>
  )

  if (status === "approved") return chip("Approved")
  if (status === "denied") return chip("Denied")
  if (status === "superseded") return chip("Replaced by a newer request", true)
  if (status === "cancelled") return chip(`${other.name} withdrew the request`, true)

  if (waitingOn === "addressee" || waitingOn === "other-owner") {
    const name = waitingOnProfile ? waiting.name : "them"
    return chip(`You approved — waiting for ${name} to accept`)
  }

  if (readOnly) return chip("Awaiting your decision")

  return (
    <div className={cardBase} data-testid="bot-approval-card" data-approval-status={status} data-message-interactive-surface="">
      {header}
      <div className="flex gap-2">
        <Button
          size="lg"
          className="flex-1"
          onClick={() => onDecide("approve")}
          disabled={decide.isPending}
        >
          {auth_mobile_action_approve()}
        </Button>
        <Button
          size="lg"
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
