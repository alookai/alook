"use client"

import * as m from "#paraglide/messages"
import { community_shell_rail_server_settings } from "#paraglide/messages/community_shell_rail_server_settings"
import { useCallback, type MouseEvent } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import type { ServerDefaultNotificationLevel, ServerPolicyScope } from "@alook/shared"
import { canManageServer, isServerOwner } from "@alook/shared/utils/community-roles"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import {
  resolveServerNotificationDisplayLevel,
  useNotificationSettings,
} from "@/hooks/community/use-notification-settings"
import { useServerMembers } from "@/hooks/community/use-server-members"
import { serverProjectedQueryFn, useServer, useViewerServerRole } from "@/hooks/community/use-servers"
import {
  useBanMember,
  useDeleteServer,
  useKickMember,
  useRevokeInvite,
  useSetMemberRole,
  useSetServerNotifLevel,
  useTransferServerOwnership,
  useUnbanMember,
  useUpdateServer,
  useUploadServerIcon,
} from "@/hooks/community/mutations"
import { useOwnedImageCropTask } from "@/hooks/community/use-owned-image-crop-task"
import { useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { toastApiError } from "@/lib/api/client"
import { copyTextToClipboard } from "@/lib/clipboard"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { readCommunityServerRailServers } from "@/lib/community-db/server-rail"
import { claimOwnerServerDeleteNavigation } from "@/lib/community/channels/eject-server"
import { getServerDirectoryWindow } from "@/lib/community/channels/server-directory-window"
import { clearLastChannel, getLastChannel, pickServerLandingHref } from "@/lib/community/navigation/last-channel"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { INVITE_ERROR_MAP } from "@/lib/community/social/social-error-map"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { LazyImageCropDialog } from "../image-crop-dialog-lazy"
import { SettingsDialogSkeleton } from "../settings/settings-dialog-skeleton"
import { useServerSettingsEditor } from "../settings/server-settings-editor"
import { LazyServerSettings as ServerSettings } from "../settings/server-settings-lazy"
import type { SettingsSection } from "../settings/settings-types"
import { useCommunityRouteFrame } from "./community-route-context"

export interface ServerSettingsHostProps {
  serverId: string
  currentServer: ReturnType<typeof useServer>["server"]
  settingsAdmitted: boolean
  settingsSection: SettingsSection
  setSettingsSection: (section: SettingsSection) => void
  onCloseSettings: () => void
  ownerDeleteRouteToken:
    | NonNullable<ReturnType<typeof useCommunityRouteFrame>["ownerDeleteRouteScope"]>["token"]
    | undefined
  cancelPendingNavigation: () => void
}

export function ServerSettingsHost({
  serverId,
  currentServer,
  settingsAdmitted,
  settingsSection,
  setSettingsSection,
  onCloseSettings,
  ownerDeleteRouteToken,
  cancelPendingNavigation,
}: ServerSettingsHostProps) {
  const { navigation } = useCommunityRouteFrame()
  const queryClient = useQueryClient()
  const communityDb = useOptionalCommunityDbRegistry()
  const router = useRouter()
  const currentUser = useCurrentUser()
  const currentUserId = currentUser.id
  const role = useViewerServerRole(serverId, currentUserId)
  const isAdmin = canManageServer(role)
  const isOwner = isServerOwner(role)
  const notifs = useNotificationSettings(false)
  const notifLevel = resolveServerNotificationDisplayLevel(
    notifs.server[serverId],
    currentServer?.defaultNotificationLevel,
  )
  const hasServerNotificationOverride = Boolean(notifs.server[serverId])
  const membersHook = useServerMembers(settingsAdmitted && isAdmin ? serverId : null)
  const openProfile = useCallback(
    (name: string, e: MouseEvent, discriminator?: string, userId?: string) => {
      getCommunityRuntime(queryClient).ui.get().uiHandlers.openProfile?.(name, e, discriminator, userId)
    },
    [queryClient],
  )
  const serverDestination = useCallback(async (id: string) => {
    const lastChannel = getLastChannel(id)
    const read = () => communityDb
      ? Array.from(communityDb.collections.channels.values())
          .filter((channel) => channel.serverId === id && channel.type !== "thread" && !channel.pending)
          .map((channel) => channel.id)
      : []
    if (!getServerDirectoryWindow(communityDb, id) && !lastChannel && read().length === 0) {
      try {
        await queryClient.query({
          queryKey: communityKeys.server(id),
          queryFn: ({ signal }) => serverProjectedQueryFn(queryClient, id, signal)(),
          staleTime: Infinity,
          select: undefined,
        })
      } catch {}
    }
    return pickServerLandingHref(id, read(), lastChannel)
  }, [communityDb, queryClient])
  const deleteServerMut = useDeleteServer({
    routeToken: ownerDeleteRouteToken,
    onSuccess: ({ serverId: deletedServerId, isUiCurrent }, { needsNavigation }) => {
      if (isUiCurrent?.()) toast(m.community_shell_sidebar_server_deleted())
      clearLastChannel(deletedServerId)
      if (!needsNavigation || !ownerDeleteRouteToken) return
      void (async () => {
        const survivor = readCommunityServerRailServers(communityDb!).find((server) => server.id !== deletedServerId)
        const destination = survivor
          ? await serverDestination(survivor.id)
          : "/c/me"
        if (!isUiCurrent?.()) return
        if (!claimOwnerServerDeleteNavigation(
          queryClient,
          deletedServerId,
          ownerDeleteRouteToken,
          destination,
        )) return
        cancelPendingNavigation()
        router.replace(destination)
      })()
    },
    onError: (error, { isUiCurrent }) => {
      if (isUiCurrent?.()) {
        toastApiError(error, m.community_shell_sidebar_server_delete_failed(), () => {
          if (!isUiCurrent?.()) throw new DOMException("Retired delete navigation", "AbortError")
        })
      }
    },
  })
  const updateServerMut = useUpdateServer()
  const transferServerOwnershipMut = useTransferServerOwnership()
  const uploadServerIconMut = useUploadServerIcon()
  const setServerNotifMut = useSetServerNotifLevel()
  const setMemberRoleMut = useSetMemberRole()
  const kickMemberMut = useKickMember()
  const banMemberMut = useBanMember()
  const unbanMemberMut = useUnbanMember()
  const revokeInviteMut = useRevokeInvite()

  const settingsView = useCommunityViewSource("server-settings:" + serverId, settingsAdmitted)
  const uploadServerIconMutate = uploadServerIconMut.mutate
  const onCommitIconCrop = useCallback<Parameters<typeof useOwnedImageCropTask>[0]["onCommit"]>((
    file,
    assertActive,
  ) => {
    uploadServerIconMutate(
      { serverId, file, assertActive },
      {
        onSuccess: () => {
          if (!assertActive.isOwnerCurrent()) return
          toast(m.community_shell_sidebar_icon_updated())
        },
        onError: (e) => toastApiError(e, m.community_shell_sidebar_icon_upload_failed(), assertActive),
      },
    )
  }, [serverId, uploadServerIconMutate])
  const iconCrop = useOwnedImageCropTask({ source: settingsView, onCommit: onCommitIconCrop })

  const closeSettings = () => {
    settingsView.retire()
    onCloseSettings()
  }
  const settingsEditor = useServerSettingsEditor({
    serverId,
    open: settingsAdmitted && isAdmin,
    name: currentServer?.name ?? "",
    desc: currentServer?.description ?? "",
    onSave: async (name, desc) => { await updateServerMut.mutateAsync({ serverId, name, description: desc }) },
  })
  const settingsCloseGuard = useUnsavedCloseGuard({
    open: settingsAdmitted,
    dirty: isAdmin && settingsEditor.dirty,
    disabled: settingsEditor.pending,
    onClose: closeSettings,
  })

  const toastIfActive = (assert: () => void, message: string) => {
    try {
      assert()
      toast(message)
    } catch {}
  }

  return (
    <>
      <Dialog open={settingsAdmitted} onOpenChange={settingsCloseGuard.onOpenChange}>
        <DialogContent
          data-alook="settings-dialog"
          className={[
            "flex h-full max-h-full w-full max-w-none flex-col gap-0 overflow-hidden rounded-none p-0",
            "sm:h-[calc(100%-4rem)] sm:max-h-180 sm:w-[calc(100%-4rem)] sm:max-w-4xl sm:rounded-xl",
          ].join(" ")}
          showCloseButton={false}
        >
          <ServerSettings
            loadControl={{
              active: settingsAdmitted,
              dismiss: () => settingsCloseGuard.requestClose(),
              fallback: (
                <SettingsDialogSkeleton
                  onClose={() => settingsCloseGuard.requestClose()}
                  label={community_shell_rail_server_settings()}
                />
              ),
            }}
            isAdmin={isAdmin}
            isOwner={isOwner}
            myRole={role}
            currentUserId={currentUserId}
            invitePolicy={currentServer?.invitePolicy ?? "everyone"}
            privateChannelCreatePolicy={currentServer?.privateChannelCreatePolicy ?? "everyone"}
            defaultNotificationLevel={currentServer?.defaultNotificationLevel ?? "all"}
            notificationLevel={notifLevel}
            hasServerNotificationOverride={hasServerNotificationOverride}
            onSetNotificationLevel={(level) => setServerNotifMut.mutate({ serverId, level }, {
              onError: (e) => toastApiError(e, m.community_shell_sidebar_notif_update_failed()),
            })}
            savingPolicy={updateServerMut.isPending}
            savingTheme={updateServerMut.isPending}
            transferPending={transferServerOwnershipMut.isPending}
            serverTheme={currentServer?.theme ?? null}
            onUpdateTheme={(theme) => {
              const assert = settingsView.capture()
              updateServerMut.mutate({ serverId, theme }, {
                onSuccess: () => toastIfActive(
                  assert,
                  theme ? m.community_shell_sidebar_theme_updated() : m.community_shell_sidebar_theme_reset(),
                ),
                onError: (e) => toastApiError(e, m.community_shell_sidebar_theme_update_failed(), assert),
              })
            }}
            onUpdatePolicies={(patch: {
              invitePolicy?: ServerPolicyScope
              privateChannelCreatePolicy?: ServerPolicyScope
              defaultNotificationLevel?: ServerDefaultNotificationLevel
            }) => {
              const assert = settingsView.capture()
              updateServerMut.mutate({ serverId, ...patch }, {
                onSuccess: () => toastIfActive(assert, m.community_shell_sidebar_trust_updated()),
                onError: (e) => toastApiError(e, m.community_shell_sidebar_trust_update_failed(), assert),
              })
            }}
            onTransferOwnership={(targetUserId, targetName) => {
              const assert = settingsView.capture()
              transferServerOwnershipMut.mutate({ serverId, targetUserId }, {
                onSuccess: () => toastIfActive(
                  assert,
                  m.community_shell_sidebar_ownership_transferred({ name: targetName }),
                ),
                onError: (e) =>
                  toastApiError(e, m.community_shell_sidebar_ownership_transfer_failed(), assert),
              })
            }}
            section={settingsSection}
            setSection={setSettingsSection}
            guardClose={false}
            onClose={() => settingsCloseGuard.requestClose()}
            serverId={serverId}
            serverName={currentServer?.name ?? ""}
            serverIcon={currentServer?.icon ?? null}
            members={membersHook.members}
            membersLoading={membersHook.loading}
            membersKnown={membersHook.displayReady}
            membersFailed={membersHook.failed || membersHook.refreshFailed}
            membersError={membersHook.error}
            membersRefreshing={membersHook.refreshing}
            onRetryMembers={membersHook.refresh}
            membersLoadingMore={membersHook.loadingMore}
            membersHasMore={membersHook.hasMore}
            membersTotal={membersHook.total}
            onLoadMoreMembers={membersHook.loadMore}
            onSearchMembers={membersHook.searchMembers}
            onKickMember={membersHook.observed ? (memberId) => {
              if (!membersHook.isCurrentRead()) return
              const assert = settingsView.capture()
              kickMemberMut.mutate({ serverId, memberId, assertActive: assert }, {
                onSuccess: () => toastIfActive(assert, m.community_shell_sidebar_member_removed()),
                onError: (e) => toastApiError(e, m.community_shell_sidebar_remove_member_failed(), assert),
              })
            } : undefined}
            onBanMember={membersHook.observed ? (memberId, userId, reason) => {
              if (!membersHook.isCurrentRead()) return
              const assert = settingsView.capture()
              banMemberMut.mutate({ serverId, memberId, userId, reason, assertActive: assert }, {
                onSuccess: () => toastIfActive(assert, m.community_shell_sidebar_member_banned()),
                onError: (e) => toastApiError(e, m.community_shell_sidebar_ban_member_failed(), assert),
              })
            } : undefined}
            onUnbanMember={(userId) => {
              const assert = settingsView.capture()
              unbanMemberMut.mutate({ serverId, userId, assertActive: assert }, {
                onSuccess: () => toastIfActive(assert, m.community_shell_sidebar_user_unbanned()),
                onError: (e) => toastApiError(e, m.community_shell_sidebar_unban_failed(), assert),
              })
            }}
            onSetRole={membersHook.observed ? (memberId, role) => {
              if (!membersHook.isCurrentRead()) return
              const assert = settingsView.capture()
              setMemberRoleMut.mutate({ serverId, memberId, role, assertActive: assert }, {
                onSuccess: () => toastIfActive(assert, m.community_shell_sidebar_role_updated()),
                onError: (e) => toastApiError(e, m.community_shell_sidebar_role_update_failed(), assert),
              })
            } : undefined}
            onRevokeInvite={(code) => {
              const assert = settingsView.capture()
              revokeInviteMut.mutate({ serverId, code, assertActive: assert }, {
                onSuccess: () => toastIfActive(assert, m.community_shell_sidebar_invite_disabled()),
                onError: (e) => toastApiError(e, m.community_shell_sidebar_invite_disable_failed(), {
                  assertActive: assert,
                  map: INVITE_ERROR_MAP,
                }),
              })
            }}
            onCopyInvite={(code) => {
              const assert = settingsView.capture()
              assert()
              void copyTextToClipboard(`${window.location.origin}/c/invite/${code}`).then(
                () => toastIfActive(assert, m.community_shell_sidebar_invite_copied()),
                (error) => toastApiError(error, m.community_shell_sidebar_invite_copy_failed(), assert),
              )
            }}
            onDeleteServer={async () => {
              closeSettings()
              deleteServerMut.mutate({ serverId, isUiCurrent: navigation.captureIntent() })
            }}
            onUploadIcon={iconCrop.selectFile}
            editor={settingsEditor}
            captureSaveFeedback={settingsView.capture}
            onOpenProfile={openProfile}
          />
        </DialogContent>
      </Dialog>
      {settingsEditor.dirty || settingsCloseGuard.confirmOpen ? (
        <UnsavedChangesDialog
          open={settingsCloseGuard.confirmOpen}
          onKeepEditing={settingsCloseGuard.cancelDiscard}
          onDiscard={settingsCloseGuard.confirmDiscard}
        />
      ) : null}
      {iconCrop.dialogProps && (
        <LazyImageCropDialog
          {...iconCrop.dialogProps}
          maskShape="square"
        />
      )}
    </>
  )
}
