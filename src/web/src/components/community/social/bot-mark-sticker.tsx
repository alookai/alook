"use client"

import { useState } from "react"
import type { BotCloneSummary } from "@alook/shared"
import { Bookmark, CircleStop, LoaderCircle } from "@/components/icons/lucide"
import { useCanonicalBotClones } from "@/hooks/community/use-bot-clones"
import { useBotMarks } from "@/hooks/community/use-bot-marks"
import { formatRelativeTime } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Avatar } from "../community-avatar"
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
  return (
    <BotMarkStickerView
      {...props}
      marks={marks.marks}
      parallelTasks={parallelTasks}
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
  const activeTaskCount = orderedTasks.reduce(
    (count, task) => (task.status === "working" ? count + 1 : count),
    0,
  )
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
        aria-label="Marked messages"
        className="size-full overflow-x-hidden overflow-y-auto overscroll-contain"
      >
        <ScrollAreaContent className="flex min-h-full flex-col">
          {isError && marksKnown && (
            <div
              role="status"
              className={`${styles.statusBar} flex items-center gap-2 px-3 py-2 text-xs`}
            >
              <span className="min-w-0 flex-1">Could not refresh marked messages</span>
              {onRetryMarks && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 px-2 text-xs"
                  disabled={marksRefreshing}
                  onClick={onRetryMarks}
                >
                  Retry
                </Button>
              )}
            </div>
          )}

          {isLoading && !marksKnown ? (
            <MarksLoading />
          ) : isError && !marksKnown ? (
            <StickerState label="Marked messages unavailable" action={onRetryMarks ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-8 px-2.5 text-xs"
                disabled={marksRefreshing}
                onClick={onRetryMarks}
              >
                Retry
              </Button>
            ) : undefined} />
          ) : marks.length === 0 ? (
            <EmptyMarks active={active} />
          ) : (
            <div className={styles.list}>
              {marks.map((mark) => {
                const locationPrefix = mark.serverId ? mark.server : "DM"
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
                const content = hasContent ? rawContent : "Empty message"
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
                      {mark.noteUpdatedAt && noteText && (
                        <time
                          dateTime={mark.noteUpdatedAt}
                          className={styles.noteTime}
                        >
                          {formatRelativeTime(mark.noteUpdatedAt)}
                        </time>
                      )}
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
                              {noteExpanded ? "Show less" : "Show more"}
                            </button>
                          )}
                        </>
                      ) : (
                        <p className={styles.emptyNote}>
                          No note yet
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
                            authorName={mark.m.authorName || "Deleted user"}
                          />
                        </div>
                        <div
                          title={location}
                          className={styles.sourceLocation}
                        >
                          <span className={mark.serverId ? "min-w-0 truncate" : "shrink-0"}>
                            {locationPrefix}
                          </span>
                          {locationChannel && (
                            <>
                              <span className="shrink-0" aria-hidden>·</span>
                              <span className="min-w-0 truncate">{locationChannel}</span>
                            </>
                          )}
                        </div>
                      </div>
                      <div className={styles.markedBody}>
                        <MessageBody text={content} authorId={mark.m.authorId} piiSpans={hasContent ? mark.m.piiSpans : undefined} />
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
    <section data-testid={tid.botMarkSticker} aria-label="Bot log" className={styles.card}>
      <header className={showTabs ? styles.header : styles.headerSolo}>
        <div className="flex min-w-0 items-center gap-2">
          <span
            data-slot={active ? "bot-working-badge-led" : "bot-log-idle-dot"}
            aria-hidden="true"
            className={active ? styles.headerLedActive : styles.headerLedIdle}
          />
          <span className={`${styles.brandTitle} shrink-0`}>
            Bot log
          </span>
        </div>
        {active && (
          <div className={styles.orbitWrap}>
            <BotAuditActiveRow showTime={false} />
          </div>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {showStop ? (
            <Button
              type="button"
              variant="destructive"
              size="xs"
              data-testid={tid.botMarkStickerStop}
              onClick={onStop}
              disabled={stopPending}
              aria-label={stopPending ? "Stopping bot" : "Stop bot"}
              className="shrink-0"
            >
              {stopPending ? (
                <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <CircleStop className="size-3" aria-hidden />
              )}
              <span>{stopPending ? "Stopping…" : "Stop"}</span>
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
            <TabsList className={styles.tabsList}>
              <TabsTrigger
                value="tasks"
                data-testid={tid.botMarkStickerTabTasks}
                className={styles.tabTrigger}
              >
                <span>Parallel tasks</span>
                {activeTaskCount > 0 ? (
                  <span className={styles.tabCountActive}>{activeTaskCount}</span>
                ) : orderedTasks.length > 0 ? (
                  <span className={styles.tabCount}>{orderedTasks.length}</span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger
                value="marks"
                data-testid={tid.botMarkStickerTabMarks}
                className={styles.tabTrigger}
              >
                <span>Marks</span>
                {marks.length > 0 && (
                  <span className={styles.tabCount}>{marks.length}</span>
                )}
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="tasks" className="flex min-h-0 flex-1 flex-col">
            <BotParallelTasksList
              tasks={orderedTasks}
              nowMs={nowMs}
              emptyLabel="No parallel tasks"
              emptyDescription={active ? "Working in the main session." : "Ready when you are."}
              className={styles.bodySurface}
            />
          </TabsContent>
          <TabsContent value="marks" className="flex min-h-0 flex-1 flex-col">
            {marksBody}
          </TabsContent>
        </Tabs>
      ) : marksBody}
    </section>
  )
}

function MarksLoading() {
  return (
    <div role="status" aria-label="Loading marked messages" className={styles.loadingList}>
      <span className="sr-only">Loading marked messages</span>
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
        label="No marked messages"
        description={active ? "Working without a marked message." : "Ready when you are."}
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
