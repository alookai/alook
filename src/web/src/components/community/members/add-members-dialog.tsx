"use client"

import * as msg from "#paraglide/messages"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { community_members_adding } from "#paraglide/messages/community_members_adding"
import { community_members_load_more } from "#paraglide/messages/community_members_load_more"
import { community_members_search_placeholder } from "#paraglide/messages/community_members_search_placeholder"
import {
  community_messages_annotate_action_add,
} from "#paraglide/messages/community_messages_annotate_action_add"
import { download_state_loading } from "#paraglide/messages/download_state_loading"
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useLatestRef } from "@/hooks/use-latest-ref"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElement,
  observeCommunityVirtualizerRect,
} from "@/hooks/community/virtualizer-react-options"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { memo, useCallback, useMemo, useRef, type ReactNode } from "react"
import { Search } from "@/components/icons/lucide"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Avatar } from "../community-avatar"
import { HiddenBotBadge, type HiddenBotScope } from "./hidden-bot-badge"
import {
  PeoplePickerBody,
  PeoplePickerHeader,
  PeoplePickerRowsSkeleton,
  resolvePeoplePickerViewState,
  type PeoplePickerAsyncState,
} from "../people-picker"
import { displayName } from "@/lib/community/social/display-name"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"

export type AddableCandidate = {
  userId: string
  name: string | null
  avatar: string
  disabledReason?: string
}

const ADD_MEMBER_ROW_ESTIMATE = 58

/**
 * A single candidate row with its own in-flight state. Exported so the
 * spinner-vs-"Add" + disabled behaviour is unit-testable without mounting the
 * Portal-rendered Dialog (the node test env's `renderToStaticMarkup` doesn't
 * render portal children).
 */
export const AddMemberRow = memo(function AddMemberRow({
  candidate,
  adding,
  disabled = false,
  isHiddenOwnBot = false,
  hiddenBotScope,
  onAdd,
}: {
  candidate: AddableCandidate
  adding: boolean
  disabled?: boolean
  isHiddenOwnBot?: boolean
  hiddenBotScope?: HiddenBotScope
  onAdd: (userId: string) => void
}) {
  const restricted = Boolean(candidate.disabledReason)
  return (
    <div
      data-slot="people-picker-row"
      data-disabled={restricted || undefined}
      className={restricted
        ? "flex items-center gap-3.5 rounded-xl bg-muted/35 px-3 py-2.5 text-muted-foreground"
        : "flex items-center gap-3.5 rounded-xl px-3 py-2.5 transition-colors hover:bg-accent/40"}
    >
      <Avatar
        label={candidate.avatar || candidate.name || ""}
        seed={candidate.userId}
        size={38}
        ringColor="var(--tn-sticker-face, var(--popover))"
      />
      <div className="min-w-0 flex-1 truncate text-base font-semibold leading-snug tracking-[-0.01em]">
        {displayName(candidate)}
        {isHiddenOwnBot && (
          <HiddenBotBadge
            userId={candidate.userId}
            scope={hiddenBotScope}
            className="ml-1.5 align-middle"
          />
        )}
        {candidate.disabledReason && (
          <span className="block truncate text-xs font-normal tracking-normal text-muted-foreground">
            {candidate.disabledReason}
          </span>
        )}
      </div>
      <Button
        size="sm"
        loading={adding}
        loadingText={community_members_adding()}
        disabled={disabled || restricted}
        onClick={() => onAdd(candidate.userId)}
      >
        <span>{community_messages_annotate_action_add()}</span>
      </Button>
    </div>
  )
})

/**
 * Shared "add members" picker for every private unit — a channel/post roster or
 * a thread participant set. Pure add: the current-member list and its
 * leave/remove controls live in the Members drawer's row right-click menu
 * (`MemberList` `manageContext`), not here.
 *
 * The caller resolves the candidate pool (server members not in a channel, or
 * parent-channel members not yet participating) and supplies `onAdd`.
 */
