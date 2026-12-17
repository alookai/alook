"use client"

import { createElement, useCallback, useId, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { Breakpoint } from "@/hooks/use-mobile"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { QuickSwitcherDialog } from "./quick-switcher-dialog"
import { DesktopOnboardingPrompt } from "./desktop-onboarding-dialog"
import { WebDesktopDownloadPrompt } from "./web-desktop-download-dialog"
import { LazyOpenArtifactSheet as OpenArtifactSheet } from "../messages/media/open-artifact-lazy"
import { LazyProfileCard as ProfileCard } from "../social/profile-card-lazy"
import type { useShellProfileController } from "./user-bar/use-shell-profile-controller"
import type { ResolvedThemeScope } from "@/lib/theme/pack-contract"
import { ThemeScopeProvider } from "@/lib/theme/theme-scope"

const loadShellOverlaysBundle = () => import("./shell-overlays-bundle")

const UserSettings = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.UserSettings),
).Component
const imageLightboxLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.ImageLightbox),
)
const AttachmentPreviewSheet = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.AttachmentPreviewSheet),
).Component
const ForwardedMessagesSheet = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.ForwardedMessagesSheet),
).Component
const ImageCropDialog = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.ImageCropDialog),
).Component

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
  const { preview, closePreview } = controller
  const handlePreviewError = useCallback(() => {
    closePreview()
    toast.error("Couldn’t load the image preview. Open the image to try again.")
  }, [closePreview])
  const ImageLightbox = imageLightboxLazy.useLoad(Boolean(preview), handlePreviewError)
  const nextPreview = everOpened.preview || Boolean(preview && ImageLightbox)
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
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false)
  const hasOverlayAboveForwarded = Boolean(
    controller.activePage || controller.attachmentPreview || controller.preview,
  )
  const hasActiveShellOverlay = Boolean(
    controller.editingProfile
    || controller.preview
    || controller.attachmentPreview
    || controller.forwardedPreview
    || controller.activePage
    || pendingAvatarCrop
    || controller.userSettingsDiscardDialog
    || (profile && !suppressProfileCard)
    || quickSwitcherOpen,
  )
  const handleForwardedPreviewOpenChange = (open: boolean) => {
    if (!open && hasOverlayAboveForwarded) return
    controller.onForwardedPreviewOpenChange(open)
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
            hiddenInServer={controller.profileHiddenInServer}
            maskedStatus={controller.profileMaskedStatus}
          />
        )}
        {nextPreview && ImageLightbox && createElement(ImageLightbox, { image: preview, onClose: closePreview })}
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
            onOpenChange={handleForwardedPreviewOpenChange}
            onOpenProfile={controller.openProfile}
            onPreviewImage={controller.previewImage}
            onPreviewAttachment={controller.previewAttachment}
            onOpenPage={controller.openPage}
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
      <QuickSwitcherDialog onOpenChange={setQuickSwitcherOpen} />
      <WebDesktopDownloadPrompt
        accountId={currentUser.id}
        breakpoint={breakpoint}
        hasActiveShellOverlay={hasActiveShellOverlay}
      />
      <DesktopOnboardingPrompt
        accountId={currentUser.id}
        hasActiveShellOverlay={hasActiveShellOverlay}
      />
    </>
  )
}
