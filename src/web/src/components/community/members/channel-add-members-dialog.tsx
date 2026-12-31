"use client"

import * as m from "#paraglide/messages"
import {
  community_members_add_empty_all_in_desc,
} from "#paraglide/messages/community_members_add_empty_all_in_desc"
import {
  community_members_add_empty_invite_desc,
} from "#paraglide/messages/community_members_add_empty_invite_desc"
import {
  community_members_add_to_channel_title,
} from "#paraglide/messages/community_members_add_to_channel_title"
import { home_demo_invite_server_aria } from "#paraglide/messages/home_demo_invite_server_aria"
import { UserPlus } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { AddMembersDialog } from "./add-members-dialog"
import {
  useAddableMembers,
  useAddChannelMember,
} from "@/hooks/community/use-channel-members"
import { useHiddenOwnBotIds } from "@/hooks/community/use-hidden-own-bot-ids"

export function ChannelAddMembersDialog({
  serverId,
  channelId,
  channelName,
  onInviteToServer,
  onClose,
}: {
  serverId: string
  channelId: string
  channelName: string
  onInviteToServer?: () => void
  onClose: () => void
}) {
  const addableQuery = useAddableMembers(serverId, channelId)
  const hiddenBotIds = useHiddenOwnBotIds(serverId)
  const { members: addable } = addableQuery
  const addMember = useAddChannelMember(channelId)

  const candidates = addable.map((member) => ({
    userId: member.userId,
    name: member.name ?? null,
    avatar: member.avatar,
    disabledReason:
      member.addRestrictedReason === "owner_not_in_channel"
        ? m.community_members_dialog_add_bot_owner_first()
        : undefined,
  }))

  return (
    <AddMembersDialog
      title={community_members_add_to_channel_title({ channelName })}
      subtitle={m.community_members_dialog_access_subtitle()}
      candidates={candidates}
      hiddenBotIds={hiddenBotIds.size > 0 ? hiddenBotIds : undefined}
      emptyDescription={
        onInviteToServer
          ? community_members_add_empty_invite_desc()
          : community_members_add_empty_all_in_desc()
      }
      emptyAction={
        onInviteToServer ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 gap-1.5 sm:min-h-9"
            onClick={onInviteToServer}
          >
            <UserPlus aria-hidden="true" className="size-4" />
            {home_demo_invite_server_aria()}
          </Button>
        ) : undefined
      }
      queryState={{
        resolved: addableQuery.data !== undefined,
        actionable: addableQuery.observed,
        loading: addableQuery.isLoading,
        error: addableQuery.isError,
        errorCause: addableQuery.error,
        retrying: addableQuery.isFetching,
        retry: () => { void addableQuery.refetch() },
      }}
      onAdd={(userId) => {
        if (!addableQuery.isCurrentRead()) throw new DOMException("Member candidates changed", "AbortError")
        return addMember.mutateAsync(userId)
      }}
      onClose={onClose}
    />
  )
}
