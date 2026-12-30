"use client"

import { community_members_owner_badge } from "#paraglide/messages/community_members_owner_badge"
import { community_settings_server_trust_tab_defaults } from "#paraglide/messages/community_settings_server_trust_tab_defaults"
import { community_settings_server_trust_tabs_aria } from "#paraglide/messages/community_settings_server_trust_tabs_aria"
import { community_settings_trust_current_owner } from "#paraglide/messages/community_settings_trust_current_owner"
import { community_settings_trust_default_notif_note } from "#paraglide/messages/community_settings_trust_default_notif_note"
import { community_settings_trust_default_notif_title } from "#paraglide/messages/community_settings_trust_default_notif_title"
import { community_settings_trust_invite_title } from "#paraglide/messages/community_settings_trust_invite_title"
import { community_settings_trust_owner_control_hint } from "#paraglide/messages/community_settings_trust_owner_control_hint"
import { community_settings_trust_owner_fallback } from "#paraglide/messages/community_settings_trust_owner_fallback"
import { community_settings_trust_owner_only_note } from "#paraglide/messages/community_settings_trust_owner_only_note"
import { community_settings_trust_private_channel_desc } from "#paraglide/messages/community_settings_trust_private_channel_desc"
import { community_settings_trust_private_channel_title } from "#paraglide/messages/community_settings_trust_private_channel_title"
import { community_settings_trust_private_stay_desc } from "#paraglide/messages/community_settings_trust_private_stay_desc"
import { community_settings_trust_private_stay_title } from "#paraglide/messages/community_settings_trust_private_stay_title"
import { community_settings_trust_tab_access } from "#paraglide/messages/community_settings_trust_tab_access"
import { community_settings_trust_transfer_button } from "#paraglide/messages/community_settings_trust_transfer_button"
import { community_settings_trust_transfer_desc } from "#paraglide/messages/community_settings_trust_transfer_desc"
import { community_settings_trust_transfer_search } from "#paraglide/messages/community_settings_trust_transfer_search"
import { community_settings_trust_transfer_title } from "#paraglide/messages/community_settings_trust_transfer_title"
import { useMemo, useState } from "react"
import { Bell, KeyRound, MessageSquareLock, Search, Shield } from "@/components/icons/lucide"
import type {
  ServerDefaultNotificationLevel,
  ServerPolicyScope,
} from "@alook/shared"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { SURFACE_TONAL_CLASS } from "@/components/ui/surface"
import { tid } from "@/lib/community/testids"
import type { Member } from "@/lib/community/models/people"
import { Avatar } from "../community-avatar"
import { HiddenBotBadge } from "../members/hidden-bot-badge"

type TrustTab = "access" | "notifications" | "ownership"

const POLICY_OPTIONS: ReadonlyArray<{
  value: ServerPolicyScope
  label: string
  inviteHint: string
  privateChannelHint: string
}> = [
  {
    value: "everyone",
    label: "Anyone in this server",
    inviteHint: "Members, admins, and the owner can create invite links.",
    privateChannelHint: "Any member can start a private channel and invite others into it.",
  },
  {
    value: "admins_only",
    label: "Only admins & owner",
    inviteHint: "Only admins and the server owner can create new invite links.",
    privateChannelHint: "Only admins and the server owner can start new private channels.",
  },
]

const DEFAULT_NOTIFICATION_OPTIONS: ReadonlyArray<{
  value: ServerDefaultNotificationLevel
  label: string
  hint: string
}> = [
  {
    value: "all",
    label: "All messages",
    hint: "Notify members and wake bots for every new message.",
  },
  {
    value: "mentions",
    label: "Only @mentions",
    hint: "Only notify members and wake bots when someone @mentions them or replies.",
  },
]

function PolicyRadioSection<T extends string>({
  title,
  description,
  value,
  disabled,
  options,
  onValueChange,
}: {
  title: string
  description: string
  value: T
  disabled: boolean
  options: ReadonlyArray<{ value: T; label: string; hint: string }>
  onValueChange: (value: string) => void
}) {
  return (
    <section className="space-y-3">
      <div className="space-y-1">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
        <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
      <RadioGroup value={value} aria-label={title} onValueChange={onValueChange}>
        {options.map((option) => (
          <FieldLabel
            key={option.value}
            variant="option"
            data-selected={value === option.value || undefined}
            className="min-h-11 items-center gap-3 p-3"
          >
            <RadioGroupItem value={option.value} disabled={disabled} />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">{option.label}</div>
              <div className="text-xs leading-relaxed text-muted-foreground">{option.hint}</div>
            </div>
          </FieldLabel>
        ))}
      </RadioGroup>
    </section>
  )
}