export function AddMembersDialog({
  scopeId = "members",
  title,
  subtitle,
  candidates,
  queryState,
  emptyMessage = msg.community_members_dialog_all_here(),
  emptyDescription,
  emptyAction,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onSearch,
  hiddenBotIds,
  hiddenBotScope,
  onAdd,
  onClose,
}: {
  scopeId?: string
  title: string
  subtitle: string
  candidates: AddableCandidate[]
  queryState: PeoplePickerAsyncState
  emptyMessage?: string
  emptyDescription?: string
  emptyAction?: ReactNode
  hasMore?: boolean
  loadingMore?: boolean
  onLoadMore?: () => void
  onSearch?: (query: string) => void
  hiddenBotIds?: ReadonlySet<string>
  hiddenBotScope?: HiddenBotScope
  onAdd: (userId: string, assert?: ActiveViewGuard) => Promise<unknown> | void
  onClose: () => void
}) {
  const client = useQueryClient()
  const source = useCommunityViewSource("add-members:" + scopeId)
  const viewportRef = useRef<HTMLDivElement>(null)
  const key = useMemo(() => ["community", "member-picker", scopeId] as const, [scopeId])
  type Intent = { userId: string; candidate: AddableCandidate; assert: ReturnType<typeof source.capture> }
  const command = useMutation({
    mutationKey: key,
    gcTime: 0,
    mutationFn: async ({ userId, assert }: Intent) => { assert(); await onAdd(userId, assert); assert() },
    onError: (error, intent) =>
      toastApiError(error, msg.community_members_dialog_add_failed(), {
        assertActive: intent.assert,
        map: CHANNEL_ERROR_MAP,
      }),
  })
  const [query, setQuery] = useAtom(useCreateAtom(""))
  // In-flight adds, keyed by userId — each row spins independently, so adding
  // multiple people in a row doesn't disable the others.
  const attempts = useMutationState({ filters: { mutationKey: key }, select: (mutation) => ({ intent: mutation.state.variables as Intent | undefined, status: mutation.state.status }) })
  const addingIds = useMemo(
    () => new Set(attempts.filter((attempt) => attempt.intent?.assert.signal === source.signal && (attempt.status === "pending" || attempt.status === "success")).map((attempt) => attempt.intent!.userId)),
    [attempts, source.signal],
  )
  const visibleCandidates = useMemo(() => {
    const rows = new Map(candidates.map((candidate) => [candidate.userId, candidate]))
    for (const { intent, status } of attempts) {
      if (status === "pending" && intent?.assert.signal === source.signal && intent.candidate && !rows.has(intent.userId)) {
        rows.set(intent.userId, intent.candidate)
      }
    }
    return [...rows.values()]
  }, [candidates, attempts, source.signal])

  const remoteSearch = Boolean(onSearch && query.trim())
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q || remoteSearch) return visibleCandidates
    return visibleCandidates.filter((m) => (m.name ?? "").toLowerCase().includes(q))
  }, [visibleCandidates, query, remoteSearch])

  const pickerState = resolvePeoplePickerViewState({
    resolved: queryState.resolved,
    error: queryState.error,
    sourceCount: visibleCandidates.length,
    visibleCount: filtered.length,
    query,
  })

  const latestRef = useLatestRef({ candidates, actionable: queryState.actionable, command, key, source })
  const add = useCallback((userId: string) => {
    const { candidates: currentCandidates, actionable, command: currentCommand, key: currentKey, source: currentSource } = latestRef.current
    if (actionable === false) return
    const candidate = currentCandidates.find((row) => row.userId === userId)
    if (!candidate || candidate.disabledReason) return
    const assert = currentSource.capture()
    const existingAttempts = client.getMutationCache().findAll({ mutationKey: currentKey })
    if (existingAttempts.some((mutation) => { const intent = mutation.state.variables as Intent | undefined; return intent?.userId === userId && intent.assert.signal === assert.signal && (mutation.state.status === "pending" || mutation.state.status === "success") })) return
    currentCommand.mutate({ userId, candidate: { ...candidate }, assert })
  }, [client, latestRef])

  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    count: filtered.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => ADD_MEMBER_ROW_ESTIMATE,
    overscan: 8,
    initialRect: { width: 440, height: 400 },
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })
  const virtualItems = virtualizer.getVirtualItems()
  const rowsDisabled = queryState.actionable === false

  return (
    <Dialog open onOpenChange={(o) => { if (!o) { source.retire(); onClose() } }}>
      <DialogContent
        data-own-padding=""
        className="flex h-[max(75%,min(32rem,calc(100%-2rem)))] max-h-[calc(100%-2rem)] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-120"
      >
        <PeoplePickerHeader title={title} subtitle={subtitle} />

        <div className="px-5 pt-3 pb-2">
          <label className="relative block">
            <Search aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => {
                const next = e.target.value
                setQuery(next)
                onSearch?.(next)
              }}
              placeholder={community_members_search_placeholder()}
              className="h-10 rounded-xl pl-9.5 text-sm"
            />
          </label>
        </div>

        <ScrollArea
          viewportRef={viewportRef}
          className="min-h-0 flex-1"
          viewportClassName="overflow-x-hidden overflow-y-auto"
          contentClassName="flex min-h-full flex-col px-2 pt-1.5 pb-4"
        >
          <PeoplePickerBody
            state={pickerState}
            loading={<PeoplePickerRowsSkeleton actionClassName="w-14" />}
            errorMessage={getErrorMessage(queryState.errorCause, msg.community_members_dialog_load_people_failed())}
            refreshErrorMessage={getErrorMessage(
              queryState.errorCause,
              msg.community_members_dialog_refresh_people_failed(),
            )}
            emptyMessage={emptyMessage}
            emptyDescription={emptyDescription}
            emptyAction={emptyAction}
            retrying={queryState.retrying}
            refreshFailed={queryState.resolved && queryState.error}
            onRetry={() => { source.capture()(); queryState.retry?.() }}
          >
            <div ref={virtualizer.containerRef} className="relative w-full shrink-0" style={{ height: virtualizer.getTotalSize() }}>
              {virtualItems.map((virtualItem) => {
                const m = filtered[virtualItem.index]
                if (!m) return null
                return (
                  <div
                    key={m.userId}
                    data-index={virtualItem.index}
                    ref={virtualizer.measureElement}
                    className="absolute top-0 left-0 w-full pb-0.5"
                    style={{ transform: `translateY(${virtualItem.start}px)` }}
                  >
                    <AddMemberRow
                      candidate={m}
                      adding={addingIds.has(m.userId)}
                      disabled={rowsDisabled}
                      isHiddenOwnBot={Boolean(hiddenBotIds?.has(m.userId))}
                      hiddenBotScope={hiddenBotScope}
                      onAdd={add}
                    />
                  </div>
                )
              })}
            </div>
            {hasMore && onLoadMore && (
              <div className="flex justify-center pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={loadingMore}
                  onClick={() => { source.capture()(); onLoadMore() }}
                >
                  {loadingMore ? download_state_loading() : community_members_load_more()}
                </Button>
              </div>
            )}
          </PeoplePickerBody>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
