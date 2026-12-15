"use client"
import { observeVisibilitySentinel } from "@/lib/observe-visibility-sentinel"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useCallback, useEffect, useMemo, useRef } from "react"
import { toast } from "sonner"
import type { ServerSettingsEditor } from "./server-settings-editor"
import { useVirtualizer } from "@tanstack/react-virtual"
import { Ban, Link2, MoreHorizontal, Settings, Users, Trash2, UserMinus, X, Shield, Search, Camera, Hash, Bell, Bot, MessageSquareLock, Palette, Eye } from "@/components/icons/lucide";
import {
  canManageServer,
  canManageServerMember,
  MAX_SERVER_BAN_REASON_LENGTH,
  NOTIF_LEVELS,
  notifLevelDisplay,
  ROLES,
  USE_SERVER_DEFAULT,
  type CommunityRole as Role,
  type ServerDefaultNotificationLevel,
  type ServerPolicyScope,
} from "@alook/shared"
import { ConfirmDialog, UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { IconButton } from "@/components/ui/icon-button"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { FieldLabel } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { formatExpiryTime, formatRelativeTime } from "@/lib/community/format-time"
import { Input } from "@/components/ui/input"
import { AutoResizeTextarea } from "@/components/ui/auto-resize-textarea"
import { Badge } from "@/components/ui/badge"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Avatar } from "../community-avatar"
import { EmptyState } from "../empty-state"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { ServerIcon } from "../server-icon"
import { avatarInitial } from "@/lib/community/media/avatar"
import { SlugHint } from "./slug-hint"
import { previewSlug } from "@/lib/community/channels/slug-preview"
import { tid } from "@/lib/community/testids"
import { useInvites, useServerBans } from "@/hooks/community/use-server-panels"
import { COMMUNITY_VIRTUALIZER_REACT_OPTIONS } from "@/hooks/community/virtualizer-react-options"
import {
  serverNotificationActorDescription,
  type SettingsSection,
} from "@/components/community/settings/settings-types"
import type { Member, InviteRow, ServerBanRow } from "@/lib/community/models/people"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { SettingsShell, SettingsShellPanel, type SettingsShellTab } from "./settings-shell"
import { useBots } from "@/hooks/community/use-bots"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import {
  resolveServerNotificationDisplayLevel,
  useBotNotificationSetting,
  useSetBotNotificationSetting,
} from "@/hooks/community/use-notification-settings"
import { toastApiError } from "@/lib/api/client"
import { ServerSettingsChannels } from "./server-settings-channels"
import { ServerSettingsAdminTheme, ServerSettingsPersonalAppearance } from "./server-settings-theme"
import { ServerSettingsTrust } from "./server-settings-trust"
import { useServerMyPreferences, useUpdateServerMyPreferences } from "@/hooks/community/use-server-preferences"
import { VirtualRows } from "../messages/list/virtual-cursor-list"

