"use client"

import { overlayLoad } from "@/lib/overlay-load"
import { memo, useCallback, useId, useState, type ReactNode } from "react"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { toast } from "sonner"
import { discoverDocumentUpdate } from "@/lib/business-schema-lifecycle"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { Breakpoint } from "@/hooks/use-mobile"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useMobileShareInGate } from "@/hooks/community/use-mobile-share-in-gate"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { useDesktopOnboardingCompleted } from "@/lib/community/desktop-onboarding"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { SettingsDialogSkeleton } from "../settings/settings-dialog-skeleton"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"
import { QuickSwitcherDialog } from "./quick-switcher-dialog"
import { WebDesktopDownloadPrompt } from "./web-desktop-download-dialog"
import { LazyOpenArtifactSheet as OpenArtifactSheet } from "../messages/media/open-artifact-lazy"
import { LazyProfileCard as ProfileCard } from "../social/profile-card-lazy"
import type { useShellProfileController } from "./user-bar/use-shell-profile-controller"
import type { ResolvedThemeScope } from "@/lib/theme/pack-contract"
import { ThemeScopeProvider } from "@/lib/theme/theme-scope"

import { LazyUserSettings as UserSettings } from "../settings/user-settings-lazy"
import {
  attachmentPreviewSheetLazy,
  forwardedMessagesSheetLazy,
  imageLightboxLazy,
} from "./media-overlays-lazy"

const AttachmentPreviewSheet = attachmentPreviewSheetLazy.Component
const ForwardedMessagesSheet = forwardedMessagesSheetLazy.Component
const ImageCropDialog = createPreloadableLazy(
  () => import("../image-crop-dialog").then((m) => m.ImageCropDialog),
).Component
const ShareInTargetPickerDialog = createPreloadableLazy(
  () => import("./shell-overlays-bundle").then((m) => m.ShareInTargetPickerDialog),
).Component
const LazyDesktopOnboardingPrompt = createPreloadableLazy(
  () => import("./shell-overlays-bundle").then((m) => m.DesktopOnboardingPrompt),
  undefined,
  { label: "desktop setup", silent: true },
).Component

function LazyDesktopOnboardingGate({
  accountId,
  hasActiveShellOverlay,
}: {
  accountId: string
  hasActiveShellOverlay: boolean
}) {
  const hydratedClient = useHydratedClient()
  const isPreview = useCommunityPreviewNavigation()
  const registry = useOptionalCommunityDbRegistry()
  const desktopCompleted = useDesktopOnboardingCompleted(accountId)
  const [desktopActivatedFor, setDesktopActivatedFor] = useState<string | null>(null)

  if (!hydratedClient || isPreview || !registry) return null

  const showDesktop = isTauri() && isDesktop() && (!desktopCompleted || desktopActivatedFor === accountId)
  if (showDesktop && desktopActivatedFor !== accountId) setDesktopActivatedFor(accountId)
  else if (!showDesktop && desktopActivatedFor !== null) setDesktopActivatedFor(null)

  if (!showDesktop) return null
  return (
    <LazyDesktopOnboardingPrompt
      loadControl={{ active: true }}
      accountId={accountId}
      hasActiveShellOverlay={hasActiveShellOverlay}
    />
  )
}

type ProfileController = ReturnType<typeof useShellProfileController>

type ShellFrameOverlaysProps = {
  controller: ProfileController
  breakpoint: Breakpoint
  extraDialogs?: ReactNode
  suppressProfileCard?: boolean
  serverThemeScope?: ResolvedThemeScope | null
}

function areOverlaysPropsEqual(prev: ShellFrameOverlaysProps, next: ShellFrameOverlaysProps): boolean {
  if (
    prev.breakpoint !== next.breakpoint
    || prev.extraDialogs !== next.extraDialogs
    || prev.suppressProfileCard !== next.suppressProfileCard
    || prev.serverThemeScope !== next.serverThemeScope
  ) {
    return false
  }
  const a = prev.controller
  const b = next.controller
  if (a === b) return true
  const aPending = a.friendAction && "pending" in a.friendAction ? a.friendAction.pending : undefined
  const bPending = b.friendAction && "pending" in b.friendAction ? b.friendAction.pending : undefined
  return (
    a.currentUser === b.currentUser
    && a.profile === b.profile
    && a.preview === b.preview
    && a.attachmentPreview === b.attachmentPreview
    && a.forwardedPreview === b.forwardedPreview
    && a.activePage === b.activePage
    && a.editingProfile === b.editingProfile
    && a.pendingAvatarCrop?.imageSrc === b.pendingAvatarCrop?.imageSrc
    && a.userSettingsDiscardDialog?.open === b.userSettingsDiscardDialog?.open
    && a.userSettingsProps.initialTab === b.userSettingsProps.initialTab
    && a.canMessage === b.canMessage
    && a.friendAction?.status === b.friendAction?.status
    && aPending === bPending
    && a.profileHiddenScope === b.profileHiddenScope
    && a.profileMaskedStatus === b.profileMaskedStatus
  )
}

