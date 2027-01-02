"use client"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_clear } from "#paraglide/messages/common_action_clear"
import { common_notifications_aria } from "#paraglide/messages/common_notifications_aria"
import { community_bots_avatar_change_photo } from "#paraglide/messages/community_bots_avatar_change_photo"
import { community_settings_advanced_label } from "#paraglide/messages/community_settings_advanced_label"
import { community_settings_advanced_sections_aria } from "#paraglide/messages/community_settings_advanced_sections_aria"
import { community_settings_build_version } from "#paraglide/messages/community_settings_build_version"
import { community_settings_computer_use_tab } from "#paraglide/messages/community_settings_computer_use_tab"
import {
  community_settings_err_profile_about_too_long,
} from "#paraglide/messages/community_settings_err_profile_about_too_long"
import {
  community_settings_err_profile_name_invalid,
} from "#paraglide/messages/community_settings_err_profile_name_invalid"
import {
  community_settings_err_profile_status_too_long,
} from "#paraglide/messages/community_settings_err_profile_status_too_long"
import {
  community_machines_approve_sign_out,
} from "#paraglide/messages/community_machines_approve_sign_out"
import { community_settings_logout_busy } from "#paraglide/messages/community_settings_logout_busy"
import {
  community_settings_logout_confirm_desc,
} from "#paraglide/messages/community_settings_logout_confirm_desc"
import {
  community_settings_logout_confirm_title,
} from "#paraglide/messages/community_settings_logout_confirm_title"
import {
  community_shell_profile_logout_failed,
} from "#paraglide/messages/community_shell_profile_logout_failed"
import { community_settings_profile_about_label } from "#paraglide/messages/community_settings_profile_about_label"
import { community_settings_profile_about_placeholder } from "#paraglide/messages/community_settings_profile_about_placeholder"
import { community_settings_profile_delete_account_desc } from "#paraglide/messages/community_settings_profile_delete_account_desc"
import { community_settings_profile_name_aria } from "#paraglide/messages/community_settings_profile_name_aria"
import { community_settings_profile_name_placeholder } from "#paraglide/messages/community_settings_profile_name_placeholder"
import { community_settings_profile_status_label } from "#paraglide/messages/community_settings_profile_status_label"
import { community_settings_save_changes } from "#paraglide/messages/community_settings_save_changes"
import { community_settings_saved_label } from "#paraglide/messages/community_settings_saved_label"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { community_settings_startup_tab } from "#paraglide/messages/community_settings_startup_tab"
import { community_settings_storage_calculating } from "#paraglide/messages/community_settings_storage_calculating"
import { community_settings_storage_clear_images_aria } from "#paraglide/messages/community_settings_storage_clear_images_aria"
import { community_settings_storage_clear_temp_aria } from "#paraglide/messages/community_settings_storage_clear_temp_aria"
import { community_settings_storage_clear_temp_desc } from "#paraglide/messages/community_settings_storage_clear_temp_desc"
import { community_settings_storage_clear_temp_title } from "#paraglide/messages/community_settings_storage_clear_temp_title"
import { community_settings_storage_clear_theme_assets } from "#paraglide/messages/community_settings_storage_clear_theme_assets"
import { community_settings_storage_clearing } from "#paraglide/messages/community_settings_storage_clearing"
import { community_settings_storage_label } from "#paraglide/messages/community_settings_storage_label"
import { community_settings_storage_saved_images_desc } from "#paraglide/messages/community_settings_storage_saved_images_desc"
import { community_settings_storage_saved_images_label } from "#paraglide/messages/community_settings_storage_saved_images_label"
import { community_settings_storage_temp_files_desc } from "#paraglide/messages/community_settings_storage_temp_files_desc"
import { community_settings_storage_temp_files_label } from "#paraglide/messages/community_settings_storage_temp_files_label"
import { community_settings_storage_theme_assets_desc } from "#paraglide/messages/community_settings_storage_theme_assets_desc"
import { community_settings_storage_theme_assets_label } from "#paraglide/messages/community_settings_storage_theme_assets_label"
import { community_settings_tab_appearance } from "#paraglide/messages/community_settings_tab_appearance"
import { community_settings_tab_billing } from "#paraglide/messages/community_settings_tab_billing"
import {
  community_settings_user_save_profile_error,
} from "#paraglide/messages/community_settings_user_save_profile_error"
import {
  legal_privacy_delete_step_1_my_profile,
} from "#paraglide/messages/legal_privacy_delete_step_1_my_profile"
import {
  legal_privacy_delete_step_1_user_settings,
} from "#paraglide/messages/legal_privacy_delete_step_1_user_settings"
import { legal_privacy_title } from "#paraglide/messages/legal_privacy_title"
import { legal_terms_title } from "#paraglide/messages/legal_terms_title"
import { common_status_unavailable } from "#paraglide/messages/common_status_unavailable"
import { community_settings_web_version } from "#paraglide/messages/community_settings_web_version"
import { community_shell_spotlight_whats_new } from "#paraglide/messages/community_shell_spotlight_whats_new"
import { community_social_profile_set_status } from "#paraglide/messages/community_social_profile_set_status"
import { home_feature_automation_tab } from "#paraglide/messages/home_feature_automation_tab"
import { legal_privacy_delete_step_delete_account } from "#paraglide/messages/legal_privacy_delete_step_delete_account"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { openFeatureSpotlightModal } from "@/hooks/community/use-community-dialog-triggers"
import { useLatestFeatureSpotlight } from "@/hooks/community/use-feature-spotlight"
import { WEB_BUILD_ID } from "@/lib/web-build"
import type { CommunityProfile } from "@/lib/community/models/people"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useRef, useState } from "react"
import { useMutation } from "@tanstack/react-query"
import { toastApiError, type FeatureErrorMap } from "@/lib/api/client"
import { formatApiError } from "@/lib/errors"
import {
  User,
  LogOut,
  Palette,
  Database,
  Check,
  Shield,
  CreditCard,
  FileText,
  KeyRound,
  Monitor,
  Bell,
  Power,
} from "@/components/icons/lucide"
import { MAX_PROFILE_ABOUT_LENGTH, MAX_STATUS_TEXT_LENGTH } from "@alook/shared"
import { isTauri } from "@alook/shared/mode"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { AutoResizeTextarea } from "@/components/ui/auto-resize-textarea"
import { ConfirmDialog, UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { useTransientState } from "@/hooks/use-transient-state"
import { useSyncUnsavedDirty, useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { PrivacyPolicyContent } from "@/components/privacy/privacy-policy-content"
import { TermsContent } from "@/components/terms/terms-content"
import { formatBytes } from "@/lib/query-persister"
import { useStorageSettings, type StorageSizeState } from "@/hooks/community/use-storage-settings"
import { tid } from "@/lib/community/testids"
import { Avatar } from "../community-avatar"
import { StatusEditor, hasStatus } from "../social/status-editor"
import {
  SETTINGS_LOGOUT_CLASS,
} from "./settings-navigation"
import { SettingsShell, SettingsShellPanel, type SettingsShellTab } from "./settings-shell"
import { BillingContent } from "../billing/billing-sheet"
import { useBilling, type BillingReturn } from "@/hooks/community/use-billing"
import { useDeploymentConfig } from "@/hooks/use-deployment-config"
import { AutomationSettings } from "./automation-settings"
import { AccountDeletionFlow } from "./account-deletion-flow"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AppearanceSettings } from "./appearance-settings"
import { LanguageSwitcherButton } from "@/components/i18n/language-switcher"
import { SettingsPhotoPickerButton } from "./settings-photo-picker-button"
import { ComputerUsePermissions } from "./computer-use-permissions"
import { DesktopStartupSettings } from "./desktop-startup-settings"
import { WebNotificationSettings } from "./web-notification-settings"
import type { WebNotificationSettingsSnapshot } from "@/lib/community/notifications/web-system-notification"
import {
  isMacosDesktopRuntime,
  type ComputerPermissionsController,
  type ComputerPermissionsStatus,
} from "@/lib/computer-permissions"
import {
  isDesktopAutostartRuntime,
  type DesktopAutostartController,
  type DesktopAutostartStatus,
} from "@/lib/desktop-autostart"
import type { UserSettingsInitialTab } from "@/stores/community/ui-store"

export type { UserSettingsInitialTab } from "@/stores/community/ui-store"

type UserSettingsTab = "profile" | "appearance" | "advanced" | "privacy" | "terms" | "billing"
type AdvancedSubTab = "storage" | "automation" | "notifications" | "startup" | "computer_use"

const USER_PROFILE_ERROR_MAP: FeatureErrorMap = {
  profile_name_invalid: () => community_settings_err_profile_name_invalid(),
  profile_about_too_long: (p) =>
    community_settings_err_profile_about_too_long({
      max: typeof p?.max === "number" ? p.max : MAX_PROFILE_ABOUT_LENGTH,
    }),
  profile_status_text_too_long: (p) =>
    community_settings_err_profile_status_too_long({
      max: typeof p?.max === "number" ? p.max : MAX_STATUS_TEXT_LENGTH,
    }),
}

function resolveInitialTabs(
  initialTab: UserSettingsInitialTab,
  computerUseEnabled: boolean,
  desktopStartupEnabled: boolean,
): { tab: UserSettingsTab; advancedSubTab: AdvancedSubTab } {
  if (initialTab === "language") {
    return { tab: "profile", advancedSubTab: "storage" }
  }
  if (initialTab === "storage") {
    return { tab: "advanced", advancedSubTab: "storage" }
  }
  if (initialTab === "automation") {
    return { tab: "advanced", advancedSubTab: "automation" }
  }
  if (initialTab === "notifications") {
    return { tab: "advanced", advancedSubTab: "notifications" }
  }
  if (initialTab === "startup") {
    return { tab: "advanced", advancedSubTab: desktopStartupEnabled ? "startup" : "storage" }
  }
  if (initialTab === "computer_use" || initialTab === "computer-use") {
    return { tab: "advanced", advancedSubTab: computerUseEnabled ? "computer_use" : "storage" }
  }
  return { tab: initialTab, advancedSubTab: "storage" }
}

function getUserSettingsTabs(): SettingsShellTab<UserSettingsTab>[] {
  return [
    { value: "profile", label: legal_privacy_delete_step_1_my_profile(), icon: User },
    { value: "billing", label: community_settings_tab_billing(), icon: CreditCard },
    { value: "appearance", label: community_settings_tab_appearance(), icon: Palette },
    { value: "advanced", label: community_settings_advanced_label(), icon: Database },
    { value: "privacy", label: legal_privacy_title(), icon: Shield },
    { value: "terms", label: legal_terms_title(), icon: FileText },
  ]
}

function formatStorageSize(state: StorageSizeState): string {
  if (state === "loading") return community_settings_storage_calculating()
  if (state === "unavailable") return common_status_unavailable()
  return formatBytes(state)
}

function AdvancedVersionFooter({
  webVersion = process.env.NEXT_PUBLIC_APP_VERSION,
  onOpenWhatsNew,
}: {
  webVersion?: string
  onOpenWhatsNew?: () => void
}) {
  const latestSpotlight = useLatestFeatureSpotlight(Boolean(onOpenWhatsNew))
  const showWhatsNew = Boolean(onOpenWhatsNew && latestSpotlight)
  if (!webVersion && !showWhatsNew) return null
  return (
    <footer
      data-testid={tid.settingsWebVersion}
      className="mt-auto flex items-end justify-between gap-3 pt-8 font-mono text-xs tabular-nums text-muted-foreground"
    >
      {webVersion ? (
        <div className="min-w-0">
          {community_settings_web_version({ version: webVersion })}
          <span className="block break-all select-text" data-web-build-id={WEB_BUILD_ID}>
            {community_settings_build_version({ buildId: WEB_BUILD_ID })}
          </span>
        </div>
      ) : <span />}
      {showWhatsNew ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={tid.settingsWhatsNew}
          className="h-7 shrink-0 px-2 font-sans text-xs font-medium text-muted-foreground hover:text-foreground"
          onClick={onOpenWhatsNew}
        >
          <span>{community_shell_spotlight_whats_new()}</span>
        </Button>
      ) : null}
    </footer>
  )
}

