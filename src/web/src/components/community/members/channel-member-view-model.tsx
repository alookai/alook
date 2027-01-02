"use client"

import {
  community_members_add_empty_all_in_desc,
} from "#paraglide/messages/community_members_add_empty_all_in_desc"
import {
  community_members_add_empty_invite_desc,
} from "#paraglide/messages/community_members_add_empty_invite_desc"
import { community_members_add_people_title } from "#paraglide/messages/community_members_add_people_title"
import {
  community_members_add_to_channel_title,
} from "#paraglide/messages/community_members_add_to_channel_title"
import {
  community_members_dialog_access_subtitle,
} from "#paraglide/messages/community_members_dialog_access_subtitle"
import {
  community_members_dialog_add_bot_owner_first,
} from "#paraglide/messages/community_members_dialog_add_bot_owner_first"
import {
  community_members_dialog_notify_subtitle,
} from "#paraglide/messages/community_members_dialog_notify_subtitle"
import {
  community_members_list_leave_failed,
} from "#paraglide/messages/community_members_list_leave_failed"
import {
  community_shell_sidebar_member_removed,
} from "#paraglide/messages/community_shell_sidebar_member_removed"
import {
  community_shell_sidebar_role_update_failed,
} from "#paraglide/messages/community_shell_sidebar_role_update_failed"
import {
  community_shell_sidebar_role_updated,
} from "#paraglide/messages/community_shell_sidebar_role_updated"
import { home_demo_invite_server_aria } from "#paraglide/messages/home_demo_invite_server_aria"
import { overlayLoad } from "@/lib/overlay-load"
import { useAtom, useCreateAtom } from "@tanstack/react-store"

import { createElement, useCallback, useContext, useEffect, useMemo, useState, type ComponentProps, type ReactNode } from "react"
import { toast } from "sonner"
import { UserPlus } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { supportsSidebarThreads } from "@/lib/community/channels/forum-sidebar"
import {
  evaluateServerCapability,
  type CommunityRole as Role,
  type CommunityChannelIdentity,
  type ServerPolicyScope,
} from "@alook/shared"
import type { Category, NavigationChannel } from "@/lib/community/models/navigation"
import type { HiddenBotScope } from "@/components/community/members/hidden-bot-badge"
import type { CommunityPanel } from "@/components/community/shell/community-panel"
import type { Member } from "@/lib/community/models/people"
import type { ComposerProps } from "@/components/community/messages/composer/composer"
import { toChannelMentionCandidateSource } from "@/components/community/messages/composer/composer-types"
import { toastApiError } from "@/lib/api/client"
import { isAbortError } from "@/lib/errors"
import { ServerMemberContext, useMemoizedMemberNameResolver } from "@/hooks/community/server-member-context"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import {
  useAddableMembers,
  useAddChannelMember,
  useChannelMembers,
  useRemoveChannelMember,
} from "@/hooks/community/use-channel-members"
import { useServerMemberBase, useServerMemberSearch } from "@/hooks/community/use-server-members"
import { useHiddenOwnBotIds } from "@/hooks/community/use-hidden-own-bot-ids"
import { useViewerServerRole } from "@/hooks/community/use-servers"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import {
  useAddThreadParticipant,
  useRemoveThreadParticipant,
} from "@/hooks/community/use-thread-participants"
import { useKickMember, useSetMemberRole } from "@/hooks/community/mutations"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { useCanonicalProfilesByUserId, useChannelRosterRows } from "@/lib/community-db/projections"

type ChannelMentionCandidates = NonNullable<ComposerProps["mentionCandidates"]>

type PanelProps = ComponentProps<typeof CommunityPanel>

export type ChannelMemberPanelProps = Pick<
  PanelProps,
  | "members"
  | "memberScopeId"
  | "membersLoading"
  | "membersKnown"
  | "memberActionsEnabled"
  | "membersFailed"
  | "membersError"
  | "membersRefreshing"
  | "onRetryMembers"
  | "membersLoadingMore"
  | "membersHasMore"
  | "onLoadMoreMembers"
  | "onSearchMembers"
  | "onAddMember"
  | "manageContext"
  | "readOnlyPosters"
  | "onSetRole"
  | "onKickMember"
  | "myRole"
  | "currentUserId"
  | "hiddenBotIds"
  | "hiddenBotScope"
>

