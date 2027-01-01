"use client"

import * as m from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import { community_channels_add_members } from "#paraglide/messages/community_channels_add_members"
import { community_channels_dm_mention_creating } from "#paraglide/messages/community_channels_dm_mention_creating"
import {
  community_channels_group_dm_add_members_named,
} from "#paraglide/messages/community_channels_group_dm_add_members_named"
import {
  community_channels_group_dm_create_count,
} from "#paraglide/messages/community_channels_group_dm_create_count"
import { community_channels_group_dm_max_members } from "#paraglide/messages/community_channels_group_dm_max_members"
import { community_channels_group_dm_name_aria } from "#paraglide/messages/community_channels_group_dm_name_aria"
import {
  community_channels_group_dm_name_placeholder,
} from "#paraglide/messages/community_channels_group_dm_name_placeholder"
import { community_channels_group_dm_new_title } from "#paraglide/messages/community_channels_group_dm_new_title"
import { community_channels_group_dm_search_aria } from "#paraglide/messages/community_channels_group_dm_search_aria"
import {
  community_channels_group_dm_select_candidate_aria,
} from "#paraglide/messages/community_channels_group_dm_select_candidate_aria"
import { community_channels_group_dm_your_bot } from "#paraglide/messages/community_channels_group_dm_your_bot"
import {
  community_shell_err_group_dm_invitee_not_allowed,
} from "#paraglide/messages/community_shell_err_group_dm_invitee_not_allowed"
import {
  community_shell_err_group_dm_member_limit,
} from "#paraglide/messages/community_shell_err_group_dm_member_limit"
import {
  community_shell_err_group_dm_name_too_long,
} from "#paraglide/messages/community_shell_err_group_dm_name_too_long"
import { useMemo, useState } from "react"
import { Bot, Search, X } from "@/components/icons/lucide"
import { MAX_GROUP_DM_MEMBERS, MAX_GROUP_DM_NAME_LENGTH, isSelfBotFriendship, type CommunityGroupDmReadItem } from "@alook/shared"
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import { Avatar } from "../../community-avatar"
import { AddMembersDialog } from "../../members/add-members-dialog"
import {
  PeoplePickerBody,
  PeoplePickerHeader,
  PeoplePickerRowsSkeleton,
  resolvePeoplePickerViewState,
} from "../../people-picker"
import { useFriends } from "@/hooks/community/use-friends"
import { useBots } from "@/hooks/community/use-bots"
import { useCreateGroupDm, useInviteGroupDmMembers } from "@/hooks/community/use-group-dm-mutations"
import { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { toastApiError } from "@/lib/api/client"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { tid } from "@/lib/community/testids"
import type { Presence } from "@/lib/community/models/people"
import { toast } from "sonner"

type GroupDmInviteeCandidate = {
  userId: string
  name: string
  discriminator: string
  avatar: string
  status: Presence
  isBot: boolean
  isOwnBot: boolean
}

function useGroupDmInviteeCandidates(enabled: boolean, excludeUserIds?: ReadonlySet<string>) {
  const friendsQuery = useFriends({ enabled })
  const botsQuery = useBots()
  const allCandidateIds = useMemo(() => {
    const ids = new Set<string>()
    for (const friend of friendsQuery.friends ?? []) {
      const uid = friend.userId ?? friend.id
      if (uid) ids.add(uid)
    }
    for (const bot of botsQuery.bots ?? []) ids.add(bot.id)
    return [...ids]
  }, [botsQuery.bots, friendsQuery.friends])
  const profiles = useCanonicalProfilesByUserId(allCandidateIds)

  const candidates = useMemo<GroupDmInviteeCandidate[]>(() => {
    const byId = new Map<string, GroupDmInviteeCandidate>()
    for (const friend of friendsQuery.friends ?? []) {
      const userId = friend.userId ?? friend.id
      if (!userId || excludeUserIds?.has(userId)) continue
      const profile = profiles.get(userId)
      const isOwnBot = isSelfBotFriendship(friend.id) || profile?.ownedByViewer === true
      const isBot = isOwnBot || profile?.kind === "bot"
      byId.set(userId, {
        userId,
        name: friend.name,
        discriminator: friend.discriminator,
        avatar: friend.avatar,
        status: friend.status,
        isBot,
        isOwnBot,
      })
    }
    for (const bot of botsQuery.bots ?? []) {
      if (bot.isActive === false) {
        byId.delete(bot.id)
        continue
      }
      if (excludeUserIds?.has(bot.id)) continue
      const existing = byId.get(bot.id)
      if (existing) {
        byId.set(bot.id, { ...existing, isBot: true, isOwnBot: true })
        continue
      }
      const profile = profiles.get(bot.id)
      byId.set(bot.id, {
        userId: bot.id,
        name: bot.name,
        discriminator: profile?.discriminator ?? "",
        avatar: bot.image || bot.name.slice(0, 1).toUpperCase(),
        status: bot.presence ?? "offline",
        isBot: true,
        isOwnBot: true,
      })
    }
    return [...byId.values()].sort((left, right) => {
      if (left.status !== right.status) return left.status === "online" ? -1 : 1
      if (left.isBot !== right.isBot) return left.isBot ? 1 : -1
      return left.name.localeCompare(right.name)
    })
  }, [botsQuery.bots, excludeUserIds, friendsQuery.friends, profiles])

  return {
    candidates,
    resolved: (!friendsQuery.isLoading && !friendsQuery.isError) || candidates.length > 0,
    loading: friendsQuery.isLoading && candidates.length === 0,
    error: friendsQuery.isError && candidates.length === 0,
    retrying: friendsQuery.isFetching,
    retry: () => { void friendsQuery.refetch() },
  }
}

export function CreateGroupDmDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (conversation: CommunityGroupDmReadItem) => void
}) {
  const createGroupDm = useCreateGroupDm()
  const [name, setName] = useState("")
  const [query, setQuery] = useState("")
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const { candidates, resolved, error, retrying, retry } = useGroupDmInviteeCandidates(open)

  const remainingSlots = MAX_GROUP_DM_MEMBERS - 1
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const candidateById = useMemo(
    () => new Map(candidates.map((candidate) => [candidate.userId, candidate])),
    [candidates],
  )
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return candidates
    return candidates.filter((candidate) =>
      candidate.name.toLowerCase().includes(q)
      || candidate.discriminator.toLowerCase().includes(q),
    )
  }, [candidates, query])

  const resetAndClose = () => {
    setName("")
    setQuery("")
    setSelectedIds([])
    onOpenChange(false)
  }

  const toggleCandidate = (userId: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(userId)) return prev.filter((id) => id !== userId)
      if (prev.length >= remainingSlots) return prev
      return [...prev, userId]
    })
  }

  const handleConfirm = async () => {
    if (selectedIds.length === 0 || createGroupDm.isPending) return
    try {
      const conversation = await createGroupDm.mutateAsync({ memberIds: selectedIds, name: name.trim() || null })
      onCreated?.(conversation)
      resetAndClose()
    } catch (err) {
      toastApiError(err, m.community_channels_group_create_failed(), {
        map: {
          ...CHANNEL_ERROR_MAP,
          group_dm_invitee_not_allowed: () => community_shell_err_group_dm_invitee_not_allowed(),
          group_dm_member_limit_reached: (p) =>
            community_shell_err_group_dm_member_limit({
              max: typeof p?.max === "number" ? p.max : MAX_GROUP_DM_MEMBERS,
            }),
          group_dm_name_too_long: (p) =>
            community_shell_err_group_dm_name_too_long({
              max: typeof p?.max === "number" ? p.max : MAX_GROUP_DM_NAME_LENGTH,
            }),
        },
      })
    }
  }

  const projectedTotal = Math.min(MAX_GROUP_DM_MEMBERS, 1 + selectedIds.length)
  const atLimit = selectedIds.length >= remainingSlots
  const submitting = createGroupDm.isPending
  const pickerState = resolvePeoplePickerViewState({
    resolved,
    error,
    sourceCount: candidates.length,
    visibleCount: filtered.length,
    query,
  })

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          if (submitting) return
          resetAndClose()
          return
        }
        onOpenChange(true)
      }}
    >
      <DialogContent
        data-testid={tid.groupDmCreateDialog}
        data-own-padding=""
        className="flex h-[max(75%,min(34rem,calc(100%-2rem)))] max-h-[calc(100%-2rem)] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-120"
      >
        <PeoplePickerHeader
          title={community_channels_group_dm_new_title()}
          subtitle={m.community_channels_group_pick_subtitle()}
          trailing={(
            <Badge
              variant="secondary"
              data-testid={tid.groupDmCreateCounter}
              className="shrink-0 tabular-nums text-muted-foreground"
            >
              {projectedTotal} / {MAX_GROUP_DM_MEMBERS}
            </Badge>
          )}
        />

        <div className="flex shrink-0 flex-col gap-2.5 px-5 pt-3 pb-2">
          <Input
            data-testid={tid.groupDmCreateName}
            placeholder={community_channels_group_dm_name_placeholder()}
            value={name}
            maxLength={MAX_GROUP_DM_NAME_LENGTH}
            onChange={(event) => setName(event.target.value)}
            aria-label={community_channels_group_dm_name_aria()}
            className="h-10 rounded-xl text-sm"
          />
          <label className="relative block">
            <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              data-testid={tid.groupDmCreateSearch}
              className="h-10 rounded-xl pl-9.5 text-sm"
              placeholder={community_channels_group_dm_search_aria()}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label={community_channels_group_dm_search_aria()}
            />
          </label>
          {selectedIds.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {selectedIds.map((userId) => {
                const candidate = candidateById.get(userId)
                if (!candidate) return null
                return (
                  <Badge
                    key={userId}
                    variant="secondary"
                    render={<button type="button" onClick={() => toggleCandidate(userId)} />}
                    className="cursor-pointer gap-1 pr-1.5 text-foreground hover:bg-secondary/80"
                  >
                    <span className="max-w-32 truncate">{candidate.name}</span>
                    <X className="size-3 text-muted-foreground" aria-hidden />
                  </Badge>
                )
              })}
            </div>
          )}
          {atLimit && (
            <p className="text-xs text-muted-foreground">
              {community_channels_group_dm_max_members({ count: MAX_GROUP_DM_MEMBERS })}
            </p>
          )}
        </div>

        <ScrollArea
          className="min-h-0 flex-1"
          viewportClassName="overflow-x-hidden overflow-y-auto"
          contentClassName="flex min-h-full flex-col px-2 pt-1.5 pb-3"
        >
          <PeoplePickerBody
            state={pickerState}
            loading={<PeoplePickerRowsSkeleton secondaryLine actionClassName="size-4 rounded-xs" />}
            errorMessage={m.community_channels_group_load_friends_failed()}
            emptyMessage={m.community_channels_group_add_first()}
            retrying={retrying}
            refreshFailed={resolved && error}
            onRetry={retry}
          >
            <div className="flex flex-col gap-0.5">
              {filtered.map((candidate) => {
                const selected = selectedSet.has(candidate.userId)
                const disabled = !selected && atLimit
                return (
                  <FieldLabel
                    key={candidate.userId}
                    data-testid={tid.groupDmCreateCandidate(candidate.userId)}
                    data-selected={selected || undefined}
                    className={cn(
                      "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors sm:min-h-0",
                      "has-data-checked:border-transparent has-data-checked:bg-accent has-data-checked:text-foreground dark:has-data-checked:border-transparent dark:has-data-checked:bg-accent",
                      !selected && "hover:bg-accent/60",
                      disabled && "cursor-not-allowed opacity-45 hover:bg-transparent",
                    )}
                  >
                    <Avatar label={candidate.avatar} seed={candidate.userId} size={32} presence={candidate.status} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">{candidate.name}</span>
                        {candidate.isBot && (
                          <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-xs">
                            <Bot className="size-3" />
                            <span>
                              {candidate.isOwnBot
                                ? community_channels_group_dm_your_bot()
                                : community_bots_privacy_bot_label()}
                            </span>
                          </Badge>
                        )}
                      </div>
                      {candidate.discriminator && (
                        <div className="truncate text-xs font-normal text-muted-foreground">#{candidate.discriminator}</div>
                      )}
                    </div>
                    <Checkbox
                      checked={selected}
                      disabled={disabled}
                      onCheckedChange={() => toggleCandidate(candidate.userId)}
                      aria-label={community_channels_group_dm_select_candidate_aria({ name: candidate.name })}
                      className="shrink-0"
                    />
                  </FieldLabel>
                )
              })}
            </div>
          </PeoplePickerBody>
        </ScrollArea>

        <DialogFooter className="shrink-0 px-5 py-3">
          <Button variant="outline" onClick={resetAndClose} disabled={submitting}>
            {common_action_cancel()}
          </Button>
          <Button
            data-testid={tid.groupDmCreateSubmit}
            onClick={() => { void handleConfirm() }}
            disabled={selectedIds.length === 0 || submitting}
          >
            {submitting
              ? community_channels_dm_mention_creating()
              : community_channels_group_dm_create_count({ count: projectedTotal })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function GroupDmInviteDialog({
  channelId,
  groupName,
  open,
  onOpenChange,
  existingMemberIds,
  currentMemberCount,
}: {
  channelId: string
  groupName?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  existingMemberIds: ReadonlySet<string>
  currentMemberCount: number
}) {
  const inviteMembers = useInviteGroupDmMembers(channelId)
  const { candidates, resolved, loading, error, retrying, retry } = useGroupDmInviteeCandidates(open, existingMemberIds)
  if (!open) return null
  const remainingSlots = Math.max(0, MAX_GROUP_DM_MEMBERS - currentMemberCount)
  return (
    <AddMembersDialog
      scopeId={`group-dm:${channelId}`}
      title={groupName
        ? community_channels_group_dm_add_members_named({ name: groupName })
        : community_channels_add_members()}
      subtitle={m.community_channels_group_selected_count({
        selected: currentMemberCount,
        max: MAX_GROUP_DM_MEMBERS,
      })}
      candidates={candidates.map((candidate) => ({
        userId: candidate.userId,
        name: candidate.name,
        avatar: candidate.avatar,
      }))}
      queryState={{
        resolved,
        actionable: remainingSlots > 0,
        loading,
        error,
        retrying,
        retry,
      }}
      onAdd={async (userId) => {
        try {
          await inviteMembers.mutateAsync([userId])
        } catch (err) {
          const status = typeof err === "object" && err !== null && "status" in err ? (err as { status?: number }).status : undefined
          if (status === 409) {
            toast.error(m.community_channels_group_member_limit({ max: MAX_GROUP_DM_MEMBERS }))
            return
          }
          throw err
        }
      }}
      onClose={() => onOpenChange(false)}
    />
  )
}
