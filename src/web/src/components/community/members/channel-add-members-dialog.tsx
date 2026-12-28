"use client"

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

  const candidates = addable.map((m) => ({
    userId: m.userId,
    name: m.name ?? null,
    avatar: m.avatar,
    disabledReason:
      m.addRestrictedReason === "owner_not_in_channel"
        ? "Add this bot's owner first"
        : undefined,
  }))

  return (
    <AddMembersDialog
      title={`Add members to /${channelName}`}
      subtitle="Added members can see and post in this channel."
      candidates={candidates}
      hiddenBotIds={hiddenBotIds.size > 0 ? hiddenBotIds : undefined}
      emptyDescription={
        onInviteToServer
          ? "Invite teammates or add a bot to this server first, then bring them into this channel."
          : "All members of this server are already in this channel."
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
            Invite to server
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