export function ServerSettingsTrust({
  serverName,
  isOwner,
  currentUserId,
  invitePolicy = "everyone",
  privateChannelCreatePolicy = "everyone",
  defaultNotificationLevel = "all",
  members,
  hiddenBotIds,
  onSearchMembers,
  savingPolicy = false,
  transferPending = false,
  onUpdatePolicies,
  onTransferOwnership,
}: {
  serverName: string
  isOwner: boolean
  currentUserId?: string
  invitePolicy?: ServerPolicyScope
  privateChannelCreatePolicy?: ServerPolicyScope
  defaultNotificationLevel?: ServerDefaultNotificationLevel
  members: Member[]
  hiddenBotIds?: ReadonlySet<string>
  onSearchMembers?: (q: string) => void
  savingPolicy?: boolean
  transferPending?: boolean
  onUpdatePolicies?: (patch: {
    invitePolicy?: ServerPolicyScope
    privateChannelCreatePolicy?: ServerPolicyScope
    defaultNotificationLevel?: ServerDefaultNotificationLevel
  }) => void
  onTransferOwnership?: (targetUserId: string, targetName: string) => void
}) {
  const [activeTab, setActiveTab] = useState<TrustTab>("access")
  const [searchQuery, setSearchQuery] = useState("")
  const [transferTarget, setTransferTarget] = useState<Member | null>(null)

  const currentOwner = useMemo(
    () => members.find((member) => member.role === "owner") ?? null,
    [members],
  )

  const transferCandidates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return members.filter((member) => {
      if (member.userId === currentUserId || member.role === "owner") return false
      if (member.kind === "bot") return false
      if (!q) return true
      return member.name.toLowerCase().includes(q)
    })
  }, [members, currentUserId, searchQuery])

  return (
    <div data-testid={tid.serverTrustPanel} className="w-full space-y-6">
      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as TrustTab)}
        className="w-full gap-6"
      >
        <TabsList scrollable aria-label={community_settings_server_trust_tabs_aria()}>
          <TabsTrigger
            value="access"
            data-testid={tid.serverTrustTabAccess}
            className="gap-1.5 text-xs sm:text-sm"
          >
            <Shield className="size-3.5 shrink-0" />
            <span>{community_settings_trust_tab_access()}</span>
          </TabsTrigger>
          <TabsTrigger
            value="notifications"
            data-testid={tid.serverTrustTabNotifications}
            className="gap-1.5 text-xs sm:text-sm"
          >
            <Bell className="size-3.5 shrink-0" />
            <span>{community_settings_server_trust_tab_defaults()}</span>
          </TabsTrigger>
          <TabsTrigger
            value="ownership"
            data-testid={tid.serverTrustTabOwnership}
            className="gap-1.5 text-xs sm:text-sm"
          >
            <KeyRound className="size-3.5 shrink-0" />
            <span>{community_members_owner_badge()}</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="access" className="space-y-8 outline-none">
          <PolicyRadioSection
            title={community_settings_trust_invite_title()}
            description={`Choose who is allowed to create invite links for ${serverName || "this server"}.`}
            value={invitePolicy}
            disabled={!onUpdatePolicies || savingPolicy}
            options={POLICY_OPTIONS.map((o) => ({ value: o.value, label: o.label, hint: o.inviteHint }))}
            onValueChange={(value) => {
              if (value === "everyone" || value === "admins_only") onUpdatePolicies?.({ invitePolicy: value })
            }}
          />

          <PolicyRadioSection
            title={community_settings_trust_private_channel_title()}
            description={community_settings_trust_private_channel_desc()}
            value={privateChannelCreatePolicy}
            disabled={!onUpdatePolicies || savingPolicy}
            options={POLICY_OPTIONS.map((o) => ({ value: o.value, label: o.label, hint: o.privateChannelHint }))}
            onValueChange={(value) => {
              if (value === "everyone" || value === "admins_only") onUpdatePolicies?.({ privateChannelCreatePolicy: value })
            }}
          />

          <div className={`flex items-start gap-3 ${SURFACE_TONAL_CLASS} px-3.5 py-3`}>
            <MessageSquareLock className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 space-y-1">
              <div className="text-sm font-medium text-foreground">
                {community_settings_trust_private_stay_title()}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {community_settings_trust_private_stay_desc()}
              </p>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="notifications" className="space-y-6 outline-none">
          <PolicyRadioSection
            title={community_settings_trust_default_notif_title()}
            description={
              `Choose the default notification level for members and bots in ${serverName || "this server"}.`
            }
            value={defaultNotificationLevel}
            disabled={!onUpdatePolicies || savingPolicy}
            options={DEFAULT_NOTIFICATION_OPTIONS}
            onValueChange={(value) => {
              if (value === "all" || value === "mentions") onUpdatePolicies?.({ defaultNotificationLevel: value })
            }}
          />

          <p className={`${SURFACE_TONAL_CLASS} px-3.5 py-3 text-xs leading-relaxed text-muted-foreground`}>
            {community_settings_trust_default_notif_note()}
          </p>
        </TabsContent>

        <TabsContent value="ownership" className="space-y-6 outline-none">
          <section className="space-y-3">
            <h3 className="text-sm font-medium text-foreground">
              {community_settings_trust_current_owner()}
            </h3>
            <div className={`flex items-center gap-3 ${SURFACE_TONAL_CLASS} px-3.5 py-3`}>
              {currentOwner ? (
                <>
                  <Avatar
                    label={currentOwner.avatar}
                    seed={currentOwner.userId}
                    size={32}
                    ringColor="var(--muted)"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium leading-snug text-foreground">
                      {currentOwner.name}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {community_settings_trust_owner_control_hint()}
                    </div>
                  </div>
                </>
              ) : (
                <div className="min-w-0 flex-1 text-sm text-muted-foreground">
                  {community_settings_trust_owner_fallback()}
                </div>
              )}
              <Badge variant="secondary" className="shrink-0 gap-1">
                <KeyRound className="size-3" />
                <span>{community_members_owner_badge()}</span>
              </Badge>
            </div>
          </section>

          {isOwner ? (
            <section className="space-y-3">
              <div className="space-y-1">
                <h3 className="text-sm font-medium text-foreground">
                  {community_settings_trust_transfer_title()}
                </h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {community_settings_trust_transfer_desc()}
                </p>
              </div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchQuery}
                  onChange={(event) => {
                    const next = event.target.value
                    setSearchQuery(next)
                    onSearchMembers?.(next)
                  }}
                  placeholder={community_settings_trust_transfer_search()}
                  aria-label={community_settings_trust_transfer_search()}
                  className="h-11 pl-8 sm:h-9"
                />
              </div>
              <ScrollArea className="max-h-60 rounded-lg border border-border/60">
                <div className="space-y-1 p-1.5">
                  {transferCandidates.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                      {searchQuery.trim()
                        ? "No matching human members found."
                        : "Invite another human member to transfer ownership."}
                    </div>
                  ) : (
                    transferCandidates.map((member) => (
                      <div
                        key={member.userId}
                        className="flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-accent/40"
                      >
                        <Avatar
                          label={member.avatar}
                          seed={member.userId}
                          size={32}
                          ringColor="var(--background)"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="min-w-0 truncate text-sm font-medium text-foreground">
                              {member.name}
                            </span>
                            {hiddenBotIds?.has(member.userId) && <HiddenBotBadge userId={member.userId} />}
                          </div>
                          <div className="text-xs capitalize text-muted-foreground">
                            {member.role}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-9 shrink-0"
                          disabled={!onTransferOwnership || transferPending}
                          onClick={() => setTransferTarget(member)}
                        >
                          {community_settings_trust_transfer_button()}
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </ScrollArea>
            </section>
          ) : (
            <p className={`${SURFACE_TONAL_CLASS} px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground`}>
              {community_settings_trust_owner_only_note()}
            </p>
          )}
        </TabsContent>
      </Tabs>

      <ConfirmDialog
        open={transferTarget !== null}
        onOpenChange={(open) => { if (!open) setTransferTarget(null) }}
        title={`Transfer ownership to ${transferTarget?.name ?? "this member"}?`}
        description={`"${serverName}" will belong to ${transferTarget?.name ?? "this member"}, including the ability to delete the server. You will become an Admin.`}
        confirmLabel="Transfer ownership"
        confirmVariant="destructive"
        onConfirm={() => {
          if (transferTarget) {
            onTransferOwnership?.(transferTarget.userId, transferTarget.name)
          }
          setTransferTarget(null)
        }}
      />
    </div>
  )
}
