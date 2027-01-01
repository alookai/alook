"use client"

import * as m from "#paraglide/messages"
import {
  community_settings_err_cannot_block_self,
} from "#paraglide/messages/community_settings_err_cannot_block_self"
import { community_social_friends_load_failed } from "#paraglide/messages/community_social_friends_load_failed"
import { useContext, useRef } from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { ConversationResolutionErrorFrame } from "@/components/community/channels/conversation-resolution-error-frame"
import { FriendsPage } from "@/components/community/social/friends-page"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { findCachedActiveDmId } from "@/lib/community/channels/dm-cache"
import { useFriends } from "@/hooks/community/use-friends"
import { useUiHandlers } from "@/stores/community"
import {
  useSendFriendRequest,
  useAcceptFriendRequest,
  useRejectFriendRequest,
  useCancelBotFriendRequest,
  useRemoveFriend,
  useBlockUser,
  useUnblockUser,
  useCreateOrGetDm,
} from "@/hooks/community/mutations"
import { toast } from "sonner"
import { toastApiError, type FeatureErrorMap } from "@/lib/api/client"
import { FRIENDS_ERROR_MAP } from "@/lib/community/social/social-error-map"

const BLOCK_USER_ERROR_MAP: FeatureErrorMap = {
  cannot_block_self: () => community_settings_err_cannot_block_self(),
}

export default function MeFriendsPage() {
  const { router, searchParams } = useCommunityModuleLocation()
  const queryClient = useContext(QueryClientContext)
  const navigation = useContext(CommunityRouteContext)?.navigation
  const dmOpenSeqRef = useRef(0)
  const activeTab = searchParams.get("tab") === "new" ? "new" : "all"
  const { friends, pending, blocked, isDisplayReady, isInitialError, error: friendsError, isFetching, refetch } = useFriends({ enabled: false })
  const uiHandlers = useUiHandlers()


  const sendFriendRequest = useSendFriendRequest()
  const acceptFriendRequest = useAcceptFriendRequest()
  const rejectFriendRequest = useRejectFriendRequest()
  const cancelBotFriendRequest = useCancelBotFriendRequest()
  const removeFriend = useRemoveFriend()
  const blockUser = useBlockUser()
  const unblockUser = useUnblockUser()
  const createOrGetDm = useCreateOrGetDm()

  if (isInitialError) {
    return (
      <ConversationResolutionErrorFrame
        title={community_social_friends_load_failed()}
        source="friends"
        error={friendsError}
        retrying={isFetching}
        onRetry={() => {
          void refetch({ cancelRefetch: false })
        }}
      />
    )
  }

  return (
    <FriendsPage
      friends={friends}
      pending={pending}
      blocked={blocked}
      loading={!isDisplayReady}
      activeTab={activeTab}
      onActiveTabChange={(tab) => {
        router.replace(tab === "new" ? "/c/me/friends?tab=new" : "/c/me/friends")
      }}
      onOpenProfile={(name, event, discriminator, userId) => {
        uiHandlers.openProfile?.(name, event, discriminator, userId)
      }}
      onBack={() => uiHandlers.goBackMobile?.()}
      onAccept={async (id) => {
        try {
          await acceptFriendRequest.mutateAsync({ friendshipId: id })
          toast(m.community_shell_profile_friend_accepted())
        } catch (error) {
          toastApiError(error, m.community_shell_profile_accept_failed(), { map: FRIENDS_ERROR_MAP })
          throw error
        }
      }}
      onReject={async (id) => {
        try {
          await rejectFriendRequest.mutateAsync({ friendshipId: id })
        } catch (error) {
          toastApiError(error, m.community_social_friends_reject_failed(), { map: FRIENDS_ERROR_MAP })
          throw error
        }
      }}
      onCancelRequest={({ id }) =>
        // Unified after migration 0065 — outgoing pendings (own or the owner's
        // bots') are real community_friendship rows cancelled via DELETE.
        cancelBotFriendRequest.mutate(
          { requestId: id },
          {
            onError: (e) => toastApiError(e, m.community_social_friends_cancel_failed(), {
              map: FRIENDS_ERROR_MAP,
            }),
          },
        )
      }
      onUnblock={(id) =>
        unblockUser.mutate(
          { userId: id },
          {
            onSuccess: () => toast(m.community_social_friends_user_unblocked()),
            onError: (e) => toastApiError(e, m.community_social_friends_unblock_failed()),
          },
        )
      }
      onSendRequest={async ({ userId, username }) => {
        try {
          await sendFriendRequest.mutateAsync({ userId, username })
          toast(m.community_shell_profile_friend_sent())
          return true
        } catch (e) {
          toastApiError(e, m.community_shell_profile_friend_send_failed(), { map: FRIENDS_ERROR_MAP })
          return false
        }
      }}
      onRemoveFriend={async (id) => {
        try {
          await removeFriend.mutateAsync({ friendshipId: id })
          toast(m.community_social_friends_removed())
        } catch (e) {
          toastApiError(e, m.community_social_friends_remove_failed(), { map: FRIENDS_ERROR_MAP })
          throw e
        }
      }}
      onBlock={(id) =>
        blockUser.mutate(
          { userId: id },
          {
            onSuccess: () => toast(m.community_social_friends_user_blocked()),
            onError: (e) =>
              toastApiError(e, m.community_social_friends_block_failed(), {
                map: BLOCK_USER_ERROR_MAP,
              }),
          },
        )
      }
      onDm={async (userId) => {
        const requestId = ++dmOpenSeqRef.current
        uiHandlers.cancelPendingNavigation?.()
        const intentCurrent = navigation?.captureIntent() ?? (() => true)
        const isCurrent = () => dmOpenSeqRef.current === requestId && intentCurrent()
        const cachedDmId = queryClient ? findCachedActiveDmId(queryClient, userId) : null
        if (cachedDmId) {
          uiHandlers.navigatePath?.(`/c/me/${cachedDmId}`)
          return
        }
        try {
          const data = await createOrGetDm.mutateAsync({ userId })
          if (!isCurrent()) return
          if (data.conversation.id) uiHandlers.navigatePath?.(`/c/me/${data.conversation.id}`)
        } catch (e) {
          if (!isCurrent()) return
          toastApiError(e, m.community_shell_profile_dm_open_failed())
        }
      }}
    />
  )
}
