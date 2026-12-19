"use client"

import { overlayLoad } from "@/lib/overlay-load"
import { useCallback, useId, useState, type ReactNode } from "react"
import { isDesktop, isTauri } from "@alook/shared"
import { toast } from "sonner"
import { discoverAndToastDocumentUpdate, hasAvailableDocumentUpdate } from "@/hooks/use-auto-reload-blocker"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { Breakpoint } from "@/hooks/use-mobile"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { SettingsDialogSkeleton } from "../settings/settings-dialog-skeleton"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"
import { QuickSwitcherDialog } from "./quick-switcher-dialog"
import { useDesktopLocalDaemonAutoRestart } from "@/hooks/community/use-desktop-local-daemon"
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
  undefined,
  { label: "settings" },
).Component
const imageLightboxLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.ImageLightbox),
  undefined,
  { label: "image preview" },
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

function DesktopLocalDaemonAutoRestartLive({ accountId }: { accountId: string }) {
  useDesktopLocalDaemonAutoRestart({ accountId })
  return null
}

function DesktopLocalDaemonAutoRestart({ accountId }: { accountId: string }) {
  const hydratedClient = useHydratedClient()
  const isPreview = useCommunityPreviewNavigation()
  const registry = useOptionalCommunityDbRegistry()
  if (!hydratedClient || isPreview || !registry || !isTauri() || !isDesktop()) return null
  return <DesktopLocalDaemonAutoRestartLive key={accountId} accountId={accountId} />
}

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
  const { preview, closePreview } = controller
  const handlePreviewError = useCallback(() => {
    if (hasAvailableDocumentUpdate()) return
    closePreview()
    toast.error("Couldn’t load the image preview. Open the image to try again.")
    discoverAndToastDocumentUpdate(toast, "alook-lightbox-update")
  }, [closePreview])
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
              hiddenInServer={controller.profileHiddenInServer}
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
      <QuickSwitcherDialog onOpenChange={setQuickSwitcherOpen} />
      <WebDesktopDownloadPrompt
        accountId={currentUser.id}
        breakpoint={breakpoint}
        hasActiveShellOverlay={hasActiveShellOverlay}
      />
      <DesktopLocalDaemonAutoRestart accountId={currentUser.id} />
      <DesktopOnboardingPrompt
        accountId={currentUser.id}
        hasActiveShellOverlay={hasActiveShellOverlay}
      />
    </>
  )
}