export function AdvancedSettings({ showVersionFooter = true }: { showVersionFooter?: boolean } = {}) {
  const storage = useStorageSettings()

  return (
    <>
      <ConfirmDialog
        open={storage.confirmTemporaryClearOpen}
        onOpenChange={(open) => { if (!open) storage.setConfirmTemporaryClearOpen(false) }}
        title={community_settings_storage_clear_temp_title()}
        description={community_settings_storage_clear_temp_desc()}
        confirmLabel={community_settings_storage_clear_temp_aria()}
        loadingLabel={community_settings_storage_clearing()}
        loading={storage.clearingTemporaryFiles}
        onConfirm={storage.clearTemporaryFiles}
      />
      <div className="flex min-h-full w-full flex-col">
        <section aria-label={community_settings_storage_label()} className="space-y-3">
          {storage.clearError ? <Alert variant="error" compact>{storage.clearError}</Alert> : null}
          <div className="flex flex-col gap-5">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 space-y-0.5">
                <span className="block text-sm font-medium text-foreground">
                  {community_settings_storage_temp_files_label()}
                </span>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {community_settings_storage_temp_files_desc()}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <span
                  data-testid={tid.settingsCacheSize}
                  className="text-sm font-medium tabular-nums text-foreground"
                >
                  {formatStorageSize(storage.temporaryFilesSize)}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={community_settings_storage_clear_temp_aria()}
                  disabled={storage.clearingTemporaryFiles}
                  loading={storage.clearingTemporaryFiles}
                  onClick={() => storage.setConfirmTemporaryClearOpen(true)}
                >
                  <span>{common_action_clear()}</span>
                </Button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 space-y-0.5">
                <span className="block text-sm font-medium text-foreground">
                  {community_settings_storage_saved_images_label()}
                </span>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {community_settings_storage_saved_images_desc()}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <span
                  data-testid={tid.settingsMediaCacheSize}
                  className="text-sm font-medium tabular-nums text-foreground"
                >
                  {formatStorageSize(storage.mediaCacheSize)}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid={tid.settingsMediaCacheClear}
                  aria-label={community_settings_storage_clear_images_aria()}
                  disabled={storage.clearingMediaCache}
                  loading={storage.clearingMediaCache}
                  onClick={() => { void storage.clearMediaCache() }}
                >
                  <span>{common_action_clear()}</span>
                </Button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 space-y-0.5">
                <span className="block text-sm font-medium text-foreground">
                  {community_settings_storage_theme_assets_label()}
                </span>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {community_settings_storage_theme_assets_desc()}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <span
                  data-testid={tid.settingsThemeAssetsCacheSize}
                  className="text-sm font-medium tabular-nums text-foreground"
                >
                  {formatStorageSize(storage.themeAssetsSize)}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid={tid.settingsThemeAssetsCacheClear}
                  aria-label={community_settings_storage_clear_theme_assets()}
                  disabled={storage.clearingThemeAssets}
                  loading={storage.clearingThemeAssets}
                  onClick={() => { void storage.clearThemeAssets() }}
                >
                  <span>{common_action_clear()}</span>
                </Button>
              </div>
            </div>
          </div>
        </section>
        {showVersionFooter ? <AdvancedVersionFooter /> : null}
      </div>
    </>
  )
}

