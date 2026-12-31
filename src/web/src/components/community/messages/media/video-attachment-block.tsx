"use client"

import * as i18n from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_more } from "#paraglide/messages/common_action_more"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_action_share } from "#paraglide/messages/common_action_share"
import { community_messages_media_loading } from "#paraglide/messages/community_messages_media_loading"
import { community_messages_media_play_video } from "#paraglide/messages/community_messages_media_play_video"
import { community_messages_media_play_video_aria } from "#paraglide/messages/community_messages_media_play_video_aria"
import { community_messages_media_retry_download } from "#paraglide/messages/community_messages_media_retry_download"
import { community_messages_media_save_file } from "#paraglide/messages/community_messages_media_save_file"
import { community_messages_media_save_video } from "#paraglide/messages/community_messages_media_save_video"
import { community_messages_media_try_playing } from "#paraglide/messages/community_messages_media_try_playing"
import { community_messages_sharing } from "#paraglide/messages/community_messages_sharing"
import {
  community_messages_video_back_to_more_aria,
} from "#paraglide/messages/community_messages_video_back_to_more_aria"
import { community_messages_video_controls_aria } from "#paraglide/messages/community_messages_video_controls_aria"
import { community_messages_video_speed } from "#paraglide/messages/community_messages_video_speed"
import { community_messages_video_speed_aria } from "#paraglide/messages/community_messages_video_speed_aria"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { nav_download } from "#paraglide/messages/nav_download"
import { canonicalMediaAttachmentUrl, mediaEdgeFallbackUrl } from "@alook/shared/constants/community"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useQueryClient } from "@tanstack/react-query"
import { createPortal } from "react-dom"
import { Container, Controls, Menu, MuteButton, PlayButton, PlaybackRateRadioGroup, Time, TimeSlider, VolumePopover, VolumeSlider } from "@videojs/react"
import { Video, VideoPlayer, usePlayer } from "@videojs/react/video"
import {
  Check, ChevronLeft, ChevronRight, Download, Gauge, ImageDown,
  Maximize, Minimize, MoreHorizontal, Pause, Play, RotateCcw, Share2, Volume1, Volume2, VolumeX,
} from "@/components/icons/lucide";
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { analyticsNowMs } from "@/lib/analytics-foundation"
import type { FileAttachment } from "@/lib/community/models/message"
import { fileDownloadStatusText, useFileDownload } from "@/lib/file-download"
import { useMediaTransfer } from "@/hooks/use-media-transfer"
import { tid } from "@/lib/community/testids"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { renderCommunityThumbnail } from "@/lib/community-image-thumbnail"
import {
  captureVideoPreviewOwner,
  readVideoMemoryDimensions,
  readVideoPreview,
  saveVideoPreview,
  writeVideoMemoryDimensions,
  type VideoPreviewOwner,
} from "@/lib/community/media/video-preview-cache"
import {
  detachVideoElement, observeVideoFirstFrame, trackVideoOp,
  useVideoAutoPlay, useVideoProbeGate, videoMediaErrorCode,
} from "@/lib/community/media/video-telemetry"
import { attachmentImageFrameStyle } from "./attachment-layout"
import { AttachmentContextMenu } from "./attachment-context-menu"
import "@videojs/react/video/neutral-skin.css"
import "./video-attachment.css"