const SETTABLE_ROLES: Role[] = ["admin", "member"]

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export function ServerSettings({
  section, setSection, onClose, guardClose = true, serverId, serverName, serverIcon, serverTheme,
  isAdmin = false, isOwner = false, myRole, currentUserId,
  invitePolicy, privateChannelCreatePolicy, defaultNotificationLevel,
  notificationLevel, hasServerNotificationOverride, onSetNotificationLevel,
  savingPolicy = false, savingTheme = false, transferPending = false, onUpdatePolicies, onUpdateTheme, onTransferOwnership,
  members, membersLoading, membersLoadingMore, membersHasMore, membersTotal, onLoadMoreMembers, onSearchMembers,
  membersKnown = true, membersFailed, membersRefreshing, onRetryMembers,
  onOpenProfile,
  onKickMember, onBanMember, onUnbanMember, onSetRole, onRevokeInvite, onCopyInvite, onDeleteServer, onUploadIcon, editor, captureSaveFeedback,
}: {
  section: SettingsSection
  setSection: (s: SettingsSection) => void
  onClose: () => void
  guardClose?: boolean
  serverId: string
  serverName: string
  serverIcon?: string | null
  serverTheme?: string | null
  isAdmin?: boolean
  isOwner?: boolean
  myRole?: Role
  currentUserId?: string
  invitePolicy?: ServerPolicyScope
  privateChannelCreatePolicy?: ServerPolicyScope
  defaultNotificationLevel?: ServerDefaultNotificationLevel
  notificationLevel?: string
  hasServerNotificationOverride?: boolean
  onSetNotificationLevel?: (level: string) => void
  savingPolicy?: boolean
  savingTheme?: boolean
  transferPending?: boolean
  onUpdatePolicies?: (patch: {
    invitePolicy?: ServerPolicyScope
    privateChannelCreatePolicy?: ServerPolicyScope
    defaultNotificationLevel?: ServerDefaultNotificationLevel
  }) => void
  onUpdateTheme?: (theme: string | null) => void
  onTransferOwnership?: (targetUserId: string, targetName: string) => void
  members: Member[]
  membersLoading?: boolean
  membersKnown?: boolean
  membersFailed?: boolean
  membersRefreshing?: boolean
  onRetryMembers?: () => void
  membersLoadingMore?: boolean
  membersHasMore?: boolean
  membersTotal?: number
  onLoadMoreMembers?: () => void
  onSearchMembers?: (q: string) => void
  onOpenProfile?: OpenProfile
  onKickMember?: (memberId: string) => void
  onBanMember?: (memberId: string, userId: string, reason?: string) => void
  onUnbanMember?: (userId: string) => void
  onSetRole?: (memberId: string, role: Role) => void
  onRevokeInvite?: (code: string) => void
  onCopyInvite?: (code: string) => void
  onDeleteServer?: () => void
  onUploadIcon?: () => void
  editor: ServerSettingsEditor
  captureSaveFeedback: () => () => void
}) {
  const [confirmDelete, setConfirmDelete] = useAtom(useCreateAtom(false))
  const standaloneCloseGuard = useUnsavedCloseGuard({
    dirty: isAdmin && editor.dirty,
    disabled: !guardClose || editor.pending,
    onClose,
  })
  const isAdminSection =
    section === "overview"
    || section === "trust"
    || section === "channels"
    || section === "members"
    || section === "invites"
  const visibleSection: SettingsSection = !isAdmin && isAdminSection ? "notifications" : section
  const actorRole: Role = myRole ?? (isOwner ? ROLES.OWNER : isAdmin ? ROLES.ADMIN : ROLES.MEMBER)
  const canDeleteServer = isOwner && Boolean(onDeleteServer)

  // Invites are low-frequency, admin-only panel data. Fetch them only when
  // their tab is open, never on settings mount or via WS.
  const invitesQuery = useInvites(serverId, isAdmin && visibleSection === "invites")
  const { invites, loading: invitesLoading, isFetching: invitesFetching, refetch: retryInvites } = invitesQuery
  const invitesKnown = invitesQuery.data !== undefined
  const invitesFailed = invitesQuery.failed
  const bansQuery = useServerBans(serverId, isAdmin && visibleSection === "members" && Boolean(onBanMember || onUnbanMember))

  const nav: SettingsShellTab<SettingsSection>[] = [
    ...(isAdmin
      ? [
          { value: "overview" as const, label: "Overview", icon: Settings, groupLabel: "Admin" },
          { value: "trust" as const, label: "Trust", icon: Shield },
          { value: "members" as const, label: "Members", icon: Users },
          { value: "channels" as const, label: "Channels", icon: Hash },
          { value: "invites" as const, label: "Invites", icon: Link2 },
        ]
      : []),
    { value: "notifications", label: "Notifications", icon: Bell, groupLabel: "Personal" },
    { value: "bot-privacy", label: "Bot privacy", icon: Bot },
    { value: "appearance", label: "Appearance", icon: Eye },
  ]
  const visibleTitle = nav.find((tab) => tab.value === visibleSection)?.label ?? visibleSection
  return (
    <>
      {canDeleteServer && (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete "${serverName}"?`}
          description="This cannot be undone. All channels, messages, and members will be permanently removed."
          confirmLabel="Delete Server"
          confirmVariant="destructive"
          onConfirm={() => { setConfirmDelete(false); onDeleteServer?.() }}
        />
      )}
      <SettingsShell
        value={visibleSection}
        onValueChange={setSection}
        label={serverName}
        title={visibleTitle}
        tabs={nav}
        onClose={guardClose ? () => standaloneCloseGuard.requestClose() : onClose}
      >
        {isAdmin && (
          <SettingsShellPanel value="overview">
            <SettingsOverview
              key={serverId}
              serverId={serverId}
              serverName={serverName}
              serverIcon={serverIcon}
              serverTheme={serverTheme}
              savingTheme={savingTheme}
              onUpdateTheme={onUpdateTheme}
              onUploadIcon={onUploadIcon}
              editor={editor}
              captureSaveFeedback={captureSaveFeedback}
              onRequestDelete={canDeleteServer ? () => setConfirmDelete(true) : undefined}
            />
          </SettingsShellPanel>
        )}
        {isAdmin && visibleSection === "trust" && (
          <SettingsShellPanel value="trust">
            <ServerSettingsTrust
              key={serverId}
              serverName={serverName}
              isOwner={isOwner}
              currentUserId={currentUserId}
              invitePolicy={invitePolicy}
              privateChannelCreatePolicy={privateChannelCreatePolicy}
              defaultNotificationLevel={defaultNotificationLevel}
              members={members}
              onSearchMembers={onSearchMembers}
              savingPolicy={savingPolicy}
              transferPending={transferPending}
              onUpdatePolicies={onUpdatePolicies}
              onTransferOwnership={onTransferOwnership}
            />
          </SettingsShellPanel>
        )}
        {isAdmin && visibleSection === "channels" && <SettingsShellPanel value="channels" fill><ServerSettingsChannels key={serverId} serverId={serverId} serverDefaultNotificationLevel={defaultNotificationLevel} /></SettingsShellPanel>}
        {isAdmin && (
          <SettingsShellPanel value="members" className="h-full">
            <SettingsMembers
              members={members}
              myRole={actorRole}
              currentUserId={currentUserId}
              loading={membersLoading}
              known={membersKnown}
              failed={membersFailed}
              retrying={membersRefreshing}
              onRetry={onRetryMembers}
              loadingMore={membersLoadingMore}
              hasMore={membersHasMore}
              total={membersTotal}
              onLoadMore={onLoadMoreMembers}
              onSearch={onSearchMembers}
              onOpenProfile={onOpenProfile}
              onKickMember={onKickMember}
              onBanMember={onBanMember}
              onUnbanMember={onUnbanMember}
              bans={onBanMember || onUnbanMember ? bansQuery.bans : undefined}
              bansLoading={bansQuery.loading}
              bansFailed={bansQuery.failed}
              bansRetrying={bansQuery.isFetching}
              onRetryBans={() => { void bansQuery.refetch() }}
              onSetRole={onSetRole}
            />
          </SettingsShellPanel>
        )}
        {isAdmin && (
          <SettingsShellPanel value="invites" fill>{invitesFailed && invites.length === 0 ? <ConversationResolutionErrorFrame as="div" title="Could not load invites." retrying={invitesFetching} onRetry={() => { void retryInvites() }} /> : <>
            {(invitesQuery.refreshFailed || invitesFailed) && <div role="alert" className="mb-3 flex items-center gap-2 text-sm text-muted-foreground"><span>Could not {invitesKnown ? "refresh" : "load"} invites.</span><Button variant="ghost" size="sm" disabled={invitesFetching} onClick={() => { void retryInvites() }}>Retry</Button></div>}
            <SettingsInvites invites={invites} loading={invitesLoading} onRevokeInvite={invitesQuery.observed && onRevokeInvite ? code => { if (invitesQuery.isCurrentRead()) onRevokeInvite(code) } : undefined} onCopyInvite={invitesQuery.observed && onCopyInvite ? code => { if (invitesQuery.isCurrentRead()) onCopyInvite(code) } : undefined} />
          </>}</SettingsShellPanel>
        )}
        {visibleSection === "notifications" && (
          <SettingsShellPanel value="notifications">
            <SettingsNotifications
              key={serverId}
              serverId={serverId}
              serverName={serverName}
              level={notificationLevel}
              serverDefaultNotificationLevel={defaultNotificationLevel}
              hasServerOverride={hasServerNotificationOverride}
              onSetLevel={onSetNotificationLevel}
            />
          </SettingsShellPanel>
        )}
        {visibleSection === "bot-privacy" && (
          <SettingsShellPanel value="bot-privacy">
            <ServerBotPrivacyPanel key={serverId} serverId={serverId} />
          </SettingsShellPanel>
        )}
        {visibleSection === "appearance" && (
          <SettingsShellPanel value="appearance">
            <ServerSettingsPersonalAppearance
              key={serverId}
              serverId={serverId}
              serverName={serverName}
              serverTheme={serverTheme}
            />
          </SettingsShellPanel>
        )}
      </SettingsShell>
      {guardClose && ((isAdmin && editor.dirty) || standaloneCloseGuard.confirmOpen) ? (
        <UnsavedChangesDialog
          open={standaloneCloseGuard.confirmOpen}
          onKeepEditing={standaloneCloseGuard.cancelDiscard}
          onDiscard={standaloneCloseGuard.confirmDiscard}
        />
      ) : null}
    </>
  )
}

function SettingsOverview({
  serverId,
  serverName,
  serverIcon,
  serverTheme,
  savingTheme = false,
  onUpdateTheme,
  onUploadIcon,
  editor,
  captureSaveFeedback,
  onRequestDelete,
}: {
  serverId: string
  serverName: string
  serverIcon?: string | null
  serverTheme?: string | null
  savingTheme?: boolean
  onUpdateTheme?: (theme: string | null) => void
  onUploadIcon?: () => void
  editor: ServerSettingsEditor
  captureSaveFeedback: () => () => void
  onRequestDelete?: () => void
}) {
  const [overviewTab, setOverviewTab] = useAtom(useCreateAtom<"general" | "theme">("general"))
  const { name, desc, setName, setDesc, dirty, cancel } = editor
  const namePreview = previewSlug(name)
  const save = () => {
    if (!dirty || namePreview.invalid || editor.pending) return
    const assert = captureSaveFeedback()
    void editor.save().then((accepted) => {
      if (!accepted) return
      try { assert(); toast("Server updated") } catch {}
    }, (error) => toastApiError(error, "Failed to update server", assert))
  }
  return (
    <div className="w-full space-y-6">
      <Tabs
        value={overviewTab}
        onValueChange={(value) => setOverviewTab(value as "general" | "theme")}
        className="w-full gap-6"
      >
        <TabsList className="grid w-full grid-cols-2 p-1 group-data-horizontal/tabs:h-11 sm:group-data-horizontal/tabs:h-9">
          <TabsTrigger value="general" className="min-w-0 gap-1.5 text-xs sm:text-sm">
            <Settings className="size-3.5 shrink-0" />
            <span className="truncate">General</span>
          </TabsTrigger>
          <TabsTrigger value="theme" className="min-w-0 gap-1.5 text-xs sm:text-sm">
            <Palette className="size-3.5 shrink-0" />
            <span className="truncate">Theme</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="general" className="w-full space-y-8 outline-none">
          <section className="space-y-8">
            {/* Server icon and the shared change-icon action. */}
            <div className="flex flex-col items-center gap-2">
              <span className="block overflow-hidden rounded-2xl ring-1 ring-border/50">
                <ServerIcon id={serverId} name={name} initial={avatarInitial(name)} icon={serverIcon} size={96} className="rounded-2xl" />
              </span>
              <Button variant="ghost" size="sm"
                type="button"
                onClick={onUploadIcon}
                className="flex min-h-8 items-center gap-2 rounded-full border border-border/50 px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <Camera className="size-3.5" /> Change icon
              </Button>
            </div>
            {/* Server name — borderless inline title. */}
            <div>
              <Input variant="frameless"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Server name"
                aria-label="Server name"
                data-testid={tid.serverSettingsName}
                className="min-h-11 w-full rounded-sm border-0 bg-transparent px-0 py-1 text-xl font-medium leading-tight tracking-tight shadow-none outline-none placeholder:font-normal placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-4 focus-visible:ring-offset-background sm:text-2xl"
              />
              <SlugHint {...namePreview} />
            </div>
            {/* Description — borderless auto-resizing textarea. */}
            <div className="space-y-2">
              <div className="text-xs text-muted-foreground">Description</div>
              <AutoResizeTextarea
                value={desc}
                onChange={(e) => setDesc(e.target.value)}
                placeholder="What's this server about?"
                className="min-h-11 w-full rounded-sm border-0 bg-transparent px-0 py-1 text-sm leading-6 text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-4 focus-visible:ring-offset-background"
              />
            </div>
            <div className="flex items-center justify-start gap-2">
              <Button variant="ghost" onClick={cancel} disabled={!dirty}>Cancel</Button>
              <Button onClick={save} disabled={!dirty || namePreview.invalid || editor.pending}>Save changes</Button>
            </div>
          </section>

          {onRequestDelete && (
            <section className="space-y-4">
              <h2 className="text-base font-medium tracking-tight text-destructive">Danger Zone</h2>
              {/* Unframed — the red heading + destructive button carry the signal;
                  the extra border/box just added weight. */}
              <p className="text-sm leading-6 text-muted-foreground">
                Deleting this server is permanent and cannot be undone. All channels, messages, and members will be permanently removed.
              </p>
              <Button variant="destructive" onClick={onRequestDelete}><Trash2 className="size-4" /> Delete Server</Button>
            </section>
          )}
        </TabsContent>

        <TabsContent value="theme" className="outline-none">
          <ServerSettingsAdminTheme
            serverName={serverName}
            serverTheme={serverTheme}
            saving={savingTheme}
            onUpdateTheme={onUpdateTheme}
          />
        </TabsContent>
      </Tabs>
    </div>
  )
}

const SETTINGS_ROW_HEIGHT = 68

export function SettingsMembers({
  members,
  myRole = ROLES.OWNER,
  currentUserId,
  loading,
  known,
  failed,
  retrying,
  onRetry,
  loadingMore,
  hasMore,
  total,
  onLoadMore,
  onSearch,
  onOpenProfile,
  onKickMember,
  onBanMember,
  onUnbanMember,
  bans,
  bansLoading,
  bansFailed,
  bansRetrying,
  onRetryBans,
  onSetRole,
}: {
  members: Member[]
  myRole?: Role
  currentUserId?: string
  loading?: boolean
  known: boolean
  failed?: boolean
  retrying?: boolean
  onRetry?: () => void
  loadingMore?: boolean
  hasMore?: boolean
  total?: number
  onLoadMore?: () => void
  onSearch?: (q: string) => void
  onOpenProfile?: OpenProfile
  onKickMember?: (memberId: string) => void
  onBanMember?: (memberId: string, userId: string, reason?: string) => void
  onUnbanMember?: (userId: string) => void
  bans?: ServerBanRow[]
  bansLoading?: boolean
  bansFailed?: boolean
  bansRetrying?: boolean
  onRetryBans?: () => void
  onSetRole?: (memberId: string, role: Role) => void
}) {
  const [tab, setTab] = useAtom(useCreateAtom<"members" | "banned">("members"))
  const [query, setQuery] = useAtom(useCreateAtom(""))
  const [removingMember, setRemovingMember] = useAtom(useCreateAtom<Member | null>(null))
  const [banningMember, setBanningMember] = useAtom(useCreateAtom<Member | null>(null))
  const [banReason, setBanReason] = useAtom(useCreateAtom(""))
  const [unbanningUser, setUnbanningUser] = useAtom(useCreateAtom<ServerBanRow | null>(null))
  const scrollRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const getItemKey = useCallback((index: number) => members[index]?.id ?? index, [members])
  const estimateSize = useCallback(() => SETTINGS_ROW_HEIGHT, [])

  useEffect(() => {
    if (!onSearch) return
    onSearch(query)
  }, [query, onSearch])

  // TanStack Virtual returns unstable function refs — React Compiler skips memoization.
  // eslint-disable-next-line react-hooks/incompatible-library -- library limitation
  const rowVirtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    count: members.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize,
    overscan: 8,
  })

  useEffect(() => {
    if (!onLoadMore || !hasMore || loadingMore) return
    const sentinel = sentinelRef.current, root = scrollRef.current
    if (sentinel && root) return observeVisibilitySentinel(root, sentinel, onLoadMore)
  }, [onLoadMore, hasMore, loadingMore])

  const showBansTab = canManageServer(myRole) && Boolean(onBanMember || onUnbanMember || bans !== undefined)
  const shownCount = total ?? members.length
  const banRows = bans ?? []

  const membersPane = loading && members.length === 0 && !query ? (
    <SettingsMembersSkeleton showSearch={Boolean(onSearch)} />
  ) : (
    <div className="flex min-h-0 flex-1 flex-col">
      {failed && <div role="alert" className="mb-3 flex items-center gap-2 text-sm text-muted-foreground"><span>Could not {known ? "refresh" : "load"} members.</span><Button variant="ghost" size="sm" disabled={!onRetry || retrying} onClick={onRetry}>{retrying ? "Retrying…" : "Retry"}</Button></div>}
      {onSearch && (
        <div className="relative mb-4 shrink-0">
          <Search className="absolute left-2 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-11 pl-8 sm:h-9"
            placeholder="Search members"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
      <div className="mb-4 shrink-0 text-sm text-muted-foreground">
        {known ? query ? `${members.length} matches` : `${shownCount} members` : "Members unavailable"}
      </div>
      <ScrollArea className="min-h-0 flex-1" viewportRef={scrollRef}>
        <VirtualRows
          items={members}
          virtualizer={rowVirtualizer}
          rowRole="listitem"
          renderItem={(m) => {
            const canManageTarget = canManageServerMember({
              actorRole: myRole,
              targetRole: m.role,
              actorUserId: currentUserId,
              targetUserId: m.userId,
            })
            return (
            <div className="pb-2">
              <div className="flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-accent/40">
                <button onClick={(e) => onOpenProfile?.(m.name, e, undefined, m.userId)} className="grid size-11 shrink-0 place-items-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-8">
                  <Avatar label={m.avatar} seed={m.userId} size={32} presence={m.status} ringColor="var(--background)" />
                </button>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-base font-medium">{m.name}</div>
                  <div className="text-xs text-muted-foreground">{capitalize(m.role)}</div>
                </div>
                {!canManageTarget ? (
                  <Badge variant="secondary" className="gap-1"><Shield className="size-3.5" /> {capitalize(m.role)}</Badge>
                ) : (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      disabled={!onSetRole}
                      render={<Badge variant="secondary" className="relative min-h-6 cursor-pointer gap-1 max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:-inset-y-2.5 max-sm:after:content-['']" render={<button type="button" />} />}
                    >
                      <Shield className="size-3.5" /> {capitalize(m.role)}
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-60">
                      {SETTABLE_ROLES.map((r) => (
                        <DropdownMenuItem key={r} onClick={() => onSetRole?.(m.id, r)} className="flex flex-col items-start gap-0.5 py-2">
                          <span className="font-medium">{capitalize(r)}</span>
                          <span className="text-xs text-muted-foreground">
                            {r === "admin"
                              ? "Manage settings, channels, and members"
                              : "Chat in public and invited channels"}
                          </span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                {canManageTarget && (
                  onBanMember ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={(
                          <IconButton
                            disabled={!onKickMember && !onBanMember}
                            variant="ghost"
                            size="icon-sm"
                            data-testid={tid.serverMemberActions(m.userId)}
                            className="text-muted-foreground hover:text-foreground"
                            tooltip="Member actions"
                          >
                            <MoreHorizontal className="size-4" />
                          </IconButton>
                        )}
                      />
                      <DropdownMenuContent align="end" className="w-48">
                        {onKickMember && (
                          <DropdownMenuItem
                            data-testid={tid.serverMemberKick(m.userId)}
                            onClick={() => setRemovingMember(m)}
                          >
                            <UserMinus className="size-4" /> Remove from server
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          data-testid={tid.serverMemberBan(m.userId)}
                          className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive"
                          onClick={() => {
                            setBanReason("")
                            setBanningMember(m)
                          }}
                        >
                          <Ban className="size-4" /> Ban from server
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : (
                    <IconButton disabled={!onKickMember} variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive" tooltip="Remove member" onClick={() => setRemovingMember(m)}><Trash2 className="size-4" /></IconButton>
                  )
                )}
              </div>
            </div>
            )
          }}
        />
        {hasMore && (
          <div ref={sentinelRef} className="py-2">
            {loadingMore && (
              <div role="status" aria-label="Loading more members" aria-busy="true" className="space-y-2">
                <span className="sr-only">Loading…</span>
                {[0, 1].map((i) => (
                  <div key={i} aria-hidden="true" className="flex items-center gap-3 rounded-md px-2 py-2">
                    <Skeleton className="size-11 shrink-0 rounded-full sm:size-8" />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <Skeleton className="h-4 w-2/5 rounded" />
                      <Skeleton className="h-3 w-16 rounded" />
                    </div>
                    <Skeleton className="h-6 w-16 rounded-full" />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </ScrollArea>
    </div>
  )

  const bannedPane = bansLoading && banRows.length === 0 ? (
    <SettingsMembersSkeleton showSearch={false} />
  ) : bansFailed && banRows.length === 0 ? (
    <ConversationResolutionErrorFrame
      as="div"
      title="Could not load banned users."
      retrying={Boolean(bansRetrying)}
      onRetry={() => onRetryBans?.()}
    />
  ) : banRows.length === 0 ? (
    <div className="flex flex-1 flex-col">
      <EmptyState
        icon={Shield}
        label="No banned users"
        description="Banned members cannot rejoin this server until you unban them."
      />
    </div>
  ) : (
    <ScrollArea className="min-h-0 flex-1">
      <div className="space-y-1.5 pb-2">
        {banRows.map((row) => (
          <div
            key={row.userId}
            data-testid={tid.serverBanRow(row.userId)}
            className="flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-accent/40"
          >
            <Avatar label={row.avatar} seed={row.userId} size={32} ringColor="var(--background)" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-base font-medium">{row.name}</span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground">#{row.discriminator}</span>
                {row.isBot && <Badge variant="outline" className="text-xs">Bot</Badge>}
              </div>
              {row.reason && (
                <div className="truncate text-xs text-foreground/80">{row.reason}</div>
              )}
              <div className="text-xs text-muted-foreground" suppressHydrationWarning>
                Banned by {row.bannedByName} · {formatRelativeTime(row.createdAt)}
              </div>
            </div>
            <Button
              variant="secondary"
              size="sm"
              data-testid={tid.serverUnbanButton(row.userId)}
              disabled={!onUnbanMember}
              onClick={() => setUnbanningUser(row)}
            >
              Unban
            </Button>
          </div>
        ))}
      </div>
    </ScrollArea>
  )

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {showBansTab ? (
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as "members" | "banned")}
          className="flex min-h-0 flex-1 flex-col gap-4"
        >
          <TabsList className="grid w-full shrink-0 grid-cols-2 p-1 group-data-horizontal/tabs:h-11 sm:group-data-horizontal/tabs:h-9">
            <TabsTrigger value="members" data-testid={tid.serverMembersTab} className="min-w-0 justify-center! gap-1.5 text-xs sm:text-sm">
              Active
            </TabsTrigger>
            <TabsTrigger value="banned" data-testid={tid.serverBansTab} className="min-w-0 justify-center! gap-1.5 text-xs sm:text-sm">
              Banned
              {banRows.length > 0 && <TabsCount>{banRows.length}</TabsCount>}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="members" className="flex min-h-0 flex-1 flex-col outline-none">
            {membersPane}
          </TabsContent>
          <TabsContent value="banned" className="flex min-h-0 flex-1 flex-col outline-none">
            {bannedPane}
          </TabsContent>
        </Tabs>
      ) : (
        membersPane
      )}

      <ConfirmDialog
        open={removingMember !== null}
        onOpenChange={(o) => { if (!o) setRemovingMember(null) }}
        title={`Remove ${removingMember?.name ?? "this member"} from this server?`}
        description="They will be removed from this server but can rejoin later with an invite link."
        confirmLabel="Remove"
        confirmVariant="destructive"
        onConfirm={() => {
          if (removingMember) onKickMember?.(removingMember.id)
          setRemovingMember(null)
        }}
      />

      <ConfirmDialog
        open={banningMember !== null}
        onOpenChange={(o) => {
          if (!o) {
            setBanningMember(null)
            setBanReason("")
          }
        }}
        title={`Ban ${banningMember?.name ?? "this member"} from this server?`}
        description="They and their bots will be removed immediately and blocked from rejoining with any invite link until unbanned."
        confirmLabel="Ban member"
        confirmVariant="destructive"
        confirmTestId={tid.serverBanConfirm}
        onConfirm={() => {
          if (banningMember) {
            onBanMember?.(banningMember.id, banningMember.userId, banReason.trim() || undefined)
          }
          setBanningMember(null)
          setBanReason("")
        }}
      >
        <div className="space-y-1.5">
          <label htmlFor="server-ban-reason" className="text-xs font-medium text-muted-foreground">
            Reason (optional)
          </label>
          <Input
            id="server-ban-reason"
            data-testid={tid.serverBanReasonInput}
            value={banReason}
            maxLength={MAX_SERVER_BAN_REASON_LENGTH}
            onChange={(e) => setBanReason(e.target.value)}
            placeholder="Spam, harassment, etc."
          />
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={unbanningUser !== null}
        onOpenChange={(o) => { if (!o) setUnbanningUser(null) }}
        title={`Unban ${unbanningUser?.name ?? "this user"}?`}
        description="They will be allowed to rejoin this server with a valid invite link."
        confirmLabel="Unban"
        onConfirm={() => {
          if (unbanningUser) onUnbanMember?.(unbanningUser.userId)
          setUnbanningUser(null)
        }}
      />
    </div>
  )
}

function SettingsInvites({ invites, loading, onRevokeInvite, onCopyInvite }: {
  invites: InviteRow[]
  loading?: boolean
  onRevokeInvite?: (code: string) => void
  onCopyInvite?: (code: string) => void
}) {
  const [revokingCode, setRevokingCode] = useAtom(useCreateAtom<string | null>(null))
  if (loading && invites.length === 0) return <SettingsInvitesSkeleton />
  return (
    <div className="flex w-full flex-1 flex-col gap-2">
      {invites.length === 0 && (
        <EmptyState icon={Link2} label="No active invites" description="Use the invite icon in the sidebar header to share this server." />
      )}
      {invites.map((iv) => (
        <div key={iv.code} className="flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-accent/40">
          <Link2 className="size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div data-testid={tid.inviteToken} className="truncate font-mono text-sm">{iv.code}</div>
            <div className="text-xs text-muted-foreground" suppressHydrationWarning>by {iv.by} · {iv.uses}{iv.maxUses ? ` / ${iv.maxUses}` : ""} uses · {iv.expiresAt ? (formatExpiryTime(iv.expiresAt) === "expired" ? "expired" : `expires ${formatExpiryTime(iv.expiresAt)}`) : "never expires"}</div>
          </div>
          <Button disabled={!onCopyInvite} variant="secondary" size="sm" data-testid={tid.inviteCopy} onClick={() => onCopyInvite?.(iv.code)}>Copy</Button>
          <IconButton disabled={!onRevokeInvite} variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-destructive" tooltip="Revoke invite" onClick={() => setRevokingCode(iv.code)}><X className="size-4" /></IconButton>
        </div>
      ))}
      <ConfirmDialog
        open={revokingCode !== null}
        onOpenChange={(o) => { if (!o) setRevokingCode(null) }}
        title="Revoke this invite?"
        description="Anyone who hasn't used it yet won't be able to join with this link. Existing members aren't affected."
        confirmLabel="Revoke invite"
        onConfirm={() => { if (revokingCode) onRevokeInvite?.(revokingCode); setRevokingCode(null) }}
      />
    </div>
  )
}

export function SettingsNotifications({
  serverId,
  serverName,
  level,
  serverDefaultNotificationLevel,
  hasServerOverride,
  onSetLevel,
  showDescription = true,
}: {
  serverId: string
  serverName?: string
  level?: string
  serverDefaultNotificationLevel?: ServerDefaultNotificationLevel
  hasServerOverride?: boolean
  onSetLevel?: (l: string) => void
  showDescription?: boolean
}) {
  const { bots } = useBots()
  const prefsQuery = useServerMyPreferences(serverId, bots.length > 0)
  const memberOwnedBotIds = prefsQuery.data?.memberOwnedBotIds
  const serverBots = useMemo(() => {
    if (!memberOwnedBotIds || memberOwnedBotIds.length === 0) return []
    const memberSet = new Set(memberOwnedBotIds)
    return bots.filter((bot) => memberSet.has(bot.id))
  }, [bots, memberOwnedBotIds])
  const [selectedBotId, setSelectedBotId] = useAtom(useCreateAtom<string | null>(null))
  const selectedBot = selectedBotId ? serverBots.find((bot) => bot.id === selectedBotId) ?? null : null
  const botId = selectedBot?.id ?? null
  const botSetting = useBotNotificationSetting(botId, { kind: "server", id: serverId })
  const setBotSetting = useSetBotNotificationSetting()
  const notificationView = useCommunityViewSource(`bot-server-notifications:${serverId}:${botId}`, Boolean(botId))
  const showServerDefaultOption = serverDefaultNotificationLevel !== undefined
  const selectedLevel = botId
    ? botSetting.data === undefined
      ? ""
      : showServerDefaultOption && botSetting.data.level === null
        ? USE_SERVER_DEFAULT
        : notifLevelDisplay((botSetting.data.level ?? "all") as "all" | "mentions" | "nothing")
    : showServerDefaultOption && !hasServerOverride
      ? USE_SERVER_DEFAULT
      : resolveServerNotificationDisplayLevel(level, serverDefaultNotificationLevel)
  const botDisplayName = selectedBot?.name ?? "This bot"
  const serverDefaultLabel = serverDefaultNotificationLevel === "mentions" ? "Only @mentions" : "All messages"
  const levels: Array<{ value: string; raw: "all" | "mentions" | "nothing" | null; label: string; hint: string }> = [
    ...(showServerDefaultOption
      ? [{
          value: USE_SERVER_DEFAULT,
          raw: null,
          label: `Use server default (${serverDefaultLabel})`,
          hint: botId
            ? `Follow this server's default notification setting automatically for ${botDisplayName}`
            : "Follow this server's default notification setting automatically",
        }]
      : []),
    ...NOTIF_LEVELS.map((l) => ({
      value: l.display,
      raw: l.value,
      label: botId
        ? l.value === "all"
          ? "Respond to all messages"
          : l.value === "mentions"
            ? "Only when @mentioned (Recommended)"
            : "Off"
        : l.label,
      hint: botId
        ? l.value === "all"
          ? `${botDisplayName} wakes up for every new message in this server`
          : l.value === "mentions"
            ? `${botDisplayName} only wakes up when someone mentions @${botDisplayName} or replies`
            : `${botDisplayName} won't wake up for messages in this server`
        : l.value === "all"
          ? "Alert for every new message on this server"
          : l.value === "mentions"
            ? "Only alert when someone mentions @you or replies"
            : l.hint,
    })),
  ]
  const update = (display: string, raw: "all" | "mentions" | "nothing" | null) => {
    if (!botId) return onSetLevel?.(display)
    if (!botSetting.confirmed) return
    setBotSetting.mutate({ botId, scope: { kind: "server", id: serverId }, level: raw, assertActive: notificationView.capture() }, {
      onError: (error) => toastApiError(error, "Failed to update bot notifications"),
    })
  }

  return (
    <div className="w-full space-y-2">
      {(showDescription || botId) && (
        <div className="mb-3 text-sm text-muted-foreground">
          {serverNotificationActorDescription({
            serverName,
            botName: botId ? botDisplayName : null,
          })}
        </div>
      )}
      {bots.length > 0 && prefsQuery.isError && !prefsQuery.data && (
        <div role="alert" className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
          <span>Could not load your bots for this server.</span>
          <Button variant="ghost" size="sm" disabled={prefsQuery.isFetching} onClick={() => { void prefsQuery.refetch() }}>
            {prefsQuery.isFetching ? "Retrying…" : "Retry"}
          </Button>
        </div>
      )}
      {serverBots.length > 0 && (
        <div className="mb-4 flex flex-wrap gap-1" aria-label="Notification actor">
          <Button size="sm" variant={botId === null ? "secondary" : "ghost"} onClick={() => setSelectedBotId(null)}>You</Button>
          {serverBots.map((bot) => (
            <Button key={bot.id} size="sm" variant={botId === bot.id ? "secondary" : "ghost"} onClick={() => setSelectedBotId(bot.id)}>{bot.name}</Button>
          ))}
        </div>
      )}
      {botId && botSetting.isError && (
        <ConversationResolutionErrorFrame as="div" title={botSetting.forbidden ? "This bot cannot access this server." : "Could not refresh bot notifications."} retrying={botSetting.isFetching} onRetry={() => { void botSetting.refetch() }} />
      )}
      <RadioGroup value={selectedLevel} aria-label={botId ? `Notifications for ${botDisplayName}` : "Your server notifications"} onValueChange={(value) => {
        const choice = levels.find((item) => item.value === value)
        if (choice) update(choice.value, choice.raw)
      }}>
      {levels.map((l) => (
        <FieldLabel
          key={l.value}
          data-selected={selectedLevel === l.value || undefined}
          className="flex min-h-11 w-full items-center gap-3 rounded-lg border p-2 text-left cursor-pointer has-data-disabled:pointer-events-none has-data-disabled:opacity-50"
        >
            <RadioGroupItem value={l.value} disabled={Boolean(botId && (!botSetting.confirmed || setBotSetting.isPending))} />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">{l.label}</div>
            <div className="text-xs text-muted-foreground">{l.hint}</div>
          </div>
        </FieldLabel>
      ))}
      </RadioGroup>
    </div>
  )
}

