"use client"

import { useMemo, useState } from "react"
import { Bell, KeyRound, MessageSquareLock, Search, Shield } from "@/components/icons/lucide"
import type {
  ServerDefaultNotificationLevel,
  ServerPolicyScope,
} from "@alook/shared"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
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
    hint: "Notify members and wake bots for every new message unless overridden.",
  },
  {
    value: "mentions",
    label: "Only @mentions",
    hint: "Only notify members and wake bots when someone mentions @them or replies, unless overridden.",
  },
]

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
        <TabsList className="grid w-full grid-cols-3 p-1 group-data-horizontal/tabs:h-11 sm:group-data-horizontal/tabs:h-9">
          <TabsTrigger
            value="access"
            data-testid={tid.serverTrustTabAccess}
            className="min-w-0 gap-1.5 text-xs sm:text-sm"
          >
            <Shield className="size-3.5 shrink-0" />
            <span className="truncate">Access</span>
          </TabsTrigger>
          <TabsTrigger
            value="notifications"
            data-testid={tid.serverTrustTabNotifications}
            className="min-w-0 gap-1.5 text-xs sm:text-sm"
          >
            <Bell className="size-3.5 shrink-0" />
            <span className="truncate">Alerts</span>
          </TabsTrigger>
          <TabsTrigger
            value="ownership"
            data-testid={tid.serverTrustTabOwnership}
            className="min-w-0 gap-1.5 text-xs sm:text-sm"
          >
            <KeyRound className="size-3.5 shrink-0" />
            <span className="truncate">Owner</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="access" className="space-y-8 outline-none">
          <section className="space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-foreground">Who can invite new people</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Choose who is allowed to create invite links for {serverName || "this server"}.
              </p>
            </div>
            <RadioGroup
              value={invitePolicy}
              aria-label="Who can invite new people"
              onValueChange={(value) => {
                if (value === "everyone" || value === "admins_only") {
                  onUpdatePolicies?.({ invitePolicy: value })
                }
              }}
            >
              {POLICY_OPTIONS.map((option) => (
                <FieldLabel
                  key={option.value}
                  data-selected={invitePolicy === option.value || undefined}
                  className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent/40 has-data-disabled:pointer-events-none has-data-disabled:opacity-50"
                >
                  <RadioGroupItem
                    value={option.value}
                    disabled={!onUpdatePolicies || savingPolicy}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{option.label}</div>
                    <div className="text-xs leading-relaxed text-muted-foreground">
                      {option.inviteHint}
                    </div>
                  </div>
                </FieldLabel>
              ))}
            </RadioGroup>
          </section>

          <section className="space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-foreground">Who can start private channels</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Control whether everyone or only admins can create new rooms inside private categories.
              </p>
            </div>
            <RadioGroup
              value={privateChannelCreatePolicy}
              aria-label="Who can start private channels"
              onValueChange={(value) => {
                if (value === "everyone" || value === "admins_only") {
                  onUpdatePolicies?.({ privateChannelCreatePolicy: value })
                }
              }}
            >
              {POLICY_OPTIONS.map((option) => (
                <FieldLabel
                  key={option.value}
                  data-selected={privateChannelCreatePolicy === option.value || undefined}
                  className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent/40 has-data-disabled:pointer-events-none has-data-disabled:opacity-50"
                >
                  <RadioGroupItem
                    value={option.value}
                    disabled={!onUpdatePolicies || savingPolicy}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{option.label}</div>
                    <div className="text-xs leading-relaxed text-muted-foreground">
                      {option.privateChannelHint}
                    </div>
                  </div>
                </FieldLabel>
              ))}
            </RadioGroup>
          </section>

          <Card size="sm" className="bg-muted/35">
            <CardContent className="flex items-start gap-3">
              <MessageSquareLock className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 space-y-1">
                <div className="text-sm font-medium text-foreground">Private channels stay private</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Even admins and the server owner cannot read messages in a private channel unless someone invites them in.
                </p>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="notifications" className="space-y-6 outline-none">
          <section className="space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-foreground">Default notifications for members and bots</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Sets the starting alert and bot wake level for everyone in {serverName || "this server"} who has not set an override yet.
              </p>
            </div>
            <RadioGroup
              value={defaultNotificationLevel}
              aria-label="Default notifications for members and bots"
              onValueChange={(value) => {
                if (value === "all" || value === "mentions") {
                  onUpdatePolicies?.({ defaultNotificationLevel: value })
                }
              }}
            >
              {DEFAULT_NOTIFICATION_OPTIONS.map((option) => (
                <FieldLabel
                  key={option.value}
                  data-selected={defaultNotificationLevel === option.value || undefined}
                  className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent/40 has-data-disabled:pointer-events-none has-data-disabled:opacity-50"
                >
                  <RadioGroupItem
                    value={option.value}
                    disabled={!onUpdatePolicies || savingPolicy}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{option.label}</div>
                    <div className="text-xs leading-relaxed text-muted-foreground">
                      {option.hint}
                    </div>
                  </div>
                </FieldLabel>
              ))}
            </RadioGroup>
          </section>

          <Card size="sm" className="bg-muted/35">
            <CardContent className="text-xs leading-relaxed text-muted-foreground">
              Applies to both members and bots without a personal override. When set to Only @mentions, bots only receive messages and wake up when @mentioned or replied to. Override anytime under Server Settings → Notifications.
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="ownership" className="space-y-6 outline-none">
          <section className="space-y-3">
            <h3 className="text-sm font-medium text-foreground">Current owner</h3>
            <Card size="sm">
              <CardContent className="flex items-center gap-3">
                {currentOwner ? (
                  <>
                    <Avatar
                      label={currentOwner.avatar}
                      seed={currentOwner.userId}
                      size={32}
                      ringColor="var(--card)"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-foreground">
                        {currentOwner.name}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        Full control of this server
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="min-w-0 flex-1 text-sm text-muted-foreground">
                    Server owner
                  </div>
                )}
                <Badge variant="secondary" className="shrink-0 gap-1">
                  <KeyRound className="size-3" /> Owner
                </Badge>
              </CardContent>
            </Card>
          </section>

          {isOwner ? (
            <section className="space-y-3">
              <div className="space-y-1">
                <h3 className="text-sm font-medium text-foreground">Transfer ownership</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Hand full control to another human member. You will become an Admin and will no longer be able to delete this server.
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
                  placeholder="Search members to transfer to"
                  aria-label="Search members to transfer to"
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
                          Transfer
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </ScrollArea>
            </section>
          ) : (
            <Card size="sm" className="bg-muted/35">
              <CardContent className="text-xs leading-relaxed text-muted-foreground">
                Only the server owner can transfer ownership or delete this server.
              </CardContent>
            </Card>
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
