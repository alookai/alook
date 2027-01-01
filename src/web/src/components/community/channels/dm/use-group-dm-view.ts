"use client"

import { useCallback, useMemo, useState } from "react"
import * as m from "#paraglide/messages"
import { toast } from "sonner"
import { MAX_GROUP_DM_MEMBERS } from "@alook/shared"
import type { RightPanel } from "@/components/community/shell/panel-types"
import { useChannelMembers } from "@/hooks/community/use-channel-members"
import { useThreads } from "@/hooks/community/use-channel-panels"
import { useChannelPresence } from "@/hooks/community/use-server-panels"
import type { Thread } from "@/lib/community/models/message"
import {
  useDissolveGroupDm,
  useRemoveGroupDmMember,
  useRenameGroupDm,
} from "@/hooks/community/use-group-dm-mutations"
import { toastApiError } from "@/lib/api/client"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { ME_ROOT } from "@/lib/community/navigation/last-me-location"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { formatGroupDmDisplayName, type DM, type GroupDmMemberPreview, type Member } from "@/lib/community/models/people"

export interface GroupDmViewController {
  rightPanel: RightPanel
  setRightPanel: (panel: RightPanel) => void
  toggleRightPanel: (panel: Exclude<RightPanel, null>) => void
  inviteOpen: boolean
  setInviteOpen: (open: boolean) => void
  rawName: string | null
  displayName: string
  memberPreviews: GroupDmMemberPreview[]
  memberCount: number
  existingMemberIds: Set<string>
  composerMembers: Member[]
  panelMembers: Member[]
  hiddenBotIds?: ReadonlySet<string>
  setMemberSearchQuery: (query: string) => void
  membersLoading: boolean
  membersKnown: boolean
  membersFailed: boolean
  refetchMembers: () => void
  threads: Thread[]
  threadsLoading: boolean
  threadsKnown: boolean
  threadsError: boolean
  retryThreads: () => void
  isCreator: boolean
  isLastHumanCreator: boolean
  isFull: boolean
  resolveMemberName: (userId: string) => string | undefined
  onRename: ((nextName: string) => Promise<void>) | undefined
  onLeave: (() => Promise<void>) | undefined
  leaveGroup: () => Promise<void>
  onRemoveMember: (userId: string) => Promise<void>
  onDissolve: (() => Promise<void>) | undefined
}

