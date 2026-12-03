"use client"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { WEB_BUILD_ID } from "@/lib/web-build"
import type { CommunityProfile } from "@/lib/community/models/people"

import { useAtom, useCreateAtom, useCreateStore } from "@tanstack/react-store";
import { useEffect, useLayoutEffect } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toastApiError } from "@/lib/api/client"
import { User, LogOut, Palette, Database, Camera, Shield, CreditCard, FileText, KeyRound } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { AutoResizeTextarea } from "@/components/ui/auto-resize-textarea"
import { ConfirmDialog, UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { useSyncUnsavedDirty, useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { PrivacyPolicyContent } from "@/components/privacy/privacy-policy-content"
import { TermsContent } from "@/components/terms/terms-content"
import {
  clearAllPersistedCaches,
  formatBytes,
  getPersistedCacheSizeBytes,
} from "@/lib/query-persister"
import { tid } from "@/lib/community/testids"
import { Avatar } from "../avatar"
import { StatusEditor, hasStatus } from "../social/status-editor"
import {
  SETTINGS_LOGOUT_CLASS,
} from "./settings-navigation"
import { SettingsShell, SettingsShellPanel, type SettingsShellTab } from "./settings-shell"
import { BillingContent } from "../billing/billing-sheet"
import { useBilling, type BillingReturn } from "@/hooks/community/use-billing"
import { AutomationSettings } from "./automation-settings"
import { AccountDeletionFlow } from "./account-deletion-flow"
import { Input } from "@/components/ui/input"
import { AppearanceSettings } from "./appearance-settings"

type UserSettingsTab = "profile" | "appearance" | "advanced" | "privacy" | "terms" | "billing" | "automation"

const USER_SETTINGS_TABS: SettingsShellTab<UserSettingsTab>[] = [
  { value: "profile", label: "My Profile", icon: User },
  { value: "billing", label: "Subscription & billing", icon: CreditCard },
  { value: "appearance", label: "Appearance", icon: Palette },
  { value: "automation", label: "Automation", icon: KeyRound },
  { value: "advanced", label: "Advanced", icon: Database },
  { value: "privacy", label: "Privacy", icon: Shield },
  { value: "terms", label: "Terms", icon: FileText },
]

const CACHE_SIZE_QUERY_KEY = ["device", "cache", "size"] as const

export function AdvancedSettings() {
  const [confirmOpen, setConfirmOpen] = useAtom(useCreateAtom(false))
  const [clearError, setClearError] = useAtom(useCreateAtom<string | null>(null))
  const queryClient = useQueryClient()
  const size = useQuery({ queryKey: CACHE_SIZE_QUERY_KEY, queryFn: ({ signal }) => getPersistedCacheSizeBytes(signal), retry: false, staleTime: 0 })
  const clear = useMutation({ mutationFn: clearAllPersistedCaches })
  const clearing = clear.isPending
  const cacheSize = size.isPending ? "loading" : size.isError ? "unavailable" : size.data
  const view = useCreateStore({ active: true, generation: 0 })
  const webVersion = process.env.NEXT_PUBLIC_APP_VERSION

  useLayoutEffect(() => {
    view.setState((state) => ({ ...state, active: true }))
    return () => view.setState((state) => ({ active: false, generation: state.generation + 1 }))
  }, [view])

  return (
    <>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(o) => { if (!o) setConfirmOpen(false) }}
        title="Clear temporary files?"
        description="Removes temporary copies of messages and images on this device to free up space or fix loading glitches. Your messages stay safe in your account and reload automatically."
        confirmLabel="Clear temporary files"
        loadingLabel="Clearing..."
        loading={clearing}
        onConfirm={async () => {
          setClearError(null)
          const generation = view.get().generation
          const query = queryClient.getQueryCache().find({ queryKey: CACHE_SIZE_QUERY_KEY, exact: true })
          const assertActive = () => {
            const state = view.get()
            if (!state.active || state.generation !== generation) throw new DOMException("Retired cache settings view", "AbortError")
          }
          try {
            await queryClient.cancelQueries({ queryKey: CACHE_SIZE_QUERY_KEY, exact: true })
            assertActive()
            await clear.mutateAsync()
            assertActive()
            if (query && queryClient.getQueryCache().find({ queryKey: CACHE_SIZE_QUERY_KEY, exact: true }) === query) await queryClient.refetchQueries({ queryKey: CACHE_SIZE_QUERY_KEY, exact: true })
            assertActive()
            setConfirmOpen(false)
          } catch (error) {
            try { assertActive() } catch { return }
            setClearError(error instanceof Error ? error.message : "Device cache has not been fully cleared. Please try again.")
            toastApiError(error, "Failed to clear cache", assertActive)
            setConfirmOpen(false)
          }
        }}
      />
      <div className="flex min-h-full w-full flex-col">
        <section className="space-y-2">
          <h2 className="text-base font-medium tracking-tight">Temporary files on this device</h2>
          {clearError && <p role="alert" className="text-sm text-destructive">{clearError}</p>}
          <p className="flex items-baseline justify-between gap-4 text-sm">
            <span className="text-muted-foreground">Temporary messages and files</span>
            <span
              data-testid={tid.settingsCacheSize}
              className="font-mono tabular-nums text-foreground"
            >
              {cacheSize === "loading"
                ? "Calculating…"
                : cacheSize === "unavailable"
                  ? "Unavailable"
                  : formatBytes(cacheSize)}
            </span>
          </p>
          <p className="max-w-[65ch] text-sm leading-6 text-muted-foreground">
            Clears temporary copies of messages and images on this device to free up
            space or fix loading glitches. Your messages stay safe in your account and
            reload automatically.
          </p>
          <Button
            variant="outline"
            size="sm"
            className="mt-2 h-11 sm:h-8"
            onClick={() => setConfirmOpen(true)}
          >
            Clear temporary files
          </Button>
        </section>
        {webVersion ? (
          <footer
            data-testid={tid.settingsWebVersion}
            className="mt-auto pt-8 font-mono text-xs tabular-nums text-muted-foreground"
          >
            Web v{webVersion}
            <span className="block break-all select-text" data-web-build-id={WEB_BUILD_ID}>Build {WEB_BUILD_ID}</span>
          </footer>
        ) : null}
      </div>
    </>
  )
}

export function UserSettings({ titleId, initialTab = "profile", billingReturn = null, onClose, onDirtyChange, userId, userName, userEmail, aboutMe, avatar, statusEmoji, statusText, onSave, onLogout, onAccountDeleted, onUploadAvatar }: {
  titleId?: string
  initialTab?: UserSettingsTab
  billingReturn?: BillingReturn
  onClose: () => void
  onDirtyChange?: (dirty: boolean) => void
  userId: string | null
  userName: string
  userEmail: string
  aboutMe: string
  avatar: string
  onSave: (data: Partial<Pick<CommunityProfile, "name" | "aboutMe" | "statusEmoji" | "statusText">>) => void | Promise<void>
  onLogout?: () => void
  onAccountDeleted: () => Promise<void>
  onUploadAvatar?: () => void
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
  const [tab, setTab] = useAtom(useCreateAtom<UserSettingsTab>(initialTab))
  useEffect(() => { setTab(initialTab) }, [initialTab, setTab])
  const billing = useBilling(billingReturn, tab === "billing")
  const [deletionOpen, setDeletionOpen] = useAtom(useCreateAtom(false))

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
    },
    onError: (error, submitted) => toastApiError(error, "Failed to save profile", submitted.assertActive),
  })
  const handleSave = () => {
    if (!dirty || save.isPending) return
    save.mutate({ name: name.trim(), aboutMe: value.trim(), emoji: status.emoji, text: status.text,
      rawName: name, rawAbout: value, assertActive: view.capture() })
  }

  const handleCancel = () => {
    setName(baseline.name)
    setValue(baseline.aboutMe)
    setStatus({ emoji: baseline.emoji, text: baseline.text })
  }

  return (
    <>
      <SettingsShell
        titleId={titleId}
        value={tab}
        onValueChange={setTab}
        label="User Settings"
        title={tab === "automation" ? "Automation" : tab === "billing" ? "Subscription & billing" : deletionOpen ? "Delete account" : tab === "appearance" ? "Appearance" : tab === "advanced" ? "Advanced" : tab === "privacy" ? "Privacy Policy" : tab === "terms" ? "Terms of Service" : "My Profile"}
        tabs={USER_SETTINGS_TABS}
        onClose={onDirtyChange ? onClose : () => standaloneCloseGuard.requestClose()}
        disabled={deletionOpen}
      navFooter={
        // eslint-disable-next-line alook/require-icon-button-tooltip -- visible text label on desktop (sm:not-sr-only); mobile touch-only icon
        <Button variant="ghost" className={SETTINGS_LOGOUT_CLASS} size="sm" onClick={onLogout} aria-label="Log out" disabled={deletionOpen}>
          <LogOut className="size-4" /> <span className="sr-only sm:not-sr-only">Log Out</span>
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
          <SettingsShellPanel value="billing"><div className="w-full"><BillingContent billing={billing} /></div></SettingsShellPanel>
          <SettingsShellPanel value="profile">
            <div className="w-full space-y-8">
              {/* Avatar and the shared change-photo action. */}
              <div className="flex flex-col items-center gap-2">
                <span className="block size-24 overflow-hidden rounded-full ring-1 ring-border/50">
                  <Avatar label={avatar} seed={userId ?? undefined} size={96} />
                </span>
                <Button variant="ghost" size="sm"
                  type="button"
                  onClick={onUploadAvatar}
                  className="flex min-h-11 items-center gap-2 rounded-full border border-border/50 px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-8"
                >
                  <Camera className="size-3.5" /> Change photo
                </Button>
              </div>
              {/* Display name — inline title input, borderless (name-as-heading,
                  like the agent name on the bot page). */}
              <Input variant="frameless"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Your name"
                aria-label="Display name"
                className="min-h-11 w-full rounded-sm border-0 bg-transparent px-0 py-1 text-xl font-medium leading-[1.2] tracking-tight shadow-none outline-none placeholder:font-normal placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-4 focus-visible:ring-offset-background sm:text-2xl"
              />
              {/* About — borderless auto-resizing textarea. */}
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">About</div>
                <AutoResizeTextarea
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  placeholder="Add a bit about yourself…"
                  className="min-h-11 w-full rounded-sm border-0 bg-transparent px-0 py-1 text-sm leading-6 text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-4 focus-visible:ring-offset-background"
                />
              </div>
              {/* Status — quiet label + a soft chip (more formed than a bare
                  borderless button, still in the frameless language). */}
              <div className="space-y-2">
                <div className="text-xs text-muted-foreground">Status</div>
                <StatusEditor emoji={status.emoji} text={status.text} onChange={(emoji, text) => setStatus({ emoji, text })}>
                  <Button variant="ghost" size="sm" className="inline-flex min-h-11 items-center gap-2 rounded-full border border-border/50 px-3 text-sm transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-8">
                    {hasStatus(status.emoji, status.text) ? (
                      <span>{status.emoji} {status.text}</span>
                    ) : (
                      <span className="text-muted-foreground">Set a status</span>
                    )}
                  </Button>
                </StatusEditor>
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button variant="ghost" size="sm" className="h-11 sm:h-8" onClick={handleCancel} disabled={!dirty}>Cancel</Button>
                <Button size="sm" className="h-11 sm:h-8" onClick={handleSave} disabled={!dirty || save.isPending}>Save changes</Button>
              </div>
              {/* Danger zone: kept apart from the profile's primary actions (QA #21). */}
              <div data-slot="settings-danger-zone" className="flex items-center justify-between gap-4 border-t border-border/40 pt-6">
                <div className="min-w-0">
                  <div className="text-sm font-medium">Delete account</div>
                  <p className="text-xs text-muted-foreground">Permanently remove your account and its data.</p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-11 shrink-0 px-3 text-destructive hover:text-destructive sm:h-8"
                  onClick={() => setDeletionOpen(true)}
                  aria-label="Delete account"
                  data-testid={tid.accountDeletionOpen}
                >
                  Delete account
                </Button>
              </div>
            </div>
          </SettingsShellPanel>
          <SettingsShellPanel value="automation" fill>
            {tab === "automation" && userId ? <AutomationSettings key={userId} userId={userId} /> : null}
          </SettingsShellPanel>
          <SettingsShellPanel value="appearance">
            <AppearanceSettings />
          </SettingsShellPanel>
          <SettingsShellPanel value="advanced" className="h-full">
            <AdvancedSettings />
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