function VideoControls({ attachment, download, transfer, expanded, onExpand }: {
  attachment: FileAttachment
  download: ReturnType<typeof useFileDownload>
  transfer: ReturnType<typeof useMediaTransfer>
  expanded: boolean
  onExpand: () => void
}) {
  const requestControlsLock = usePlayer(state => state.requestControlsLock)
  const hoverCapable = useHoverCapable()
  const expandButton = useRef<HTMLButtonElement>(null)
  const focusFrame = useRef<number | null>(null)
  const releaseControls = useRef<(() => void) | null>(null)
  useLayoutEffect(() => expanded ? requestControlsLock() : undefined, [expanded, requestControlsLock])
  useLayoutEffect(() => () => {
    if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current)
    releaseControls.current?.()
  }, [])
  function toggleMask() {
    const previousFocus = document.activeElement
    releaseControls.current?.()
    releaseControls.current = requestControlsLock()
    onExpand()
    if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current)
    focusFrame.current = requestAnimationFrame(() => {
      if (document.activeElement === previousFocus || document.activeElement === document.body) {
        expandButton.current?.focus({ preventScroll: true })
      }
      releaseControls.current?.()
      releaseControls.current = null
      focusFrame.current = null
    })
  }
  return <>
    <Controls.Root visibility={expanded ? "always" : "auto"}>
      {!expanded && <Controls.Backdrop className="video-controls-backdrop" />}
      <Controls.Content
        className="video-controls video-controls-content video-controls-wrap"
        role="toolbar"
        aria-label={community_messages_video_controls_aria()}
      >
        <Controls.Group className="video-controls-start">
          <PlayButton className="media-button media-play-button" data-testid={tid.mediaPlay(attachment.name)}>
            <Play className="media-button-icon media-play-button-play-icon" />
            <Pause className="media-button-icon media-play-button-pause-icon" />
            <RotateCcw className="media-button-icon media-play-button-restart-icon" />
          </PlayButton>
          <VolumePopover.Root side="right" openOnHover delay={200} closeDelay={100}>
            <VolumePopover.Trigger render={<MuteButton className="media-button media-mute-button" />}>
              <Volume2 className="media-button-icon media-mute-button-high-icon" />
              <Volume1 className="media-button-icon media-mute-button-low-icon" />
              <VolumeX className="media-button-icon media-mute-button-off-icon" />
            </VolumePopover.Trigger>
            <VolumePopover.Popup className="media-popup media-popup-surface media-volume-popover">
              <VolumeSlider.Root className="media-slider media-volume-slider" orientation="horizontal">
                <VolumeSlider.Track className="media-slider-track"><VolumeSlider.Fill className="media-slider-fill" /></VolumeSlider.Track>
                <VolumeSlider.Thumb className="media-slider-thumb" />
              </VolumeSlider.Root>
            </VolumePopover.Popup>
          </VolumePopover.Root>
          <Time.Group className="media-time-group video-controls-time">
            <Time.Value type="current" /><Time.Separator /><Time.Value type="duration" />
          </Time.Group>
        </Controls.Group>
        <Controls.Group className="video-time-slider-group">
          <TimeSlider.Root className="media-slider media-time-slider">
            <TimeSlider.Track className="media-slider-track">
              <TimeSlider.Buffer className="media-slider-buffer" /><TimeSlider.Fill className="media-slider-fill" />
            </TimeSlider.Track>
            <TimeSlider.Thumb className="media-slider-thumb" />
            <TimeSlider.Preview className="media-slider-preview" overflow="clamp">
              <div className="media-slider-preview-content media-time-slider-preview-content">
                <TimeSlider.Value className="media-time-slider-value" type="pointer" />
              </div>
            </TimeSlider.Preview>
          </TimeSlider.Root>
        </Controls.Group>
        <Controls.Group className="video-controls-end">
          <Menu.Root side="top" align="end">
            <Menu.Trigger className="media-button" aria-label={common_action_more()}>
              <MoreHorizontal className="media-button-icon" />
            </Menu.Trigger>
            <Menu.Popup
              className="media-popup media-menu-popup media-popup-surface media-menu-resizable-popup"
              onPointerDown={event => event.stopPropagation()}
              onClick={event => event.stopPropagation()}
            >
              <Menu.Content
                className="media-menu-content scrollbar-none"
                aria-label={common_action_more()}
              >
                {transfer.canSaveToPhotos && (
                  <Menu.Item
                    className="media-menu-trigger-item"
                    disabled={transfer.busyAction !== null}
                    onSelect={() => { void transfer.saveToPhotos() }}
                  >
                    <ImageDown className="media-menu-trigger-item-icon" />
                    <span>
                      {transfer.busyAction === "photos"
                        ? community_settings_saving()
                        : community_messages_media_save_video()}
                    </span>
                  </Menu.Item>
                )}
                <Menu.Item className="media-menu-trigger-item" data-testid={tid.mediaDownload(attachment.name)} onSelect={() => {
                  if (download.state.status === "downloading") download.cancel()
                  else void download.start()
                }}>
                  <Download className="media-menu-trigger-item-icon" />
                  <span>
                    {download.state.status === "downloading"
                      ? common_action_cancel()
                      : download.state.status === "error"
                        ? community_messages_media_retry_download()
                        : transfer.preferSaveToFilesLabel
                          ? community_messages_media_save_file()
                          : nav_download()}
                  </span>
                </Menu.Item>
                {transfer.canShare && (
                  <Menu.Item
                    className="media-menu-trigger-item"
                    disabled={transfer.busyAction !== null}
                    onSelect={() => { void transfer.share() }}
                  >
                    <Share2 className="media-menu-trigger-item-icon" />
                    <span>
                      {transfer.busyAction === "share"
                        ? community_messages_sharing()
                        : common_action_share()}
                    </span>
                  </Menu.Item>
                )}
                <Menu.Root>
                  <PlaybackRateRadioGroup.Root>
                    <Menu.Trigger className="media-menu-trigger-item">
                      <Gauge className="media-menu-trigger-item-icon" />
                      <span>{community_messages_video_speed()}</span>
                      <span className="media-menu-hint">
                        <PlaybackRateRadioGroup.Value className="media-menu-hint-label" />
                        <ChevronRight className="media-menu-forward-chevron" />
                      </span>
                    </Menu.Trigger>
                    <Menu.Content
                      className="media-menu-content scrollbar-none"
                      aria-label={community_messages_video_speed_aria()}
                    >
                      <Menu.Item
                        className="media-menu-back-item"
                        aria-label={community_messages_video_back_to_more_aria()}
                      >
                        <ChevronLeft className="media-menu-back-chevron" />
                        <span>{community_messages_video_speed()}</span>
                      </Menu.Item>
                      <Menu.Separator className="media-menu-separator" />
                      <PlaybackRateRadioGroup.Options
                        className="media-menu-radio-group"
                        aria-label={community_messages_video_speed_aria()}
                        renderItem={(props, state) => (
                          <Menu.RadioItem {...props} className="media-menu-radio-item">
                            <span>{state.label}</span>
                            <Menu.ItemIndicator forceMount className="media-menu-item-indicator">
                              <Check className="media-menu-radio-item-icon" />
                            </Menu.ItemIndicator>
                          </Menu.RadioItem>
                        )}
                      />
                    </Menu.Content>
                  </PlaybackRateRadioGroup.Root>
                </Menu.Root>
              </Menu.Content>
            </Menu.Popup>
          </Menu.Root>
          {(() => {
            const label = expanded
              ? i18n.community_messages_media_shrink_video()
              : i18n.community_messages_media_expand_video()
            const button = (
              <button ref={expandButton} type="button" className="media-button" aria-label={label} onClick={toggleMask}>
                {expanded ? <Minimize className="media-button-icon" /> : <Maximize className="media-button-icon" />}
              </button>
            )
            if (!hoverCapable) return button
            return (
              <Tooltip>
                <TooltipTrigger render={button} />
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
            )
          })()}
        </Controls.Group>
      </Controls.Content>
    </Controls.Root>
  </>
}

