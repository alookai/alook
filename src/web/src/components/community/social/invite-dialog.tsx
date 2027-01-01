"use client"

import * as msg from "#paraglide/messages"
import { createStore, useSelector } from "@tanstack/react-store"
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query"
import { useVirtualizer } from "@tanstack/react-virtual"
import { memo, useCallback, useEffect, useId, useMemo, useRef } from "react"
import { Check, ChevronDown, Link2, RefreshCw, Search } from "@/components/icons/lucide"
import { toast } from "sonner"
import { Alert } from "@/components/ui/alert"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  BADGE_LEFT_BG,
  BADGE_RIGHT_BG,
  buildAlookBadgeDataUri,
  buildInviteBadgeHtml,
  buildInviteBadgeMarkdown,
  DEFAULT_INVITE_BADGE_RIGHT_LABEL,
  MAX_BADGE_LABEL_CODE_POINTS,
  resolveBadgeLabels,
  resolveDefaultBadgeLeftLabel,
} from "@/lib/alook-badge"
import { Avatar } from "../community-avatar"
import { PeoplePickerBody, PeoplePickerHeader, PeoplePickerRowsSkeleton, resolvePeoplePickerViewState } from "../people-picker"
import { hasStatus } from "./status-presets"
import { isSelfBotFriendship, MAX_INVITE_EXPIRY_DAYS } from "@alook/shared"
import { formatExpiryTime } from "@/lib/community/format-time"
import { useInvitableFriends } from "@/hooks/community/use-invitable-friends"
import { useResolveOrCreateInvite, useCreateOrGetDm, useAddOwnedBotToServer } from "@/hooks/community/mutations"
import { useFriendsPresence } from "@/hooks/community/use-friends"
import { useDmMessageSender, type DmSendReceipt } from "@/hooks/community/use-dm-message-sender"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useTransientState } from "@/hooks/use-transient-state"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElement,
  observeCommunityVirtualizerRect,
} from "@/hooks/community/virtualizer-react-options"
import { useInvites } from "@/hooks/community/use-server-panels"
import { formatApiError, getErrorMessage, toastApiError } from "@/lib/api/client"
import { isAbortError, type FeatureErrorMap } from "@/lib/errors"
import { SERVER_ERROR_MAP } from "@/lib/community/servers/server-error-map"
import { INVITE_ERROR_MAP } from "@/lib/community/social/social-error-map"
import { copyTextToClipboard } from "@/lib/clipboard"
import { findCachedActiveDmId } from "@/lib/community/channels/dm-cache"
import type { Friend } from "@/lib/community/models/people"
import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_social_invite_badge_copy_html } from "#paraglide/messages/community_social_invite_badge_copy_html"
import { community_social_invite_badge_copy_markdown } from "#paraglide/messages/community_social_invite_badge_copy_markdown"
import { community_social_invite_badge_expiring_hint } from "#paraglide/messages/community_social_invite_badge_expiring_hint"
import { community_social_invite_badge_left } from "#paraglide/messages/community_social_invite_badge_left"
import { community_social_invite_badge_limited_hint } from "#paraglide/messages/community_social_invite_badge_limited_hint"
import { community_social_invite_badge_right } from "#paraglide/messages/community_social_invite_badge_right"
import { community_social_invite_badge_switched_permanent } from "#paraglide/messages/community_social_invite_badge_switched_permanent"
import { community_social_invite_badge_switching_permanent } from "#paraglide/messages/community_social_invite_badge_switching_permanent"
import { community_social_invite_badge_tab } from "#paraglide/messages/community_social_invite_badge_tab"
import { community_social_invite_badge_use_permanent } from "#paraglide/messages/community_social_invite_badge_use_permanent"
import { community_social_invite_create_new_link } from "#paraglide/messages/community_social_invite_create_new_link"
import { community_social_invite_expire_after } from "#paraglide/messages/community_social_invite_expire_after"
import { community_social_invite_link_tab } from "#paraglide/messages/community_social_invite_link_tab"
import { community_social_invite_loading } from "#paraglide/messages/community_social_invite_loading"
import { community_social_invite_max_uses } from "#paraglide/messages/community_social_invite_max_uses"
import { community_social_invite_new_link_options } from "#paraglide/messages/community_social_invite_new_link_options"
import { community_social_invite_share_format_aria } from "#paraglide/messages/community_social_invite_share_format_aria"
import { community_social_invite_share_heading } from "#paraglide/messages/community_social_invite_share_heading"
import {
  community_social_friends_search_placeholder,
} from "#paraglide/messages/community_social_friends_search_placeholder"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { captureProductAnalytics } from "@/lib/product-analytics"

const INVITE_ORIGIN =
  typeof window !== "undefined" ? window.location.origin : ""
const INVITE_FRIEND_ROW_ESTIMATE = 60
const MAX_EXPIRY_CLOCK_SKEW_BUFFER_MS = 2 * 60 * 1000