export function useGroupDmView({
  dmId,
  isGroupDm,
  readDenied,
  currentUserId,
  routeChannelName,
  routeChannelCreatorId,
  routeChannelMemberCount,
  metadataName,
  metadataCreatorId,
  directoryDm,
  onExitGroupDm,
  navigatePath,
}: {
  dmId: string
  isGroupDm: boolean
  readDenied: boolean
  currentUserId: string
  routeChannelName?: string | null
  routeChannelCreatorId?: string | null
  routeChannelMemberCount?: number | null
  metadataName?: string | null
  metadataCreatorId?: string | null
  directoryDm?: DM
  onExitGroupDm?: () => void
  navigatePath?: (path: string) => void
}): GroupDmViewController {
  const [rightPanel, setRightPanel] = useState<RightPanel>(null)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [memberSearchQuery, setMemberSearchQuery] = useState("")
  const renameGroupDm = useRenameGroupDm(dmId)
  const removeGroupDmMember = useRemoveGroupDmMember(dmId)
  const dissolveGroupDm = useDissolveGroupDm(dmId)
  const membersQuery = useChannelMembers(dmId, isGroupDm && !readDenied, null)
  const threadsQuery = useThreads(dmId, isGroupDm && !readDenied && rightPanel === "threads")
  useChannelPresence(isGroupDm && !readDenied ? dmId : null, isGroupDm && !readDenied)
  const members = membersQuery.members

  const rawName = routeChannelName ?? metadataName ?? null
  const creatorId = routeChannelCreatorId ?? metadataCreatorId ?? directoryDm?.creatorId ?? null
  const isCreator = isGroupDm && creatorId === currentUserId

  const memberPreviews = useMemo<GroupDmMemberPreview[]>(() => {
    if (!isGroupDm) return []
    if (members.length > 0) {
      return members.slice(0, 4).map((member) => ({
        id: member.userId,
        name: member.name,
        avatar: member.avatar,
        avatarVersion: member.avatarVersion,
        ...(member.kind ? { kind: member.kind } : {}),
      }))
    }
    return directoryDm?.memberPreviews ?? []
  }, [directoryDm?.memberPreviews, isGroupDm, members])

  const memberCount = isGroupDm
    ? (members.length > 0 ? members.length : (directoryDm?.memberCount ?? routeChannelMemberCount ?? memberPreviews.length))
    : 0

  const existingMemberIds = useMemo(
    () => new Set(members.length > 0 ? members.map((member) => member.userId) : memberPreviews.map((member) => member.id)),
    [memberPreviews, members],
  )

  const allMembers = useMemo<Member[]>(() => {
    if (!isGroupDm) return []
    const nameById = new Map(members.map((member) => [member.userId, member.name]))
    return members.map((member) => {
      const inviterName = member.addedBy && member.addedBy !== member.userId ? nameById.get(member.addedBy) : undefined
      return {
        id: member.id,
        userId: member.userId,
        name: member.name,
        discriminator: member.discriminator,
        avatar: member.avatar,
        avatarVersion: member.avatarVersion,
        status: member.status,
        statusEmoji: member.statusEmoji ?? null,
        statusText: member.statusText ?? "",
        sub: inviterName ? m.community_channels_group_invited_by({ name: inviterName }) : "",
        role: "member",
        source: member.source,
        isCreator: member.isCreator,
        ...(member.kind ? { kind: member.kind } : {}),
      }
    })
  }, [isGroupDm, members])

  const composerMembers = useMemo<Member[]>(
    () => allMembers.filter((member) => member.userId !== currentUserId),
    [allMembers, currentUserId],
  )

  const panelMembers = useMemo<Member[]>(() => {
    const q = memberSearchQuery.trim().toLowerCase()
    if (!q) return allMembers
    return allMembers.filter((member) =>
      member.name.toLowerCase().includes(q)
      || (member.discriminator ?? "").toLowerCase().includes(q),
    )
  }, [allMembers, memberSearchQuery])

  const hiddenBotIds = useMemo<ReadonlySet<string> | undefined>(() => {
    if (!isGroupDm) return undefined
    const ids = new Set<string>()
    for (const member of members) {
      if (isViewerOwnedBotProfile(membersQuery.profiles.get(member.userId), currentUserId)) {
        ids.add(member.userId)
      }
    }
    return ids.size > 0 ? ids : undefined
  }, [currentUserId, isGroupDm, members, membersQuery.profiles])

  const isLastHumanCreator = isCreator
    && !membersQuery.loading
    && members.length > 0
    && members.filter((member) => member.userId !== currentUserId && member.kind !== "bot").length === 0

  const isFull = memberCount >= MAX_GROUP_DM_MEMBERS
  const displayName = formatGroupDmDisplayName(rawName, memberPreviews)

  const resolveMemberName = useMemo(() => {
    const names = new Map<string, string>()
    for (const member of members) names.set(member.userId, member.name)
    for (const preview of memberPreviews) {
      if (!names.has(preview.id)) names.set(preview.id, preview.name)
    }
    return (userId: string) => names.get(userId)
  }, [memberPreviews, members])

  const toggleRightPanel = useCallback((panel: Exclude<RightPanel, null>) => {
    setRightPanel((prev) => (prev === panel ? null : panel))
  }, [])

  const refetchMembers = useCallback(() => {
    void membersQuery.refetch({ cancelRefetch: false })
  }, [membersQuery])

  const retryThreads = useCallback(() => {
    void threadsQuery.refetch({ cancelRefetch: false })
  }, [threadsQuery])

  const exitGroup = useCallback(() => {
    if (onExitGroupDm) onExitGroupDm()
    else navigatePath?.(ME_ROOT)
  }, [navigatePath, onExitGroupDm])

  const handleRename = useCallback(async (nextName: string) => {
    try {
      await renameGroupDm.mutateAsync(nextName || null)
    } catch (error) {
      toastApiError(error, m.community_channels_group_rename_failed(), { map: CHANNEL_ERROR_MAP })
      throw error
    }
  }, [renameGroupDm])

  const handleLeave = useCallback(async () => {
    try {
      await removeGroupDmMember.mutateAsync({ userId: currentUserId, isSelf: true })
      toast(m.community_channels_group_left())
      exitGroup()
    } catch (error) {
      toastApiError(error, m.community_channels_group_leave_failed(), { map: CHANNEL_ERROR_MAP })
      throw error
    }
  }, [currentUserId, exitGroup, removeGroupDmMember])

  const handleRemoveMember = useCallback(async (userId: string) => {
    await removeGroupDmMember.mutateAsync({ userId, isSelf: false })
  }, [removeGroupDmMember])

  const handleDissolve = useCallback(async () => {
    try {
      await dissolveGroupDm.mutateAsync()
      toast(m.community_channels_group_deleted())
      exitGroup()
    } catch (error) {
      toastApiError(error, m.community_channels_group_delete_failed(), { map: CHANNEL_ERROR_MAP })
      throw error
    }
  }, [dissolveGroupDm, exitGroup])

  return {
    rightPanel,
    setRightPanel,
    toggleRightPanel,
    inviteOpen,
    setInviteOpen,
    rawName,
    displayName,
    memberPreviews,
    memberCount,
    existingMemberIds,
    composerMembers,
    panelMembers,
    ...(hiddenBotIds ? { hiddenBotIds } : {}),
    setMemberSearchQuery,
    membersLoading: membersQuery.loading,
    membersKnown: members.length > 0,
    membersFailed: membersQuery.failed,
    refetchMembers,
    threads: threadsQuery.threads,
    threadsLoading: (threadsQuery.data === undefined && !threadsQuery.isError) || threadsQuery.canonicalPending,
    threadsKnown: threadsQuery.data !== undefined,
    threadsError: threadsQuery.isError,
    retryThreads,
    isCreator,
    isLastHumanCreator,
    isFull,
    resolveMemberName,
    onRename: isCreator ? handleRename : undefined,
    onLeave: !isLastHumanCreator ? handleLeave : undefined,
    leaveGroup: handleLeave,
    onRemoveMember: handleRemoveMember,
    onDissolve: isCreator ? handleDissolve : undefined,
  }
}