type VideoAttachmentProps = {
  attachment: FileAttachment; contextMenuDisabled?: boolean
  autoPlay?: boolean; initialExpanded?: boolean; playStartMs?: number
}

function VideoAttachmentSession(props: VideoAttachmentProps & { registry: CommunityDbRegistry | null }) {
  const { attachment, registry, contextMenuDisabled, autoPlay = false, initialExpanded = false, playStartMs } = props
  const hydrated = useHydratedClient()
  const hoverCapable = useHoverCapable()
  const serverPoster = attachment.thumbnailUrl?.trim() || undefined
  const posterSurface = serverPoster ? "poster_card" : "inline_player"
  const host = useMemo(() => {
    if (!hydrated) return null
    const element = document.createElement("div")
    element.className = "alook-video-host"
    return element
  }, [hydrated])
  const [cardElement, setCardElement] = useState<HTMLElement | null>(null)
  const [inlineSlot, setInlineSlot] = useState<HTMLDivElement | null>(null)
  const [maskSlot, setMaskSlot] = useState<HTMLDivElement | null>(null)
  const [video, setVideo] = useState<HTMLVideoElement | null>(null)
  const [expanded, setExpanded] = useState(initialExpanded)
  const [activated, setActivated] = useState(autoPlay)
  const [ready, setReady] = useState(Boolean(serverPoster))
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const canonicalUrl = canonicalMediaAttachmentUrl(attachment.url)
  const [pinnedSrc, setPinnedSrc] = useState<string | null>(null)
  const mediaSrc = pinnedSrc ?? attachment.url
  const mediaSrcRef = useRef(mediaSrc)
  const fallbackVideoUrl = mediaEdgeFallbackUrl(mediaSrc)
  const fallbackUsedRef = useRef(false)
  const playGenRef = useRef(0)
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(() => (
    attachment.width && attachment.height && attachment.width > 0 && attachment.height > 0
      ? { width: attachment.width, height: attachment.height }
      : readVideoMemoryDimensions(registry, canonicalUrl)
  ))
  const [previewState, setPreviewState] = useState<{
    url: string; registry: CommunityDbRegistry | null; poster?: string; settled: boolean
  }>(() => ({ url: canonicalUrl, registry, poster: serverPoster, settled: Boolean(serverPoster) }))
  const previewMatches = previewState.url === canonicalUrl && previewState.registry === registry
  const poster = serverPoster ?? (previewMatches ? previewState.poster : undefined)
  const previewSettled = Boolean(serverPoster) || (previewMatches ? previewState.settled : false)
  const needProbe = !serverPoster && previewSettled && !poster && !activated && !ready && !error && attempt === 0
  const [mountedAt] = useState(analyticsNowMs)
  const metrics = useRef({
    posterDone: Boolean(serverPoster), playStart: autoPlay ? (playStartMs ?? mountedAt) : (null as number | null),
    probeStart: null as number | null,
    ttffDone: false, errDone: false, plays: 0, seekStart: null as number | null,
    stopFrame: null as (() => void) | null, capturedUrl: null as string | null,
  })
  const probeAllowed = useVideoProbeGate(cardElement, needProbe, undefined, (atMs) => {
    metrics.current.probeStart = atMs
  })
  const download = useFileDownload(attachment)
  const transfer = useMediaTransfer({
    url: attachment.url,
    name: attachment.name,
    contentType: attachment.contentType,
    kind: "video",
  })
  const activatedRef = useRef(autoPlay)
  const expandedRef = useRef(initialExpanded)
  const previewSeeked = useRef(false)
  const currentVideo = useRef<HTMLVideoElement | null>(null)
  const metadataSeen = useRef(false)
  const retryVersion = useRef(0)
  const capturedFrame = useRef(false)
  const frameController = useRef<AbortController | null>(null)
  const previewLease = useRef<{ active: boolean; current: () => boolean; ready: Promise<VideoPreviewOwner | null> } | null>(null)
  const bindVideo = useCallback((node: HTMLVideoElement | null) => { currentVideo.current = node; setVideo(node) }, [])

  useEffect(() => {
    if (serverPoster) return
    const m = metrics.current
    const generation = registry?.runtime.lifecycle.get().generation
    const version = retryVersion.current
    let objectUrl: string | undefined
    const lease = {
      active: true,
      current: () => lease.active && (!registry || registry.runtime.lifecycle.get().active && registry.runtime.lifecycle.get().generation === generation),
      ready: Promise.resolve<VideoPreviewOwner | null>(null),
    }
    previewLease.current = lease
    lease.ready = (async () => {
      try {
        if (!registry?.accountId) return null
        await registry.ready
        if (!lease.current()) return null
        const owner = await captureVideoPreviewOwner(registry.accountId, canonicalUrl)
        const saved = owner ? await readVideoPreview(owner, canonicalUrl) : null
        if (!lease.current()) return null
        if (saved && retryVersion.current === version) {
          writeVideoMemoryDimensions(registry, canonicalUrl, { width: saved.width, height: saved.height })
          if (!metadataSeen.current) setDimensions({ width: saved.width, height: saved.height })
          if (saved.poster && !activatedRef.current) {
            try {
              objectUrl = URL.createObjectURL(saved.poster)
              const resolvedPoster = objectUrl
              setPreviewState(previous => ({
                url: canonicalUrl,
                registry,
                poster: resolvedPoster,
                settled: previous.url === canonicalUrl && previous.registry === registry ? previous.settled : false,
              }))
              setReady(true)
              if (!m.posterDone) {
                m.posterDone = true
                trackVideoOp("video.poster_paint", "idb_cache", "warm", "ok", { startedAtMs: mountedAt })
              }
            } catch {}
          }
        }
        return owner
      } finally {
        if (lease.current()) {
          setPreviewState(previous => ({
            url: canonicalUrl,
            registry,
            poster: previous.url === canonicalUrl && previous.registry === registry ? previous.poster : undefined,
            settled: true,
          }))
        }
      }
    })().catch(() => null)
    return () => {
      lease.active = false
      frameController.current?.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      if (m.capturedUrl) {
        URL.revokeObjectURL(m.capturedUrl)
        m.capturedUrl = null
      }
      if (previewLease.current === lease) previewLease.current = null
    }
  }, [canonicalUrl, mountedAt, registry, serverPoster])

  async function rememberPreview(media: HTMLVideoElement, frame = false) {
    const lease = previewLease.current
    if (!lease || !lease.current() || currentVideo.current !== media || media.videoWidth <= 0 || media.videoHeight <= 0) return
    const width = media.videoWidth, height = media.videoHeight
    const owner = await lease.ready
    if (!owner || !lease.current() || currentVideo.current !== media) return
    let image: Blob | undefined
    if (frame) {
      if (activatedRef.current || capturedFrame.current || !previewSeeked.current) return
      capturedFrame.current = true
      const controller = new AbortController()
      frameController.current?.abort()
      frameController.current = controller
      try {
        image = await renderCommunityThumbnail(width, height, (w, h) => {
          if (!lease.current() || currentVideo.current !== media || activatedRef.current) return null
          const canvas = document.createElement("canvas")
          canvas.width = w; canvas.height = h
          const context = canvas.getContext("2d")
          if (!context) return null
          context.drawImage(media, 0, 0, w, h)
          return quality => new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality))
        }, controller.signal) ?? undefined
      } catch { return }
      if (controller.signal.aborted || activatedRef.current) return
    }
    if (lease.current() && currentVideo.current === media) {
      await saveVideoPreview(owner, canonicalUrl, { width, height, poster: image })
      if (image && !activatedRef.current && !expandedRef.current && lease.current() && currentVideo.current === media) {
        try {
          if (metrics.current.capturedUrl) URL.revokeObjectURL(metrics.current.capturedUrl)
          metrics.current.capturedUrl = URL.createObjectURL(image)
          setPreviewState({ url: canonicalUrl, registry, poster: metrics.current.capturedUrl, settled: true })
          detachVideoElement(media)
        } catch {}
      }
    }
  }

  useLayoutEffect(() => {
    return () => { host?.parentNode?.removeChild(host) }
  }, [host])

  useLayoutEffect(() => {
    expandedRef.current = expanded
    if (!fallbackUsedRef.current) mediaSrcRef.current = mediaSrc
    const target = expanded ? maskSlot : inlineSlot
    if (host && target && host.parentNode !== target) target.appendChild(host)
  }, [expanded, host, inlineSlot, maskSlot, mediaSrc])

  const reportPlayError = useCallback((media: HTMLVideoElement | null) => {
    const m = metrics.current
    if (m.errDone) return
    m.errDone = true
    const code = videoMediaErrorCode(media)
    if (!m.ttffDone && m.playStart !== null) {
      m.ttffDone = true
      trackVideoOp("video.play_ttff", posterSurface, m.plays > 0 ? "warm" : "cold", "error", { startedAtMs: m.playStart, errorCode: code })
    }
    trackVideoOp("video.playback", "player", expandedRef.current ? "dialog" : "inline", "error", { errorCode: code })
  }, [posterSurface])

  const swapToEdgeFallback = useCallback((media: HTMLVideoElement) => {
    if (!fallbackVideoUrl || media.getAttribute("src") === fallbackVideoUrl) return false
    fallbackUsedRef.current = true
    mediaSrcRef.current = fallbackVideoUrl
    if (metrics.current.plays === 0) metrics.current.ttffDone = false
    metrics.current.errDone = false
    setPinnedSrc(prev => prev ?? mediaSrc)
    setError(null)
    // Swap source in-place without mutating JSX src so React commit never resets media.src mid-play.
    media.setAttribute("src", fallbackVideoUrl)
    media.load()
    return true
  }, [fallbackVideoUrl, mediaSrc])

  const startPlayback = useCallback((playing: HTMLVideoElement, startedAt: number) => {
    const m = metrics.current
    activatedRef.current = true
    m.errDone = false
    setPinnedSrc(prev => prev ?? mediaSrc)
    setActivated(true)
    setError(null)
    if (!playing.getAttribute("src")) {
      playing.setAttribute("src", mediaSrcRef.current)
    }
    if (!m.ttffDone) {
      m.playStart = startedAt
      m.stopFrame?.()
      m.stopFrame = observeVideoFirstFrame(playing, () => {
        if (currentVideo.current !== playing || m.ttffDone) return
        m.ttffDone = true
        trackVideoOp("video.play_ttff", posterSurface, m.plays++ > 0 ? "warm" : "cold", "ok", { startedAtMs: m.playStart ?? startedAt })
        trackVideoOp("video.playback", "player", expandedRef.current ? "dialog" : "inline", "ok")
      })
    }
    const runPlay = (gen: number) => {
      void playing.play().catch((reason: unknown) => {
        if (currentVideo.current !== playing || playGenRef.current !== gen) return
        const blocked = reason instanceof DOMException && reason.name === "NotAllowedError"
        const aborted = reason instanceof DOMException && reason.name === "AbortError"
        if (!blocked && !aborted && swapToEdgeFallback(playing)) {
          runPlay(++playGenRef.current)
          return
        }
        setError(blocked ? i18n.community_messages_media_blocked() : i18n.community_messages_media_play_error())
        if (!blocked && !aborted) reportPlayError(playing)
      })
    }
    runPlay(++playGenRef.current)
  }, [mediaSrc, posterSurface, reportPlayError, swapToEdgeFallback])

  useLayoutEffect(() => {
    if (!video) return
    const m = metrics.current
    if (!video.getAttribute("src") && (!m.capturedUrl || activatedRef.current)) {
      video.setAttribute("src", mediaSrcRef.current)
    }
    return () => {
      m.stopFrame?.()
      m.stopFrame = null
      detachVideoElement(video)
    }
  }, [video])

  useVideoAutoPlay(video, autoPlay, playStartMs, startPlayback)

  const play = () => { if (video) startPlayback(video, analyticsNowMs()) }

  function retry() {
    const m = metrics.current
    frameController.current?.abort()
    m.stopFrame?.()
    const revoked = m.capturedUrl
    if (revoked) {
      URL.revokeObjectURL(revoked)
      setPreviewState(previous => (previous.poster === revoked ? { ...previous, poster: undefined } : previous))
    }
    Object.assign(m, { stopFrame: null, capturedUrl: null, ttffDone: false, errDone: false, playStart: null, seekStart: null })
    capturedFrame.current = false
    retryVersion.current += 1
    activatedRef.current = false
    previewSeeked.current = false
    setActivated(false)
    setReady(false)
    setError(null)
    fallbackUsedRef.current = false
    mediaSrcRef.current = attachment.url
    setPinnedSrc(null)
    setAttempt(value => value + 1)
  }

  const downloadError = download.state.status === "error" && <div className="alook-video-download-error" role="alert">
    <span>{fileDownloadStatusText(download.state)}</span>
    <button type="button" onClick={() => { void download.start() }}>
      {community_messages_media_retry_download()}
    </button>
  </div>

  const player = <VideoPlayer>
    <Container className="media-skin media-container video-skin alook-video-player" data-theme="neutral" data-preset="video" data-active={activated || undefined} data-expanded={expanded || undefined}>
      <div className="alook-video-picture">
      <Video key={attempt} ref={bindVideo} src={mediaSrc} poster={poster}
        preload={activated || probeAllowed || attempt > 0 ? "metadata" : "none"} playsInline controls={false}
        data-testid={tid.mediaPlayer(attachment.name)} className="alook-video-element"
        onLoadedMetadata={event => {
          const media = event.currentTarget
          metadataSeen.current = true
          if (media.videoWidth > 0 && media.videoHeight > 0) {
            const nextDims = { width: media.videoWidth, height: media.videoHeight }
            writeVideoMemoryDimensions(registry, canonicalUrl, nextDims)
            setDimensions(nextDims)
          }
          void rememberPreview(media)
          if (poster && attempt === 0) return
          if (activatedRef.current || previewSeeked.current) return
          previewSeeked.current = true
          media.currentTime = Number.isFinite(media.duration) && media.duration > 0 ? Math.min(0.1, media.duration / 2) : 0.1
        }}
        onSeeking={() => { if (activatedRef.current) metrics.current.seekStart = analyticsNowMs() }}
        onSeeked={event => {
          const m = metrics.current
          setReady(true)
          if (activatedRef.current && m.seekStart !== null) {
            trackVideoOp("video.seek", "player", "scrub", "ok", { startedAtMs: m.seekStart })
            m.seekStart = null
          } else if (!activatedRef.current && !m.posterDone) {
            m.posterDone = true
            trackVideoOp("video.poster_paint", "client_probe", "cold", "ok", { startedAtMs: m.probeStart ?? mountedAt })
          }
          void rememberPreview(event.currentTarget, true)
        }}
        onLoadedData={() => { if (activatedRef.current) setReady(true) }}
        onPlay={() => {
          activatedRef.current = true
          setPinnedSrc(prev => prev ?? mediaSrc)
          setActivated(true)
          setError(null)
        }}
        onError={event => {
          if (swapToEdgeFallback(event.currentTarget)) {
            if (activatedRef.current) startPlayback(event.currentTarget, metrics.current.playStart ?? analyticsNowMs())
            return
          }
          const m = metrics.current
          setError(i18n.community_messages_media_play_error())
          if (m.seekStart !== null) {
            trackVideoOp("video.seek", "player", "scrub", "error", { startedAtMs: m.seekStart })
            m.seekStart = null
          }
          if (!activatedRef.current && !m.posterDone) {
            m.posterDone = true
            trackVideoOp("video.poster_paint", "client_probe", "cold", "error", {
              startedAtMs: m.probeStart ?? mountedAt,
            })
          } else if (activatedRef.current) reportPlayError(event.currentTarget)
        }}
      />
      {!activated && !error && (() => {
        const startButton = (
          <button
            type="button"
            className="alook-video-start"
            aria-label={community_messages_media_play_video_aria({ name: attachment.name })}
            onClick={play}
          >
            <span className="alook-video-start-badge"><Play /></span>
          </button>
        )
        if (!hoverCapable) return startButton
        return (
          <Tooltip>
            <TooltipTrigger render={startButton} />
            <TooltipContent>{community_messages_media_play_video()}</TooltipContent>
          </Tooltip>
        )
      })()}
      {!ready && !error && (
        <span className="sr-only" role="status">
          {community_messages_media_loading()}
        </span>
      )}
      {error && (
        <div className="alook-video-error">
          <p role="alert">{error}</p>
          <button
            type="button"
            onClick={error.startsWith("Playback was blocked") ? play : retry}
            data-testid={tid.mediaRetry(attachment.name)}
          >
            <span>
              {error.startsWith("Playback was blocked")
                ? community_messages_media_try_playing()
                : common_action_retry()}
            </span>{" "}
            <span>{attachment.name}</span>
          </button>
        </div>
      )}
      </div>
      {(activated || expanded) && (
        <VideoControls
          attachment={attachment}
          download={download}
          transfer={transfer}
          expanded={expanded}
          onExpand={() => setExpanded(value => !value)}
        />
      )}
      {expanded && downloadError}
    </Container>
  </VideoPlayer>

  const card = <article ref={setCardElement} data-testid={tid.mediaBlock(attachment.name)} data-media-kind="video"
      className="alook-video-attachment block max-w-full overflow-hidden rounded-lg border border-border [--attachment-image-max-height:200px] transition-colors hover:border-primary/40 sm:[--attachment-image-max-height:240px]"
      style={attachmentImageFrameStyle(dimensions?.width, dimensions?.height)}>
      <div ref={setInlineSlot} className="alook-video-slot" />
      {host && createPortal(player, host)}
    </article>

  return <>
    <AttachmentContextMenu
      attachmentName={attachment.name}
      trigger={card}
      disabled={contextMenuDisabled}
      onOpen={() => {
        expandedRef.current = true
        if (video && !video.getAttribute("src")) {
          video.setAttribute("src", mediaSrcRef.current)
        }
        setExpanded(true)
      }}
      onDownload={() => { void download.start() }}
      downloading={download.state.status === "downloading"}
      downloadLabel={transfer.preferSaveToFilesLabel ? i18n.community_messages_media_save_file() : i18n.nav_download()}
      onSaveToPhotos={transfer.canSaveToPhotos ? () => { void transfer.saveToPhotos() } : undefined}
      savingToPhotos={transfer.busyAction === "photos"}
      saveToPhotosLabel={i18n.community_messages_media_save_video()}
      onShare={transfer.canShare ? () => { void transfer.share() } : undefined}
      sharing={transfer.busyAction === "share"}
    />
    {!expanded && downloadError}
    <Dialog open={expanded} onOpenChange={(next, details) => {
      if (!next && details.reason === "escape-key" && (details.event.defaultPrevented
        || host?.querySelector('.media-menu-popup[data-open], .media-menu-popup[data-ending-style]'))) {
        details.cancel()
        details.allowPropagation()
        return
      }
      setExpanded(next)
    }}>
      <DialogContent className="alook-video-mask top-4 right-4 left-4 flex h-[calc(100%-2rem)] w-auto max-w-none translate-x-0 translate-y-0 flex-col gap-2 overflow-visible border-none bg-transparent p-0 shadow-none ring-0 sm:max-w-none" aria-label={attachment.name} showCloseButton={false}
        initialFocus={() => host?.querySelector<HTMLButtonElement>('[aria-label="Shrink video"]') ?? false}
        finalFocus={() => {
          const focused = document.activeElement
          const mask = maskSlot?.closest('[role="dialog"]')
          if (focused && focused !== document.body && focused !== document.documentElement && !mask?.contains(focused)) return false
          return host?.querySelector<HTMLButtonElement>('[aria-label="Expand video"]') ?? false
        }}>
        <div ref={setMaskSlot} className="alook-video-slot" data-base-ui-swipe-ignore="" />
      </DialogContent>
    </Dialog>
  </>
}

export function VideoAttachmentBlock(props: VideoAttachmentProps) {
  const registry = getCommunityDbRegistry(useQueryClient())
  const key = `${registry?.accountId ?? ""}\u0000${canonicalMediaAttachmentUrl(props.attachment.url)}\u0000${props.attachment.name}`
  return <VideoAttachmentSession key={key} {...props} registry={registry} />
}