const INVITE_EXPIRY_PRESETS = [
  { value: "30m", getLabel: () => msg.community_social_invite_expiry_minutes({ count: 30 }), ms: 30 * 60 * 1000 },
  { value: "1h", getLabel: () => msg.community_social_invite_expiry_hour_one(), ms: 60 * 60 * 1000 },
  { value: "6h", getLabel: () => msg.community_social_invite_expiry_hours({ count: 6 }), ms: 6 * 60 * 60 * 1000 },
  { value: "12h", getLabel: () => msg.community_social_invite_expiry_hours({ count: 12 }), ms: 12 * 60 * 60 * 1000 },
  { value: "1d", getLabel: () => msg.community_social_invite_expiry_day_one(), ms: 24 * 60 * 60 * 1000 },
  { value: "7d", getLabel: () => msg.community_social_invite_expiry_days({ count: 7 }), ms: 7 * 24 * 60 * 60 * 1000 },
  {
    value: "30d",
    getLabel: () => msg.community_social_invite_expiry_days({ count: 30 }),
    ms: MAX_INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000 - MAX_EXPIRY_CLOCK_SKEW_BUFFER_MS,
  },
  { value: "never", getLabel: () => msg.community_social_invite_expiry_never(), ms: null },
] as const

type InviteExpiryPreset = (typeof INVITE_EXPIRY_PRESETS)[number]["value"]

const INVITE_MAX_USES_PRESETS = [
  { value: "unlimited", getLabel: () => msg.community_social_invite_max_uses_unlimited(), maxUses: undefined },
  { value: "1", getLabel: () => msg.community_social_invite_max_uses_one(), maxUses: 1 },
  { value: "5", getLabel: () => msg.community_social_invite_max_uses_many({ count: 5 }), maxUses: 5 },
  { value: "10", getLabel: () => msg.community_social_invite_max_uses_many({ count: 10 }), maxUses: 10 },
  { value: "25", getLabel: () => msg.community_social_invite_max_uses_many({ count: 25 }), maxUses: 25 },
  { value: "50", getLabel: () => msg.community_social_invite_max_uses_many({ count: 50 }), maxUses: 50 },
  { value: "100", getLabel: () => msg.community_social_invite_max_uses_many({ count: 100 }), maxUses: 100 },
] as const

type InviteMaxUsesPreset = (typeof INVITE_MAX_USES_PRESETS)[number]["value"]

export function buildInviteCreateOptions(
  expiryPreset: InviteExpiryPreset,
  maxUsesPreset: InviteMaxUsesPreset,
  nowMs = Date.now(),
): { expiresAt?: string; maxUses?: number } {
  const expiry = INVITE_EXPIRY_PRESETS.find((item) => item.value === expiryPreset)
  const uses = INVITE_MAX_USES_PRESETS.find((item) => item.value === maxUsesPreset)
  return {
    ...(expiry?.ms ? { expiresAt: new Date(nowMs + expiry.ms).toISOString() } : {}),
    ...(uses?.maxUses !== undefined ? { maxUses: uses.maxUses } : {}),
  }
}

export function formatInviteLinkSummary(
  invite: { uses?: number; maxUses?: number | null; expiresAt?: string | null },
  nowMs = Date.now(),
): string {
  const expiryText = invite.expiresAt
    ? (() => {
        const formatted = formatExpiryTime(invite.expiresAt, nowMs)
        return formatted === "expired"
          ? msg.community_social_email_status_expired()
          : msg.community_social_invite_expires_at({ time: formatted })
      })()
    : msg.community_social_invite_never_expires()
  const usesText = invite.maxUses != null
    ? (invite.maxUses === 1
      ? msg.community_social_invite_uses_count_one({ used: invite.uses ?? 0, max: invite.maxUses })
      : msg.community_social_invite_uses_count_many({ used: invite.uses ?? 0, max: invite.maxUses }))
    : msg.community_social_invite_unlimited_uses()
  return `${expiryText} · ${usesText}`
}

function inviteUrl(token: string) {
  return `${INVITE_ORIGIN}/c/invite/${token}`
}

export const InviteFriendRow = memo(function InviteFriendRow({
  friend,
  tokenReady,
  friendsReady = tokenReady,
  inviting,
  invited,
  onInvite,
}: {
  friend: Friend
  tokenReady: boolean
  friendsReady?: boolean
  inviting: boolean
  invited: boolean
  onInvite: (friend: Friend) => void
}) {
  const directJoin = isSelfBotFriendship(friend.id)
  const ready = directJoin ? friendsReady : tokenReady
  return (
    <div
      data-slot="people-picker-row"
      className="flex items-center gap-3.5 rounded-xl px-3 py-2.5 transition-colors hover:bg-accent/40"
    >
      <Avatar
        label={friend.avatar || friend.name}
        seed={friend.userId}
        size={38}
        presence={friend.status}
        ringColor="var(--tn-sticker-face, var(--popover))"
      />
      <div className="min-w-0 flex-1">
        <div className="truncate text-base font-semibold leading-snug tracking-[-0.01em]">{friend.name}</div>
        <div className="truncate text-xs text-muted-foreground">
          {friend.discriminator ? (
            <span className="font-mono">#{friend.discriminator} · </span>
          ) : null}
          {hasStatus(friend.statusEmoji, friend.statusText) ? (
            <span>{`${friend.statusEmoji} ${friend.statusText}`}</span>
          ) : (
            <span className="capitalize">{friend.status}</span>
          )}
        </div>
      </div>
      <Button
        size="sm"
        variant={invited ? "secondary" : "default"}
        loading={inviting}
        loadingText={directJoin ? msg.community_members_adding() : msg.auth_state_sending()}
        aria-label={
          inviting
            ? directJoin
              ? msg.community_social_invite_adding_bot_aria()
              : msg.community_social_invite_sending_aria()
            : undefined
        }
        disabled={!ready || invited || !friend.userId}
        onClick={() => onInvite(friend)}
      >
        <span>
          {invited
            ? directJoin
              ? msg.community_social_invite_added()
              : msg.home_demo_invited()
            : directJoin
              ? msg.community_messages_annotate_action_add()
              : msg.home_demo_invite()}
        </span>
      </Button>
    </div>
  )
})

