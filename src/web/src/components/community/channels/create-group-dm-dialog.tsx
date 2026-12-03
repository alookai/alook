"use client"

import { useMemo, useState } from "react"
import { Bot, Check, Search, Users, X } from "@/components/icons/lucide"
import { MAX_GROUP_DM_MEMBERS, MAX_GROUP_DM_NAME_LENGTH, isSelfBotFriendship, type CommunityGroupDmReadItem } from "@alook/shared"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Avatar } from "../avatar"
import { EmptyState } from "../empty-state"
import { AddMembersDialog } from "../members/add-members-dialog"
import { PeoplePickerRowsSkeleton } from "../people-picker"
import { useFriends } from "@/hooks/community/use-friends"
import { useBots } from "@/hooks/community/use-bots"
import { useCreateGroupDm, useInviteGroupDmMembers } from "@/hooks/community/use-group-dm-mutations"
import { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { toastApiError } from "@/lib/api/client"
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
      if (bot.isActive === false || excludeUserIds?.has(bot.id)) continue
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
    resolved: !friendsQuery.isLoading || candidates.length > 0,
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
  const { candidates, loading } = useGroupDmInviteeCandidates(open)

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
      toastApiError(err, "Failed to create group chat")
    }
  }

  const projectedTotal = Math.min(MAX_GROUP_DM_MEMBERS, 1 + selectedIds.length)
  const atLimit = selectedIds.length >= remainingSlots
  const submitting = createGroupDm.isPending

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
        className="flex max-h-dvh w-110 max-w-full flex-col overflow-hidden p-0"
      >
        <DialogHeader className="shrink-0 border-b border-border px-5 pt-5 pb-3.5">
          <div className="flex items-center justify-between gap-3 pr-6">
            <DialogTitle className="flex items-center gap-2 font-heading text-base font-medium">
              <Users className="size-4 text-muted-foreground" />
              New Group Chat
            </DialogTitle>
            <span
              data-testid={tid.groupDmCreateCounter}
              className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground"
            >
              {projectedTotal} / {MAX_GROUP_DM_MEMBERS}
            </span>
          </div>
          <DialogDescription className="text-xs text-muted-foreground">
            Pick friends or your bots to start a temporary group chat. Members can also invite their own friends.
          </DialogDescription>
        </DialogHeader>

        <div className="flex shrink-0 flex-col gap-2.5 border-b border-border/70 px-5 py-3">
          <Input
            data-testid={tid.groupDmCreateName}
            placeholder="Group name (optional)"
            value={name}
            maxLength={MAX_GROUP_DM_NAME_LENGTH}
            onChange={(event) => setName(event.target.value)}
            aria-label="Group name"
          />
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              data-testid={tid.groupDmCreateSearch}
              className="pl-8"
              placeholder="Search friends or your bots"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Search friends or bots"
            />
          </div>
          {selectedIds.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {selectedIds.map((userId) => {
                const candidate = candidateById.get(userId)
                if (!candidate) return null
                return (
                  <button
                    key={userId}
                    type="button"
                    onClick={() => toggleCandidate(userId)}
                    className="inline-flex items-center gap-1 rounded-full bg-accent px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent/80"
                  >
                    <span className="max-w-32 truncate">{candidate.name}</span>
                    <X className="size-3 text-muted-foreground" />
                  </button>
                )
              })}
            </div>
          )}
          {atLimit && (
            <p className="text-xs text-muted-foreground">
              Maximum of {MAX_GROUP_DM_MEMBERS} members reached.
            </p>
          )}
        </div>

        <ScrollArea className="min-h-48 flex-1" viewportClassName="max-h-72 px-3 py-2">
          {loading ? (
            <PeoplePickerRowsSkeleton actionClassName="size-5 rounded-md" />
          ) : filtered.length === 0 ? (
            <EmptyState
              icon={Users}
              label={
                candidates.length === 0
                  ? "Add friends or bots first to create a group."
                  : "No matching friends or bots."
              }
            />
          ) : (
            <div className="flex flex-col gap-0.5">
              {filtered.map((candidate) => {
                const selected = selectedSet.has(candidate.userId)
                const disabled = !selected && atLimit
                return (
                  <button
                    key={candidate.userId}
                    type="button"
                    data-testid={tid.groupDmCreateCandidate(candidate.userId)}
                    aria-pressed={selected}
                    disabled={disabled}
                    onClick={() => toggleCandidate(candidate.userId)}
                    className={[
                      "flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                      selected ? "bg-accent text-foreground" : "hover:bg-accent/60",
                      disabled ? "cursor-not-allowed opacity-45" : "",
                    ].join(" ")}
                  >
                    <Avatar label={candidate.avatar} seed={candidate.userId} size={32} presence={candidate.status} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">{candidate.name}</span>
                        {candidate.isBot && (
                          <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-xs">
                            <Bot className="size-3" />
                            {candidate.isOwnBot ? "Your Bot" : "Bot"}
                          </Badge>
                        )}
                      </div>
                      {candidate.discriminator && (
                        <div className="truncate text-xs text-muted-foreground">#{candidate.discriminator}</div>
                      )}
                    </div>
                    <span
                      aria-hidden
                      className={[
                        "grid size-5 shrink-0 place-items-center rounded-md border transition-colors",
                        selected ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background",
                      ].join(" ")}
                    >
                      {selected && <Check className="size-3.5" />}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </ScrollArea>

        <DialogFooter className="shrink-0 border-t border-border px-5 py-3">
          <Button variant="outline" onClick={resetAndClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            data-testid={tid.groupDmCreateSubmit}
            onClick={() => { void handleConfirm() }}
            disabled={selectedIds.length === 0 || submitting}
          >
            {submitting ? "Creating…" : `Create Group (${projectedTotal})`}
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
      title={groupName ? `Add members to ${groupName}` : "Add members"}
      subtitle={`Friends and your bots (${currentMemberCount} / ${MAX_GROUP_DM_MEMBERS}).`}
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
            toast.error(`Group reached the ${MAX_GROUP_DM_MEMBERS}-member limit.`)
            return
          }
          throw err
        }
      }}
      onClose={() => onOpenChange(false)}
    />
  )
}