export function UserSettings({
  titleId,
  initialTab = "profile",
  billingReturn = null,
  billingEnabled: billingEnabledProp,
  computerUseEnabled: computerUseEnabledProp,
  computerPermissionsController,
  computerPermissionsInitialStatus,
  computerPermissionsResetDialogOpen,
  desktopStartupEnabled: desktopStartupEnabledProp,
  desktopAutostartController,
  desktopAutostartInitialStatus,
  webNotificationsEnabled: webNotificationsEnabledProp,
  webNotificationsInitialSnapshot,
  botMemoryUpdatesInitialEnabled,
  webVersion = process.env.NEXT_PUBLIC_APP_VERSION,
  onClose,
  onDirtyChange,
  userId,
  userName,
  userEmail,
  aboutMe,
  avatar,
  statusEmoji,
  statusText,
  onSave,
  onLogout,
  onAccountDeleted,
  onUploadAvatar,
}: {
  titleId?: string
  initialTab?: UserSettingsInitialTab
  billingReturn?: BillingReturn
  billingEnabled?: boolean
  computerUseEnabled?: boolean
  computerPermissionsController?: ComputerPermissionsController
  computerPermissionsInitialStatus?: ComputerPermissionsStatus
  computerPermissionsResetDialogOpen?: boolean
  desktopStartupEnabled?: boolean
  desktopAutostartController?: DesktopAutostartController
  desktopAutostartInitialStatus?: DesktopAutostartStatus
  webNotificationsEnabled?: boolean
  webNotificationsInitialSnapshot?: WebNotificationSettingsSnapshot
  botMemoryUpdatesInitialEnabled?: boolean
  webVersion?: string
  onClose: () => void
  onDirtyChange?: (dirty: boolean) => void
  userId: string | null
  userName: string
  userEmail: string
  aboutMe: string
  avatar: string
  onSave: (data: Partial<Pick<CommunityProfile, "name" | "aboutMe" | "statusEmoji" | "statusText">>) => void | Promise<void>
  onLogout?: () => void | Promise<unknown>
  onAccountDeleted: () => Promise<void>
  onUploadAvatar?: (file: File) => void
} & Pick<CommunityProfile, "statusEmoji" | "statusText">) {
  // Mount owns the draft; WS echoes must not replace unsaved edits.
  const [name, setName] = useAtom(useCreateAtom(userName))
  const [value, setValue] = useAtom(useCreateAtom(aboutMe))
  const [status, setStatus] = useAtom(useCreateAtom({ emoji: statusEmoji ?? null, text: statusText ?? null }))
  const [baseline, setBaseline] = useAtom(useCreateAtom({
    name: userName,
    aboutMe,
    emoji: statusEmoji ?? null,
    text: statusText ?? null,
  }))
  const deploymentConfig = useDeploymentConfig(billingEnabledProp === undefined)
  const billingEnabled = billingEnabledProp ?? deploymentConfig.billingEnabled
  const computerUseEnabled = computerUseEnabledProp ?? isMacosDesktopRuntime()
  const desktopStartupEnabled = desktopStartupEnabledProp ?? isDesktopAutostartRuntime()
  const webNotificationsEnabled = webNotificationsEnabledProp ?? !isTauri()
  const allTabs = getUserSettingsTabs()
  const tabs = billingEnabled
    ? allTabs
    : allTabs.filter((item) => item.value !== "billing")
  const initialResolved = resolveInitialTabs(
    initialTab,
    computerUseEnabled,
    desktopStartupEnabled,
  )
  const [tab, setTab] = useAtom(useCreateAtom<UserSettingsTab>(initialResolved.tab))
  const [advancedSubTab, setAdvancedSubTab] = useAtom(useCreateAtom<AdvancedSubTab>(initialResolved.advancedSubTab))
  useEffect(() => {
    const resolved = resolveInitialTabs(initialTab, computerUseEnabled, desktopStartupEnabled)
    setTab(resolved.tab)
    setAdvancedSubTab(resolved.advancedSubTab)
  }, [initialTab, computerUseEnabled, desktopStartupEnabled, setTab, setAdvancedSubTab])
  const activeTab: UserSettingsTab = !billingEnabled && tab === "billing" ? "profile" : tab
  const activeAdvancedSubTab: AdvancedSubTab =
    (!computerUseEnabled && advancedSubTab === "computer_use")
    || (!desktopStartupEnabled && advancedSubTab === "startup")
      ? "storage"
      : advancedSubTab
  const billing = useBilling(billingReturn, billingEnabled && activeTab === "billing")
  const [deletionOpen, setDeletionOpen] = useAtom(useCreateAtom(false))
  const [confirmLogout, setConfirmLogout] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutError, setLogoutError] = useState<string | null>(null)
  const loggingOutRef = useRef(false)

  const handleConfirmLogout = async () => {
    if (loggingOutRef.current) return
    loggingOutRef.current = true
    setLoggingOut(true)
    setLogoutError(null)
    try {
      await onLogout?.()
    } catch (error) {
      setLogoutError(formatApiError(error, community_shell_profile_logout_failed()).message)
    } finally {
      loggingOutRef.current = false
      setLoggingOut(false)
    }
  }

  const dirty =
    name !== baseline.name ||
    value !== baseline.aboutMe ||
    status.emoji !== baseline.emoji ||
    status.text !== baseline.text
  const hasUnsavedChanges = dirty && !deletionOpen
  useSyncUnsavedDirty(hasUnsavedChanges, onDirtyChange)
  const standaloneCloseGuard = useUnsavedCloseGuard({
    dirty: hasUnsavedChanges,
    disabled: Boolean(onDirtyChange),
    onClose,
  })

  const view = useCommunityViewSource(JSON.stringify(["user-settings", userId]))
  const [saved, setSaved] = useTransientState<true>(2000, userId)
  const save = useMutation({
    mutationFn: async (submitted: { name: string; aboutMe: string; emoji: string | null; text: string | null; rawName: string; rawAbout: string; assertActive: ReturnType<typeof view.capture> }) => {
      await onSave({ name: submitted.name, aboutMe: submitted.aboutMe, statusEmoji: submitted.emoji, statusText: submitted.text })
      submitted.assertActive()
    },
    onSuccess: (_, submitted) => {
      try { submitted.assertActive() } catch { return }
      setBaseline({ name: submitted.name, aboutMe: submitted.aboutMe, emoji: submitted.emoji, text: submitted.text })
      // Normalize only fields that still contain this submission, preserving later edits.
      setName((current) => current === submitted.rawName ? submitted.name : current)
      setValue((current) => current === submitted.rawAbout ? submitted.aboutMe : current)
      setSaved(true)
    },
    onError: (error, submitted) =>
      toastApiError(error, community_settings_user_save_profile_error(), {
        assertActive: submitted.assertActive,
        map: USER_PROFILE_ERROR_MAP,
      }),
  })
  const handleSave = () => {
    if (!dirty || save.isPending) return
    setSaved(null)
    save.mutate({ name: name.trim(), aboutMe: value.trim(), emoji: status.emoji, text: status.text,
      rawName: name, rawAbout: value, assertActive: view.capture() })
  }

  const handleCancel = () => {
    setSaved(null)
    setName(baseline.name)
    setValue(baseline.aboutMe)
    setStatus({ emoji: baseline.emoji, text: baseline.text })
  }

  return (
    <>
      <SettingsShell
        titleId={titleId}
        value={activeTab}
        onValueChange={setTab}
        label={legal_privacy_delete_step_1_user_settings()}
        title={
          deletionOpen
            ? legal_privacy_delete_step_delete_account()
            : (tabs.find((item) => item.value === activeTab)?.label ?? legal_privacy_delete_step_1_my_profile())
        }
        tabs={tabs}
        onClose={onDirtyChange ? onClose : () => standaloneCloseGuard.requestClose()}
        headerActions={!deletionOpen ? (
          <LanguageSwitcherButton
            surface="user_settings_header"
            triggerTestId={tid.settingsLanguageSelect}
          />
        ) : undefined}
        disabled={deletionOpen}
      navFooter={
        // eslint-disable-next-line alook/require-icon-button-tooltip -- visible text label on desktop (sm:not-sr-only); mobile touch-only icon
        <Button
          variant="ghost"
          className={SETTINGS_LOGOUT_CLASS}
          size="icon"
          onClick={() => {
            setLogoutError(null)
            setConfirmLogout(true)
          }}
          aria-label={community_machines_approve_sign_out()}
          disabled={deletionOpen || loggingOut}
        >
          <LogOut className="size-4" />{" "}
          <span className="sr-only sm:not-sr-only">{community_machines_approve_sign_out()}</span>
        </Button>
      }
    >
      {deletionOpen ? (
        <AccountDeletionFlow
          email={userEmail}
          onCancel={() => setDeletionOpen(false)}
          onDeleted={onAccountDeleted}
        />
      ) : (
        <>
          {billingEnabled ? <SettingsShellPanel value="billing"><div className="w-full"><BillingContent billing={billing} /></div></SettingsShellPanel> : null}
          <SettingsShellPanel value="profile">
            <div className="w-full space-y-8">
              {/* Avatar and the shared change-photo action. */}
              <div className="flex flex-col items-center gap-2">
                <span className="block size-24 overflow-hidden rounded-full ring-1 ring-border/50">
                  <Avatar label={avatar} seed={userId ?? undefined} size={96} />
                </span>
                <SettingsPhotoPickerButton
                  label={community_bots_avatar_change_photo()}
                  onSelectFile={onUploadAvatar}
                />
              </div>
              {/* Display name — inline title input, borderless (name-as-heading,
                  like the agent name on the bot page). */}
              <Input variant="frameless"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={community_settings_profile_name_placeholder()}
                aria-label={community_settings_profile_name_aria()}
                className="min-h-11 w-full rounded-sm border-0 bg-transparent px-0 py-1 text-xl font-medium leading-[1.2] tracking-tight shadow-none outline-none placeholder:font-normal placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-4 focus-visible:ring-offset-background sm:text-2xl"
              />
              {/* About — borderless auto-resizing textarea. */}
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">
                  {community_settings_profile_about_label()}
                </div>
                <AutoResizeTextarea
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  placeholder={community_settings_profile_about_placeholder()}
                  className="min-h-11 w-full rounded-sm border-0 bg-transparent px-0 py-1 text-sm leading-6 text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-4 focus-visible:ring-offset-background"
                />
              </div>
              {/* Status — quiet label + a soft chip (more formed than a bare
                  borderless button, still in the frameless language). */}
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">
                  {community_settings_profile_status_label()}
                </div>
                <StatusEditor emoji={status.emoji} text={status.text} onChange={(emoji, text) => setStatus({ emoji, text })}>
                  <Button variant="ghost" size="sm" className="inline-flex min-h-8 items-center gap-2 rounded-full border border-border/50 px-3 text-sm transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                    {hasStatus(status.emoji, status.text) ? (
                      <span>{status.emoji} {status.text}</span>
                    ) : (
                      <span className="text-muted-foreground">
                        {community_social_profile_set_status()}
                      </span>
                    )}
                  </Button>
                </StatusEditor>
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button variant="ghost" onClick={handleCancel} disabled={!dirty}>
                  {common_action_cancel()}
                </Button>
                <Button
                  onClick={handleSave}
                  loading={save.isPending}
                  loadingText={community_settings_saving()}
                  disabled={!dirty}
                >
                  {saved && !dirty ? (
                    <span className="inline-flex items-center gap-1.5">
                      <Check className="size-4" aria-hidden="true" />
                      <span>{community_settings_saved_label()}</span>
                    </span>
                  ) : (
                    <span>{community_settings_save_changes()}</span>
                  )}
                </Button>
              </div>
              {/* Danger zone: kept apart from the profile's primary actions via generous whitespace. */}
              <div data-slot="settings-danger-zone" className="flex items-center justify-between gap-4 pt-4">
                <div className="min-w-0 space-y-1">
                  <div className="text-sm font-medium">
                    {legal_privacy_delete_step_delete_account()}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {community_settings_profile_delete_account_desc()}
                  </p>
                </div>
                <Button
                  variant="ghost"
                  className="shrink-0 px-3 text-destructive hover:text-destructive"
                  onClick={() => setDeletionOpen(true)}
                  aria-label={legal_privacy_delete_step_delete_account()}
                  data-testid={tid.accountDeletionOpen}
                >
                  {legal_privacy_delete_step_delete_account()}
                </Button>
              </div>
            </div>
          </SettingsShellPanel>
          <SettingsShellPanel value="appearance">
            <AppearanceSettings />
          </SettingsShellPanel>
          <SettingsShellPanel value="advanced" fill className="h-full">
            <div className="flex min-h-full w-full flex-1 flex-col">
              <Tabs
                value={activeAdvancedSubTab}
                onValueChange={(nextValue) => {
                  if (
                    nextValue === "storage"
                    || nextValue === "automation"
                    || nextValue === "notifications"
                    || nextValue === "startup"
                    || nextValue === "computer_use"
                  ) {
                    setAdvancedSubTab(nextValue)
                  }
                }}
                className="flex w-full flex-1 flex-col gap-6"
              >
                <TabsList
                  scrollable
                  aria-label={community_settings_advanced_sections_aria()}
                  scrollClassName="shrink-0"
                >
                  <TabsTrigger value="storage">
                    <Database aria-hidden="true" className="size-4" />
                    <span>{community_settings_storage_label()}</span>
                  </TabsTrigger>
                  <TabsTrigger value="automation">
                    <KeyRound aria-hidden="true" className="size-4" />
                    <span>{home_feature_automation_tab()}</span>
                  </TabsTrigger>
                  <TabsTrigger value="notifications">
                    <Bell aria-hidden="true" className="size-4" />
                    <span>{common_notifications_aria()}</span>
                  </TabsTrigger>
                  {desktopStartupEnabled ? (
                    <TabsTrigger value="startup">
                      <Power aria-hidden="true" className="size-4" />
                      <span>{community_settings_startup_tab()}</span>
                    </TabsTrigger>
                  ) : null}
                  {computerUseEnabled ? (
                    <TabsTrigger value="computer_use">
                      <Monitor aria-hidden="true" className="size-4" />
                      <span>{community_settings_computer_use_tab()}</span>
                    </TabsTrigger>
                  ) : null}
                </TabsList>

                <TabsContent value="storage" className="flex min-h-0 flex-1 flex-col">
                  <AdvancedSettings showVersionFooter={false} />
                </TabsContent>
                <TabsContent value="automation" className="flex min-h-0 flex-1 flex-col">
                  {activeTab === "advanced" && activeAdvancedSubTab === "automation" && userId ? (
                    <AutomationSettings key={userId} userId={userId} />
                  ) : null}
                </TabsContent>
                <TabsContent value="notifications" className="flex min-h-0 flex-1 flex-col">
                  {activeTab === "advanced" && activeAdvancedSubTab === "notifications" ? (
                    <WebNotificationSettings
                      userId={userId}
                      initialSnapshot={webNotificationsInitialSnapshot}
                      webNotificationsEnabled={webNotificationsEnabled}
                      initialBotMemoryUpdatesEnabled={botMemoryUpdatesInitialEnabled}
                    />
                  ) : null}
                </TabsContent>
                {desktopStartupEnabled ? (
                  <TabsContent value="startup" className="flex min-h-0 flex-1 flex-col">
                    {activeTab === "advanced" && activeAdvancedSubTab === "startup" ? (
                      <DesktopStartupSettings
                        controller={desktopAutostartController}
                        initialStatus={desktopAutostartInitialStatus}
                      />
                    ) : null}
                  </TabsContent>
                ) : null}
                {computerUseEnabled ? (
                  <TabsContent value="computer_use" className="flex min-h-0 flex-1 flex-col">
                    {activeTab === "advanced" && activeAdvancedSubTab === "computer_use" ? (
                      <ComputerUsePermissions
                        controller={computerPermissionsController}
                        initialStatus={computerPermissionsInitialStatus}
                        initialResetDialogOpen={computerPermissionsResetDialogOpen}
                      />
                    ) : null}
                  </TabsContent>
                ) : null}
              </Tabs>
              <AdvancedVersionFooter
                webVersion={webVersion}
                onOpenWhatsNew={() => {
                  onClose()
                  openFeatureSpotlightModal()
                }}
              />
            </div>
          </SettingsShellPanel>
          <SettingsShellPanel value="privacy">
            <div className="w-full pb-8">
              <PrivacyPolicyContent />
            </div>
          </SettingsShellPanel>
          <SettingsShellPanel value="terms">
            <div className="w-full pb-8">
              <TermsContent />
            </div>
          </SettingsShellPanel>
        </>
      )}
    </SettingsShell>
      <ConfirmDialog
        open={confirmLogout}
        onOpenChange={(next) => {
          if (!next && !loggingOutRef.current) {
            setConfirmLogout(false)
            setLogoutError(null)
          }
        }}
        title={community_settings_logout_confirm_title()}
        description={community_settings_logout_confirm_desc()}
        confirmLabel={community_machines_approve_sign_out()}
        loadingLabel={community_settings_logout_busy()}
        confirmVariant="destructive"
        loading={loggingOut}
        confirmTestId={tid.settingsLogoutConfirm}
        error={logoutError}
        onConfirm={() => {
          void handleConfirmLogout()
        }}
      />
      {!onDirtyChange && (hasUnsavedChanges || standaloneCloseGuard.confirmOpen) ? (
        <UnsavedChangesDialog
          open={standaloneCloseGuard.confirmOpen}
          onKeepEditing={standaloneCloseGuard.cancelDiscard}
          onDiscard={standaloneCloseGuard.confirmDiscard}
        />
      ) : null}
    </>
  )
}
