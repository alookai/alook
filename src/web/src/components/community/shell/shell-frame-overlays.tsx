"use client"

import { useId, type ReactNode } from "react"
import type { Breakpoint } from "@/hooks/use-mobile"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { UserSettings } from "../settings/user-settings"
import { ProfileCard } from "../social/profile-card"
import { ImageLightbox } from "../messages/image-lightbox"
import { AttachmentPreviewSheet } from "../messages/attachment-preview-sheet"
import { OpenArtifactSheet } from "../messages/open-artifact-sheet"
import { ImageCropDialog } from "../image-crop-dialog"
import { QuickSwitcherDialog } from "./quick-switcher-dialog"
import type { useShellProfileController } from "./use-shell-profile-controller"

type ProfileController = ReturnType<typeof useShellProfileController>

export function ShellFrameOverlays({
  controller,
  breakpoint,
  extraDialogs,
  suppressProfileCard = false,
}: {
  controller: ProfileController
  breakpoint: Breakpoint
  extraDialogs?: ReactNode
  suppressProfileCard?: boolean
}) {
  const settingsTitleId = useId()
  const { profile, currentUser } = controller
  const pendingAvatarCrop = controller.pendingAvatarCrop
  return (
    <>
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
          isSelf={!!profile.data.userId && profile.data.userId === currentUser.id}
          onUpdateStatus={controller.updateOwnStatus}
          onOpenOwnerProfile={controller.openOwnerProfile}
          onOpenBotAudit={controller.openBotAudit}
        />
      )}
      <ImageLightbox image={controller.preview} onClose={controller.closePreview} />
      <AttachmentPreviewSheet
        attachment={controller.attachmentPreview}
        open={!!controller.attachmentPreview}
        onOpenChange={controller.onAttachmentPreviewOpenChange}
      />
      <OpenArtifactSheet
        page={controller.activePage}
        open={!!controller.activePage}
        onOpenChange={controller.onActivePageOpenChange}
      />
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
          <UserSettings {...controller.userSettingsProps} titleId={settingsTitleId} />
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
