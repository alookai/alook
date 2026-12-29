"use client"

import { searchCommunityUsers } from "@/lib/community/social/user-search"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { useCommunityRuntime } from "@/stores/community/runtime"


import { useCallback, useLayoutEffect, useMemo, useRef, type ComponentProps } from "react"
import { useQuery } from "@tanstack/react-query"
import { findCachedActiveDmId } from "@/lib/community/channels/dm-cache"
import { resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import {
  useCanonicalCommunityProfile,
  useChannelRosterRows,
  useRouteChannelProjection,
} from "@/lib/community-db/projections"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCommunityApplicationSelector } from "@/hooks/community/use-community-application-location"
import {
  commitCommunityApplicationHistory,
  type CommunityApplicationLocationSnapshot,
} from "@/lib/community/navigation/application-location"
import { readBillingReturn } from "@/lib/billing/billing-return"
import { formatHandle, parseNameAndTag, pickMaskedBotStatus } from "@alook/shared"
import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { userProfileQueryFn, PROFILE_STALE_TIME_MS } from "@/hooks/community/use-user-profile"


import { acquireIconCropSource, type IconCropSource } from "@/lib/community/media/image-crop"
import type { FileAttachment, ImagePreview } from "@/lib/community/models/message"
import { startPageOpenTimer } from "@/components/community/messages/media/open-artifact-lazy"
import { peekAnalyticsTimerToken } from "@/lib/analytics-foundation"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import type { ForwardedMessagesPreviewTarget } from "@/stores/community"
import type {
  OwnerProfileRef,
  Profile,
} from "@/components/community/social/profile-types"
import {
  resolveProfileContextLabel,
  resolveProfileServerId,
  resolveProfileTarget,
  resolveProfileUserId,
} from "@/components/community/social/profile-lookup"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { useAccountSignOut } from "@/hooks/community/use-account-sign-out"
import { useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { SIGN_OUT_ENTRY_PATH } from "@/lib/sign-out-navigation"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import { disposeAccountReadStateReconciliation } from "@/lib/community/ws/read-state-reconciliation"
import { disposeReadCoordinator } from "@/hooks/community/read-coordinator"


import { useCurrentUser } from "@/contexts/community/current-user"
import { useFriends } from "@/hooks/community/use-friends"
import { useServerMembers } from "@/hooks/community/use-server-members"
import { useHiddenOwnBotIds } from "@/hooks/community/use-hidden-own-bot-ids"
import {
  useAcceptFriendRequest,
  useCreateOrGetDm,
  useSendFriendRequest,
  useUpdateProfile,
  useUploadUserAvatar,
  } from "@/hooks/community/mutations"
import type { ProfileFriendAction } from "@/components/community/social/profile-card"
import type { HiddenBotScope } from "@/components/community/members/hidden-bot-badge"
import { useDmMessageSender } from "@/hooks/community/use-dm-message-sender"
import type { UserSettings, UserSettingsInitialTab } from "@/components/community/settings/user-settings"
import type { ImageCropDialog } from "@/components/community/image-crop-dialog"
import type { QueryClient } from "@tanstack/react-query"
import type { ShellFrameProps, ShellRouter } from "../shell-frame-types"

export type ShellProfileState = {
  data: Profile
  x: number
  y: number
  scopeServerId?: string | null
}

type Options = Pick<ShellFrameProps, "view" | "activeServerId"> & {
  router: ShellRouter
  queryClient: QueryClient
  cancelPendingNavigation: () => void
}

function selectProfileLocationSlice(
  pathname: string,
  searchParams: Pick<URLSearchParams, "get"> | null,
  view: Options["view"],
): string {
  const billingRaw = searchParams?.get("billing") ?? ""
  const settingsBilling = searchParams?.get("settings") === "billing" ? "1" : ""
  const activeDmId = view === "dm"
    ? (() => {
        const routePlan = resolveCommunityModulePlan(pathname)
        return routePlan.main.kind === "dm" ? routePlan.main.dmId : ""
      })()
    : ""
  return `${settingsBilling}\0${billingRaw}\0${activeDmId}`
}

function selectProfileSnapshotSlice(snapshot: CommunityApplicationLocationSnapshot, view: Options["view"]): string {
  const queryIndex = snapshot.href.indexOf("?")
  const searchParams = queryIndex === -1 ? null : new URLSearchParams(snapshot.href.slice(queryIndex + 1))
  return selectProfileLocationSlice(snapshot.pathname, searchParams, view)
}

export function useShellProfileController({
  router,
  queryClient,
  cancelPendingNavigation,
  view,
  activeServerId,
}: Options) {
  const communityRuntime = useCommunityRuntime()
  const source = useCommunityViewSource(JSON.stringify(["shell-profile", view, activeServerId]))
  const selectAppSlice = useCallback(
    (snapshot: CommunityApplicationLocationSnapshot) => selectProfileSnapshotSlice(snapshot, view),
    [view],
  )
  const selectFallbackSlice = useCallback(
    (pathname: string, searchParams: Pick<URLSearchParams, "get"> | null) =>
      selectProfileLocationSlice(pathname, searchParams, view),
    [view],
  )
  const locationSlice = useCommunityApplicationSelector(selectAppSlice, selectFallbackSlice)
  const [settingsBilling = "", billingRaw = "", activeDmId = ""] = locationSlice.split("\0")
  const billingReturn = readBillingReturn(billingRaw || null)
  const billingRequested = settingsBilling === "1" || Boolean(billingReturn)
  const [editingProfile, setEditingProfile] = useAtom(useCreateAtom(false))
  const [requestedSettingsTab, setRequestedSettingsTab] = useAtom(useCreateAtom<UserSettingsInitialTab | null>(null))
  const [userSettingsDirty, setUserSettingsDirty] = useAtom(useCreateAtom(false))
  const [profileTarget, setProfile] = useAtom(useCreateAtom<ShellProfileState | null>(null))
  const closeSettings = useCallback(() => {
    setUserSettingsDirty(false)
    setEditingProfile(false)
    setRequestedSettingsTab(null)
    if (billingRequested && typeof window !== "undefined") {
      const next = new URLSearchParams(window.location.search)
      next.delete("settings")
      next.delete("billing")
      commitCommunityApplicationHistory("replace", `${window.location.pathname}${next.size ? `?${next}` : ""}${window.location.hash}`)
    }
  }, [billingRequested, setEditingProfile, setRequestedSettingsTab, setUserSettingsDirty])
  const userSettingsOpen = editingProfile || billingRequested
  const userSettingsCloseGuard = useUnsavedCloseGuard({
    open: userSettingsOpen,
    dirty: userSettingsDirty,
    onClose: closeSettings,
  })
  const currentUser = useCurrentUser()
  const friendsEnabled = Boolean(profileTarget) || view === "dm"
  const friendsQuery = useFriends({ enabled: friendsEnabled, includePresence: false })
  const { friends, pending, blocked } = friendsQuery
  const routeProfileServerId = resolveProfileServerId(view, activeServerId)
  const profileServerId =
    profileTarget && profileTarget.scopeServerId !== undefined
      ? profileTarget.scopeServerId
      : routeProfileServerId
  const { members } = useServerMembers(profileTarget ? profileServerId : null)
  const createOrGetDm = useCreateOrGetDm()
  const sendFriendRequest = useSendFriendRequest()
  const acceptFriendRequest = useAcceptFriendRequest()
  const [sendingFriendUserId, setSendingFriendUserId] = useAtom(useCreateAtom<string | null>(null))
  const [acceptingFriendshipId, setAcceptingFriendshipId] = useAtom(useCreateAtom<string | null>(null))
  const profileDmSeqRef = useRef(0)
  const { accept: acceptDmMessage } = useDmMessageSender()
  const updateProfile = useUpdateProfile()
  const uploadUserAvatar = useUploadUserAvatar()

  const [preview, setPreview] = useAtom(useCreateAtom<ImagePreview | null>(null))
  const [attachmentPreview, setAttachmentPreview] = useAtom(useCreateAtom<FileAttachment | null>(null))
  const [forwardedPreview, setForwardedPreview] = useAtom(useCreateAtom<ForwardedMessagesPreviewTarget | null>(null))
  const [activePage, setActivePage] = useAtom(useCreateAtom<AlookPageOpenTarget | null>(null))
  const avatarCropTask = useCreateAtom<(IconCropSource & {
    assertActive: ReturnType<typeof source.capture>
  }) | null>(null)
  const [pendingAvatarCrop, setPendingAvatarCrop] = useAtom(avatarCropTask)
  const finishAvatarCrop = useCallback((task: NonNullable<typeof pendingAvatarCrop>) => {
    task.release()
    setPendingAvatarCrop((current) => current === task ? null : current)
  }, [setPendingAvatarCrop])
  useLayoutEffect(() => {
    if (!pendingAvatarCrop) return
    const task = pendingAvatarCrop
    const retire = () => finishAvatarCrop(task)
    if (task.assertActive.signal.aborted) retire()
    else task.assertActive.signal.addEventListener("abort", retire, { once: true })
    return () => {
      task.assertActive.signal.removeEventListener("abort", retire)
      task.release()
    }
  }, [finishAvatarCrop, pendingAvatarCrop])
  const lookupHandle = !profileTarget?.data.userId && profileTarget?.data.name && profileTarget.data.discriminator
    ? formatHandle(profileTarget.data.name, profileTarget.data.discriminator)
    : ""
  const lookup = useQuery({
    queryKey: ["community", "user-search", lookupHandle],
    enabled: !!lookupHandle,
    retry: false,
    queryFn: ({ signal, client }) => searchCommunityUsers(lookupHandle, client, { signal }),
  })
  const activeDmAccess = useChannelRosterRows(activeDmId, "access")
  const activeDmChannel = useRouteChannelProjection(activeDmId || null)
  const activeDmParentId =
    activeDmChannel?.type === "thread" && activeDmChannel.serverId === null
      ? activeDmChannel.parentChannelId
      : null
  const activeDmParentChannel = useRouteChannelProjection(activeDmParentId)
  const isGroupDmContext = Boolean(
    !profileServerId
    && activeDmId
    && activeDmChannel?.serverId === null
    && (
      activeDmChannel.type === "group_dm"
      || (activeDmChannel.type === "thread" && activeDmParentChannel?.type === "group_dm")
    ),
  )
  const activeDmPeerUserId = useMemo(() => {
    if (!activeDmId) return null
    const peers = [...new Set(activeDmAccess.filter((row) => row.userId !== currentUser.id).map((row) => row.userId))]
    return peers.length === 1 ? peers[0] : null
  }, [activeDmAccess, activeDmId, currentUser.id])
  const profileUserId = profileTarget?.data.userId ?? (lookupHandle ? lookup.data?.ids[0] : undefined)
  const lookupData = lookup.data
  const isCurrentLookup = useCallback(() => {
    if (!lookupHandle) return true
    const state = queryClient.getQueryState<typeof lookupData>(["community", "user-search", lookupHandle])
    return (
      state?.status === "success"
      && !state.isInvalidated
      && state.data === lookupData
      && state.data?.observed === true
    )
  }, [lookupData, lookupHandle, queryClient])
  const relationshipKnown = !!profileUserId && profileUserId !== currentUser.id
    && isCurrentLookup()
    && friendsQuery.data !== undefined
    && !blocked.some((user) => user.userId === profileUserId)
  const isFriend = relationshipKnown && friends.some((user) => user.userId === profileUserId)
  const canMessage = isFriend && activeDmPeerUserId !== profileUserId
  const pendingRelationship = relationshipKnown && !isFriend
    ? pending.find((row) => row.userId === profileUserId)
    : undefined
  const friendAction = useMemo<ProfileFriendAction | null>(() => (
    !relationshipKnown || isFriend
      ? null
      : pendingRelationship
        ? pendingRelationship.kind === "incoming" && !pendingRelationship.needsOwnerApproval
          ? {
              status: "incoming",
              friendshipId: pendingRelationship.id,
              pending: acceptingFriendshipId === pendingRelationship.id,
            }
          : {
              status: "outgoing",
              friendshipId: pendingRelationship.id,
            }
        : {
            status: "none",
            pending: sendingFriendUserId === profileUserId,
          }
  ), [
    acceptingFriendshipId,
    isFriend,
    pendingRelationship,
    profileUserId,
    relationshipKnown,
    sendingFriendUserId,
  ])
  const canonicalProfile = useCanonicalCommunityProfile(profileUserId)
  const isBlockedProfile = Boolean(profileUserId && blocked.some((user) => user.userId === profileUserId))
  const isKnownOwnedBot = Boolean(
    profileUserId
    && profileUserId !== currentUser.id
    && isViewerOwnedBotProfile(canonicalProfile, currentUser.id),
  )
  const hideNonServerProfile = Boolean(
    !profileServerId
    && profileUserId
    && profileUserId !== currentUser.id
    && !isFriend
    && !isKnownOwnedBot,
  )
  const profileQuery = useQuery({
    queryKey: communityKeys.profile(profileUserId ?? "__none__", profileServerId),
    enabled: !!profileUserId && profileUserId !== currentUser.id && !hideNonServerProfile,
    queryFn: userProfileQueryFn(profileUserId ?? "", profileServerId),
    staleTime: PROFILE_STALE_TIME_MS,
  })
  const profile = useMemo<ShellProfileState | null>(() => {
    if (!profileTarget || !profileUserId) return null
    const member = members.find((candidate) => candidate.userId === profileUserId)
    const contextLabel = resolveProfileContextLabel(profileServerId, member)
    if (hideNonServerProfile) {
      return {
        ...profileTarget,
        data: {
          userId: profileUserId,
          contextLabel,
          scoped: true,
          mutual: 0,
          about: "",
          statusEmoji: null,
          statusText: null,
          identity: relationshipKnown || isBlockedProfile ? { kind: "human" } : undefined,
        },
      }
    }
    if (profileServerId && profileUserId !== currentUser.id) {
      const scopedCard = profileQuery.data
      if (!scopedCard && isKnownOwnedBot) {
        const ownerHandle = canonicalProfile?.ownerHandle
          ?? (currentUser.discriminator
            ? formatHandle(currentUser.name, currentUser.discriminator)
            : currentUser.name)
        return {
          ...profileTarget,
          data: {
            userId: profileUserId,
            contextLabel,
            scoped: true,
            mutual: canonicalProfile?.mutualServers ?? 0,
            about: canonicalProfile?.aboutMe ?? "",
            statusEmoji: canonicalProfile?.statusEmoji ?? null,
            statusText: canonicalProfile?.statusText ?? null,
            identity: {
              kind: "bot",
              runtime: canonicalProfile?.botRuntime ?? null,
              ownerProfile: { id: currentUser.id, handle: ownerHandle },
              ownedByViewer: true,
            },
          },
        }
      }
      return {
        ...profileTarget,
        data: {
          userId: profileUserId,
          contextLabel,
          scoped: true,
          mutual: scopedCard?.mutualServers ?? 0,
          about: scopedCard?.aboutMe ?? "",
          statusEmoji: scopedCard ? scopedCard.statusEmoji : (member?.statusEmoji ?? null),
          statusText: scopedCard ? scopedCard.statusText : (member?.statusText ?? null),
          identity: scopedCard
            ? scopedCard.kind === "bot"
              ? {
                  kind: "bot",
                  runtime: scopedCard.runtime ?? null,
                  ownerProfile: scopedCard.ownerProfile,
                  ownedByViewer: scopedCard.ownedByViewer,
                }
              : { kind: "human" }
            : undefined,
        },
      }
    }
    return {
      ...profileTarget,
      data: {
        userId: profileUserId,
        contextLabel,
        mutual: profileQuery.data?.mutualServers ?? canonicalProfile?.mutualServers ?? 0,
        identity: canonicalProfile?.kind === "bot" && canonicalProfile.ownerUserId && canonicalProfile.ownerHandle
          ? { kind: "bot", runtime: canonicalProfile.botRuntime ?? null, ownerProfile: { id: canonicalProfile.ownerUserId, handle: canonicalProfile.ownerHandle }, ownedByViewer: canonicalProfile.ownedByViewer ?? false }
          : canonicalProfile?.kind === "human" || profileUserId === currentUser.id ? { kind: "human" } : undefined,
      },
    }
  }, [
    profileTarget,
    profileServerId,
    members,
    profileUserId,
    profileQuery.data,
    canonicalProfile,
    currentUser.id,
    currentUser.name,
    currentUser.discriminator,
    isKnownOwnedBot,
    hideNonServerProfile,
    relationshipKnown,
    isBlockedProfile,
  ])
  const isOwnedBotProfile = Boolean(
    profileUserId
    && profileUserId !== currentUser.id
    && profile?.data.identity?.kind === "bot"
    && profile.data.identity.ownedByViewer,
  )
  const isOwnedBotInServer = Boolean(profileServerId && isOwnedBotProfile)
  const ownedProfileBotIds = useMemo(
    () => (isOwnedBotInServer && profileUserId ? [profileUserId] : undefined),
    [isOwnedBotInServer, profileUserId],
  )
  const hiddenOwnBotIds = useHiddenOwnBotIds(
    isOwnedBotInServer ? profileServerId : null,
    isOwnedBotInServer,
    ownedProfileBotIds,
  )
  const profileHiddenScope: HiddenBotScope | null =
    isOwnedBotInServer && profileUserId && hiddenOwnBotIds.has(profileUserId)
      ? "server"
      : isGroupDmContext && isOwnedBotProfile
        ? "group"
        : null
  const profileMaskedStatus = useMemo(() => {
    if (!profileHiddenScope || !profileUserId) return null
    if (profileHiddenScope === "server") {
      const member = members.find((candidate) => candidate.userId === profileUserId)
      if (member && (member.statusEmoji || member.statusText)) {
        return { emoji: member.statusEmoji ?? null, text: member.statusText ?? null }
      }
    }
    const preset = pickMaskedBotStatus(profileUserId)
    return { emoji: preset.statusEmoji, text: preset.statusText }
  }, [members, profileHiddenScope, profileUserId])

  const openProfileAt = useCallback((
    name: string,
    x: number,
    y: number,
    discriminator?: string,
    targetUserId?: string,
    scopeServerId?: string | null,
  ) => {
    const resolvedServerId = scopeServerId !== undefined ? scopeServerId : routeProfileServerId
    const scopedOverride = scopeServerId !== undefined ? { scopeServerId } : {}
    const isSelf = targetUserId
      ? targetUserId === currentUser.id
      : !!discriminator && name === currentUser.name && discriminator === currentUser.discriminator
    if (isSelf) {
      const selfMember = resolvedServerId
        ? members.find((member) => member.userId === currentUser.id)
        : undefined
      setProfile({
        data: {
          userId: currentUser.id,
          contextLabel: resolveProfileContextLabel(resolvedServerId, selfMember),
          mutual: 0,
          identity: { kind: "human" },
        },
        x,
        y,
        ...scopedOverride,
      })
      return
    }

    const member = resolveProfileTarget(members, friends, {
      name,
      discriminator,
      userId: targetUserId,
    })
    const userId = resolveProfileUserId(member, targetUserId)
    setProfile({
      data: {
        ...(userId ? { userId } : { name, discriminator }),
        contextLabel: resolveProfileContextLabel(resolvedServerId, member),
        mutual: 0,
      },
      x,
      y,
      ...scopedOverride,
    })
  }, [currentUser.discriminator, currentUser.id, currentUser.name, friends, members, routeProfileServerId, setProfile])

  const openProfile = useCallback((
    name: string,
    event: React.MouseEvent,
    discriminator?: string,
    targetUserId?: string,
    scopeServerId?: string | null,
  ) => {
    openProfileAt(name, event.clientX, event.clientY, discriminator, targetUserId, scopeServerId)
  }, [openProfileAt])

  const openOwnerProfile = useCallback((owner: OwnerProfileRef) => {
    if (!profile) return
    const parsed = parseNameAndTag(owner.handle)
    if (!parsed) return
    openProfileAt(
      parsed.name,
      profile.x,
      profile.y,
      parsed.discriminator,
      owner.id,
      profile.scopeServerId,
    )
  }, [openProfileAt, profile])

  const previewImage = useCallback((image: ImagePreview) => setPreview(image), [setPreview])
  const previewAttachment = useCallback(
    (attachment: FileAttachment) => setAttachmentPreview(attachment),
    [setAttachmentPreview],
  )
  const previewForwardedMessages = useCallback(
    (target: ForwardedMessagesPreviewTarget) => setForwardedPreview(target),
    [setForwardedPreview],
  )
  const openPage = useCallback(
    (page: AlookPageOpenTarget) => {
      if (!peekAnalyticsTimerToken("page.open", page.id)) startPageOpenTimer(page)
      setActivePage(page)
    },
    [setActivePage],
  )

  const updateProfileAsync = updateProfile.mutateAsync
  const createOrGetDmAsync = createOrGetDm.mutateAsync
  const uploadUserAvatarMutate = uploadUserAvatar.mutate
  const sendFriendRequestMutate = sendFriendRequest.mutate
  const acceptFriendRequestMutate = acceptFriendRequest.mutate

  const updateOwnStatus = useCallback(async (statusEmoji: string | null, statusText: string | null) => {
    const assert = source.capture()
    try {
      await updateProfileAsync({ statusEmoji, statusText, assertActive: assert })
      assert()
    } catch (error) {
      toastApiError(error, "Failed to update status", assert)
    }
  }, [source, updateProfileAsync])

  const profileMessage = useCallback(async (userId: string, text: string) => {
    const assert = source.capture()
    assert()
    if (lookupHandle && userId === profileUserId && !isCurrentLookup()) return
    if (!userId) {
      toast("Could not find user")
      return
    }
    const requestId = ++profileDmSeqRef.current
    cancelPendingNavigation()
    const intentCurrent = router.captureIntent?.() ?? (() => true)
    const assertUi = () => {
      assert()
      if (profileDmSeqRef.current !== requestId || !intentCurrent()) {
        throw new DOMException("Retired profile navigation", "AbortError")
      }
    }
    let dmId = findCachedActiveDmId(queryClient, userId)
    if (!dmId) {
      try {
        const data = await createOrGetDmAsync({ userId, assertActive: assert })
        assertUi()
        dmId = data.conversation.id
      } catch (error) {
        toastApiError(error, "Failed to open DM", assertUi)
        return
      }
    }
    const trimmed = text.trim()
    if (trimmed) {
      const receipt = acceptDmMessage({
        assertActive: assert,
        dmId,
        content: trimmed,
        author: {
          id: currentUser.id,
          name: currentUser.name,
          avatar: currentUser.avatar,
        },
      })
      if (!receipt.accepted) {
        toast("Failed to send message")
        return
      }
      void receipt.committed
    }
    router.push(`/c/me/${dmId}`)
  }, [
    acceptDmMessage,
    cancelPendingNavigation,
    createOrGetDmAsync,
    currentUser.avatar,
    currentUser.id,
    currentUser.name,
    isCurrentLookup,
    lookupHandle,
    profileUserId,
    queryClient,
    router,
    source,
  ])

  const onUploadAvatar = useCallback(() => {
    const assert = source.capture()
    const input = document.createElement("input")
    input.type = "file"
    input.accept = "image/png,image/jpeg,image/webp"
    input.onchange = () => {
      try { assert() } catch { return }
      const file = input.files?.[0]
      if (!file) return
      const check = acquireIconCropSource(file)
      if (!check.ok) {
        toast(check.error)
        return
      }
      avatarCropTask.get()?.release()
      setPendingAvatarCrop({ ...check.source, assertActive: assert })
    }
    input.click()
  }, [avatarCropTask, setPendingAvatarCrop, source])

  const onSaveProfile = useCallback<ComponentProps<typeof UserSettings>["onSave"]>(async (data) => {
    const assert = source.capture()
    await updateProfileAsync({ ...data, assertActive: assert })
    assert()
  }, [source, updateProfileAsync])

  const clearVolatileAccountState = useCallback(() => {
    cancelPendingNavigation()
    communityRuntime.ui.actions.reset()
    communityRuntime.ws.actions.reset()
    communityRuntime.messageStream.actions.resetAll()
    disposeReadCoordinator(queryClient)
    disposeAccountReadStateReconciliation(queryClient)
    queryClient.clear()
  }, [cancelPendingNavigation, communityRuntime, queryClient])

  const logout = useAccountSignOut()
  const logoutAsync = logout.mutateAsync
  const onLogout = useCallback(() => {
    const token = captureCommunityLiveSnapshotToken(queryClient)
    void logoutAsync()
      .then((ok) => { if (ok) globalThis.location.replace(SIGN_OUT_ENTRY_PATH) })
      .catch((error) => {
        toastApiError(
          error,
          "Failed to log out",
          () => assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined),
        )
      })
  }, [logoutAsync, queryClient])

  const onAccountDeleted = useCallback(async () => {
    clearVolatileAccountState()
    setUserSettingsDirty(false)
    setEditingProfile(false)
    setRequestedSettingsTab(null)
  }, [clearVolatileAccountState, setEditingProfile, setRequestedSettingsTab, setUserSettingsDirty])

  const {
    confirmOpen: settingsConfirmOpen,
    requestClose: requestSettingsClose,
    onOpenChange: onUserSettingsOpenChange,
    confirmDiscard: confirmSettingsDiscard,
    cancelDiscard: cancelSettingsDiscard,
  } = userSettingsCloseGuard
  const onCloseUserSettings = useCallback(() => requestSettingsClose(), [requestSettingsClose])

  const userSettingsProps = useMemo<ComponentProps<typeof UserSettings>>(() => ({
    onClose: onCloseUserSettings,
    onDirtyChange: setUserSettingsDirty,
    initialTab: requestedSettingsTab ?? (billingRequested ? "billing" : "profile"),
    billingReturn,
    userId: currentUser.id,
    userName: currentUser.name,
    userEmail: currentUser.email,
    aboutMe: currentUser.aboutMe ?? "",
    avatar: currentUser.avatar,
    statusEmoji: currentUser.statusEmoji,
    statusText: currentUser.statusText,
    onUploadAvatar,
    onSave: onSaveProfile,
    onLogout,
    onAccountDeleted,
  }), [
    billingRequested,
    billingReturn,
    currentUser.aboutMe,
    currentUser.avatar,
    currentUser.email,
    currentUser.id,
    currentUser.name,
    currentUser.statusEmoji,
    currentUser.statusText,
    onAccountDeleted,
    onCloseUserSettings,
    onLogout,
    onSaveProfile,
    onUploadAvatar,
    requestedSettingsTab,
    setUserSettingsDirty,
  ])

  const pendingAvatarCropProps = useMemo<Omit<ComponentProps<typeof ImageCropDialog>, "maskShape"> | null>(() => {
    if (!pendingAvatarCrop) return null
    return {
      imageSrc: pendingAvatarCrop.src,
      originalFileName: pendingAvatarCrop.fileName,
      onCropped: (file) => {
        const task = pendingAvatarCrop
        const assert = task.assertActive
        if (avatarCropTask.get() !== task) { task.release(); return }
        try { assert() } catch { finishAvatarCrop(task); return }
        uploadUserAvatarMutate(
          { file, assertActive: assert },
          {
            onSuccess: () => {
              try { assert() } catch { return }
              toast("Avatar updated")
            },
            onError: (error) => toastApiError(error, "Failed to upload avatar", assert),
          },
        )
        finishAvatarCrop(pendingAvatarCrop)
      },
      onCancel: () => {
        finishAvatarCrop(pendingAvatarCrop)
      },
    }
  }, [avatarCropTask, finishAvatarCrop, pendingAvatarCrop, uploadUserAvatarMutate])

  const addProfileFriend = useCallback((userId: string) => {
    setSendingFriendUserId(userId)
    sendFriendRequestMutate(
      { userId },
      {
        onSuccess: () => toast("Friend request sent"),
        onError: (error) => toastApiError(error, "Failed to send friend request"),
        onSettled: () => setSendingFriendUserId((current) => (current === userId ? null : current)),
      },
    )
  }, [sendFriendRequestMutate, setSendingFriendUserId])

  const acceptProfileFriend = useCallback((friendshipId: string) => {
    setAcceptingFriendshipId(friendshipId)
    acceptFriendRequestMutate(
      { friendshipId },
      {
        onSuccess: () => toast("Friend request accepted"),
        onError: (error) => toastApiError(error, "Failed to accept request"),
        onSettled: () => setAcceptingFriendshipId((current) => (current === friendshipId ? null : current)),
      },
    )
  }, [acceptFriendRequestMutate, setAcceptingFriendshipId])

  const closeProfile = useCallback(() => setProfile(null), [setProfile])
  const closePreview = useCallback(() => setPreview(null), [setPreview])
  const onAttachmentPreviewOpenChange = useCallback((open: boolean) => {
    if (!open) setAttachmentPreview(null)
  }, [setAttachmentPreview])
  const onForwardedPreviewOpenChange = useCallback((open: boolean) => {
    if (!open) setForwardedPreview(null)
  }, [setForwardedPreview])
  const onActivePageOpenChange = useCallback((open: boolean) => {
    if (!open) setActivePage(null)
  }, [setActivePage])
  const openUserSettings = useCallback((initialTab?: UserSettingsInitialTab) => {
    setRequestedSettingsTab(typeof initialTab === "string" ? initialTab : null)
    setEditingProfile(true)
  }, [setEditingProfile, setRequestedSettingsTab])
  const userSettingsDiscardDialog = useMemo(() => (
    userSettingsDirty || settingsConfirmOpen
      ? {
          open: settingsConfirmOpen,
          onKeepEditing: cancelSettingsDiscard,
          onDiscard: confirmSettingsDiscard,
        }
      : null
  ), [cancelSettingsDiscard, confirmSettingsDiscard, settingsConfirmOpen, userSettingsDirty])

  return useMemo(() => ({
    currentUser,
    openProfile,
    openOwnerProfile,
    previewImage,
    previewAttachment,
    previewForwardedMessages,
    openPage,
    profile,
    profileHiddenScope,
    profileMaskedStatus,
    canMessage,
    friendAction,
    addProfileFriend,
    acceptProfileFriend,
    closeProfile,
    profileMessage,
    updateOwnStatus,
    preview,
    closePreview,
    attachmentPreview,
    onAttachmentPreviewOpenChange,
    forwardedPreview,
    onForwardedPreviewOpenChange,
    activePage,
    onActivePageOpenChange,
    editingProfile: userSettingsOpen,
    openUserSettings,
    onUserSettingsOpenChange,
    userSettingsProps,
    userSettingsDiscardDialog,
    pendingAvatarCrop: pendingAvatarCropProps,
  }), [
    acceptProfileFriend,
    activePage,
    addProfileFriend,
    attachmentPreview,
    canMessage,
    closePreview,
    closeProfile,
    currentUser,
    forwardedPreview,
    friendAction,
    onActivePageOpenChange,
    onAttachmentPreviewOpenChange,
    onForwardedPreviewOpenChange,
    onUserSettingsOpenChange,
    openOwnerProfile,
    openPage,
    openProfile,
    openUserSettings,
    pendingAvatarCropProps,
    preview,
    previewAttachment,
    previewForwardedMessages,
    previewImage,
    profile,
    profileHiddenScope,
    profileMaskedStatus,
    profileMessage,
    updateOwnStatus,
    userSettingsDiscardDialog,
    userSettingsOpen,
    userSettingsProps,
  ])
}