export const ShellFrameOverlays = memo(function ShellFrameOverlays({
  controller,
  breakpoint,
  extraDialogs,
  suppressProfileCard = false,
  serverThemeScope = null,
}: ShellFrameOverlaysProps) {
  const settingsTitleId = useId()
  const { profile, currentUser } = controller
  const pendingAvatarCrop = controller.pendingAvatarCrop
  const { preview, closePreview } = controller
  const handlePreviewError = useCallback(() => {
    closePreview()
    toast.error("Couldn’t load the image preview. Open the image to try again.")
    void discoverDocumentUpdate({ reloadIfClean: true, force: true })
  }, [closePreview])
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false)
  const shareIn = useMobileShareInGate(currentUser.id)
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
    || quickSwitcherOpen
    || shareIn.pendingBatch,
  )
  const handleForwardedPreviewOpenChange = (open: boolean) => {
    if (!open && hasOverlayAboveForwarded) return
    controller.onForwardedPreviewOpenChange(open)
  }
  return (
    <>
      <ThemeScopeProvider scope={serverThemeScope} mountPortalHost>
        <div className="pointer-events-none fixed top-0 left-0 size-0" style={{ contain: "strict" }}>
          {profile && !suppressProfileCard && (
            <ProfileCard
              loadControl={overlayLoad(controller.closeProfile)}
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
              hiddenScope={controller.profileHiddenScope}
              maskedStatus={controller.profileMaskedStatus}
            />
          )}
        </div>
        <imageLightboxLazy.Component
          loadControl={{ ...overlayLoad(closePreview, Boolean(preview)), onFailure: handlePreviewError, scope: preview?.key }}
          image={preview}
          onClose={closePreview}
        />
        <AttachmentPreviewSheet
          loadControl={overlayLoad(() => controller.onAttachmentPreviewOpenChange(false), !!controller.attachmentPreview)}
          attachment={controller.attachmentPreview}
          open={!!controller.attachmentPreview}
          onOpenChange={controller.onAttachmentPreviewOpenChange}
        />
        <ForwardedMessagesSheet
          loadControl={overlayLoad(() => handleForwardedPreviewOpenChange(false), !!controller.forwardedPreview)}
          target={controller.forwardedPreview}
          open={!!controller.forwardedPreview}
          onOpenChange={handleForwardedPreviewOpenChange}
          onOpenProfile={controller.openProfile}
          onPreviewImage={controller.previewImage}
          onPreviewAttachment={controller.previewAttachment}
          onOpenPage={controller.openPage}
        />
        <OpenArtifactSheet
          loadControl={overlayLoad(() => controller.onActivePageOpenChange(false), !!controller.activePage)}
          page={controller.activePage}
          open={!!controller.activePage}
          onOpenChange={controller.onActivePageOpenChange}
        />
      </ThemeScopeProvider>
      <Dialog
        open={controller.editingProfile}
        onOpenChange={controller.onUserSettingsOpenChange}
        // /c locks viewport scroll in CSS; trap-focus avoids Base UI's html/body MutationObserver on theme switch.
        modal={breakpoint === "mobile" || "trap-focus"}
      >
        <DialogContent
          data-alook="settings-dialog"
          className="flex h-full max-h-full w-full max-w-none flex-col gap-0 overflow-hidden rounded-none p-0 sm:h-[calc(100%-4rem)] sm:max-h-180 sm:w-[calc(100%-4rem)] sm:max-w-4xl sm:rounded-xl"
          showCloseButton={false}
          aria-labelledby={settingsTitleId}
        >
          <UserSettings
            loadControl={{
              active: controller.editingProfile,
              dismiss: () => controller.onUserSettingsOpenChange(false),
              fallback: (
                <SettingsDialogSkeleton
                  onClose={() => controller.onUserSettingsOpenChange(false)}
                  titleId={settingsTitleId}
                  label="User settings"
                />
              ),
            }}
            {...controller.userSettingsProps}
            titleId={settingsTitleId}
          />
        </DialogContent>
      </Dialog>
      {controller.userSettingsDiscardDialog && (
        <UnsavedChangesDialog {...controller.userSettingsDiscardDialog} />
      )}
      {pendingAvatarCrop && (
        <ImageCropDialog
          loadControl={overlayLoad(pendingAvatarCrop.onCancel)}
          {...pendingAvatarCrop}
          maskShape="circle"
        />
      )}
      {extraDialogs}
      {shareIn.pendingBatch && (
        <ShareInTargetPickerDialog
          key={shareIn.pendingBatch.batchId}
          loadControl={overlayLoad(() => {
            if (shareIn.pendingBatch) void shareIn.discardBatch(shareIn.pendingBatch.batchId)
          })}
          open
          batch={shareIn.pendingBatch}
          author={{
            id: currentUser.id,
            name: currentUser.name,
            avatar: currentUser.avatar,
          }}
          onComplete={shareIn.completeBatch}
          onDiscard={shareIn.discardBatch}
        />
      )}
      <QuickSwitcherDialog onOpenChange={setQuickSwitcherOpen} />
      <WebDesktopDownloadPrompt
        accountId={currentUser.id}
        breakpoint={breakpoint}
        hasActiveShellOverlay={hasActiveShellOverlay}
      />
      <LazyDesktopOnboardingGate
        accountId={currentUser.id}
        hasActiveShellOverlay={hasActiveShellOverlay}
      />
    </>
  )
}, areOverlaysPropsEqual)
