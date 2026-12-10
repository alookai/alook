"use client"

import { useId, useState, type ReactNode } from "react"
import dynamic from "next/dynamic"
import type { Breakpoint } from "@/hooks/use-mobile"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { QuickSwitcherDialog } from "./quick-switcher-dialog"
import { LazyOpenArtifactSheet as OpenArtifactSheet } from "../messages/media/open-artifact-lazy"
import type { useShellProfileController } from "./user-bar/use-shell-profile-controller"
import type { ResolvedThemeScope } from "@/lib/theme/pack-contract"
import { ThemeScopeProvider } from "@/lib/theme/theme-scope"

const UserSettings = dynamic(
  () => import("../settings/user-settings").then((m) => m.UserSettings),
  { loading: () => null },
)
const ProfileCard = dynamic(
  () => import("../social/profile-card").then((m) => m.ProfileCard),
  { loading: () => null },
)
const ImageLightbox = dynamic(
  () => import("../messages/media/image-lightbox").then((m) => m.ImageLightbox),
  { loading: () => null },
)
const AttachmentPreviewSheet = dynamic(
  () => import("../messages/media/attachment-preview-sheet").then((m) => m.AttachmentPreviewSheet),
  { loading: () => null },
)
const ForwardedMessagesSheet = dynamic(
  () => import("../messages/forwarded-messages-sheet").then((m) => m.ForwardedMessagesSheet),
  { loading: () => null },
)
const ImageCropDialog = dynamic(
  () => import("../image-crop-dialog").then((m) => m.ImageCropDialog),
  { loading: () => null },
)

type ProfileController = ReturnType<typeof useShellProfileController>

export function ShellFrameOverlays({
  controller,
  breakpoint,
  extraDialogs,
  suppressProfileCard = false,
  serverThemeScope = null,
}: {
  controller: ProfileController
  breakpoint: Breakpoint
  extraDialogs?: ReactNode
  suppressProfileCard?: boolean
  serverThemeScope?: ResolvedThemeScope | null
}) {
  const settingsTitleId = useId()
  const { profile, currentUser } = controller
  const pendingAvatarCrop = controller.pendingAvatarCrop
  const [everOpened, setEverOpened] = useState({
    preview: false,
    attachment: false,
    forwarded: false,
    page: false,
    settings: false,
  })
  const nextPreview = everOpened.preview || Boolean(controller.preview)
  const nextAttachment = everOpened.attachment || Boolean(controller.attachmentPreview)
  const nextForwarded = everOpened.forwarded || Boolean(controller.forwardedPreview)
  const nextPage = everOpened.page || Boolean(controller.activePage)
  const nextSettings = everOpened.settings || controller.editingProfile
  if (
    nextPreview !== everOpened.preview
    || nextAttachment !== everOpened.attachment
    || nextForwarded !== everOpened.forwarded
    || nextPage !== everOpened.page
    || nextSettings !== everOpened.settings
  ) {
    setEverOpened({
      preview: nextPreview,
      attachment: nextAttachment,
      forwarded: nextForwarded,
      page: nextPage,
      settings: nextSettings,
    })
  }
  return (
    <>
      <ThemeScopeProvider scope={serverThemeScope} mountPortalHost={Boolean(serverThemeScope)}>
        {profile && !suppressProfileCard && (
          <ProfileCard
            key={`${profile.data.userId ?? profile.data.name}:${profile.x}:${profile.y}`}
            data={profile.data}
            x={profile.x}
            y={profile.y}
            bp={breakpoint}
            onClose={controller.closeProfile}
            onMessage={controller.profileMessage}
            canMessage={controller.canMessage}
            friendAction={controller.friendAction}
            onAddFriend={controller.addProfileFriend}
            onAcceptFriend={controller.acceptProfileFriend}
            isSelf={!!profile.data.userId && profile.data.userId === currentUser.id}
            onUpdateStatus={controller.updateOwnStatus}
            onOpenOwnerProfile={controller.openOwnerProfile}
            onOpenBotAudit={controller.openBotAudit}
          />
        )}
        {nextPreview && <ImageLightbox image={controller.preview} onClose={controller.closePreview} />}
        {nextAttachment && (
          <AttachmentPreviewSheet
            attachment={controller.attachmentPreview}
            open={!!controller.attachmentPreview}
            onOpenChange={controller.onAttachmentPreviewOpenChange}
          />
        )}
        {nextForwarded && (
          <ForwardedMessagesSheet
            target={controller.forwardedPreview}
            open={!!controller.forwardedPreview}
            onOpenChange={controller.onForwardedPreviewOpenChange}
            onOpenProfile={controller.openProfile}
            onPreviewImage={controller.previewImage}
            onPreviewAttachment={controller.previewAttachment}
          />
        )}
        {nextPage && (
          <OpenArtifactSheet
            page={controller.activePage}
            open={!!controller.activePage}
            onOpenChange={controller.onActivePageOpenChange}
          />
        )}
      </ThemeScopeProvider>
      <Dialog
        open={controller.editingProfile}
        onOpenChange={controller.onUserSettingsOpenChange}
      >
        <DialogContent
          data-alook="settings-dialog"
          className="flex h-full max-h-full w-full max-w-none flex-col gap-0 overflow-hidden rounded-none p-0 sm:h-[calc(100%-4rem)] sm:max-h-180 sm:w-[calc(100%-4rem)] sm:max-w-4xl sm:rounded-xl"
          showCloseButton={false}
          aria-labelledby={settingsTitleId}
        >
          {nextSettings && <UserSettings {...controller.userSettingsProps} titleId={settingsTitleId} />}
        </DialogContent>
      </Dialog>
      {controller.userSettingsDiscardDialog && (
        <UnsavedChangesDialog {...controller.userSettingsDiscardDialog} />
      )}
      {pendingAvatarCrop && (
        <ImageCropDialog
          {...pendingAvatarCrop}
          maskShape="circle"
        />
      )}
      {extraDialogs}
      <QuickSwitcherDialog />
    </>
  )
}
