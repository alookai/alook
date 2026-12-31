"use client"

import * as m from "#paraglide/messages"
import { community_social_bot_marks_empty_active } from "#paraglide/messages/community_social_bot_marks_empty_active"
import { community_social_bot_marks_empty_idle } from "#paraglide/messages/community_social_bot_marks_empty_idle"
import {
  community_social_bot_parallel_empty_active,
} from "#paraglide/messages/community_social_bot_parallel_empty_active"
import { community_social_bot_parallel_empty_idle } from "#paraglide/messages/community_social_bot_parallel_empty_idle"
import {
  community_social_bot_parallel_empty_label,
} from "#paraglide/messages/community_social_bot_parallel_empty_label"
import { community_messages_media_stop } from "#paraglide/messages/community_messages_media_stop"
import { community_social_bot_stop_aria } from "#paraglide/messages/community_social_bot_stop_aria"
import { community_social_bot_stopping } from "#paraglide/messages/community_social_bot_stopping"
import { community_social_bot_stopping_aria } from "#paraglide/messages/community_social_bot_stopping_aria"
import { community_social_show_less } from "#paraglide/messages/community_social_show_less"
import { community_channels_dm_tasks_show_more } from "#paraglide/messages/community_channels_dm_tasks_show_more"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_shell_inbox_no_marked_messages } from "#paraglide/messages/community_shell_inbox_no_marked_messages"
import { community_social_bot_activity_heading } from "#paraglide/messages/community_social_bot_activity_heading"
import { community_social_bot_marks_list_aria } from "#paraglide/messages/community_social_bot_marks_list_aria"
import { community_social_bot_marks_loading } from "#paraglide/messages/community_social_bot_marks_loading"
import { community_social_bot_marks_no_note } from "#paraglide/messages/community_social_bot_marks_no_note"
import { community_social_bot_marks_refresh_failed } from "#paraglide/messages/community_social_bot_marks_refresh_failed"
import { community_social_bot_marks_tab } from "#paraglide/messages/community_social_bot_marks_tab"
import { community_social_bot_marks_unavailable } from "#paraglide/messages/community_social_bot_marks_unavailable"
import { community_social_parallel_tasks_heading } from "#paraglide/messages/community_social_parallel_tasks_heading"
import { useState } from "react"
import type { BotCloneSummary } from "@alook/shared"
import { Bookmark, CircleStop, LoaderCircle } from "@/components/icons/lucide"
import { useCanonicalBotClones, useCachedOwnedBotModelMeta } from "@/hooks/community/use-bot-clones"
import { useBotMarks } from "@/hooks/community/use-bot-marks"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { formatRelativeTime } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Avatar } from "../community-avatar"
import { FollowingBotsWorkingIndicator } from "../channels/channel-following-bots"
import { EmptyState } from "../empty-state"
import { MessageAuthorLine } from "../messages/message-author-line"
import { MessageBody } from "../messages/markdown/message-body"
import { BotAuditActiveRow } from "./bot-audit-preview"
import { BotParallelTasksList, sortParallelTasks } from "./bot-parallel-tasks-list"
import styles from "./bot-mark-sticker.module.css"

const LONG_NOTE_CHAR_THRESHOLD = 220
const LONG_NOTE_LINE_THRESHOLD = 5

function isLongNote(note: string): boolean {
  return note.length > LONG_NOTE_CHAR_THRESHOLD || note.split("\n").length > LONG_NOTE_LINE_THRESHOLD
}

type BotMarkStickerProps = {
  botId: string
  active: boolean
  showStop: boolean
  stopPending: boolean
  onStop: () => void
}

export function BotMarkSticker(props: BotMarkStickerProps) {
  const marks = useBotMarks(props.botId)
  const parallelTasks = useCanonicalBotClones(props.botId)
  const profile = useCanonicalCommunityProfile(props.botId)
  const botModelMeta = useCachedOwnedBotModelMeta(parallelTasks.length > 0 ? props.botId : null, profile?.botRuntime)
  return (
    <BotMarkStickerView
      {...props}
      marks={marks.marks}
      parallelTasks={parallelTasks}
      fallbackModelProvider={botModelMeta.modelProvider}
      fallbackModelLabel={botModelMeta.modelLabel}
      isLoading={marks.isLoading}
      isError={marks.isError}
      isNotFound={marks.isNotFound}
      marksKnown={marks.hasData}
      marksRefreshing={marks.isFetching}
      onRetryMarks={() => { void marks.refetch() }}
    />
  )
}

type BotLogTab = "tasks" | "marks"

