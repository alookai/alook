"use client"

import { community_messages_media_blocked } from "#paraglide/messages/community_messages_media_blocked"
import { community_messages_media_loading } from "#paraglide/messages/community_messages_media_loading"
import { community_messages_media_play_error } from "#paraglide/messages/community_messages_media_play_error"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useRef, type MouseEvent } from "react"
import { flushSync } from "react-dom"
import { FileAudio, FileVideo } from "lucide-react";
import { CircleCheck, Download, LoaderCircle, Pause, Play, RefreshCw, Square } from "@/components/icons/lucide";
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { tid } from "@/lib/community/testids"
import type { FileAttachment } from "@/lib/community/models/message"
import { AttachmentContextMenu } from "./attachment-context-menu"
import {
  fileDownloadStatusText,
  useFileDownload,
} from "@/lib/file-download"
import { useMediaTransfer } from "@/hooks/use-media-transfer"

type MediaKind = "audio" | "video"
type MediaStatus = "idle" | "loading" | "ready" | "blocked" | "error"

export function MediaAttachmentBlock({
  attachment,
  mediaKind,
  contextMenuDisabled,
}: {
  attachment: FileAttachment
  mediaKind: MediaKind
  contextMenuDisabled?: boolean
}) {
  const [mounted, setMounted] = useAtom(useCreateAtom(false))
  const [status, setStatus] = useAtom(useCreateAtom<MediaStatus>("idle"))
  const [isPlaying, setIsPlaying] = useAtom(useCreateAtom(false))
  const [playerKey, setPlayerKey] = useAtom(useCreateAtom(0))
  const playerRef = useRef<HTMLMediaElement>(null)
  const playOnMountRef = useRef(false)
  const playbackAttemptRef = useRef(0)
  const playbackActiveRef = useRef(false)
  const MediaIcon = mediaKind === "video" ? FileVideo : FileAudio
  const attachmentDownload = useFileDownload(attachment)
  const transfer = useMediaTransfer({
    url: attachment.url,
    name: attachment.name,
    contentType: attachment.contentType,
    kind: mediaKind === "video" ? "video" : "file",
  })
  const downloadStatusText = attachmentDownload.state.status === "downloading" || attachmentDownload.state.status === "error"
    ? fileDownloadStatusText(attachmentDownload.state)
    : null
  const DownloadIcon = attachmentDownload.state.status === "downloading"
    ? LoaderCircle
    : (attachmentDownload.state.status === "saved" || attachmentDownload.state.status === "started")
      ? CircleCheck
      : attachmentDownload.state.status === "error"
        ? RefreshCw
        : Download

  function playPlayer(player: HTMLMediaElement): void {
    const attempt = playbackAttemptRef.current + 1
    playbackAttemptRef.current = attempt
    playbackActiveRef.current = true
    setIsPlaying(true)
    setStatus((value) => value === "ready" ? value : "loading")
    void player.play().then(() => {
      if (playerRef.current === player && playbackAttemptRef.current === attempt) setStatus("ready")
    }).catch((error: unknown) => {
      if (playerRef.current !== player || playbackAttemptRef.current !== attempt) return
      playbackActiveRef.current = false
      setIsPlaying(false)
      setStatus(
        typeof error === "object" && error !== null && "name" in error && error.name === "NotAllowedError"
          ? "blocked"
          : "error",
      )
    })
  }

  function startPlayback(): void {
    const player = playerRef.current
    if (!player) {
      playOnMountRef.current = true
      flushSync(() => {
        setStatus("loading")
        setMounted(true)
      })
      return
    }
    if (!isPlaying) playPlayer(player)
  }

  function togglePlayback(): void {
    if (isPlaying) {
      playerRef.current?.pause()
      setIsPlaying(false)
    } else {
      startPlayback()
    }
  }

  function stopPlayer(): void {
    playOnMountRef.current = false
    playbackAttemptRef.current += 1
    playbackActiveRef.current = false
    const player = playerRef.current
    if (player) {
      player.pause()
      if (player.readyState > 0) player.currentTime = 0
    }
    setStatus("idle")
    setIsPlaying(false)
  }

  function finishPlayer(): void {
    playbackAttemptRef.current += 1
    playbackActiveRef.current = false
    const player = playerRef.current
    if (player && player.readyState > 0) player.currentTime = 0
    setStatus("idle")
    setIsPlaying(false)
  }

  function retryPlayer(): void {
    playOnMountRef.current = true
    flushSync(() => {
      setPlayerKey((value) => value + 1)
      setStatus("loading")
      setMounted(true)
    })
  }

  function handleDownload(event: MouseEvent<HTMLButtonElement>): void {
    event.stopPropagation()
    if (attachmentDownload.state.status === "downloading") attachmentDownload.cancel()
    else void attachmentDownload.start()
  }

  const playerProps = {
    "data-testid": tid.mediaPlayer(attachment.name),
    src: attachment.url,
    controls: false,
    preload: "metadata" as const,
    autoPlay: false,
    ref: (player: HTMLMediaElement | null) => {
      playerRef.current = player
      if (!player || !playOnMountRef.current) return
      playOnMountRef.current = false
      playPlayer(player)
    },
    onPlay: () => setIsPlaying(true),
    onPause: () => setIsPlaying(false),
    onEnded: finishPlayer,
    onError: () => {
      if (!playbackActiveRef.current) return
      playbackActiveRef.current = false
      setIsPlaying(false)
      setStatus("error")
    },
  }

  const canStop = mounted && status !== "idle" && status !== "error"
  const playbackLabel = `${isPlaying ? "Pause" : status === "blocked" ? "Try playing" : "Play"} ${attachment.name}`
  const audioLoading = mediaKind === "audio" && status === "loading"

  const card = (
    <article
      data-testid={tid.mediaBlock(attachment.name)}
      data-media-kind={mediaKind}
      className="w-full max-w-100 overflow-hidden rounded-lg border border-border bg-card text-card-foreground"
    >
      {mediaKind === "video" && (
        <div className="relative aspect-video bg-muted/40">
          {mounted && status !== "error" ? (
            <video key={playerKey} {...playerProps} playsInline className="size-full object-contain" />
          ) : (
            <button
              data-testid={status === "error" ? tid.mediaRetry(attachment.name) : undefined}
              type="button"
              onClick={status === "error" ? retryPlayer : togglePlayback}
              className="flex size-full flex-col items-center justify-center gap-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
              aria-label={`${status === "error" ? "Retry" : "Play video"} ${attachment.name}`}
            >
              {status === "error" ? <RefreshCw className="size-7" /> : <Play className="size-8" />}
              <span className="text-xs font-medium">{status === "error" ? "Retry playback" : "Play video"}</span>
            </button>
          )}
          {mounted && status === "loading" && (
            <div className="pointer-events-none absolute inset-0">
              <Skeleton aria-hidden="true" className="size-full rounded-none" />
              <span
                data-testid={tid.mediaStatus(attachment.name)}
                role="status"
                className="sr-only"
              >
                {community_messages_media_loading()}
              </span>
            </div>
          )}
        </div>
      )}

      <div className="flex min-h-14 items-center gap-2 p-2">
        <MediaIcon className="size-6 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="truncate text-sm font-medium text-foreground">{attachment.name}</div>
          <div className="text-xs text-muted-foreground">
            {[mediaKind === "video" ? "Video" : "Audio", attachment.size].filter(Boolean).join(" · ")}
          </div>
          {downloadStatusText && (
            <p
              role={attachmentDownload.state.status === "error" ? "alert" : "status"}
              className="text-xs text-muted-foreground"
            >
              {downloadStatusText}
            </p>
          )}
          {status === "error" && (
            <p data-testid={tid.mediaStatus(attachment.name)} role="alert" className="text-xs text-muted-foreground">
              {community_messages_media_play_error()}
            </p>
          )}
          {status === "blocked" && (
            <p data-testid={tid.mediaStatus(attachment.name)} role="alert" className="text-xs text-muted-foreground">
              {community_messages_media_blocked()}
            </p>
          )}
        </div>
        {status !== "error" && (
          <IconButton
            data-testid={tid.mediaPlay(attachment.name)}
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-11 text-muted-foreground hover:text-foreground focus-visible:text-foreground sm:size-8"
            onClick={togglePlayback}
            tooltip={audioLoading ? "Loading" : isPlaying ? "Pause" : "Play"}
            aria-label={audioLoading ? `Loading ${attachment.name}` : playbackLabel}
            aria-busy={audioLoading}
            disabled={audioLoading}
          >
            {audioLoading ? (
              <>
                <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
                <span data-testid={tid.mediaStatus(attachment.name)} role="status" className="sr-only">
                  {community_messages_media_loading()}
                </span>
              </>
            ) : isPlaying ? <Pause className="size-4" /> : <Play className="size-4" />}
          </IconButton>
        )}
        {mediaKind === "audio" && status === "error" && (
          <IconButton
            data-testid={tid.mediaRetry(attachment.name)}
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-11 text-muted-foreground hover:text-foreground focus-visible:text-foreground sm:size-8"
            onClick={retryPlayer}
            tooltip="Retry"
            aria-label={`Retry ${attachment.name}`}
          >
            <RefreshCw className="size-4" />
          </IconButton>
        )}
        <IconButton
          data-testid={tid.mediaCollapse(attachment.name)}
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-11 text-muted-foreground hover:text-foreground focus-visible:text-foreground sm:size-8"
          onClick={stopPlayer}
          disabled={!canStop}
          tooltip="Stop"
          aria-label={`Stop playback ${attachment.name}`}
        >
          <Square className="size-4" />
        </IconButton>
        <IconButton
          data-testid={tid.mediaDownload(attachment.name)}
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-11 text-muted-foreground hover:text-foreground focus-visible:text-foreground sm:size-8"
          onClick={handleDownload}
          tooltip={attachmentDownload.state.status === "downloading"
            ? "Cancel download"
            : attachmentDownload.state.status === "error"
              ? "Retry download"
              : "Download"}
          aria-label={`${attachmentDownload.state.status === "downloading"
            ? "Cancel download"
            : attachmentDownload.state.status === "error"
              ? "Retry download"
              : "Download"} ${attachment.name}`}
          aria-busy={attachmentDownload.state.status === "downloading"}
        >
          <DownloadIcon className={`size-4 ${attachmentDownload.state.status === "downloading" ? "animate-spin motion-reduce:animate-none" : ""}`} />
        </IconButton>
      </div>

      {mediaKind === "audio" && mounted && status !== "error" && (
        <audio key={playerKey} {...playerProps} className="hidden" />
      )}
    </article>
  )
  return <AttachmentContextMenu
    attachmentName={attachment.name}
    trigger={card}
    disabled={contextMenuDisabled}
    onOpen={status === "error" ? retryPlayer : startPlayback}
    onDownload={() => { void attachmentDownload.start() }}
    downloading={attachmentDownload.state.status === "downloading"}
    downloadLabel={transfer.preferSaveToFilesLabel ? "Save file" : "Download"}
    onSaveToPhotos={transfer.canSaveToPhotos ? () => { void transfer.saveToPhotos() } : undefined}
    savingToPhotos={transfer.busyAction === "photos"}
    saveToPhotosLabel={mediaKind === "video" ? "Save video" : undefined}
    onShare={transfer.canShare ? () => { void transfer.share() } : undefined}
    sharing={transfer.busyAction === "share"}
  />
}