export async function awaitCommittedInvite(
  receipt: DmSendReceipt,
  onCommitted: () => void = () => { void captureProductAnalytics({ event: "human_invitation_sent" }) },
) {
  if (!receipt.accepted) throw new Error(msg.community_social_invite_send_failed())
  const committed = await receipt.committed
  if (!committed.ok) throw committed.error
  onCommitted()
}

export async function copyInviteLink(
  url: string,
  writeText: (value: string) => Promise<void>,
  onCopied: () => void = () => { void captureProductAnalytics({ event: "human_invitation_copied" }) },
) {
  await writeText(url)
  onCopied()
}

/**
 * Invite dialog: friends list at the top (each with an "Invite"
 * button that sends the invite URL as a DM), plus a copyable link at the
 * bottom. Modal-shaped (not floating) so the vertical stack of friends can
 * comfortably scroll without fighting a popover's anchor boundaries.
 *
 * The invite link is resolved lazily on open: reuse an existing valid invite
 * if one exists in cache, otherwise POST a new one. This bounds the total
 * active-invite count regardless of how often the dialog gets opened.
 */
type InviteShareMode = "link" | "badge"
type InviteBadgeFormat = "markdown" | "html"
type InviteCreateIntent = "custom" | "permanent"
type InviteCreateFailure = { intent: InviteCreateIntent; message: string } | null

const INVITE_DIALOG_ERROR_MAP: FeatureErrorMap = { ...SERVER_ERROR_MAP, ...INVITE_ERROR_MAP }

