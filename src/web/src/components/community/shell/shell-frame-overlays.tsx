"use client"

import {
  community_shell_image_preview_load_failed,
} from "#paraglide/messages/community_shell_image_preview_load_failed"
import {
  legal_privacy_delete_step_1_user_settings,
} from "#paraglide/messages/legal_privacy_delete_step_1_user_settings"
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
import { useDesktopOnboardingCompleted } from "@/lib/community/desktop-onboarding-bridge"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { SettingsDialogSkeleton } from "../settings/settings-dialog-skeleton"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"
import { QuickSwitcherDialog } from "./quick-switcher-dialog"
import { WebDesktopDownloadPrompt } from "./web-desktop-download-prompt-gate"
import { FeatureSpotlightGate } from "../feature-spotlight/feature-spotlight-gate"
import { LazyOpenArtifactSheet as OpenArtifactSheet } from "../messages/media/open-artifact-lazy"
import { LazyProfileCard as ProfileCard } from "../social/profile-card-lazy"
import type { useShellProfileController } from "./user-bar/use-shell-profile-controller"
import type { ResolvedThemeScope } from "@/lib/theme/pack-contract"
import { ThemeScopeProvider } from "@/lib/theme/theme-scope"

import { LazyUserSettings as UserSettings } from "../settings/user-settings-lazy"
import { LazyImageCropDialog } from "../image-crop-dialog-lazy"
import {
  attachmentPreviewSheetLazy,
  forwardedMessagesSheetLazy,
  imageLightboxLazy,
} from "./media-overlays-lazy"

const AttachmentPreviewSheet = attachmentPreviewSheetLazy.Component
const ForwardedMessagesSheet = forwardedMessagesSheetLazy.Component
const ShareInTargetPickerDialog = createPreloadableLazy(
  () => import("./shell-overlays-bundle").then((m) => m.ShareInTargetPickerDialog),
).Component
const LazyDesktopOnboardingPrompt = createPreloadableLazy(
  () => import("./shell-overlays-bundle").then((m) => m.DesktopOnboardingPrompt),
  undefined,
  { stage: "desktop setup", silent: true },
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
    toast.error(community_shell_image_preview_load_failed())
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
                  label={legal_privacy_delete_step_1_user_settings()}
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
        <LazyImageCropDialog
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
      <FeatureSpotlightGate
        accountId={currentUser.id}
        breakpoint={breakpoint}
        hasActiveShellOverlay={hasActiveShellOverlay}
      />
    </>
  )
})