function ServerBotPrivacyPanel({ serverId }: { serverId: string }) {
  const prefsQuery = useServerMyPreferences(serverId, true)
  const updatePrefs = useUpdateServerMyPreferences()
  const [confirmAutoJoinOpen, setConfirmAutoJoinOpen] = useAtom(useCreateAtom(false))

  const allowWithoutOwner = prefsQuery.data?.allowBotInPrivateWithoutOwner ?? false
  const unattendedChannels = prefsQuery.data?.unattendedPrivateChannels ?? []

  const commitToggle = (nextValue: boolean) => {
    updatePrefs.mutate(
      { serverId, allowBotInPrivateWithoutOwner: nextValue },
      {
        onSuccess: (res) => {
          if (!nextValue && res.joinedChannels.length > 0) {
            toast(`Bot privacy updated — you joined ${res.joinedChannels.length} private ${res.joinedChannels.length === 1 ? "channel" : "channels"}.`)
          } else {
            toast("Bot privacy updated")
          }
        },
        onError: (error) => toastApiError(error, "Failed to update bot privacy"),
      },
    )
  }

  const handleToggle = (checked: boolean) => {
    if (!checked && unattendedChannels.length > 0) {
      setConfirmAutoJoinOpen(true)
      return
    }
    commitToggle(checked)
  }

  if (prefsQuery.isLoading && !prefsQuery.data) {
    return (
      <div className="space-y-3 py-1">
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-14 w-full rounded-xl" />
      </div>
    )
  }

  if (prefsQuery.isError && !prefsQuery.data) {
    return (
      <ConversationResolutionErrorFrame
        as="div"
        title="Could not load bot privacy settings."
        retrying={prefsQuery.isFetching}
        onRetry={() => { void prefsQuery.refetch() }}
      />
    )
  }

  return (
    <div className="space-y-4">
      <Card size="sm">
        <CardContent className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-medium text-foreground">
              Let others add my bots to private channels I&apos;m not in
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Off by default. When off, someone can only invite your bots into a private channel after you are already in it, and leaving removes your bots too.
            </p>
          </div>
          <Switch
            data-testid={tid.serverBotPrivacySwitch}
            aria-label="Let others add my bots to private channels I'm not in"
            checked={allowWithoutOwner}
            disabled={updatePrefs.isPending}
            onCheckedChange={handleToggle}
            className="mt-0.5"
          />
        </CardContent>
      </Card>

      <Card size="sm" className="bg-muted/35">
        <CardContent className="flex items-start gap-2.5 text-xs leading-relaxed text-muted-foreground">
          <MessageSquareLock className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {allowWithoutOwner
              ? unattendedChannels.length > 0
                ? `Your bots are currently in ${unattendedChannels.length} private ${unattendedChannels.length === 1 ? "channel" : "channels"} without you. Turning this off will add you to those channels.`
                : "Others in this server can invite your bots into private channels even if you are not a member."
              : "Your bots only join private channels you belong to in this server."}
          </span>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmAutoJoinOpen}
        onOpenChange={setConfirmAutoJoinOpen}
        title="Join private channels with your bots?"
        description={
          `Turning this off will add you to ${unattendedChannels.length} private ${unattendedChannels.length === 1 ? "channel" : "channels"} where your bots are already present: ${unattendedChannels.map((c) => `#${c.channelName} (${c.bots.map((b) => b.name).join(", ")})`).join(", ")}.`
        }
        confirmLabel="Turn off & join channels"
        onConfirm={() => {
          setConfirmAutoJoinOpen(false)
          commitToggle(false)
        }}
      />
    </div>
  )
}

function SettingsMembersSkeleton({ showSearch }: { showSearch: boolean }) {
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {showSearch && <Skeleton className="mb-4 h-11 shrink-0 rounded-md sm:h-9" />}
      <Skeleton className="mb-4 h-4 w-24 shrink-0 rounded" />
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3 rounded-md px-2 py-2">
              <Skeleton className="size-11 shrink-0 rounded-full sm:size-8" />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-2/5 rounded" />
                <Skeleton className="h-3 w-16 rounded" />
              </div>
              <Skeleton className="h-6 w-16 rounded-full" />
              <Skeleton className="size-7 shrink-0 rounded-md" />
            </div>
          ))}
        </div>
      </ScrollArea>
    </div>
  )
}

function SettingsInvitesSkeleton() {
  return (
    <div className="w-full space-y-2">
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 rounded-md px-2 py-2">
          <Skeleton className="size-5 shrink-0 rounded" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-1/2 rounded" />
            <Skeleton className="h-3 w-3/4 rounded" />
          </div>
          <Skeleton className="h-7 w-14 rounded-md" />
          <Skeleton className="size-7 shrink-0 rounded-md" />
        </div>
      ))}
    </div>
  )
}
