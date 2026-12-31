"use client"
import * as msg from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_notifications_aria } from "#paraglide/messages/common_notifications_aria"
import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import { community_bots_tasks_active } from "#paraglide/messages/community_bots_tasks_active"
import { community_channels_bot_privacy } from "#paraglide/messages/community_channels_bot_privacy"
import { community_channels_invites } from "#paraglide/messages/community_channels_invites"
import { community_channels_overview } from "#paraglide/messages/community_channels_overview"
import { community_channels_trust } from "#paraglide/messages/community_channels_trust"
import { community_members_loading_more_aria } from "#paraglide/messages/community_members_loading_more_aria"
import { community_members_search_placeholder } from "#paraglide/messages/community_members_search_placeholder"
import { community_settings_members_tabs } from "#paraglide/messages/community_settings_members_tabs"
import { community_settings_nav_group_admin } from "#paraglide/messages/community_settings_nav_group_admin"
import { community_settings_nav_group_personal } from "#paraglide/messages/community_settings_nav_group_personal"
import { community_settings_overview_tabs } from "#paraglide/messages/community_settings_overview_tabs"
import { community_settings_save_changes } from "#paraglide/messages/community_settings_save_changes"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { community_settings_server_ban_confirm_desc } from "#paraglide/messages/community_settings_server_ban_confirm_desc"
import { community_settings_server_ban_reason_label } from "#paraglide/messages/community_settings_server_ban_reason_label"
import { community_settings_server_ban_reason_placeholder } from "#paraglide/messages/community_settings_server_ban_reason_placeholder"
import { community_settings_server_banned_by } from "#paraglide/messages/community_settings_server_banned_by"
import { community_settings_server_bans_empty_desc } from "#paraglide/messages/community_settings_server_bans_empty_desc"
import { community_settings_server_bans_empty_label } from "#paraglide/messages/community_settings_server_bans_empty_label"
import { community_settings_server_bans_load_error } from "#paraglide/messages/community_settings_server_bans_load_error"
import { community_settings_server_change_icon } from "#paraglide/messages/community_settings_server_change_icon"
import { community_settings_server_danger_zone } from "#paraglide/messages/community_settings_server_danger_zone"
import { community_settings_server_delete_label } from "#paraglide/messages/community_settings_server_delete_label"
import { community_settings_server_delete_warning } from "#paraglide/messages/community_settings_server_delete_warning"
import { community_settings_server_desc_placeholder } from "#paraglide/messages/community_settings_server_desc_placeholder"
import { community_settings_server_invite_disable_desc } from "#paraglide/messages/community_settings_server_invite_disable_desc"
import { community_settings_server_invite_disable_title } from "#paraglide/messages/community_settings_server_invite_disable_title"
import { community_settings_server_invites_empty_desc } from "#paraglide/messages/community_settings_server_invites_empty_desc"
import { community_settings_server_invites_empty_label } from "#paraglide/messages/community_settings_server_invites_empty_label"
import { community_settings_server_invites_load_error } from "#paraglide/messages/community_settings_server_invites_load_error"
import { community_settings_server_kick_confirm_desc } from "#paraglide/messages/community_settings_server_kick_confirm_desc"
import { community_settings_server_name_aria } from "#paraglide/messages/community_settings_server_name_aria"
import { community_settings_server_tab_banned } from "#paraglide/messages/community_settings_server_tab_banned"
import { community_settings_server_tab_general } from "#paraglide/messages/community_settings_server_tab_general"
import { community_settings_server_unban_confirm_desc } from "#paraglide/messages/community_settings_server_unban_confirm_desc"
import { community_settings_server_unban_label } from "#paraglide/messages/community_settings_server_unban_label"
import { community_settings_tab_appearance } from "#paraglide/messages/community_settings_tab_appearance"
import { community_settings_theme_label } from "#paraglide/messages/community_settings_theme_label"
import { community_shell_quick_switcher_filter_channels } from "#paraglide/messages/community_shell_quick_switcher_filter_channels"
import { download_state_loading } from "#paraglide/messages/download_state_loading"
import { home_demo_field_description } from "#paraglide/messages/home_demo_field_description"
import { home_demo_members_title } from "#paraglide/messages/home_demo_members_title"
import { observeVisibilitySentinel } from "@/lib/observe-visibility-sentinel"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useCallback, useEffect, useMemo, useRef } from "react"
import { toast } from "sonner"
import type { ServerSettingsEditor } from "./server-settings-editor"
import { useVirtualizer } from "@tanstack/react-virtual"
import {
  Ban, Link2, MoreHorizontal, Settings, Users, Trash2, UserMinus, X,
  Shield, Search, Hash, Bell, Bot, Palette, Eye,
} from "@/components/icons/lucide"
import {
  canManageServer,
  canManageServerMember,
  MAX_SERVER_BAN_REASON_LENGTH,
  ROLES,
  type CommunityRole as Role,
} from "@alook/shared"
import { ConfirmDialog, UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { formatInviteExpiry, formatRelativeTime } from "@/lib/community/format-time"
import { Input } from "@/components/ui/input"
import { AutoResizeTextarea } from "@/components/ui/auto-resize-textarea"
import { Badge } from "@/components/ui/badge"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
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
import type {
  ServerSettingsProps,
  SettingsSection,
} from "@/components/community/settings/settings-types"
import type { Member, InviteRow, ServerBanRow } from "@/lib/community/models/people"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { SettingsShell, SettingsShellPanel, type SettingsShellTab } from "./settings-shell"
import { useBots } from "@/hooks/community/use-bots"
import { useHiddenOwnBotIds } from "@/hooks/community/use-hidden-own-bot-ids"
import { HiddenBotBadge } from "../members/hidden-bot-badge"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import { ServerSettingsChannels } from "./server-settings-channels"
import { SettingsNotifications } from "./server-settings-notifications"
import { ServerSettingsAdminTheme, ServerSettingsPersonalAppearance } from "./server-settings-theme"
import { ServerSettingsTrust } from "./server-settings-trust"
import { ServerBotPrivacyPanel, ServerBotPrivacyView } from "./server-bot-privacy-panel"
import { SettingsPhotoPickerButton } from "./settings-photo-picker-button"
import { VirtualRows } from "../messages/list/virtual-cursor-list"
export { ServerBotPrivacyView, SettingsNotifications }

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
  membersKnown = true, membersFailed, membersError, membersRefreshing, onRetryMembers,
  onOpenProfile,
  onKickMember, onBanMember, onUnbanMember, onSetRole, onRevokeInvite, onCopyInvite, onDeleteServer, onUploadIcon, editor, captureSaveFeedback,
}: ServerSettingsProps) {
  const [confirmDelete, setConfirmDelete] = useAtom(useCreateAtom(false))
  const standaloneCloseGuard = useUnsavedCloseGuard({
    dirty: isAdmin && editor.dirty,
    disabled: !guardClose || editor.pending,
    onClose,
  })
  const isAdminSection = section === "overview" || section === "trust" || section === "channels" || section === "members" || section === "invites"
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
  const showHiddenCheck = isAdmin && (visibleSection === "members" || visibleSection === "trust")
  const { bots: ownedBots } = useBots({ enabled: showHiddenCheck })
  const ownedBotIds = useMemo(() => ownedBots.map((bot) => bot.id), [ownedBots])
  const hiddenOwnBotIds = useHiddenOwnBotIds(serverId, showHiddenCheck, ownedBotIds)
  const hiddenBotIds = hiddenOwnBotIds.size > 0 ? hiddenOwnBotIds : undefined

  const nav: SettingsShellTab<SettingsSection>[] = [
    ...(isAdmin
      ? [
          {
            value: "overview" as const,
            label: community_channels_overview(),
            icon: Settings,
            groupLabel: community_settings_nav_group_admin(),
          },
          { value: "trust" as const, label: community_channels_trust(), icon: Shield },
          { value: "members" as const, label: home_demo_members_title(), icon: Users },
          { value: "channels" as const, label: community_shell_quick_switcher_filter_channels(), icon: Hash },
          { value: "invites" as const, label: community_channels_invites(), icon: Link2 },
        ]
      : []),
    {
      value: "notifications",
      label: common_notifications_aria(),
      icon: Bell,
      groupLabel: community_settings_nav_group_personal(),
    },
    { value: "bot-privacy", label: community_channels_bot_privacy(), icon: Bot },
    { value: "appearance", label: community_settings_tab_appearance(), icon: Eye },
  ]
  const visibleTitle = nav.find((tab) => tab.value === visibleSection)?.label ?? visibleSection
  return (
    <>
      {canDeleteServer && (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={msg.community_bots_webhook_delete_quoted_title({ name: serverName })}
          description={community_settings_server_delete_warning()}
          confirmLabel={community_settings_server_delete_label()}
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
              hiddenBotIds={hiddenBotIds}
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
              hiddenBotIds={hiddenBotIds}
              myRole={actorRole}
              currentUserId={currentUserId}
              loading={membersLoading}
              known={membersKnown}
              failed={membersFailed}
              error={membersError}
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
              bansFailed={bansQuery.failed} bansError={bansQuery.error}
              bansRetrying={bansQuery.isFetching}
              onRetryBans={() => { void bansQuery.refetch() }}
              onSetRole={onSetRole}
            />
          </SettingsShellPanel>
        )}
        {isAdmin && (
          <SettingsShellPanel value="invites" fill>{invitesFailed && invites.length === 0 ? (
            <ConversationResolutionErrorFrame
              as="div"
              title={community_settings_server_invites_load_error()}
              source="server_invites"
              error={invitesQuery.error}
              retrying={invitesFetching}
              onRetry={() => { void retryInvites() }}
            />
          ) : <>
            {(invitesQuery.refreshFailed || invitesFailed) && (
              <div role="alert" className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
                <span>{getErrorMessage(
                  invitesQuery.error,
                  invitesKnown ? "Couldn't refresh invites." : "Couldn't load invites.",
                )}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  loading={invitesFetching}
                  loadingText={msg.common_state_retrying()}
                  onClick={() => { void retryInvites() }}
                ><span>{common_action_retry()}</span></Button>
              </div>
            )}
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
  onUploadIcon?: (file: File) => void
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
      try {
        assert()
        toast.success("Server updated")
      } catch {}
    }, (error) => toastApiError(error, "Failed to update server", assert))
  }
  return (
    <div className="w-full space-y-6">
      <Tabs
        value={overviewTab}
        onValueChange={(value) => setOverviewTab(value as "general" | "theme")}
        className="w-full gap-6"
      >
        <TabsList scrollable aria-label={community_settings_overview_tabs()}>
          <TabsTrigger value="general" className="gap-1.5 text-xs sm:text-sm">
            <Settings className="size-3.5 shrink-0" />
            <span>{community_settings_server_tab_general()}</span>
          </TabsTrigger>
          <TabsTrigger value="theme" className="gap-1.5 text-xs sm:text-sm">
            <Palette className="size-3.5 shrink-0" />
            <span>{community_settings_theme_label()}</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="general" className="w-full space-y-12 outline-none">
          <section className="min-w-0 space-y-5 overflow-x-clip">
            {/* Server icon and the shared change-icon action. */}
            <div className="flex flex-col items-center gap-2">
              <span className="block overflow-hidden rounded-2xl ring-1 ring-border/50">
                <ServerIcon id={serverId} name={name} initial={avatarInitial(name)} icon={serverIcon} size={96} className="rounded-2xl" />
              </span>
              <SettingsPhotoPickerButton
                label={community_settings_server_change_icon()}
                onSelectFile={onUploadIcon}
              />
            </div>
            {/* Server name — borderless inline title. */}
            <div>
              <Input variant="frameless"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={community_settings_server_name_aria()}
                aria-label={community_settings_server_name_aria()}
                data-testid={tid.serverSettingsName}
                className="min-h-11 w-full rounded-sm border-0 bg-transparent px-0 py-1 text-xl font-medium leading-tight tracking-tight shadow-none outline-none placeholder:font-normal placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-4 focus-visible:ring-offset-background sm:text-2xl"
              />
              <SlugHint {...namePreview} />
            </div>
            {/* Description — borderless auto-resizing textarea. */}
            <div className="space-y-2">
              <div className="text-xs text-muted-foreground">{home_demo_field_description()}</div>
              <AutoResizeTextarea
                value={desc}
                onChange={(e) => setDesc(e.target.value)}
                placeholder={community_settings_server_desc_placeholder()}
                className="min-h-11 w-full rounded-sm border-0 bg-transparent px-0 py-1 text-sm leading-6 text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-4 focus-visible:ring-offset-background"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button variant="ghost" onClick={cancel} disabled={!dirty}>
                {common_action_cancel()}
              </Button>
              <Button
                onClick={save}
                loading={editor.pending}
                loadingText={community_settings_saving()}
                disabled={!dirty || namePreview.invalid}
              >
                <span>{community_settings_save_changes()}</span>
              </Button>
            </div>
          </section>

          {onRequestDelete && (
            <section className="space-y-3 pt-2">
              <h2 className="text-base font-medium tracking-tight text-destructive">
                {community_settings_server_danger_zone()}
              </h2>
              {/* Unframed — the red heading + destructive button carry the signal;
                  the extra border/box just added weight. */}
              <p className="text-sm leading-6 text-muted-foreground">
                {community_settings_server_delete_warning()}
              </p>
              <Button variant="destructive" onClick={onRequestDelete}>
                <Trash2 className="size-4" />
                <span>{community_settings_server_delete_label()}</span>
              </Button>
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
  hiddenBotIds,
  myRole = ROLES.OWNER,
  currentUserId,
  loading,
  known,
  failed,
  error,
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
  bansFailed, bansError,
  bansRetrying,
  onRetryBans,
  onSetRole,
}: {
  members: Member[]
  hiddenBotIds?: ReadonlySet<string>
  myRole?: Role
  currentUserId?: string
  loading?: boolean
  known: boolean
  failed?: boolean
  error?: unknown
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
  bansFailed?: boolean; bansError?: unknown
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
      {failed && (
        <div role="alert" className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
          <span>{getErrorMessage(error, known ? "Couldn't refresh members." : "Couldn't load members.")}</span>
          <Button variant="ghost" size="sm" disabled={!onRetry || retrying} onClick={onRetry}>
            {retrying ? msg.common_state_retrying() : common_action_retry()}
          </Button>
        </div>
      )}
      {onSearch && (
        <div className="relative mb-4 shrink-0">
          <Search className="absolute left-2 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="h-11 pl-8 sm:h-9"
            placeholder={community_members_search_placeholder()}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
      <div className="mb-4 shrink-0 text-sm tabular-nums text-muted-foreground">
        {known
          ? query
            ? `${members.length} matches`
            : `${shownCount} members`
          : msg.community_settings_server_members_unavailable()}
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
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate text-base font-medium">{m.name}</span>
                    {hiddenBotIds?.has(m.userId) && <HiddenBotBadge userId={m.userId} />}
                  </div>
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
                              ? msg.community_settings_server_role_admin_desc()
                              : msg.community_settings_server_role_member_desc()}
                          </span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                {canManageTarget && (
                  onBanMember ? (
                    <DropdownMenu>
                      <Tooltip>
                        <DropdownMenuTrigger render={
                          <TooltipTrigger render={
                            <Button
                              disabled={!onKickMember && !onBanMember}
                              variant="ghost"
                              size="icon-sm"
                              aria-label={msg.community_settings_server_member_actions()}
                              data-testid={tid.serverMemberActions(m.userId)}
                              className="text-muted-foreground hover:text-foreground"
                            />
                          } />
                        }>
                          <MoreHorizontal className="size-4" />
                        </DropdownMenuTrigger>
                        <TooltipContent>{msg.community_settings_server_member_actions()}</TooltipContent>
                      </Tooltip>
                      <DropdownMenuContent align="end" className="w-48">
                        {onKickMember && (
                          <DropdownMenuItem
                            data-testid={tid.serverMemberKick(m.userId)}
                            onClick={() => setRemovingMember(m)}
                          >
                            <UserMinus className="size-4" /> {msg.community_settings_server_remove_from_server()}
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
                          <Ban className="size-4" /> {msg.community_settings_server_ban_from_server()}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : (
                    <IconButton
                      disabled={!onKickMember}
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground hover:text-destructive"
                      tooltip={msg.community_settings_server_remove_member_tooltip()}
                      onClick={() => setRemovingMember(m)}
                    >
                      <Trash2 className="size-4" />
                    </IconButton>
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
              <div
                role="status"
                aria-label={community_members_loading_more_aria()}
                aria-busy="true"
                className="space-y-2"
              >
                <span className="sr-only">{download_state_loading()}</span>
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
      source="server_bans"
      error={bansError}
      title={community_settings_server_bans_load_error()}
      retrying={Boolean(bansRetrying)}
      onRetry={() => onRetryBans?.()}
    />
  ) : banRows.length === 0 ? (
    <div className="flex flex-1 flex-col">
      <EmptyState
        icon={Shield}
        label={community_settings_server_bans_empty_label()}
        description={community_settings_server_bans_empty_desc()}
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
                {row.isBot && (
                  <Badge variant="outline" className="text-xs">
                    {community_bots_privacy_bot_label()}
                  </Badge>
                )}
              </div>
              {row.reason && (
                <div className="truncate text-xs text-foreground/80">{row.reason}</div>
              )}
              <div className="text-xs text-muted-foreground" suppressHydrationWarning>
                {community_settings_server_banned_by({
                  name: row.bannedByName,
                  time: formatRelativeTime(row.createdAt),
                })}
              </div>
            </div>
            <Button
              variant="secondary"
              size="sm"
              data-testid={tid.serverUnbanButton(row.userId)}
              disabled={!onUnbanMember}
              onClick={() => setUnbanningUser(row)}
            >
              {community_settings_server_unban_label()}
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
          <TabsList scrollable aria-label={community_settings_members_tabs()} scrollClassName="shrink-0">
            <TabsTrigger
              value="members"
              data-testid={tid.serverMembersTab}
              className="gap-1.5 text-xs sm:text-sm"
            >
              {community_bots_tasks_active()}
            </TabsTrigger>
            <TabsTrigger
              value="banned"
              data-testid={tid.serverBansTab}
              className="gap-1.5 text-xs sm:text-sm"
            >
              <span>{community_settings_server_tab_banned()}</span>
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
        title={msg.community_members_remove_from_server_title({
          name: removingMember?.name ?? msg.community_members_this_member(),
        })}
        description={community_settings_server_kick_confirm_desc()}
        confirmLabel={msg.common_action_remove()}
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
        title={msg.community_settings_server_ban_confirm_title({
          name: banningMember?.name ?? msg.community_members_this_member(),
        })}
        description={community_settings_server_ban_confirm_desc()}
        confirmLabel={msg.community_settings_server_ban_member_confirm()}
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
            {community_settings_server_ban_reason_label()}
          </label>
          <Input
            id="server-ban-reason"
            data-testid={tid.serverBanReasonInput}
            value={banReason}
            maxLength={MAX_SERVER_BAN_REASON_LENGTH}
            onChange={(e) => setBanReason(e.target.value)}
            placeholder={community_settings_server_ban_reason_placeholder()}
          />
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={unbanningUser !== null}
        onOpenChange={(o) => { if (!o) setUnbanningUser(null) }}
        title={msg.community_settings_server_unban_confirm_title({
          name: unbanningUser?.name ?? msg.community_settings_this_user(),
        })}
        description={community_settings_server_unban_confirm_desc()}
        confirmLabel={community_settings_server_unban_label()}
        onConfirm={() => {
          if (unbanningUser) onUnbanMember?.(unbanningUser.userId)
          setUnbanningUser(null)
        }}
      />
    </div>
  )
}

function SettingsInvites({
  invites,
  loading,
  onRevokeInvite,
  onCopyInvite,
}: {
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
        <EmptyState
          icon={Link2}
          label={community_settings_server_invites_empty_label()}
          description={community_settings_server_invites_empty_desc()}
        />
      )}
      {invites.map((iv) => (
        <div key={iv.code} className="flex items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-accent/40">
          <Link2 className="size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div data-testid={tid.inviteToken} className="truncate font-mono text-sm">{iv.code}</div>
            <div className="text-xs tabular-nums text-muted-foreground" suppressHydrationWarning>
              {msg.community_settings_server_invite_meta({
                by: iv.by,
                usesText: iv.maxUses ? `${iv.uses} / ${iv.maxUses}` : String(iv.uses),
                expiry: formatInviteExpiry(iv.expiresAt),
              })}
            </div>
          </div>
          <Button
            disabled={!onCopyInvite}
            variant="secondary"
            size="sm"
            data-testid={tid.inviteCopy}
            onClick={() => onCopyInvite?.(iv.code)}
          >
            {common_action_copy()}
          </Button>
          <IconButton
            disabled={!onRevokeInvite}
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-destructive"
            tooltip={msg.community_settings_server_invite_disable_label()}
            onClick={() => setRevokingCode(iv.code)}
          >
            <X className="size-4" />
          </IconButton>
        </div>
      ))}
      <ConfirmDialog
        open={revokingCode !== null}
        onOpenChange={(o) => { if (!o) setRevokingCode(null) }}
        title={community_settings_server_invite_disable_title()}
        description={community_settings_server_invite_disable_desc()}
        confirmLabel={msg.community_settings_server_invite_disable_label()}
        onConfirm={() => { if (revokingCode) onRevokeInvite?.(revokingCode); setRevokingCode(null) }}
      />
    </div>
  )
}

function SettingsMembersSkeleton({ showSearch }: { showSearch: boolean }) {
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {showSearch && <Skeleton className="mb-4 h-11 shrink-0 rounded-md sm:h-9" />}
      <Skeleton className="mb-4 h-4 w-24 shrink-0 rounded" />
      <ScrollArea className="min-h-0 flex-1"><div className="space-y-2">{Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 rounded-md px-2 py-2">
          <Skeleton className="size-11 shrink-0 rounded-full sm:size-8" />
          <div className="flex min-w-0 flex-1 flex-col gap-2"><Skeleton className="h-4 w-2/5 rounded" /><Skeleton className="h-3 w-16 rounded" /></div>
          <Skeleton className="h-6 w-16 rounded-full" /><Skeleton className="size-7 shrink-0 rounded-md" />
        </div>
      ))}</div></ScrollArea>
    </div>
  )
}

function SettingsInvitesSkeleton() {
  return (
    <div className="w-full space-y-2">{Array.from({ length: 3 }).map((_, i) => (
      <div key={i} className="flex items-center gap-3 rounded-md px-2 py-2">
        <Skeleton className="size-5 shrink-0 rounded" />
        <div className="flex min-w-0 flex-1 flex-col gap-2"><Skeleton className="h-4 w-1/2 rounded" /><Skeleton className="h-3 w-3/4 rounded" /></div>
        <Skeleton className="h-7 w-14 rounded-md" /><Skeleton className="size-7 shrink-0 rounded-md" />
      </div>
    ))}</div>
  )
}