export function InviteDialog({
  open,
  onOpenChange,
  serverId,
  serverName,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  serverId: string
  serverName: string
}) {
  const currentUser = useCurrentUser()
  const client = useQueryClient()
  const badgeLeftId = useId()
  const badgeRightId = useId()
  const view = useCommunityViewSource("server-invite:" + serverId, open)
  const ui = useMemo(() => ({
    scope: [serverId, currentUser.id, open],
    store: createStore({
      query: "",
      invitedUserIds: new Set<string>(),
      shareMode: "link" as InviteShareMode,
      badgeLeft: null as string | null,
      badgeRight: null as string | null,
      editingLink: false,
      expiryPreset: "7d" as InviteExpiryPreset,
      maxUsesPreset: "unlimited" as InviteMaxUsesPreset,
      resolvedCode: undefined as string | undefined,
      createIntent: null as InviteCreateIntent | null,
      createFailure: null as InviteCreateFailure,
    }),
  }), [serverId, currentUser.id, open]).store
  const query = useSelector(ui, (state) => state.query)
  const invitedUserIds = useSelector(ui, (state) => state.invitedUserIds)
  const shareMode = useSelector(ui, (state) => state.shareMode)
  const badgeLeft = useSelector(ui, (state) => state.badgeLeft)
  const badgeRight = useSelector(ui, (state) => state.badgeRight)
  const editingLink = useSelector(ui, (state) => state.editingLink)
  const expiryPreset = useSelector(ui, (state) => state.expiryPreset)
  const maxUsesPreset = useSelector(ui, (state) => state.maxUsesPreset)
  const resolvedCode = useSelector(ui, (state) => state.resolvedCode)
  const createIntent = useSelector(ui, (state) => state.createIntent)
  const createFailure = useSelector(ui, (state) => state.createFailure)
  const setQuery = (query: string) => ui.setState((state) => ({ ...state, query }))
  const setShareMode = (shareMode: InviteShareMode) =>
    ui.setState((state) => ({ ...state, shareMode, createFailure: null }))
  const setBadgeLeft = (badgeLeft: string) => ui.setState((state) => ({ ...state, badgeLeft }))
  const setBadgeRight = (badgeRight: string) => ui.setState((state) => ({ ...state, badgeRight }))
  const setEditingLink = (editingLink: boolean) =>
    ui.setState((state) => ({ ...state, editingLink, createFailure: null }))
  const setExpiryPreset = (expiryPreset: InviteExpiryPreset) => ui.setState((state) => ({ ...state, expiryPreset }))
  const setMaxUsesPreset = (maxUsesPreset: InviteMaxUsesPreset) => ui.setState((state) => ({ ...state, maxUsesPreset }))
  useFriendsPresence(open)
  const friendsQuery = useInvitableFriends(serverId, open)
  const invitesQuery = useInvites(serverId, open)
  const { friends } = friendsQuery
  const resolver = useResolveOrCreateInvite(serverId)
  const createOrGetDm = useCreateOrGetDm()
  const addOwnedBot = useAddOwnedBotToServer()
  const { accept: acceptDmMessage } = useDmMessageSender()
  const currentResolution = resolver.variables?.assert.signal === view.signal
  const selectedCode = resolvedCode ?? (currentResolution ? resolver.data?.token : undefined)
  const activeInvite = invitesQuery.observed ? invitesQuery.invites.find((row) => row.code === selectedCode) : undefined
  const token = activeInvite?.code
  const isCreatingInvite = currentResolution && Boolean(resolver.variables?.forceNew) && resolver.isPending
  const isGeneratingCustom = isCreatingInvite && createIntent === "custom"
  const isGeneratingPermanent = isCreatingInvite && createIntent === "permanent"
  const isExpiringOrLimited = Boolean(activeInvite && (activeInvite.expiresAt != null || activeInvite.maxUses != null))
  const defaultBadgeLeft = useMemo(() => resolveDefaultBadgeLeftLabel(serverName), [serverName])
  const badgeLeftValue = badgeLeft ?? defaultBadgeLeft
  const badgeRightValue = badgeRight ?? DEFAULT_INVITE_BADGE_RIGHT_LABEL
  const resolvedBadgeLabels = useMemo(
    () => resolveBadgeLabels(
      { left: badgeLeftValue, right: badgeRightValue },
      { left: defaultBadgeLeft, right: DEFAULT_INVITE_BADGE_RIGHT_LABEL },
    ),
    [badgeLeftValue, badgeRightValue, defaultBadgeLeft],
  )
  const badgePreviewSrc = useMemo(
    () => buildAlookBadgeDataUri(resolvedBadgeLabels),
    [resolvedBadgeLabels],
  )
  const resolveFailure =
    currentResolution && resolver.error && !isAbortError(resolver.error)
      ? formatApiError(resolver.error, msg.community_social_invite_create_link_failed(), INVITE_DIALOG_ERROR_MAP)
      : null
  const inviteListFailure =
    !activeInvite && invitesQuery.isError && !isAbortError(invitesQuery.error)
      ? formatApiError(invitesQuery.error, msg.community_social_invite_load_link_failed(), INVITE_DIALOG_ERROR_MAP)
      : null
  const initialLinkFailure = !token ? (resolveFailure ?? inviteListFailure) : null
  const resolveInvite = resolver.mutate
  useEffect(() => {
    if (!open || currentResolution) return
    const assert = view.tryCapture()
    if (!assert) return
    resolveInvite({ currentUserId: currentUser.id, assert }, {
      onSuccess: (result) => {
        try { assert() } catch { return }
        ui.setState((state) => ({ ...state, resolvedCode: result.token }))
      },
    })
  }, [open, currentResolution, view, currentUser.id, resolveInvite, ui])
  const retryInviteLink = () => {
    if (resolver.isPending) return
    if (invitesQuery.isError) void invitesQuery.refetch()
    const assert = view.tryCapture()
    if (!assert) return
    resolveInvite({ currentUserId: currentUser.id, assert }, {
      onSuccess: (result) => {
        try { assert() } catch { return }
        ui.setState((state) => ({ ...state, resolvedCode: result.token }))
      },
    })
  }
  const [copiedLink, setCopiedLink] = useTransientState<true>(2000, open)
  const [copiedBadge, setCopiedBadge] = useTransientState<InviteBadgeFormat>(2000, open)
  const notifyPermanentSwitch = () => {
    trackAnalyticsEvent({
      kind: "interaction",
      name: "invite_dialog.use_permanent",
      surface: "invite_dialog",
    })
    toast.success(community_social_invite_badge_switched_permanent())
  }
  const createInvite = (
    intent: InviteCreateIntent,
    opts: { expiresAt?: string; maxUses?: number } = {},
  ) => {
    if (resolver.isPending) return
    const assert = view.tryCapture()
    if (!assert) return
    ui.setState((state) => ({ ...state, createIntent: intent, createFailure: null }))
    resolveInvite({ currentUserId: currentUser.id, assert, forceNew: true, ...opts }, {
      onSuccess: (result) => {
        try { assert() } catch { return }
        ui.setState((state) => ({
          ...state,
          resolvedCode: result.token,
          editingLink: false,
          createIntent: null,
          createFailure: null,
        }))
        if (intent === "permanent") {
          notifyPermanentSwitch()
        } else {
          toast.success(msg.community_social_invite_link_created())
        }
      },
      onError: (error) => {
        try { assert() } catch { return }
        if (isAbortError(error)) {
          ui.setState((state) => ({ ...state, createIntent: null }))
          return
        }
        const fallback = msg.community_social_invite_create_link_failed()
        toastApiError(error, fallback, { assertActive: assert, map: INVITE_DIALOG_ERROR_MAP })
        const message = formatApiError(error, fallback, INVITE_DIALOG_ERROR_MAP).message
        ui.setState((state) => ({ ...state, createIntent: null, createFailure: { intent, message } }))
      },
    })
  }
  const generateCustomLink = () => {
    createInvite("custom", buildInviteCreateOptions(expiryPreset, maxUsesPreset))
  }
  const createPermanentLink = () => {
    if (resolver.isPending) return
    const existingPermanent = invitesQuery.invites.find(
      (row) => invitesQuery.observed && row.creatorId === currentUser.id && !row.expiresAt && row.maxUses === null,
    )
    if (existingPermanent) {
      ui.setState((state) => ({
        ...state,
        resolvedCode: existingPermanent.code,
        editingLink: false,
        createIntent: null,
        createFailure: null,
      }))
      notifyPermanentSwitch()
      return
    }
    createInvite("permanent")
  }

  type SendIntent =
    | { kind: "bot-add"; userId: string; name: string; assert: ReturnType<typeof view.capture> }
    | { kind: "dm-invite"; userId: string; token: string; author: { id: string; name: string; avatar: string }; assert: ReturnType<typeof view.capture> }
  const viewportRef = useRef<HTMLDivElement>(null)
  const sendKey = useMemo(() => ["community", "invite-send", serverId] as const, [serverId])
  const sender = useMutation({
    mutationKey: sendKey,
    gcTime: 0,
    mutationFn: async (intent: SendIntent) => {
      intent.assert()
      if (intent.kind === "bot-add") {
        if (!friendsQuery.isCurrentRead()) throw new DOMException("Invite inputs changed", "AbortError")
        await addOwnedBot.mutateAsync({ serverId, userId: intent.userId, assertActive: intent.assert })
        intent.assert()
        ui.setState((state) => ({ ...state, invitedUserIds: new Set(state.invitedUserIds).add(intent.userId) }))
        return
      }
      if (!friendsQuery.isCurrentRead() || !invitesQuery.isCurrentRead()) throw new DOMException("Invite inputs changed", "AbortError")
      const dmId = findCachedActiveDmId(client, intent.userId)
        ?? (await createOrGetDm.mutateAsync({ userId: intent.userId, assertActive: intent.assert })).conversation.id
      intent.assert()
      const receipt = acceptDmMessage({ dmId, content: inviteUrl(intent.token), author: intent.author, assertActive: intent.assert })
      await awaitCommittedInvite(receipt, () => { intent.assert(); void captureProductAnalytics({ event: "human_invitation_sent" }, intent.assert) })
      intent.assert()
      ui.setState((state) => ({ ...state, invitedUserIds: new Set(state.invitedUserIds).add(intent.userId) }))
    },
    onError: (error, intent) => {
      try { intent.assert() } catch { return }
      const fallback = intent.kind === "bot-add"
        ? msg.community_social_invite_add_bot_failed()
        : msg.community_social_invite_send_failed()
      toastApiError(error, fallback, { assertActive: intent.assert, map: INVITE_DIALOG_ERROR_MAP })
    },
  })
  const pending = useMutationState({ filters: { mutationKey: sendKey, status: "pending" }, select: (mutation) => mutation.state.variables as SendIntent | undefined })
  const invitingUserIds = useMemo(
    () => new Set(pending.filter((intent) => intent?.assert.signal === view.signal).map((intent) => intent!.userId)),
    [pending, view.signal],
  )
  const copier = useMutation({
    gcTime: 0,
    mutationFn: async ({
      value,
      kind,
      assert,
    }: {
      value: string
      kind: "link" | InviteBadgeFormat
      assert: ReturnType<typeof view.capture>
    }) => {
      assert()
      if (!invitesQuery.isCurrentRead()) throw new DOMException("Invite changed", "AbortError")
      await copyInviteLink(
        value,
        (text) => {
          assert()
          return copyTextToClipboard(text)
        },
        () => {
          assert()
          void captureProductAnalytics({ event: "human_invitation_copied" }, assert)
          if (kind !== "link") {
            trackAnalyticsEvent({
              kind: "interaction",
              name: "invite_dialog.copy_badge",
              surface: "invite_dialog",
              target: kind,
            })
          }
        },
      )
      assert()
      if (kind === "link") {
        setCopiedLink(true)
      } else {
        setCopiedBadge(kind)
      }
    },
    onError: (_error, intent) => {
      try {
        intent.assert()
        toast.error(msg.community_social_invite_copy_manual())
      } catch {}
    },
  })
  const handleOpenChange = (next: boolean) => {
    if (!next) view.retire()
    onOpenChange(next)
  }
  const eligibleFriends = useMemo<Friend[]>(() => {
    const normalized = query.trim().toLowerCase()
    return friends.filter((friend) => !normalized || friend.name.toLowerCase().includes(normalized) || friend.sub.toLowerCase().includes(normalized))
  }, [friends, query])
  const pickerState = resolvePeoplePickerViewState({
    resolved: friendsQuery.data !== undefined,
    error: friendsQuery.isError,
    sourceCount: friends.length,
    visibleCount: eligibleFriends.length,
    query,
  })
  const latestInviteRef = useLatestRef({ token, friendsQuery, invitesQuery, ui, view, sendKey, sender, currentUser })
  const inviteFriend = useCallback((friend: Friend) => {
    const { token: currentToken, friendsQuery: currentFriendsQuery, invitesQuery: currentInvitesQuery, ui: currentUi, view: currentView, sendKey: currentSendKey, sender: currentSender, currentUser: user } = latestInviteRef.current
    if (!currentFriendsQuery.isCurrentRead() || !friend.userId || !currentFriendsQuery.friends.some(row => row.userId === friend.userId) || currentUi.get().invitedUserIds.has(friend.userId)) return
    const directJoin = isSelfBotFriendship(friend.id)
    if (!directJoin && (!currentToken || !currentInvitesQuery.isCurrentRead())) return
    const assert = currentView.capture()
    const pendingMutations = client.getMutationCache().findAll({ mutationKey: currentSendKey, status: "pending" })
    if (pendingMutations.some((mutation) => { const intent = mutation.state.variables as SendIntent | undefined; return intent && intent.userId === friend.userId && intent.assert.signal === assert.signal })) return
    if (directJoin) {
      currentSender.mutate({ kind: "bot-add", userId: friend.userId, name: friend.name, assert })
      return
    }
    currentSender.mutate({ kind: "dm-invite", userId: friend.userId, token: currentToken!, author: { id: user.id, name: user.name, avatar: user.avatar }, assert })
  }, [client, latestInviteRef])
  const copyLink = () => {
    if (token && invitesQuery.isCurrentRead() && !copier.isPending) {
      copier.mutate({ value: inviteUrl(token), kind: "link", assert: view.capture() })
    }
  }
  const copyBadge = (format: InviteBadgeFormat) => {
    if (!token || !invitesQuery.isCurrentRead() || copier.isPending) return
    const url = inviteUrl(token)
    const snippet = format === "markdown"
      ? buildInviteBadgeMarkdown(url, INVITE_ORIGIN, resolvedBadgeLabels)
      : buildInviteBadgeHtml(url, INVITE_ORIGIN, resolvedBadgeLabels)
    copier.mutate({ value: snippet, kind: format, assert: view.capture() })
  }
  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    count: open ? eligibleFriends.length : 0,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => INVITE_FRIEND_ROW_ESTIMATE,
    overscan: 8,
    initialRect: { width: 440, height: 400 },
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })
  const virtualItems = virtualizer.getVirtualItems()
  const friendsReady = friendsQuery.observed
  const tokenReady = Boolean(token) && friendsReady

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-own-padding=""
        className="flex h-[max(75%,min(32rem,calc(100%-2rem)))] max-h-[calc(100%-2rem)] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-120"
      >
        <PeoplePickerHeader
          title={msg.home_demo_invite_friends_heading({ serverName })}
          subtitle={msg.community_social_invite_direct_subtitle()}
        />

        <div className="px-5 pt-3 pb-2">
          <label className="relative block">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={community_social_friends_search_placeholder()}
              className="h-10 rounded-xl pl-9.5 text-sm"
            />
          </label>
        </div>

        <ScrollArea
          viewportRef={viewportRef}
          className="min-h-0 flex-1"
          viewportClassName="overflow-x-hidden overflow-y-auto"
          contentClassName="flex min-h-full flex-col px-2 py-1.5"
        >
          <PeoplePickerBody
            state={pickerState}
            loading={(
              <div data-slot="invite-friends-loading">
                <PeoplePickerRowsSkeleton secondaryLine actionClassName="w-16" />
              </div>
            )}
            errorMessage={getErrorMessage(
              friendsQuery.error,
              msg.community_channels_group_load_friends_failed(),
            )}
            emptyMessage={friendsQuery.totalFriends === 0
              ? msg.community_social_invite_no_friends_yet()
              : msg.community_social_invite_no_friends_left()}
            retrying={friendsQuery.isFetching}
            refreshFailed={friendsQuery.data !== undefined && friendsQuery.isError}
            onRetry={() => { void friendsQuery.refetch() }}
          >
            <div ref={virtualizer.containerRef} className="relative w-full shrink-0" style={{ height: virtualizer.getTotalSize() }}>
              {virtualItems.map((virtualItem) => {
                const f = eligibleFriends[virtualItem.index]
                if (!f) return null
                const invited = f.userId ? invitedUserIds.has(f.userId) : false
                const inviting = f.userId ? invitingUserIds.has(f.userId) : false
                return (
                  <div
                    key={f.id}
                    data-index={virtualItem.index}
                    ref={virtualizer.measureElement}
                    className="absolute top-0 left-0 w-full pb-0.5"
                    style={{ transform: `translateY(${virtualItem.start}px)` }}
                  >
                    <InviteFriendRow
                      friend={f}
                      tokenReady={tokenReady}
                      friendsReady={friendsReady}
                      inviting={inviting}
                      invited={invited}
                      onInvite={inviteFriend}
                    />
                  </div>
                )
              })}
            </div>
          </PeoplePickerBody>
        </ScrollArea>

        <footer
          data-slot="invite-link-well"
          className="mx-5 mt-2 mb-5 shrink-0 rounded-2xl px-3.5 py-3"
        >
          <Tabs
            value={shareMode}
            onValueChange={(value) => {
              if (value === "link" || value === "badge") {
                setShareMode(value)
                trackAnalyticsEvent({
                  kind: "interaction",
                  name: "invite_dialog.switch_mode",
                  surface: "invite_dialog",
                  target: value,
                })
              }
            }}
            className="gap-0"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-muted-foreground">
                <Link2 aria-hidden className="size-3.5 shrink-0" />
                <span className="truncate">{community_social_invite_share_heading()}</span>
              </div>
              {token ? (
                <TabsList
                  size="sm"
                  aria-label={community_social_invite_share_format_aria()}
                  className="shrink-0"
                >
                  <TabsTrigger value="link">{community_social_invite_link_tab()}</TabsTrigger>
                  <TabsTrigger value="badge">{community_social_invite_badge_tab()}</TabsTrigger>
                </TabsList>
              ) : null}
            </div>
            {initialLinkFailure ? (
              <Alert
                variant="error"
                compact
                className="mt-2"
                action={(
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={resolver.isPending || invitesQuery.isFetching}
                    onClick={retryInviteLink}
                    className="shrink-0"
                  >
                    <RefreshCw aria-hidden className="size-3.5" />
                    <span>{common_action_try_again()}</span>
                  </Button>
                )}
              >
                {initialLinkFailure.message}
              </Alert>
            ) : !token ? (
              <SkeletonGroup
                role="status"
                aria-busy="true"
                aria-label={community_social_invite_loading()}
                data-slot="invite-link-skeleton"
                className="mt-2 space-y-2"
              >
                <span className="sr-only">{community_social_invite_loading()}</span>
                <div className="flex items-center gap-2">
                  <Skeleton className="h-9 flex-1 rounded-md" />
                  <Skeleton className="h-8 w-14 shrink-0 rounded-md" />
                </div>
                <Skeleton className="h-3.5 w-44 rounded" />
              </SkeletonGroup>
            ) : (
              <>
                <TabsContent value="link" className="mt-2">
                  <div className="flex items-center gap-2">
                    <Input
                      readOnly
                      data-alook-touch-audit-ignore=""
                      value={inviteUrl(token)}
                      className="h-9 font-mono text-xs"
                    />
                    <Button size="sm" onClick={copyLink} disabled={isCreatingInvite}>
                      {copiedLink ? <Check className="size-3.5" aria-hidden="true" /> : null}
                      <span>{copiedLink ? common_state_copied() : common_action_copy()}</span>
                    </Button>
                  </div>
                </TabsContent>

                <TabsContent value="badge" data-invite-badge-panel="" className="mt-2 space-y-2">
                  <div
                    data-slot="invite-badge-preview"
                    className={
                      "flex min-h-10 items-center justify-center rounded-xl "
                      + "bg-background/75 px-3 py-2.5 dark:bg-background/50"
                    }
                  >
                    <img
                      src={badgePreviewSrc}
                      alt={`${resolvedBadgeLabels.left}: ${resolvedBadgeLabels.right}`}
                      className="block h-auto max-h-5 max-w-full select-none"
                    />
                  </div>

                  <div className="grid grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-2">
                    <div className="min-w-0 space-y-1">
                      <label
                        htmlFor={badgeLeftId}
                        className="flex items-center gap-1.5 text-xs font-medium leading-none text-muted-foreground"
                      >
                        <span
                          aria-hidden="true"
                          className="size-1.5 shrink-0 rounded-full ring-1 ring-foreground/20"
                          style={{ backgroundColor: BADGE_LEFT_BG }}
                        />
                        <span>{community_social_invite_badge_left()}</span>
                      </label>
                      <Input
                        id={badgeLeftId}
                        value={badgeLeftValue}
                        onChange={(e) => setBadgeLeft(e.target.value)}
                        maxLength={MAX_BADGE_LABEL_CODE_POINTS}
                        placeholder={defaultBadgeLeft}
                        className="h-8 w-full min-w-0 max-sm:min-h-9 pointer-coarse:min-h-9 sm:min-h-8 text-sm"
                      />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <label
                        htmlFor={badgeRightId}
                        className="flex items-center gap-1.5 text-xs font-medium leading-none text-muted-foreground"
                      >
                        <span
                          aria-hidden="true"
                          className="size-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: BADGE_RIGHT_BG }}
                        />
                        <span>{community_social_invite_badge_right()}</span>
                      </label>
                      <Input
                        id={badgeRightId}
                        value={badgeRightValue}
                        onChange={(e) => setBadgeRight(e.target.value)}
                        maxLength={MAX_BADGE_LABEL_CODE_POINTS}
                        placeholder={DEFAULT_INVITE_BADGE_RIGHT_LABEL}
                        className="h-8 w-full min-w-0 max-sm:min-h-9 pointer-coarse:min-h-9 sm:min-h-8 text-sm"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => copyBadge("markdown")}
                      disabled={isCreatingInvite}
                      className="flex-auto"
                    >
                      {copiedBadge === "markdown" ? <Check className="size-3.5" aria-hidden="true" /> : null}
                      <span>
                        {copiedBadge === "markdown"
                          ? common_state_copied()
                          : community_social_invite_badge_copy_markdown()}
                      </span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => copyBadge("html")}
                      disabled={isCreatingInvite}
                      className="flex-auto"
                    >
                      {copiedBadge === "html" ? <Check className="size-3.5" aria-hidden="true" /> : null}
                      <span>
                        {copiedBadge === "html"
                          ? common_state_copied()
                          : community_social_invite_badge_copy_html()}
                      </span>
                    </Button>
                  </div>

                  {isExpiringOrLimited ? (
                    <div
                      data-slot="invite-badge-expiry-hint"
                      className={
                        "flex flex-wrap items-center justify-between gap-x-2 gap-y-1 "
                        + "rounded-xl bg-warning/10 px-3 py-2 text-xs leading-snug text-warning"
                      }
                    >
                      <span className="min-w-0">
                        {activeInvite?.expiresAt != null
                          ? community_social_invite_badge_expiring_hint()
                          : community_social_invite_badge_limited_hint()}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        loading={isGeneratingPermanent}
                        loadingText={community_social_invite_badge_switching_permanent()}
                        disabled={resolver.isPending}
                        onClick={createPermanentLink}
                        className={
                          "-ml-2 -mr-1.5 h-auto shrink-0 px-2 py-0.5 font-semibold "
                          + "text-warning hover:bg-warning/15 hover:text-warning"
                        }
                      >
                        <span>{community_social_invite_badge_use_permanent()}</span>
                      </Button>
                    </div>
                  ) : null}

                  {createFailure?.intent === "permanent" ? (
                    <Alert variant="error" compact>
                      {createFailure.message}
                    </Alert>
                  ) : null}
                </TabsContent>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span data-slot="invite-link-summary" suppressHydrationWarning>
                    {activeInvite ? formatInviteLinkSummary(activeInvite) : ""}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-expanded={editingLink}
                    onClick={() => setEditingLink(!editingLink)}
                    className="-ml-2 -mr-1.5 gap-1 text-muted-foreground hover:text-foreground"
                  >
                    <span>{community_social_invite_new_link_options()}</span>
                    <ChevronDown
                      aria-hidden
                      className={`size-3.5 transition-transform ${editingLink ? "rotate-0" : "-rotate-90"}`}
                    />
                  </Button>
                </div>
                {editingLink && (
                  <div
                    data-slot="invite-link-settings"
                    className="mt-3 space-y-2"
                  >
                    <div className="grid grid-cols-2 items-end gap-2 sm:flex">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="text-xs text-muted-foreground">{community_social_invite_expire_after()}</div>
                        <Select
                          value={expiryPreset}
                          onValueChange={(value) => { if (value) setExpiryPreset(value as InviteExpiryPreset) }}
                        >
                          <SelectTrigger
                            size="sm"
                            aria-label={community_social_invite_expire_after()}
                            className="min-h-9 w-full text-xs sm:min-h-7"
                          >
                            <SelectValue>
                              {INVITE_EXPIRY_PRESETS.find((preset) => preset.value === expiryPreset)?.getLabel()}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent alignItemWithTrigger={false}>
                            {INVITE_EXPIRY_PRESETS.map((preset) => (
                              <SelectItem
                                key={preset.value}
                                value={preset.value}
                                className="min-h-9 text-xs sm:min-h-7"
                              >
                                {preset.getLabel()}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="text-xs text-muted-foreground">{community_social_invite_max_uses()}</div>
                        <Select
                          value={maxUsesPreset}
                          onValueChange={(value) => { if (value) setMaxUsesPreset(value as InviteMaxUsesPreset) }}
                        >
                          <SelectTrigger
                            size="sm"
                            aria-label={community_social_invite_max_uses()}
                            className="min-h-9 w-full text-xs sm:min-h-7"
                          >
                            <SelectValue>
                              {INVITE_MAX_USES_PRESETS.find((preset) => preset.value === maxUsesPreset)?.getLabel()}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent alignItemWithTrigger={false}>
                            {INVITE_MAX_USES_PRESETS.map((preset) => (
                              <SelectItem
                                key={preset.value}
                                value={preset.value}
                                className="min-h-9 text-xs sm:min-h-7"
                              >
                                {preset.getLabel()}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        loading={isGeneratingCustom}
                        loadingText={msg.community_channels_dm_mention_creating()}
                        disabled={resolver.isPending}
                        onClick={generateCustomLink}
                        className="col-span-2 min-h-9 shrink-0 sm:min-h-7 sm:h-7"
                      >
                        <span>{community_social_invite_create_new_link()}</span>
                      </Button>
                    </div>
                    {createFailure?.intent === "custom" ? (
                      <Alert variant="error" compact>
                        {createFailure.message}
                      </Alert>
                    ) : null}
                  </div>
                )}
              </>
            )}
          </Tabs>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