export function BotMarkStickerView({
  botId,
  active,
  showStop,
  stopPending,
  onStop,
  marks,
  parallelTasks,
  fallbackModelProvider = null,
  fallbackModelLabel = null,
  nowMs,
  isLoading,
  isError,
  isNotFound = false,
  marksKnown = marks.length > 0,
  marksRefreshing,
  onRetryMarks,
}: Omit<BotMarkStickerProps, "botId"> & {
  botId?: string
  marks: ReturnType<typeof useBotMarks>["marks"]
  parallelTasks?: readonly BotCloneSummary[]
  fallbackModelProvider?: string | null
  fallbackModelLabel?: string | null
  nowMs?: number
  isLoading: boolean
  isError: boolean
  isNotFound?: boolean
  marksKnown?: boolean
  marksRefreshing?: boolean
  onRetryMarks?: () => void
}) {
  const [expandedNotes, setExpandedNotes] = useState<ReadonlySet<string>>(() => new Set())
  const [activeTab, setActiveTab] = useState<BotLogTab>("tasks")

  if (isNotFound) return null

  const showTabs = parallelTasks !== undefined
  const orderedTasks = parallelTasks ? sortParallelTasks(parallelTasks) : []
  const countStampText = showTabs && activeTab === "tasks"
    ? (orderedTasks.length > 0 ? `${orderedTasks.length} ${orderedTasks.length === 1 ? "task" : "tasks"}` : null)
    : (marks.length > 0 ? `${marks.length} ${marks.length === 1 ? "mark" : "marks"}` : null)

  const toggleNote = (id: string) => {
    setExpandedNotes((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const marksBody = (
    <ScrollAreaRoot className={`${styles.bodySurface} min-h-0 flex-1`}>
      <ScrollAreaViewport
        aria-label={community_social_bot_marks_list_aria()}
        className="size-full overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4"
      >
        <ScrollAreaContent className="flex min-h-full flex-col">
          {isError && marksKnown && (
            <div
              role="status"
              className={`${styles.statusBar} flex items-center gap-2 px-4 py-2 text-xs`}
            >
              <span className="min-w-0 flex-1">{community_social_bot_marks_refresh_failed()}</span>
              {onRetryMarks && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 px-2 text-xs"
                  disabled={marksRefreshing}
                  onClick={onRetryMarks}
                >
                  {common_action_retry()}
                </Button>
              )}
            </div>
          )}

          {isLoading && !marksKnown ? (
            <MarksLoading />
          ) : isError && !marksKnown ? (
            <StickerState label={community_social_bot_marks_unavailable()} action={onRetryMarks ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-8 px-2.5 text-xs"
                disabled={marksRefreshing}
                onClick={onRetryMarks}
              >
                {common_action_retry()}
              </Button>
            ) : undefined} />
          ) : marks.length === 0 ? (
            <EmptyMarks active={active} />
          ) : (
            <div className={styles.list}>
              {marks.map((mark) => {
                const locationPrefix = mark.serverId ? mark.server : m.community_shell_quick_switcher_kind_dm()
                const normalizedLocationChannel = mark.channel.trim()
                const rawLocationChannel = !mark.serverId
                  && normalizedLocationChannel.toLowerCase() === "unknown"
                  ? ""
                  : normalizedLocationChannel
                const locationChannel = rawLocationChannel
                  ? (mark.serverId ? `#${rawLocationChannel}` : rawLocationChannel)
                  : ""
                const location = locationChannel
                  ? `${locationPrefix} · ${locationChannel}`
                  : locationPrefix
                const rawContent = mark.m.content
                const hasContent = typeof rawContent === "string" && rawContent.trim().length > 0
                const content = hasContent ? rawContent : m.community_schedule_detail_empty_message()
                const noteText = mark.note?.trim() ?? ""
                const hasLongNote = noteText ? isLongNote(noteText) : false
                const noteExpanded = expandedNotes.has(mark.id)

                return (
                  <article
                    key={mark.id}
                    data-testid={tid.botMarkStickerRow(mark.id)}
                    className={styles.entry}
                  >
                    <div data-slot={noteText ? "bot-mark-note" : "bot-mark-note-empty"}>
                      {mark.noteUpdatedAt && noteText ? (
                        <div className={styles.entryMeta}>
                          <time
                            dateTime={mark.noteUpdatedAt}
                            className={styles.noteTime}
                          >
                            {formatRelativeTime(mark.noteUpdatedAt)}
                          </time>
                        </div>
                      ) : null}
                      {noteText ? (
                        <>
                          <div className={`${styles.markNote} ${hasLongNote && !noteExpanded ? styles.noteClamped : ""}`}>
                            <MessageBody text={noteText} authorId={botId} />
                          </div>
                          {hasLongNote && (
                            <button
                              type="button"
                              onClick={() => toggleNote(mark.id)}
                              className={styles.toggleNote}
                            >
                              {noteExpanded ? community_social_show_less() : community_channels_dm_tasks_show_more()}
                            </button>
                          )}
                        </>
                      ) : (
                        <p className={styles.emptyNote}>
                          {community_social_bot_marks_no_note()}
                        </p>
                      )}
                    </div>

                    <div
                      data-slot="bot-mark-source"
                      className={styles.source}
                    >
                      <div className={styles.sourceHead}>
                        <Avatar
                          label={mark.m.authorAvatar || mark.m.authorName || "?"}
                          seed={mark.m.authorId}
                          size={14}
                        />
                        <div className={styles.sourceMeta}>
                          <MessageAuthorLine
                            variant="note"
                            authorName={mark.m.authorName || m.community_settings_channels_deleted_user()}
                          />
                        </div>
                        <div
                          title={location}
                          className={styles.sourceLocation}
                        >
                          <span
                            className={
                              mark.serverId
                                ? "min-w-0 truncate leading-normal"
                                : "shrink-0 leading-normal"
                            }
                          >
                            {locationPrefix}
                          </span>
                          {locationChannel && (
                            <>
                              <span className="shrink-0" aria-hidden>·</span>
                              <span className="min-w-0 truncate leading-normal">{locationChannel}</span>
                            </>
                          )}
                        </div>
                      </div>
                      <div className={styles.markedBody}>
                        <MessageBody text={content} authorId={mark.m.authorId} />
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar />
    </ScrollAreaRoot>
  )

  return (
    <section
      data-slot="bot-mark-sticker"
      data-testid={tid.botMarkSticker}
      aria-label={community_social_bot_activity_heading()}
      className={styles.card}
    >
      <header className={styles.header}>
        <FollowingBotsWorkingIndicator active={active} size="sm" />
        <span className={`${styles.brandTitle} shrink-0`}>
          {community_social_bot_activity_heading()}
        </span>
        {active && (
          <div className={styles.orbitWrap}>
            <BotAuditActiveRow showTime={false} />
          </div>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {showStop ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid={tid.botMarkStickerStop}
              onClick={onStop}
              disabled={stopPending}
              aria-label={
                stopPending ? community_social_bot_stopping_aria() : community_social_bot_stop_aria()
              }
              className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              {stopPending ? (
                <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <CircleStop className="size-3" aria-hidden />
              )}
              <span>{stopPending ? community_social_bot_stopping() : community_messages_media_stop()}</span>
            </Button>
          ) : countStampText ? (
            <span
              data-slot="bot-log-count"
              className={styles.countStamp}
            >
              {countStampText}
            </span>
          ) : null}
        </div>
      </header>

      {showTabs ? (
        <Tabs
          value={activeTab}
          onValueChange={(value) => {
            if (value === "tasks" || value === "marks") setActiveTab(value)
          }}
          className="flex min-h-0 flex-1 flex-col gap-0"
        >
          <div className={styles.tabBar}>
            <TabsList size="sm">
              <TabsTrigger
                value="tasks"
                data-testid={tid.botMarkStickerTabTasks}
                className="tabular-nums"
              >
                <span>{community_social_parallel_tasks_heading()}</span>
                {orderedTasks.length > 0 ? <TabsCount>{orderedTasks.length}</TabsCount> : null}
              </TabsTrigger>
              <TabsTrigger
                value="marks"
                data-testid={tid.botMarkStickerTabMarks}
                className="tabular-nums"
              >
                <span>{community_social_bot_marks_tab()}</span>
                {marks.length > 0 ? <TabsCount>{marks.length}</TabsCount> : null}
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="tasks" className={styles.tabPanel}>
            <BotParallelTasksList
              tasks={orderedTasks}
              nowMs={nowMs}
              fallbackModelProvider={fallbackModelProvider}
              fallbackModelLabel={fallbackModelLabel}
              emptyLabel={community_social_bot_parallel_empty_label()}
              emptyDescription={
                active
                  ? community_social_bot_parallel_empty_active()
                  : community_social_bot_parallel_empty_idle()
              }
              className={styles.bodySurface}
              viewportClassName="rounded-b-xl"
            />
          </TabsContent>
          <TabsContent value="marks" className={styles.tabPanel}>
            {marksBody}
          </TabsContent>
        </Tabs>
      ) : marksBody}
    </section>
  )
}

function MarksLoading() {
  return (
    <div role="status" aria-label={community_social_bot_marks_loading()} className={styles.loadingList}>
      <span className="sr-only">{community_social_bot_marks_loading()}</span>
      {[0, 1].map((index) => (
        <div key={index} aria-hidden="true" className={`${styles.entry} space-y-2`}>
          <Skeleton className="h-2.5 w-12 rounded" />
          <Skeleton className="h-3.5 w-11/12 rounded" />
          <Skeleton className="h-3.5 w-3/4 rounded" />
          <div className={`${styles.source} space-y-1.5`}>
            <Skeleton className="h-2.5 w-28 rounded" />
            <Skeleton className="h-3 w-5/6 rounded" />
          </div>
        </div>
      ))}
    </div>
  )
}

function EmptyMarks({ active }: { active: boolean }) {
  return (
    <div className={`${styles.stateWrap} flex flex-1 flex-col items-center justify-center px-4`}>
      <EmptyState
        icon={Bookmark}
        label={community_shell_inbox_no_marked_messages()}
        description={
          active
            ? community_social_bot_marks_empty_active()
            : community_social_bot_marks_empty_idle()
        }
      />
    </div>
  )
}

function StickerState({ label, action }: { label: string; action?: React.ReactNode }) {
  return (
    <div className={`${styles.stateWrap} flex flex-1 flex-col items-center justify-center gap-2 px-5 py-8 text-center`}>
      <p className={styles.stateSub}>{label}</p>
      {action}
    </div>
  )
}