const inviteDialogLazy = createPreloadableLazy(
  () => import("@/components/community/shell/shell-overlays-bundle").then((module) => module.InviteDialog),
)
const addMembersDialogLazy = createPreloadableLazy(
  () => import("./add-members-dialog").then((module) => module.AddMembersDialog),
)
export const preloadAddMembersDialog = addMembersDialogLazy.preload

type ServerModel = {
  name?: string
  invitePolicy?: ServerPolicyScope
  privateChannelCreatePolicy?: ServerPolicyScope
  categories?: Array<Pick<Category, "private"> & { channels: Array<Pick<NavigationChannel, "id"> & { type?: string }> }>
} | null | undefined

type ChannelModel = Partial<Pick<CommunityChannelIdentity, "creatorId">> | null

type ChannelMeta = Pick<CommunityChannelIdentity, "parentChannelId"> & Partial<Pick<CommunityChannelIdentity, "creatorId">> & { name: NonNullable<CommunityChannelIdentity["name"]> } | null

export function useChannelMemberViewModel({
  serverId,
  isGroupDm = false,
  channelId,
  channelName,
  currentServer,
  entryIsPrivate,
  serverError = false,
  retryingServer = false,
  onRetryServer,
  channelInServer,
  currentChannelMeta,
  isChildChannel,
  isNotifyUnit,
  currentUser,
  accessAllowed = true,
  routeActive = true,
  roleDisplayAllowed = accessAllowed,
}: {
  serverId: string | null
  isGroupDm?: boolean
  channelId: string
  channelName: string
  currentServer: ServerModel
  entryIsPrivate?: boolean
  serverError?: boolean
  retryingServer?: boolean
  onRetryServer?: () => void
  channelInServer: ChannelModel
  currentChannelMeta: ChannelMeta
  isChildChannel: boolean
  isNotifyUnit: boolean
  currentUser: { id: string }
  accessAllowed?: boolean
  routeActive?: boolean
  roleDisplayAllowed?: boolean
}): {
  composerMembers: Member[]
  composerMentionCandidates?: ChannelMentionCandidates
  memberPanelProps: ChannelMemberPanelProps
  manageMembersDialog: ReactNode
  resolveUserName: (userId: string) => string
  myRole: Role | undefined
  isPrivate: boolean
  canShowLeaveChannel: boolean
  onLeaveChannel?: () => Promise<void>
} {
  const sharedServer = useContext(ServerMemberContext)
  const serverRosterReady = Boolean(currentServer || entryIsPrivate === false)
  const useSharedMembers = Boolean(
    serverId
    && sharedServer
    && sharedServer.serverId === serverId
    && sharedServer.currentUserId === currentUser.id
    && accessAllowed
    && serverRosterReady,
  )
  const localBaseMembersHook = useServerMemberBase(!useSharedMembers && accessAllowed && serverRosterReady && serverId ? serverId : null)
  const myRole = useViewerServerRole(roleDisplayAllowed && currentServer && serverId ? serverId : null, currentUser.id)
  const baseMembersHook = useSharedMembers ? sharedServer!.membersHook : localBaseMembersHook
  const searchServerId = accessAllowed && serverRosterReady && serverId ? serverId : null
  const hiddenOwnBotIds = useHiddenOwnBotIds(searchServerId)
  const panelMembersHook = useServerMemberSearch(searchServerId, baseMembersHook)
  const composerMembersHook = useServerMemberSearch(searchServerId, baseMembersHook)
  const source = useCommunityViewSource(`channel-members:${serverId ?? "dm"}:${channelId}`, accessAllowed)
  const leaveSource = useCommunityViewSource(`channel-leave:${serverId ?? "dm"}:${channelId}`, routeActive)
  const originalView = useCallback((caller?: ActiveViewGuard) => {
    const local = source.capture()
    return Object.assign(() => { local(); caller?.() }, { signal: caller?.signal ?? local.signal })
  }, [source])
  const leaveView = useCallback((caller?: ActiveViewGuard) => {
    const local = leaveSource.capture()
    return Object.assign(() => { local.assertOwner(); caller?.() }, { signal: caller?.signal ?? local.signal })
  }, [leaveSource])
  const panelServerMembers = panelMembersHook.members
  const composerServerMembers = composerMembersHook.members
  const [memberUi, setMemberUi] = useAtom(useCreateAtom({ channelId, query: "", dialogOpen: false }))
  const [inviteDialogChannelId, setInviteDialogChannelId] = useState<string | null>(null)
  const memberQuery = memberUi.channelId === channelId ? memberUi.query : ""
  const manageMembersOpen = memberUi.channelId === channelId && memberUi.dialogOpen
  const inviteDialogOpen = inviteDialogChannelId === channelId && Boolean(serverId)
  const closeInviteDialog = useCallback(() => setInviteDialogChannelId(null), [])
  const canInviteToServer = useMemo(() => {
    if (!serverId || !currentServer || myRole === undefined) return false
    return evaluateServerCapability(
      { userId: currentUser.id, role: myRole },
      "server.create_invite",
      {
        policy: {
          invitePolicy: currentServer.invitePolicy ?? "everyone",
          privateChannelCreatePolicy: currentServer.privateChannelCreatePolicy ?? "everyone",
        },
      },
    )
  }, [currentServer, currentUser.id, myRole, serverId])

  useEffect(() => {
    setMemberUi((current) =>
      current.channelId === channelId && current.query === "" && !current.dialogOpen
        ? current
        : { channelId, query: "", dialogOpen: false },
    )
  }, [channelId, setMemberUi])

  const currentChannelPrivate = useMemo(() => {
    if (entryIsPrivate !== undefined) return entryIsPrivate
    const anchorId = isChildChannel
      ? (currentChannelMeta?.parentChannelId ?? channelId)
      : channelId
    const category = currentServer?.categories?.find((candidate) =>
      candidate.channels.some((channel) => channel.id === anchorId),
    )
    return !!category?.private
  }, [channelId, currentChannelMeta, currentServer, entryIsPrivate, isChildChannel])

  const usesParentAccessRoster = currentChannelPrivate || serverId === null
  const channelMembersHook = useChannelMembers(
    channelId,
    accessAllowed && (isNotifyUnit || (currentChannelPrivate && !isNotifyUnit)),
    serverId,
    isNotifyUnit ? "notify" : "access",
  )
  const parentChannelId = isNotifyUnit ? currentChannelMeta?.parentChannelId ?? null : null
  const parentChannelMembersHook = useChannelMembers(
    parentChannelId ?? "",
    accessAllowed && !!parentChannelId && (manageMembersOpen || usesParentAccessRoster),
    serverId,
    "access",
  )
  const privateComposerChannelMembersHook = useChannelMembers(
    channelId,
    accessAllowed && currentChannelPrivate && !isNotifyUnit,
    serverId,
    "access",
  )
  const participantMembersData = channelMembersHook.data
  const parentMembersData = parentChannelMembersHook.data
  const refetchParticipantMembers = channelMembersHook.refetch
  const refetchParentMembers = parentChannelMembersHook.refetch
  const participantCandidatesResolved =
    participantMembersData !== undefined && parentMembersData !== undefined
  const participantCandidatesError = channelMembersHook.failed || channelMembersHook.isError || parentChannelMembersHook.failed || parentChannelMembersHook.isError
  const participantCandidatesLoading =
    !participantCandidatesResolved && !participantCandidatesError
  const participantCandidatesRetrying = channelMembersHook.isFetching || parentChannelMembersHook.isFetching
  const retryParticipantCandidates = useCallback(() => {
    const retries: Array<Promise<unknown>> = []
    if (participantMembersData === undefined || channelMembersHook.failed || channelMembersHook.isError) retries.push(refetchParticipantMembers())
    if (parentMembersData === undefined || parentChannelMembersHook.failed || parentChannelMembersHook.isError) retries.push(refetchParentMembers())
    void Promise.all(retries)
  }, [
    parentMembersData,
    participantMembersData,
    refetchParentMembers,
    refetchParticipantMembers,
    channelMembersHook.failed,
    channelMembersHook.isError,
    parentChannelMembersHook.failed,
    parentChannelMembersHook.isError,
  ])
  const addableChannelMembers = useAddableMembers(
    serverId,
    channelId,
    accessAllowed && manageMembersOpen && currentChannelPrivate && !isNotifyUnit,
  )
  const {
    data: addableMembersData,
    isError: addableMembersError,
    isFetching: addableMembersFetching,
    isLoading: addableMembersLoading,
    members: addableMembers,
    refetch: refetchAddableMembers,
  } = addableChannelMembers
  const addChannelMemberMut = useAddChannelMember(channelId)
  const removeChannelMemberMut = useRemoveChannelMember(channelId, serverId ?? undefined, currentUser.id)
  const parentChannel = currentChannelMeta?.parentChannelId
    ? currentServer?.categories
      ?.flatMap((category) => category.channels)
      .find((channel) => channel.id === currentChannelMeta.parentChannelId)
    : null
  const forumSidebarServerId = serverId && isChildChannel && supportsSidebarThreads(parentChannel?.type)
    ? serverId
    : undefined
  const addThreadParticipantMut = useAddThreadParticipant(
    channelId,
    forumSidebarServerId,
    currentUser.id,
  )
  const removeThreadParticipantMut = useRemoveThreadParticipant(
    channelId,
    serverId ?? undefined,
    currentUser.id,
    !!forumSidebarServerId,
  )
  const setMemberRoleMut = useSetMemberRole()
  const kickMemberMut = useKickMember()
  const scopedDrawer = isNotifyUnit || currentChannelPrivate
  const profileIds = useMemo(() => (
    scopedDrawer
      ? [...new Set([
          ...panelServerMembers.map((member) => member.userId),
          ...composerServerMembers.map((member) => member.userId),
          ...channelMembersHook.members.map((member) => member.userId),
          ...privateComposerChannelMembersHook.members.map((member) => member.userId),
          ...parentChannelMembersHook.members.map((member) => member.userId),
          ...addableMembers.map((member) => member.userId),
        ])]
      : []
  ), [scopedDrawer, panelServerMembers, composerServerMembers, channelMembersHook.members, privateComposerChannelMembersHook.members, parentChannelMembersHook.members, addableMembers])
  const profilesByUserId = useCanonicalProfilesByUserId(profileIds, scopedDrawer)
  const groupHiddenOwnBotIds = useMemo(() => {
    if (serverId !== null || !isGroupDm) return undefined
    const ids = new Set<string>()
    for (const userId of profileIds) {
      if (isViewerOwnedBotProfile(profilesByUserId.get(userId), currentUser.id)) ids.add(userId)
    }
    return ids.size > 0 ? ids : undefined
  }, [currentUser.id, isGroupDm, profileIds, profilesByUserId, serverId])
  const hiddenBotIds = serverId !== null
    ? (hiddenOwnBotIds.size > 0 ? hiddenOwnBotIds : undefined)
    : groupHiddenOwnBotIds
  const hiddenBotScope: HiddenBotScope | undefined = hiddenBotIds
    ? (serverId !== null ? "server" : "group")
    : undefined

  const panelMembers = useMemo(() => {
    const query = memberQuery.trim().toLowerCase()
    const remoteSearch = channelMembersHook.isSearching
    const matches = (name: string, discriminator?: string | null) =>
      !query || remoteSearch || name.toLowerCase().includes(query) || (discriminator ?? "").toLowerCase().includes(query)
    const withPresence = (member: {
      userId: string
      nickname?: string | null
      sub: string
      role?: Role | null
      isCreator?: boolean
      source?: Member["source"]
      kind?: Member["kind"]
      statusEmoji?: string | null
      statusText?: string | null
    }): Member => {
      const rawProfile = profilesByUserId.get(member.userId)
      const profile = readCommunityProfile(rawProfile, member.userId)
      const kind = member.kind ?? (serverId === null ? rawProfile?.kind : "human")
      const isBot = kind === "bot"
      return {
        id: member.userId,
        userId: member.userId,
        name: member.nickname || profile.name,
        discriminator: profile.discriminator,
        avatar: profile.avatar,
        avatarVersion: profile.avatarVersion,
        sub: member.sub,
        role: member.role ?? "member",
        status: profile.presence,
        statusEmoji: isBot ? profile.statusEmoji : (member.statusEmoji ?? null),
        statusText: isBot ? profile.statusText : (member.statusText ?? ""),
        isCreator: member.isCreator,
        source: member.source,
        ...(kind ? { kind } : {}),
      }
    }

    if (isNotifyUnit) {
      return channelMembersHook.members
        .map((member) => withPresence({ ...member, source: undefined }))
        .filter((member) => matches(member.name, member.discriminator))
    }
    if (!currentChannelPrivate) return panelServerMembers
    return channelMembersHook.members
      .map(withPresence)
      .filter((member) => matches(member.name, member.discriminator))
  }, [
    channelMembersHook.isSearching,
    channelMembersHook.members,
    currentChannelPrivate,
    isNotifyUnit,
    memberQuery,
    panelServerMembers,
    profilesByUserId,
    serverId,
  ])

  const composerMemberSource = isNotifyUnit ? parentChannelMembersHook : privateComposerChannelMembersHook
  const composerMembers = useMemo(() => {
    if (!accessAllowed) return []
    if (!usesParentAccessRoster) {
      return composerServerMembers.filter((member) => member.userId !== currentUser.id)
    }
    return composerMemberSource.members
      .filter((member) => (serverId === null || member.role !== null) && member.userId !== currentUser.id)
      .map((member) => {
        const rawProfile = composerMemberSource.profiles.get(member.userId)
        const profile = readCommunityProfile(rawProfile, member.userId)
        const kind = member.kind ?? (serverId === null ? rawProfile?.kind : "human")
        const isBot = kind === "bot"
        return {
          ...member,
          role: (member.role ?? "member") as Role,
          name: member.nickname || profile.name,
          discriminator: profile.discriminator,
          avatar: profile.avatar,
          avatarVersion: profile.avatarVersion,
          status: profile.presence,
          statusEmoji: isBot ? profile.statusEmoji : (member.statusEmoji ?? null),
          statusText: isBot ? profile.statusText : (member.statusText ?? ""),
          ...(kind ? { kind } : {}),
        }
      })
  }, [
    accessAllowed,
    composerMemberSource.members,
    composerMemberSource.profiles,
    composerServerMembers,
    currentUser.id,
    serverId,
    usesParentAccessRoster,
  ])

  const waitingForServer = Boolean(accessAllowed && serverId && !currentServer && entryIsPrivate === undefined)
  const panelWaitingForServer = waitingForServer && !isNotifyUnit
  const refetchComposerChannelMembers = composerMemberSource.refetch
  const retryComposerChannelMembers = useCallback(() => {
    void refetchComposerChannelMembers()
  }, [refetchComposerChannelMembers])
  const composerMentionCandidates = useMemo<ChannelMentionCandidates | undefined>(() => {
    if (waitingForServer) {
      return serverError && !retryingServer
        ? { loading: false, failed: true, ...(onRetryServer ? { retry: onRetryServer } : {}) }
        : { loading: true, failed: false }
    }
    return usesParentAccessRoster
      ? toChannelMentionCandidateSource(composerMemberSource, retryComposerChannelMembers)
      : {
          loading: composerMembersHook.loading,
          loadingMore: composerMembersHook.loadingMore,
          hasMore: composerMembersHook.hasMore,
          failed: composerMembersHook.failed,
          searchQuery: composerMembersHook.searchQuery,
          searchStatus: composerMembersHook.searchStatus,
          loadMore: composerMembersHook.loadMore,
          retry: composerMembersHook.refresh,
          search: composerMembersHook.searchMembers,
        }
  }, [
      waitingForServer,
      serverError,
      retryingServer,
      onRetryServer,
      usesParentAccessRoster,
      composerMemberSource,
      retryComposerChannelMembers,
      composerMembersHook.failed,
      composerMembersHook.hasMore,
      composerMembersHook.loadMore,
      composerMembersHook.refresh,
      composerMembersHook.loading,
      composerMembersHook.loadingMore,
      composerMembersHook.searchMembers,
      composerMembersHook.searchQuery,
      composerMembersHook.searchStatus,
    ],
  )

  const unitCreatorId = isChildChannel
    ? currentChannelMeta?.creatorId
    : channelInServer?.creatorId
  const viewerIsUnitCreator = !!unitCreatorId && unitCreatorId === currentUser.id
  const removeMember = isNotifyUnit ? removeThreadParticipantMut : removeChannelMemberMut
  const cachedNotifyRows = useChannelRosterRows(
    roleDisplayAllowed && isNotifyUnit ? channelId : "",
    "notify",
  )
  const viewerInCachedNotifyRoster = isNotifyUnit && cachedNotifyRows.some((row) => row.userId === currentUser.id)
  const canShowLeaveChannel = roleDisplayAllowed && (isNotifyUnit ? viewerInCachedNotifyRoster : currentChannelPrivate)
  const viewerInNotifyRoster = isNotifyUnit && channelMembersHook.members.some((member) => member.userId === currentUser.id)
  const canLeaveChannel = accessAllowed && channelMembersHook.observed && (isNotifyUnit ? viewerInNotifyRoster : currentChannelPrivate)
  const onLeaveChannel = useMemo(() => {
    if (!canLeaveChannel) return undefined
    return async () => {
      const local = leaveSource.capture()
      const assert = Object.assign(() => local.assertOwner(), { signal: local.signal })
      try {
        if (!channelMembersHook.isCurrentRead()) throw new DOMException("Member roster changed", "AbortError")
        assert()
        await removeMember.mutateAsync({ userId: currentUser.id, assertActive: assert })
        assert()
      } catch (error) {
        if (!isAbortError(error)) toastApiError(error, community_members_list_leave_failed(), assert)
        throw error
      }
    }
  }, [canLeaveChannel, currentUser.id, leaveSource, removeMember, channelMembersHook])
  const isChannelMembersCurrentRead = channelMembersHook.isCurrentRead
  const isMembersCurrentRead = panelMembersHook.isCurrentRead
  const manageContext = useMemo(() => scopedDrawer
    ? {
        viewerUserId: currentUser.id,
        actionable: channelMembersHook.observed,
        viewerIsCreator: viewerIsUnitCreator,
        unitLabel: currentChannelMeta?.name ?? channelName,
        unitKind: isNotifyUnit ? ("thread" as const) : ("channel" as const),
        onLeave: (userId: string, caller?: ActiveViewGuard) => {
          if (!isChannelMembersCurrentRead()) throw new DOMException("Member roster changed", "AbortError")
          return removeMember.mutateAsync({ userId, assertActive: leaveView(caller) })
        },
        onRemove: (userId: string, caller?: ActiveViewGuard) => {
          if (!isChannelMembersCurrentRead()) throw new DOMException("Member roster changed", "AbortError")
          return removeMember.mutateAsync({ userId, assertActive: originalView(caller) })
        },
      }
    : undefined, [channelMembersHook.observed, channelName, currentChannelMeta?.name, currentUser.id, isChannelMembersCurrentRead, isNotifyUnit, leaveView, originalView, removeMember, scopedDrawer, viewerIsUnitCreator])

  const searchChannelMembers = channelMembersHook.searchMembers
  const channelHasMoreOrSearching = channelMembersHook.hasMore || channelMembersHook.isSearching
  const searchLocalMembers = useCallback((query: string) => {
    setMemberUi(current => current.channelId === channelId && current.query === query ? current
      : { channelId, query, dialogOpen: current.channelId === channelId && current.dialogOpen })
    if (channelHasMoreOrSearching) searchChannelMembers?.(query)
  }, [channelHasMoreOrSearching, channelId, searchChannelMembers, setMemberUi])

  const retryScopedMembers = useCallback(() => { void refetchParticipantMembers() }, [refetchParticipantMembers])
  const openManageMembers = useCallback(() => {
    setMemberUi((current) => ({ channelId, query: current.channelId === channelId ? current.query : "", dialogOpen: true }))
  }, [channelId, setMemberUi])
  const onSetRole = useCallback((memberId: string, role: Role) => {
    if (!serverId) return
    const assert = source.capture()
    assert()
    if (!isMembersCurrentRead()) return
    setMemberRoleMut.mutate({ serverId, memberId, role, assertActive: assert }, {
      onSuccess: () => {
        try {
          assert()
        } catch {
          return
        }
        toast(community_shell_sidebar_role_updated())
      },
      onError: (error) => toastApiError(error, community_shell_sidebar_role_update_failed(), assert),
    })
  }, [isMembersCurrentRead, serverId, setMemberRoleMut, source])
  const onKickMember = useCallback((memberId: string, caller?: ActiveViewGuard) => {
    if (!serverId) return Promise.resolve()
    const assert = originalView(caller)
    assert()
    if (!isMembersCurrentRead()) throw new DOMException("Member roster changed", "AbortError")
    return kickMemberMut.mutateAsync({ serverId, memberId, assertActive: assert }).then(() => {
      assert()
      toast(community_shell_sidebar_member_removed())
    })
  }, [isMembersCurrentRead, kickMemberMut, originalView, serverId])

  const memberPanelProps = useMemo<ChannelMemberPanelProps>(() => ({
    memberScopeId: `${serverId ?? "dm"}:${channelId}`,
    members: panelMembers,
    membersLoading: panelWaitingForServer ? !serverError : scopedDrawer ? channelMembersHook.loading : panelMembersHook.loading,
    membersKnown: panelWaitingForServer ? false : scopedDrawer ? channelMembersHook.data !== undefined : panelMembersHook.displayReady,
    memberActionsEnabled: scopedDrawer ? channelMembersHook.observed : panelMembersHook.observed,
    membersFailed: panelWaitingForServer ? serverError : scopedDrawer ? channelMembersHook.failed || channelMembersHook.isError : panelMembersHook.failed || panelMembersHook.refreshFailed,
    membersError: panelWaitingForServer ? undefined : scopedDrawer ? channelMembersHook.error : panelMembersHook.error,
    membersRefreshing: panelWaitingForServer ? retryingServer : scopedDrawer ? channelMembersHook.isFetching : panelMembersHook.refreshing,
    onRetryMembers: panelWaitingForServer ? onRetryServer : scopedDrawer ? retryScopedMembers : panelMembersHook.refresh,
    membersLoadingMore: scopedDrawer ? Boolean(channelMembersHook.loadingMore) : panelMembersHook.loadingMore,
    membersHasMore: scopedDrawer ? Boolean(channelMembersHook.hasMore) : panelMembersHook.hasMore,
    onLoadMoreMembers: scopedDrawer ? channelMembersHook.loadMore : panelMembersHook.loadMore,
    onSearchMembers: scopedDrawer ? searchLocalMembers : panelMembersHook.searchMembers,
    onAddMember: scopedDrawer ? openManageMembers : undefined,
    manageContext,
    myRole,
    currentUserId: currentUser.id,
    ...(hiddenBotIds ? { hiddenBotIds } : {}),
    ...(hiddenBotScope ? { hiddenBotScope } : {}),
    onSetRole: serverId ? onSetRole : undefined,
    onKickMember: serverId ? onKickMember : undefined,
  }), [
    channelId,
    channelMembersHook.data,
    channelMembersHook.error,
    channelMembersHook.failed,
    channelMembersHook.hasMore,
    channelMembersHook.isError,
    channelMembersHook.isFetching,
    channelMembersHook.loadMore,
    channelMembersHook.loading,
    channelMembersHook.loadingMore,
    channelMembersHook.observed,
    manageContext,
    panelMembersHook.displayReady,
    panelMembersHook.error,
    panelMembersHook.failed,
    panelMembersHook.hasMore,
    panelMembersHook.loadMore,
    panelMembersHook.loading,
    panelMembersHook.loadingMore,
    panelMembersHook.observed,
    panelMembersHook.refresh,
    panelMembersHook.refreshFailed,
    panelMembersHook.refreshing,
    panelMembersHook.searchMembers,
    myRole,
    currentUser.id,
    hiddenBotIds,
    hiddenBotScope,
    onKickMember,
    onRetryServer,
    onSetRole,
    openManageMembers,
    panelMembers,
    panelWaitingForServer,
    retryingServer,
    retryScopedMembers,
    scopedDrawer,
    searchLocalMembers,
    serverError,
    serverId,
  ])

  const manageMembersDialog = useMemo(() => {
    const inviteDialogNode = inviteDialogOpen && serverId
      ? createElement(inviteDialogLazy.Component, {
          loadControl: overlayLoad(closeInviteDialog),
          open: true,
          onOpenChange: (open: boolean) => { if (!open) closeInviteDialog() },
          serverId,
          serverName: currentServer?.name ?? "",
        })
      : null
    if (!manageMembersOpen) return inviteDialogNode
    const closeManageMembers = () => setMemberUi({ channelId, query: memberQuery, dialogOpen: false })
    if (isNotifyUnit) {
      const participantIds = new Set(
        participantMembersData?.members.map((member) => member.userId) ?? [],
      )
      const candidates = (participantMembersData && parentMembersData ? parentMembersData.members : [])
        .filter((member) => !participantIds.has(member.userId) && member.userId !== currentUser.id)
        .map((member) => ({ userId: member.userId, name: member.name ?? null, avatar: member.avatar }))
      return (
        <addMembersDialogLazy.Component
          loadControl={overlayLoad(closeManageMembers)}
          scopeId={`${serverId}:${channelId}:notify`}
          title={community_members_add_people_title({
            channelName: currentChannelMeta?.name ?? channelName,
          })}
          subtitle={community_members_dialog_notify_subtitle()}
          candidates={candidates}
          hiddenBotIds={hiddenBotIds}
          hiddenBotScope={hiddenBotScope}
          hasMore={Boolean(parentChannelMembersHook.hasMore)}
          loadingMore={Boolean(parentChannelMembersHook.loadingMore)}
          onLoadMore={parentChannelMembersHook.loadMore}
          onSearch={parentChannelMembersHook.hasMore || parentChannelMembersHook.isSearching ? parentChannelMembersHook.searchMembers : undefined}
          queryState={{
            resolved: participantCandidatesResolved,
            actionable: channelMembersHook.observed && parentChannelMembersHook.observed,
            loading: participantCandidatesLoading,
            error: participantCandidatesError,
            errorCause: channelMembersHook.error ?? parentChannelMembersHook.error,
            retrying: participantCandidatesRetrying,
            retry: retryParticipantCandidates,
          }}
          onAdd={(userId, caller) => {
            if (!channelMembersHook.isCurrentRead() || !parentChannelMembersHook.isCurrentRead()) throw new DOMException("Participant candidates changed", "AbortError")
            return addThreadParticipantMut.mutateAsync({ userId, assertActive: originalView(caller) })
          }}
          onClose={closeManageMembers}
        />
      )
    }
    const candidates = addableMembers.map((member) => ({
      userId: member.userId,
      name: member.name ?? null,
      avatar: member.avatar,
      disabledReason:
        member.addRestrictedReason === "owner_not_in_channel"
          ? community_members_dialog_add_bot_owner_first()
          : undefined,
    }))
    return (
      <>
        <addMembersDialogLazy.Component
          loadControl={overlayLoad(closeManageMembers)}
          scopeId={`${serverId}:${channelId}:access`}
          title={community_members_add_to_channel_title({ channelName })}
          subtitle={community_members_dialog_access_subtitle()}
          candidates={candidates}
          hiddenBotIds={hiddenBotIds}
          hiddenBotScope={hiddenBotScope}
          emptyDescription={
            canInviteToServer
              ? community_members_add_empty_invite_desc()
              : community_members_add_empty_all_in_desc()
          }
          emptyAction={
            canInviteToServer ? (
              <Button
                type="button"
                variant="outline"
                size="lg"
                className="gap-1.5"
                onClick={() => {
                  setMemberUi({ channelId, query: memberQuery, dialogOpen: false })
                  setInviteDialogChannelId(channelId)
                }}
              >
                <UserPlus aria-hidden="true" className="size-4" />
                {home_demo_invite_server_aria()}
              </Button>
            ) : undefined
          }
          hasMore={Boolean(addableChannelMembers.hasMore)}
          loadingMore={Boolean(addableChannelMembers.loadingMore)}
          onLoadMore={addableChannelMembers.loadMore}
          onSearch={addableChannelMembers.hasMore || addableChannelMembers.isSearching ? addableChannelMembers.searchMembers : undefined}
          queryState={{
            resolved: addableMembersData !== undefined,
            actionable: addableChannelMembers.observed,
            loading: addableMembersLoading,
            error: addableMembersError || Boolean(addableChannelMembers.failed),
            errorCause: addableChannelMembers.error,
            retrying: addableMembersFetching,
            retry: () => { void refetchAddableMembers() },
          }}
          onAdd={(userId, caller) => {
            if (!addableChannelMembers.isCurrentRead()) throw new DOMException("Member candidates changed", "AbortError")
            return addChannelMemberMut.mutateAsync({ userId, assertActive: originalView(caller) })
          }}
          onClose={closeManageMembers}
        />
        {inviteDialogNode}
      </>
    )
  }, [
    manageMembersOpen,
    inviteDialogOpen,
    closeInviteDialog,
    currentServer?.name,
    canInviteToServer,
    setInviteDialogChannelId,
    isNotifyUnit,
    addableMembers,
    serverId,
    channelId,
    channelName,
    addableMembersData,
    addableMembersLoading,
    addableMembersError,
    addableMembersFetching,
    participantMembersData,
    parentMembersData,
    currentChannelMeta?.name,
    participantCandidatesResolved,
    participantCandidatesLoading,
    participantCandidatesError,
    participantCandidatesRetrying,
    retryParticipantCandidates,
    currentUser.id,
    addThreadParticipantMut,
    originalView,
    setMemberUi,
    memberQuery,
    refetchAddableMembers,
    addChannelMemberMut,
    channelMembersHook,
    parentChannelMembersHook,
    addableChannelMembers,
    hiddenBotIds,
    hiddenBotScope,
  ])

  const localResolveUserName = useMemoizedMemberNameResolver(
    useSharedMembers
      ? []
      : serverId === null
        ? parentChannelMembersHook.members.map((member) => ({
            userId: member.userId,
            name: member.name,
            nickname: member.nickname ?? null,
          }))
        : baseMembersHook.members,
  )
  const resolveUserName = useSharedMembers ? sharedServer!.resolveUserName : localResolveUserName

  return {
    composerMembers,
    composerMentionCandidates,
    memberPanelProps,
    manageMembersDialog,
    resolveUserName,
    myRole,
    isPrivate: currentChannelPrivate,
    canShowLeaveChannel,
    onLeaveChannel,
  }
}
