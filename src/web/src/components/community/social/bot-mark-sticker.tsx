"use client"

import { useState } from "react"
import { Bookmark, CircleStop, LoaderCircle } from "@/components/icons/lucide"
import { useBotMarks } from "@/hooks/community/use-bot-marks"
import { formatRelativeTime } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Avatar } from "../avatar"
import { MessageAuthorLine } from "../messages/message-author-line"
import { MessageBody } from "../messages/message-body"
import { BotAuditActiveRow } from "./bot-audit-preview"
import styles from "./bot-mark-sticker.module.css"

const LONG_NOTE_CHAR_THRESHOLD = 220
const LONG_NOTE_LINE_THRESHOLD = 5

function isLongNote(note: string): boolean {
  return note.length > LONG_NOTE_CHAR_THRESHOLD || note.split("\n").length > LONG_NOTE_LINE_THRESHOLD
}

function formatEntryIndex(index: number): string {
  return String(index + 1).padStart(2, "0")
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
  return (
    <BotMarkStickerView
      active={props.active}
      showStop={props.showStop}
      stopPending={props.stopPending}
      onStop={props.onStop}
      marks={marks.marks}
      isLoading={marks.isLoading}
      isError={marks.isError}
      isNotFound={marks.isNotFound}
      marksKnown={marks.hasData}
      marksRefreshing={marks.isFetching}
      onRetryMarks={() => { void marks.refetch() }}
    />
  )
}

export function BotMarkStickerView({
  active,
  showStop,
  stopPending,
  onStop,
  marks,
  isLoading,
  isError,
  isNotFound = false,
  marksKnown = marks.length > 0,
  marksRefreshing,
  onRetryMarks,
}: Omit<BotMarkStickerProps, "botId"> & {
  marks: ReturnType<typeof useBotMarks>["marks"]
  isLoading: boolean
  isError: boolean
  isNotFound?: boolean
  marksKnown?: boolean
  marksRefreshing?: boolean
  onRetryMarks?: () => void
}) {
  const [expandedNotes, setExpandedNotes] = useState<ReadonlySet<string>>(() => new Set())

  if (isNotFound) return null

  const toggleNote = (id: string) => {
    setExpandedNotes((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <section data-testid={tid.botMarkSticker} aria-label="Bot log" className={styles.card}>
      <header className={styles.header}>
        <span className={`${styles.brandTitle} shrink-0`}>
          Bot log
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
          ) : marks.length > 0 ? (
            <span
              data-slot="bot-log-count"
              className={styles.countStamp}
            >
              {marks.length} {marks.length === 1 ? "mark" : "marks"}
            </span>
          ) : null}
        </div>
      </header>

      <ScrollAreaRoot className={`${styles.paperBody} min-h-0 flex-1`}>
        <ScrollAreaViewport
          aria-label="Marked messages"
          className="size-full overflow-x-hidden overflow-y-auto overscroll-contain"
        >
          <ScrollAreaContent className="flex min-h-full flex-col">
            {isError && marksKnown && (
              <div
                role="status"
                className={`${styles.statusBar} flex items-center gap-2 px-3.5 py-2 text-xs`}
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
              <div>
                {marks.map((mark, index) => {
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
                  const content = mark.m.content?.trim() ? mark.m.content : "Empty message"
                  const noteText = mark.note?.trim() ?? ""
                  const hasLongNote = noteText ? isLongNote(noteText) : false
                  const noteExpanded = expandedNotes.has(mark.id)

                  return (
                    <article
                      key={mark.id}
                      data-testid={tid.botMarkStickerRow(mark.id)}
                      className={styles.entry}
                    >
                      {/* Primary: bot's living note */}
                      <div data-slot={noteText ? "bot-mark-note" : "bot-mark-note-empty"}>
                        <div className={styles.indexRow}>
                          <span className={styles.indexNum} aria-hidden>
                            {formatEntryIndex(index)}
                          </span>
                          <span className={styles.indexLeader} aria-hidden />
                          {mark.noteUpdatedAt && noteText && (
                            <time
                              dateTime={mark.noteUpdatedAt}
                              className={styles.indexTime}
                            >
                              {formatRelativeTime(mark.noteUpdatedAt)}
                            </time>
                          )}
                        </div>
                        {noteText ? (
                          <>
                            <div className={`${styles.markNote} ${hasLongNote && !noteExpanded ? styles.noteClamped : ""}`}>
                              <MessageBody text={noteText} />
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

                      {/* Subordinate: quiet typographic footnote to the marked message */}
                      <div
                        data-slot="bot-mark-source"
                        className={styles.source}
                      >
                        <svg
                          aria-hidden="true"
                          viewBox="0 0 14 16"
                          className={styles.sourceConnector}
                        >
                          <path
                            d="M 3 0 V 4 Q 3 8 7 8 H 12.5"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                        <div className={styles.sourceAvatar}>
                          <Avatar
                            label={mark.m.authorAvatar || mark.m.authorName || "?"}
                            seed={mark.m.authorId}
                            size={16}
                          />
                        </div>
                        <div className={styles.sourceContent}>
                          <div className={styles.sourceMeta}>
                            <MessageAuthorLine
                              variant="note"
                              authorName={mark.m.authorName || "Deleted user"}
                              timestamp={mark.m.createdAt ? formatRelativeTime(mark.m.createdAt) : undefined}
                              timestampProps={{ dateTime: mark.m.createdAt }}
                            />
                          </div>
                          <div
                            title={location}
                            className={`${styles.sourceLocation} flex w-fit min-w-0 max-w-full items-center gap-1`}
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
                          <div className={styles.markedBody}>
                            <MessageBody text={content} />
                          </div>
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
    </section>
  )
}

function MarksLoading() {
  return (
    <div role="status" aria-label="Loading marked messages">
      <span className="sr-only">Loading marked messages</span>
      {[0, 1].map((index) => (
        <div key={index} aria-hidden="true" className={`${styles.entry} space-y-2`}>
          <Skeleton className="h-2.5 w-14 rounded" />
          <Skeleton className="h-3.5 w-11/12 rounded" />
          <Skeleton className="h-3.5 w-3/4 rounded" />
          <div className="mt-1.5 space-y-1 pl-3.5">
            <Skeleton className="h-2.5 w-24 rounded" />
            <Skeleton className="h-3 w-5/6 rounded" />
          </div>
        </div>
      ))}
    </div>
  )
}

function EmptyMarks({ active }: { active: boolean }) {
  return (
    <div className={`${styles.stateWrap} flex flex-1 flex-col items-center justify-center gap-1.5 px-5 py-8 text-center`}>
      <Bookmark className="size-4 opacity-70" aria-hidden />
      <p className={styles.stateTitle}>No marked messages</p>
      <p className={styles.stateSub}>
        {active
          ? "Working without a marked message."
          : "Ready when you are."}
      </p>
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
